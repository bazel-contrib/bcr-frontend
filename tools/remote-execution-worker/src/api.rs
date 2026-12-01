use std::{
    net::IpAddr,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use prost::Message;
use reqwest::{Client, StatusCode, Url};
use sha2::{Digest as _, Sha256};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncWriteExt},
};
use tokio_util::io::ReaderStream;
use worker_protocol::{reapi::Digest, worker::LeaseOffer};

use crate::enrollment::WorkerCredentials;

const PREFIX: &str = "api/remote-execution/worker/";
const MAX_MESSAGE: u64 = 16 << 20;
const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// Formats an error response's status with the scheduler's message, which
/// explains rejections such as a platform that does not satisfy the pool.
async fn error_detail(mut response: reqwest::Response) -> String {
    const LIMIT: usize = 512;
    let status = response.status();
    let mut data = Vec::new();
    while data.len() < LIMIT {
        match response.chunk().await {
            Ok(Some(chunk)) => data.extend_from_slice(&chunk),
            _ => break,
        }
    }
    data.truncate(LIMIT);
    let message: String = String::from_utf8_lossy(&data)
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    match message.trim() {
        "" => status.to_string(),
        message => format!("{status}: {message}"),
    }
}

#[derive(Clone)]
pub struct Scheduler {
    client: Client,
    address: Url,
    token: String,
    cache: Option<InputCache>,
}

#[derive(Clone)]
struct InputCache {
    client: Client,
    namespace: String,
}

pub(crate) fn scheduler_origin(address: &str) -> Result<Url> {
    let address = Url::parse(address).context("invalid scheduler URL")?;
    let loopback = address
        .host_str()
        .and_then(|host| host.trim_matches(['[', ']']).parse::<IpAddr>().ok())
        .is_some_and(|ip| ip.is_loopback());
    ensure!(
        address.scheme() == "https" || (address.scheme() == "http" && loopback),
        "use HTTPS or a loopback HTTP scheduler"
    );
    ensure!(
        address.username().is_empty()
            && address.password().is_none()
            && address.query().is_none()
            && address.fragment().is_none()
            && address.path() == "/",
        "expected a scheduler origin"
    );
    Ok(address)
}

impl Scheduler {
    pub fn http(address: &str, token: String) -> Result<Self> {
        let address = scheduler_origin(address)?;
        ensure!(
            (24..=remote_execution_tunnel::MAX_WORKER_CREDENTIAL).contains(&token.len()),
            "invalid worker token length"
        );
        Ok(Self {
            client: Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(10))
                .build()?,
            address,
            token,
            cache: None,
        })
    }

    pub fn with_input_cache(mut self, socket: &Path, namespace: String) -> Result<Self> {
        ensure!(
            socket.is_absolute(),
            "the input cache socket must be an absolute path"
        );
        let client = Client::builder()
            .unix_socket(socket)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(1))
            .timeout(Duration::from_secs(125))
            .build()?;
        self.cache = Some(InputCache { client, namespace });
        Ok(self)
    }

    pub(crate) async fn enroll(&self, pool: &str) -> Result<WorkerCredentials> {
        let endpoint = self.address.join(&format!("{PREFIX}enroll/{pool}"))?;
        let mut response = self
            .client
            .post(endpoint)
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(reqwest::Error::without_url)?;
        if !response.status().is_success() {
            bail!(
                "worker enrollment returned {}",
                error_detail(response).await
            );
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(
                data.len() + chunk.len() <= 4096,
                "worker enrollment response is too large"
            );
            data.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&data).context("invalid worker enrollment response")
    }

    pub async fn rpc<Req: Message, Resp: Message + Default>(
        &self,
        method: &str,
        request: &Req,
    ) -> Result<Resp> {
        let endpoint = self.address.join(&format!("{PREFIX}{method}"))?;
        let mut last = None;
        for attempt in 0..3 {
            let response = self
                .client
                .post(endpoint.clone())
                .bearer_auth(&self.token)
                .header("Content-Type", "application/protobuf")
                .timeout(Duration::from_secs(20))
                .body(request.encode_to_vec())
                .send()
                .await;
            match response {
                Ok(response) if response.status().is_success() => {
                    let mut response = response;
                    let mut data = Vec::new();
                    while let Some(chunk) = response.chunk().await? {
                        ensure!(
                            data.len() as u64 + chunk.len() as u64 <= MAX_MESSAGE,
                            "scheduler response is too large"
                        );
                        data.extend_from_slice(&chunk);
                    }
                    return Resp::decode(data.as_slice()).context("invalid scheduler response");
                }
                Ok(response) if !response.status().is_server_error() => {
                    bail!(
                        "{method}: scheduler returned {}",
                        error_detail(response).await
                    )
                }
                Ok(response) => last = Some(format!("scheduler returned {}", response.status())),
                Err(error) => last = Some(error.without_url().to_string()),
            }
            tokio::time::sleep(Duration::from_millis(200 << attempt)).await;
        }
        bail!("{method}: {}", last.unwrap_or_default())
    }

    pub fn blobs<'a>(&'a self, session: &'a str, lease: &'a LeaseOffer) -> Blobs<'a> {
        Blobs {
            scheduler: self,
            session,
            lease: &lease.lease_id,
            cache_scope: self.cache.as_ref().map(|cache| {
                let value = format!("{}\0{}", cache.namespace, lease.instance_name);
                format!("{:x}", Sha256::digest(value.as_bytes()))
            }),
        }
    }
}

pub struct Blobs<'a> {
    scheduler: &'a Scheduler,
    session: &'a str,
    lease: &'a str,
    cache_scope: Option<String>,
}

fn valid_digest(digest: &Digest) -> bool {
    digest.hash.len() == 64
        && digest
            .hash
            .bytes()
            .all(|value| value.is_ascii_digit() || (b'a'..=b'f').contains(&value))
        && (0..=(4_i64 << 30)).contains(&digest.size_bytes)
        && ((digest.size_bytes == 0) == (digest.hash == EMPTY_SHA256))
}

impl Blobs<'_> {
    fn valid_lease(&self) -> bool {
        [self.session, self.lease]
            .iter()
            .all(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric()))
    }

    async fn cached_file(&self, digest: &Digest) -> Option<(PathBuf, bool)> {
        let cache = self.scheduler.cache.as_ref()?;
        let scope = self.cache_scope.as_deref()?;
        if !self.valid_lease() {
            return None;
        }
        let mut response = cache
            .client
            .get(format!(
                "http://local-cache/v1/{scope}/{}/{}/{}/{}",
                self.session, self.lease, digest.hash, digest.size_bytes,
            ))
            .header("X-Bazel-Worker-Origin", self.scheduler.address.as_str())
            .bearer_auth(&self.scheduler.token)
            .send()
            .await
            .ok()?;
        if response.status() != StatusCode::OK {
            return None;
        }
        let hit = response.headers().get("X-Bazel-Cache-Hit")? == "true";
        let mut path = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if path.len() + chunk.len() > 4096 {
                return None;
            }
            path.extend_from_slice(&chunk);
        }
        let path = PathBuf::from(std::ffi::OsStr::from_bytes(&path));
        path.is_absolute().then_some((path, hit))
    }

    fn url(&self, digest: &Digest) -> Result<Url> {
        ensure!(valid_digest(digest), "invalid CAS digest");
        ensure!(self.valid_lease(), "invalid lease identity");
        Ok(self.scheduler.address.join(&format!(
            "{PREFIX}{}/{}/blobs/{}/{}",
            self.session, self.lease, digest.hash, digest.size_bytes,
        ))?)
    }

    async fn get(&self, digest: &Digest) -> Result<reqwest::Response> {
        let response = self
            .scheduler
            .client
            .get(self.url(digest)?)
            .bearer_auth(&self.scheduler.token)
            .timeout(Duration::from_secs(120))
            .send()
            .await?;
        ensure!(
            response.status() == StatusCode::OK,
            "CAS download returned {}",
            response.status()
        );
        Ok(response)
    }

    pub async fn message<M: Message + Default>(&self, digest: &Digest) -> Result<M> {
        ensure!(
            (0..=MAX_MESSAGE as i64).contains(&digest.size_bytes),
            "CAS message exceeds size limit"
        );
        ensure!(valid_digest(digest), "invalid CAS digest");
        if digest.size_bytes == 0 {
            return Ok(M::default());
        }
        if let Some((path, _)) = self.cached_file(digest).await
            && let Ok(file) = File::open(path).await
        {
            let mut data = Vec::new();
            if file
                .take(digest.size_bytes as u64 + 1)
                .read_to_end(&mut data)
                .await
                .is_ok()
                && &digest_bytes(&data) == digest
            {
                return Ok(M::decode(data.as_slice())?);
            }
        }
        let mut response = self.get(digest).await?;
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(
                data.len() + chunk.len() <= digest.size_bytes as usize,
                "CAS message exceeds its digest size"
            );
            data.extend_from_slice(&chunk);
        }
        ensure!(
            &digest_bytes(&data) == digest,
            "CAS message disagrees with its digest"
        );
        Ok(M::decode(data.as_slice())?)
    }

    pub async fn download(&self, digest: &Digest, path: &Path, file: &mut File) -> Result<bool> {
        ensure!(valid_digest(digest), "invalid CAS digest");
        if digest.size_bytes == 0 {
            return Ok(false);
        }
        if let Some((cached, hit)) = self.cached_file(digest).await {
            let destination = path.to_owned();
            let size = digest.size_bytes as u64;
            if tokio::task::spawn_blocking(move || stage_cached_file(&cached, &destination, size))
                .await?
                .is_ok()
            {
                return Ok(hit);
            }
            // Eviction before open or a failed copy can fall back to the lease.
            file.set_len(0).await?;
        }
        let mut response = self.get(digest).await?;
        let mut hash = Sha256::new();
        let mut size = 0i64;
        while let Some(chunk) = response.chunk().await? {
            size += chunk.len() as i64;
            ensure!(
                size <= digest.size_bytes,
                "CAS file exceeds its digest size"
            );
            hash.update(&chunk);
            file.write_all(&chunk).await?;
        }
        ensure!(
            size == digest.size_bytes && format!("{:x}", hash.finalize()) == digest.hash,
            "CAS file disagrees with its digest"
        );
        file.flush().await?;
        Ok(false)
    }

    async fn upload(&self, digest: &Digest, body: impl Into<reqwest::Body>) -> Result<()> {
        let response = self
            .scheduler
            .client
            .put(self.url(digest)?)
            .bearer_auth(&self.scheduler.token)
            .timeout(Duration::from_secs(120))
            .header("Content-Length", digest.size_bytes)
            .body(body)
            .send()
            .await?;
        ensure!(
            response.status() == StatusCode::NO_CONTENT,
            "CAS upload returned {}",
            response.status()
        );
        Ok(())
    }

    pub async fn upload_bytes(&self, bytes: Vec<u8>) -> Result<Digest> {
        let digest = digest_bytes(&bytes);
        self.upload(&digest, bytes).await?;
        Ok(digest)
    }

    pub async fn upload_file(&self, path: &Path) -> Result<Digest> {
        use tokio::io::AsyncSeekExt;
        let mut file = File::open(path).await?;
        let mut hash = Sha256::new();
        let mut buffer = vec![0; 128 << 10];
        let mut size = 0i64;
        loop {
            let read = file.read(&mut buffer).await?;
            if read == 0 {
                break;
            }
            hash.update(&buffer[..read]);
            size += read as i64;
            ensure!(size <= 4 << 30, "output file exceeds CAS size limit");
        }
        let digest = Digest {
            hash: format!("{:x}", hash.finalize()),
            size_bytes: size,
        };
        file.rewind().await?;
        self.upload(&digest, reqwest::Body::wrap_stream(ReaderStream::new(file)))
            .await?;
        Ok(digest)
    }
}

fn stage_cached_file(source: &Path, destination: &Path, size: u64) -> std::io::Result<()> {
    let mut source = std::fs::File::open(source)?;
    if source.metadata()?.len() != size {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidData));
    }
    let mut destination = std::fs::OpenOptions::new().write(true).open(destination)?;
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        // FICLONE makes an independent copy-on-write file when the filesystem
        // supports it. Both descriptors remain open for the duration of the call.
        if unsafe { libc::ioctl(destination.as_raw_fd(), libc::FICLONE, source.as_raw_fd()) } == 0 {
            return Ok(());
        }
    }
    if std::io::copy(&mut source, &mut destination)? != size {
        return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof));
    }
    Ok(())
}

pub fn digest_bytes(bytes: &[u8]) -> Digest {
    Digest {
        hash: format!("{:x}", Sha256::digest(bytes)),
        size_bytes: bytes.len() as i64,
    }
}
