use std::{
    io::{ErrorKind, Write},
    os::unix::fs::PermissionsExt,
    path::Path,
};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use tokio::fs;

use crate::api::{Scheduler, scheduler_origin};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkerCredentials {
    pub(crate) worker_id: String,
    pub(crate) token: String,
}

#[derive(Serialize, Deserialize)]
struct SavedCredentials {
    origin: String,
    pool: String,
    credentials: WorkerCredentials,
}

async fn read(path: &Path, origin: &str, pool: &str) -> Result<Option<WorkerCredentials>> {
    let metadata = match fs::symlink_metadata(path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).context("inspect worker credentials file"),
    };
    ensure!(
        metadata.is_file() && metadata.permissions().mode() & 0o077 == 0,
        "worker credentials must be a private regular file"
    );
    ensure!(metadata.len() <= 4096, "invalid saved worker credentials");
    let saved: SavedCredentials = serde_json::from_slice(&fs::read(path).await?)
        .context("invalid saved worker credentials")?;
    ensure!(
        saved.origin == origin && saved.pool == pool,
        "worker credentials belong to a different scheduler or pool; choose a different file"
    );
    Ok(Some(saved.credentials))
}

pub(crate) async fn load_or_enroll(
    address: &str,
    pool: &str,
    enrollment_key_file: &Path,
    path: &Path,
) -> Result<WorkerCredentials> {
    let origin = scheduler_origin(address)?.origin().ascii_serialization();
    ensure!(
        pool.len() <= 128
            && pool
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            && pool
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')),
        "invalid worker pool ID"
    );
    if let Some(credentials) = read(path, &origin, pool).await? {
        return Ok(credentials);
    }

    let key = fs::read_to_string(enrollment_key_file)
        .await
        .context("read the pool enrollment key")?;
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .await
        .context("create worker credentials directory")?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    let credentials = Scheduler::http(&origin, key.trim().to_owned())?
        .enroll(pool)
        .await?;
    let saved = SavedCredentials {
        origin,
        pool: pool.to_owned(),
        credentials,
    };
    serde_json::to_writer(&mut file, &saved)?;
    file.flush()?;
    file.as_file().sync_all()?;
    match file.persist_noclobber(path) {
        Ok(_) => Ok(saved.credentials),
        Err(error) if error.error.kind() == ErrorKind::AlreadyExists => {
            read(path, &saved.origin, pool)
                .await?
                .context("worker credentials disappeared")
        }
        Err(error) => Err(error).context("save worker credentials"),
    }
}
