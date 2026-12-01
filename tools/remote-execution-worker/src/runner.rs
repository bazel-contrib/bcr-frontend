use std::{
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
};

use anyhow::{Context, Result, ensure};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command as Process,
};
use worker_protocol::reapi;

const MAX_LOG_BYTES: usize = 1 << 20;

pub struct Runner {
    path: PathBuf,
    #[cfg(target_os = "macos")]
    darwin: darwin::Toolchain,
}

impl Runner {
    pub async fn new(path: Option<PathBuf>, developer_dir: Option<PathBuf>) -> Result<Self> {
        #[cfg(target_os = "linux")]
        {
            ensure!(developer_dir.is_none(), "--developer-dir requires macOS");
            let path = path.unwrap_or_else(|| "/usr/bin/bwrap".into());
            ensure!(
                path.is_absolute() && path.is_file(),
                "the worker requires an absolute path to a bubblewrap executable"
            );
            Ok(Self { path })
        }
        #[cfg(target_os = "macos")]
        {
            let path = path.unwrap_or_else(|| "/usr/bin/sandbox-exec".into());
            ensure!(
                path.is_absolute() && path.is_file(),
                "the worker requires an absolute path to a sandbox-exec executable"
            );
            let runner = Self {
                path,
                darwin: darwin::Toolchain::discover(developer_dir).await?,
            };
            runner.check_darwin_sandbox().await?;
            Ok(runner)
        }
    }

    pub fn os_family(&self) -> &'static str {
        if cfg!(target_os = "macos") {
            "Darwin"
        } else {
            "Linux"
        }
    }

    pub fn xcode_build(&self) -> Option<&str> {
        #[cfg(target_os = "macos")]
        {
            Some(&self.darwin.build)
        }
        #[cfg(target_os = "linux")]
        {
            None
        }
    }

    pub async fn run(
        &self,
        command: &reapi::Command,
        root: &Path,
        working: &Path,
    ) -> Result<(ExitStatus, Vec<u8>, Vec<u8>)> {
        ensure!(!command.arguments.is_empty(), "action has no command");
        #[cfg(target_os = "linux")]
        let mut process = self.linux_command(command, root, working);
        #[cfg(target_os = "macos")]
        let (mut process, _scratch) = self.darwin_command(command, root, working)?;
        let mut child = process.spawn().context("start execution sandbox")?;
        #[cfg(target_os = "macos")]
        let process_group = darwin::ProcessGroup::new(child.id().context("sandbox has no PID")?);
        let stdout = child.stdout.take().context("take sandbox stdout")?;
        let stderr = child.stderr.take().context("take sandbox stderr")?;
        let wait = async {
            let status = child.wait().await;
            // Descendants can keep stdout and stderr open after the command exits.
            #[cfg(target_os = "macos")]
            drop(process_group);
            status
        };
        let (status, stdout, stderr) = tokio::join!(wait, capped_log(stdout), capped_log(stderr));
        let stderr = stderr?;
        ensure!(
            !stderr.starts_with(b"bwrap: ") && !stderr.starts_with(b"sandbox-exec: "),
            "sandbox startup failed"
        );
        Ok((status?, stdout?, stderr))
    }

    #[cfg(target_os = "linux")]
    fn linux_command(&self, command: &reapi::Command, root: &Path, working: &Path) -> Process {
        let mut process = Process::new(&self.path);
        process
            .env_clear()
            .args(["--unshare-all", "--die-with-parent", "--new-session"])
            .args(["--ro-bind", "/usr", "/usr"])
            .args(["--ro-bind-try", "/bin", "/bin"])
            .args(["--ro-bind-try", "/lib", "/lib"])
            .args(["--ro-bind-try", "/lib64", "/lib64"])
            .args(["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"])
            .arg("--bind")
            .arg(root)
            .arg("/work")
            .arg("--chdir")
            .arg(Path::new("/work").join(working))
            .args([
                "--setenv",
                "PATH",
                "/usr/bin:/bin",
                "--setenv",
                "HOME",
                "/tmp",
            ])
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for variable in &command.environment_variables {
            process
                .arg("--setenv")
                .arg(&variable.name)
                .arg(&variable.value);
        }
        process
            .args([
                "--",
                "/usr/bin/prlimit",
                "--core=0",
                "--fsize=4294967296",
                "--as=8589934592",
                "--",
            ])
            .args(&command.arguments);
        process
    }
}

async fn capped_log(mut source: impl AsyncRead + Unpin) -> Result<Vec<u8>> {
    let mut captured = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        let size = source.read(&mut buffer).await?;
        if size == 0 {
            return Ok(captured);
        }
        let kept = size.min(MAX_LOG_BYTES - captured.len());
        captured.extend_from_slice(&buffer[..kept]);
    }
}

#[cfg(target_os = "macos")]
mod darwin;
