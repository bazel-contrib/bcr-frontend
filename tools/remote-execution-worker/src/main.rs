use std::{collections::BTreeMap, path::PathBuf, time::Duration};

use anyhow::{Context, Result, ensure};
use clap::Parser;
use sha2::{Digest, Sha256};
use tokio::{
    fs,
    signal::unix::{SignalKind, signal},
    sync::watch,
    time::{self, MissedTickBehavior},
};
use uuid::Uuid;
use worker_protocol::{
    reapi::{Platform, platform::Property},
    worker::{
        AcknowledgeLeaseRequest, AcknowledgeLeaseResponse, CompleteLeaseRequest,
        CompleteLeaseResponse, HeartbeatRequest, HeartbeatResponse, LeaseOffer, LeaseWorkRequest,
        LeaseWorkResponse, RegisterWorkerRequest, RegisterWorkerResponse,
        lease_directive::Directive,
    },
};

mod api;
mod enrollment;
mod execute;
mod runner;
use api::Scheduler;
use remote_execution_tunnel as tunnel;
use runner::Runner;

#[derive(Parser)]
#[command(about = "Run Bazel Remote Execution actions in an OS sandbox")]
struct Options {
    /// HTTPS scheduler origin, or an HTTP origin on loopback.
    #[arg(
        long,
        required_unless_present_any = ["ticket_file", "check_runner", "ticket_identity_scope"],
        conflicts_with = "ticket_file"
    )]
    scheduler: Option<String>,
    /// Iroh ticket file issued by the execution gateway.
    #[arg(long, conflicts_with_all = ["scheduler", "token_file"])]
    ticket_file: Option<PathBuf>,
    /// Worker ID for a preconfigured worker.
    #[arg(long)]
    worker_id: Option<String>,
    /// Persistent, private Iroh key file for a worker using a pool ticket.
    #[arg(long, requires = "ticket_file", conflicts_with = "worker_id")]
    identity_file: Option<PathBuf>,
    #[arg(long)]
    token_file: Option<PathBuf>,
    /// ID of the pool to enroll in over HTTPS.
    #[arg(long, requires = "enrollment_key_file")]
    pool: Option<String>,
    /// Reusable pool enrollment key file.
    #[arg(long, requires_all = ["scheduler", "pool", "credentials_file"],
        conflicts_with_all = ["ticket_file", "token_file", "worker_id"])]
    enrollment_key_file: Option<PathBuf>,
    /// Private file where this worker saves its issued credentials.
    #[arg(long, requires = "enrollment_key_file")]
    credentials_file: Option<PathBuf>,
    /// Private socket of a shared host-local input CAS.
    #[arg(long)]
    input_cache_socket: Option<PathBuf>,
    #[arg(long)]
    name: Option<String>,
    /// Worker platform property, such as OSFamily=Linux. Repeat as needed.
    #[arg(long = "property")]
    properties: Vec<String>,
    /// Path to bubblewrap on Linux or sandbox-exec on macOS.
    #[arg(long)]
    runner: Option<PathBuf>,
    /// Full Xcode developer directory (macOS only). Defaults to xcode-select.
    #[arg(long)]
    developer_dir: Option<PathBuf>,
    /// Check the local execution runner without enrolling with a scheduler.
    #[arg(long, conflicts_with_all = ["ticket_file", "scheduler"])]
    check_runner: bool,
    /// Print the stable identity scope of an Iroh pool ticket.
    #[arg(long, value_name = "FILE", conflicts_with_all = ["ticket_file", "scheduler", "check_runner"])]
    ticket_identity_scope: Option<PathBuf>,
}

fn properties(runner: &Runner, values: &[String]) -> Result<Platform> {
    let mut all = BTreeMap::from([
        ("OSFamily".into(), runner.os_family().into()),
        ("Arch".into(), std::env::consts::ARCH.into()),
    ]);
    if let Some(build) = runner.xcode_build() {
        all.insert("XcodeBuild".into(), build.into());
    }
    for value in values {
        let (name, value) = value
            .split_once('=')
            .context("expected a property of the form NAME=VALUE")?;
        ensure!(
            !name.is_empty() && !value.is_empty(),
            "invalid empty platform property"
        );
        if cfg!(target_os = "macos")
            && let Some(actual) = all.get(name)
        {
            ensure!(
                actual == value,
                "cannot override detected platform property {name}"
            );
        }
        all.insert(name.to_owned(), value.to_owned());
    }
    Ok(Platform {
        properties: all
            .into_iter()
            .map(|(name, value)| Property { name, value })
            .collect(),
    })
}

async fn heartbeat(
    scheduler: &Scheduler,
    id: &str,
    active: Option<&LeaseOffer>,
    draining: bool,
) -> Result<bool> {
    let response: HeartbeatResponse = scheduler
        .rpc(
            "heartbeat",
            &HeartbeatRequest {
                session_id: id.to_owned(),
                active_lease_ids: active
                    .into_iter()
                    .map(|offer| offer.lease_id.clone())
                    .collect(),
                draining,
            },
        )
        .await?;
    Ok(response
        .leases
        .iter()
        .any(|item| matches!(item.directive, Some(Directive::Revoke(_)))))
}

async fn session(
    scheduler: &Scheduler,
    options: &Options,
    worker_id: &str,
    platform: &Platform,
    runner: &Runner,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<()> {
    let registered: RegisterWorkerResponse = scheduler
        .rpc(
            "register",
            &RegisterWorkerRequest {
                worker_id: worker_id.to_owned(),
                registration_id: Uuid::new_v4().to_string(),
                display_name: options.name.clone().unwrap_or_else(|| worker_id.to_owned()),
                version: "0.1.0".into(),
                platform: Some(platform.clone()),
                slots: 1,
            },
        )
        .await?;
    let interval = registered
        .heartbeat_interval
        .and_then(|value| Duration::try_from(value).ok())
        .filter(|value| !value.is_zero())
        .context("invalid scheduler heartbeat interval")?;
    let mut tick = time::interval(interval);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let id = registered.session_id;
    eprintln!(
        "Registered worker {} in pool {}",
        worker_id, registered.pool_id
    );
    loop {
        if *shutdown.borrow() {
            heartbeat(scheduler, &id, None, true).await?;
            return Ok(());
        }
        let request = LeaseWorkRequest {
            session_id: id.clone(),
            request_id: Uuid::new_v4().to_string(),
        };
        let incoming = scheduler.rpc::<_, LeaseWorkResponse>("lease", &request);
        tokio::pin!(incoming);
        let offer = loop {
            tokio::select! {
                _ = shutdown.changed() => break None,
                _ = tick.tick() => { heartbeat(scheduler, &id, None, false).await?; }
                result = &mut incoming => break result?.offer,
            }
        };
        let Some(offer) = offer else { continue };
        let _: AcknowledgeLeaseResponse = scheduler
            .rpc(
                "acknowledge",
                &AcknowledgeLeaseRequest {
                    session_id: id.clone(),
                    lease_id: offer.lease_id.clone(),
                },
            )
            .await?;
        let blobs = scheduler.blobs(&id, &offer);
        let task = execute::execute(&blobs, &offer, runner, worker_id);
        tokio::pin!(task);
        let mut draining = *shutdown.borrow();
        let outcome = loop {
            tokio::select! {
                _ = shutdown.changed(), if !draining => {
                    draining = true;
                    if heartbeat(scheduler, &id, Some(&offer), true).await? {break None}
                }
                _ = tick.tick() => {
                    if heartbeat(scheduler, &id, Some(&offer), draining).await? {break None}
                }
                outcome = &mut task => break Some(outcome),
            }
        };
        if let Some(outcome) = outcome {
            let request = CompleteLeaseRequest {
                session_id: id.clone(),
                lease_id: offer.lease_id.clone(),
                outcome: Some(outcome),
            };
            let complete = scheduler.rpc::<_, CompleteLeaseResponse>("complete", &request);
            tokio::pin!(complete);
            loop {
                tokio::select! {
                    result = &mut complete => { result?; break; }
                    _ = shutdown.changed(), if !draining => {
                        draining = true;
                        if heartbeat(scheduler, &id, Some(&offer), true).await? { break; }
                    }
                    _ = tick.tick() => {
                        if heartbeat(scheduler, &id, Some(&offer), draining).await? { break; }
                    }
                }
            }
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let options = Options::parse();
    if let Some(file) = options.ticket_identity_scope {
        let ticket = tunnel::Ticket::decode(&fs::read_to_string(file).await?)?;
        let pool = ticket
            .pool
            .context("a pool enrollment ticket is required")?;
        // Token and relay changes must not change an enrolled worker's identity.
        let scope = Sha256::digest(format!("{}:{pool}", ticket.endpoint));
        println!("{scope:x}");
        return Ok(());
    }
    let runner = Runner::new(options.runner.clone(), options.developer_dir.clone()).await?;
    let platform = properties(&runner, &options.properties)?;
    if options.check_runner {
        for property in platform.properties {
            println!("{}={}", property.name, property.value);
        }
        return Ok(());
    }
    let (origin, token, worker_id, cache_namespace) = if let Some(ticket) = &options.ticket_file {
        let ticket = tunnel::Ticket::decode(
            &fs::read_to_string(ticket)
                .await
                .context("read Iroh worker ticket")?,
        )?;
        let (key, worker_id) = if ticket.pool.is_some() {
            let path = options
                .identity_file
                .as_ref()
                .context("pool tickets require --identity-file")?;
            let key = tunnel::identity(path)?;
            let worker_id = format!("iroh-{}", key.public());
            (Some(key), worker_id)
        } else {
            ensure!(
                options.identity_file.is_none(),
                "--identity-file requires a pool ticket"
            );
            (
                None,
                options
                    .worker_id
                    .clone()
                    .context("preconfigured workers require --worker-id")?,
            )
        };
        // The loopback port is ephemeral. Namespace by the gateway's identity.
        let cache_namespace = format!(
            "iroh:{}:{}",
            ticket.endpoint,
            ticket.pool.as_deref().unwrap_or_default()
        );
        let (origin, token) = tunnel::client(ticket, key).await?;
        (origin, token, worker_id, cache_namespace)
    } else if let Some(key) = &options.enrollment_key_file {
        let origin = options
            .scheduler
            .as_deref()
            .context("scheduler URL missing")?;
        let pool = options.pool.as_deref().context("worker pool missing")?;
        let file = options
            .credentials_file
            .as_deref()
            .context("worker credentials file missing")?;
        let credentials = enrollment::load_or_enroll(origin, pool, key, file).await?;
        let namespace = format!("https:{}\0{pool}", api::scheduler_origin(origin)?);
        (
            origin.to_owned(),
            credentials.token,
            credentials.worker_id,
            namespace,
        )
    } else {
        let file = options
            .token_file
            .as_ref()
            .context("use --token-file or --enrollment-key-file for an HTTP worker")?;
        let origin = options.scheduler.clone().context("scheduler URL missing")?;
        let namespace = format!("https:{}", api::scheduler_origin(&origin)?);
        (
            origin,
            fs::read_to_string(file)
                .await
                .context("read worker token file")?
                .trim()
                .to_owned(),
            options
                .worker_id
                .clone()
                .context("preconfigured workers require --worker-id")?,
            namespace,
        )
    };
    let mut scheduler = Scheduler::http(&origin, token)?;
    if let Some(socket) = &options.input_cache_socket {
        scheduler = scheduler.with_input_cache(socket, cache_namespace)?;
    }
    let (stopping, mut shutdown) = watch::channel(false);
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    tokio::spawn(async move {
        tokio::select! {
            _ = interrupt.recv() => {}
            _ = terminate.recv() => {}
        }
        let _ = stopping.send(true);
    });
    while !*shutdown.borrow() {
        if let Err(error) = session(
            &scheduler,
            &options,
            &worker_id,
            &platform,
            &runner,
            &mut shutdown,
        )
        .await
        {
            eprintln!("Worker session ended: {error:#}");
            tokio::select! {
                _ = time::sleep(Duration::from_secs(2)) => {}
                _ = shutdown.changed() => {}
            }
        }
    }
    Ok(())
}
