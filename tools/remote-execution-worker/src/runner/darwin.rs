use std::{
    ffi::OsString, fs::Permissions, os::unix::fs::PermissionsExt, path::PathBuf, time::Duration,
};

use anyhow::{Context, Result, ensure};
use tempfile::TempDir;
use tokio::fs;

use super::{Path, Process, Runner, Stdio, reapi};

const PROFILE: &str = include_str!("../sandbox.sb");

pub(super) struct Toolchain {
    developer_dir: PathBuf,
    bundle: PathBuf,
    pub(super) build: String,
}

impl Toolchain {
    pub(super) async fn discover(developer_dir: Option<PathBuf>) -> Result<Self> {
        let selected = if let Some(path) = developer_dir {
            path
        } else {
            let output = Process::new("/usr/bin/xcode-select")
                .arg("-p")
                .output()
                .await?;
            ensure!(output.status.success(), "select Xcode with xcode-select");
            std::str::from_utf8(&output.stdout)?.trim().into()
        };
        ensure!(
            selected.is_absolute(),
            "use an absolute Xcode developer directory"
        );
        let developer_dir = fs::canonicalize(selected)
            .await
            .context("resolve Xcode developer directory")?;
        ensure!(
            developer_dir.ends_with("Contents/Developer"),
            "select a full Xcode installation"
        );
        let bundle = developer_dir
            .parent()
            .and_then(Path::parent)
            .filter(|path| path.extension().is_some_and(|ext| ext == "app"))
            .context("expected a developer directory inside an Xcode app bundle")?
            .to_owned();
        let output = tokio::time::timeout(
            Duration::from_secs(15),
            Process::new("/usr/bin/xcodebuild")
                .env_clear()
                .env("DEVELOPER_DIR", &developer_dir)
                .arg("-version")
                .kill_on_drop(true)
                .output(),
        )
        .await
        .context("timed out reading the Xcode version")??;
        ensure!(
            output.status.success(),
            "xcodebuild -version failed; finish Xcode setup first"
        );
        let build = std::str::from_utf8(&output.stdout)?
            .lines()
            .find_map(|line| line.strip_prefix("Build version "))
            .filter(|build| !build.is_empty() && build.bytes().all(|b| b.is_ascii_alphanumeric()))
            .context("xcodebuild did not return an Xcode build ID")?
            .to_owned();
        Ok(Self {
            developer_dir,
            bundle,
            build,
        })
    }
}

impl Runner {
    pub(super) fn darwin_command(
        &self,
        command: &reapi::Command,
        root: &Path,
        working: &Path,
    ) -> Result<(Process, TempDir)> {
        let scratch = private_dir().context("create private sandbox scratch directory")?;
        let scratch_root = scratch.path().canonicalize()?;
        let home = scratch_root.join("home");
        let tmp = scratch_root.join("tmp");
        std::fs::create_dir(&home)?;
        std::fs::create_dir(&tmp)?;

        let mut process = Process::new(&self.path);
        process
            .env_clear()
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .current_dir(root.join(working))
            .kill_on_drop(true)
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .arg("-p")
            .arg(PROFILE);
        for (name, path) in [
            ("WORK=", root),
            ("SCRATCH=", scratch_root.as_path()),
            ("XCODE=", self.darwin.bundle.as_path()),
        ] {
            let mut parameter = OsString::from(name);
            parameter.push(path);
            process.arg("-D").arg(parameter);
        }
        // Apply action-controlled environment only after Seatbelt has been installed.
        process.args([
            "--",
            "/usr/bin/env",
            "-i",
            "--",
            "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
        ]);
        for variable in &command.environment_variables {
            ensure!(
                !variable.name.is_empty() && !variable.name.contains(['=', '\0']),
                "invalid action environment variable"
            );
            process.arg(format!("{}={}", variable.name, variable.value));
        }
        for (name, path) in [
            ("HOME=", &home),
            ("TMPDIR=", &tmp),
            ("TMP=", &tmp),
            ("TEMP=", &tmp),
            ("DEVELOPER_DIR=", &self.darwin.developer_dir),
        ] {
            let mut variable = OsString::from(name);
            variable.push(path);
            process.arg(variable);
        }
        process.args(&command.arguments);
        Ok((process, scratch))
    }

    pub(super) async fn check_darwin_sandbox(&self) -> Result<()> {
        let probe = private_dir()?;
        let base = probe.path().canonicalize()?;
        let work = base.join("work");
        fs::create_dir(&work).await?;
        fs::write(work.join("input"), "action input").await?;
        let blocked = base.join("host-file");
        fs::write(&blocked, "outside the sandbox").await?;

        let peer = Process::new("/bin/sleep")
            .arg("60")
            .env_clear()
            .env("BAZEL_WORKER_PEER_PROBE", "outside")
            .kill_on_drop(true)
            .spawn()
            .context("start the sandbox process-introspection probe")?;
        let peer_pid = peer.id().context("sandbox probe has no PID")?;
        let command = reapi::Command {
            arguments: vec![
                "/bin/sh".into(),
                "-ec".into(),
                concat!(
                    "/bin/cat input >/dev/null; ",
                    "if /bin/cat \"$1\" >/dev/null 2>&1; then exit 90; fi; ",
                    "if (echo x > \"$1\") 2>/dev/null; then exit 91; fi; ",
                    "echo ok > \"$TMPDIR/probe\"; ",
                    "/bin/sleep 30 & child=$!; kill \"$child\"; wait \"$child\" || true; ",
                    "if /bin/ps eww -p \"$2\" 2>/dev/null | /usr/bin/grep -q BAZEL_WORKER_PEER_PROBE=outside; ",
                    "then exit 92; fi; ",
                    "/usr/bin/xcodebuild -version"
                )
                .into(),
                "sandbox-probe".into(),
                blocked
                    .to_str()
                    .context("sandbox probe path is not UTF-8")?
                    .into(),
                peer_pid.to_string(),
            ],
            ..Default::default()
        };
        let (status, _, stderr) = tokio::time::timeout(
            Duration::from_secs(30),
            self.run(&command, &work, Path::new("")),
        )
        .await
        .context("timed out testing the Darwin sandbox")??;
        ensure!(
            status.success(),
            "Darwin sandbox self-test failed ({status}): {}",
            String::from_utf8_lossy(&stderr).trim()
        );
        Ok(())
    }
}

fn private_dir() -> std::io::Result<TempDir> {
    tempfile::Builder::new()
        .permissions(Permissions::from_mode(0o700))
        .tempdir()
}

pub(super) struct ProcessGroup(u32);

impl ProcessGroup {
    pub(super) fn new(leader: u32) -> Self {
        Self(leader)
    }
}

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        // A negative PID addresses the process group created for this action.
        // This runs when a timeout or a revoked lease drops the runner future.
        unsafe { libc::kill(-(self.0 as libc::pid_t), libc::SIGKILL) };
    }
}
