//! Shared per-profile image state. A single lock orders commits and watch
//! notifications across all authenticated sessions, including slow writers.
mod svg;
mod validation;

use rieul_daemon_core::config::profile_id_for_config_path;
use rieul_daemon_core::generated::rpc::{
    DaemonImage, DaemonImageChange, DaemonImageError, DaemonImageInfo, DaemonImageKind,
    GetDaemonImageReq, SetDaemonImageReq,
};
use ring::digest::{Context, SHA256};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::watch;

#[cfg(target_os = "macos")]
const BUILT_IN: &[u8] = include_bytes!("../assets/icons/macos.svg");
#[cfg(windows)]
const BUILT_IN: &[u8] = include_bytes!("../assets/icons/windows.svg");
#[cfg(not(any(target_os = "macos", windows)))]
const BUILT_IN: &[u8] = include_bytes!("../assets/icons/generic.svg");

type ImageResult<T> = Result<T, DaemonImageError>;

fn invalid(message: &str) -> DaemonImageError {
    DaemonImageError::Invalid {
        message: message.into(),
    }
}

fn too_large(message: &str) -> DaemonImageError {
    DaemonImageError::TooLarge {
        message: message.into(),
    }
}

fn conflict() -> DaemonImageError {
    DaemonImageError::Conflict {
        message: "This image has changed. Review the latest version and try again.".into(),
    }
}

fn failed(error: impl std::fmt::Display) -> DaemonImageError {
    tracing::error!(%error, "daemon image storage failed");
    DaemonImageError::Failed {
        message: "Could not access daemon image storage.".into(),
    }
}

fn kind_name(kind: DaemonImageKind) -> ImageResult<&'static str> {
    match kind {
        DaemonImageKind::Icon => Ok("icon"),
        DaemonImageKind::Photo => Ok("photo"),
        DaemonImageKind::Unspecified => Err(invalid("Select an icon or photo.")),
    }
}

fn check_revision(revision: &str) -> ImageResult<()> {
    if revision.is_empty() || revision.len() > 128 {
        return Err(invalid("Invalid image revision."));
    }
    Ok(())
}

fn parts(image: &DaemonImage) -> (&'static str, &[u8]) {
    match image {
        DaemonImage::Svg { data } => ("svg", data),
        DaemonImage::Png { data } => ("png", data),
        DaemonImage::Jpeg { data } => ("jpeg", data),
    }
}

struct Image {
    revision: String,
    built_in: bool,
    image: DaemonImage,
}

impl Image {
    fn new(kind: &str, built_in: bool, image: DaemonImage) -> Self {
        let (format, data) = parts(&image);
        let mut digest = Context::new(&SHA256);
        digest.update(format!("rieul-image\0{kind}\0{format}\0{built_in}\0").as_bytes());
        digest.update(data);
        let revision = digest
            .finish()
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        Self {
            revision,
            built_in,
            image,
        }
    }

    fn default_icon() -> Self {
        Self::new(
            "icon",
            true,
            DaemonImage::Svg {
                data: BUILT_IN.to_vec(),
            },
        )
    }
}

fn read(
    db: &Connection,
    profile: &str,
    kind: DaemonImageKind,
    validated_revision: Option<&str>,
) -> rusqlite::Result<Option<Image>> {
    let key = kind_name(kind).expect("checked image kind");
    let row = db
        .query_row(
            "SELECT format, revision, data FROM daemon_images WHERE profile_id = ? AND kind = ?",
            params![profile, key],
            |row| {
                // A malformed SQLite value fails the same checks as corrupt
                // bytes below. Actual query failures still propagate.
                Ok((
                    row.get_ref(0)?.as_str().unwrap_or_default().to_owned(),
                    row.get_ref(1)?.as_str().unwrap_or_default().to_owned(),
                    row.get_ref(2)?.as_blob().unwrap_or_default().to_vec(),
                ))
            },
        )
        .optional()?;
    if let Some((format, revision, data)) = row {
        let image = match format.as_str() {
            "svg" => Some(DaemonImage::Svg { data }),
            "png" => Some(DaemonImage::Png { data }),
            "jpeg" => Some(DaemonImage::Jpeg { data }),
            _ => None,
        };
        if let Some(image) = image {
            let mut entry = Image::new(key, false, image);
            if revision == entry.revision {
                // The digest covers the served bytes. Decode once per revision,
                // including on restart, rather than on every client read.
                if Some(revision.as_str()) == validated_revision {
                    return Ok(Some(entry));
                }
                if let Ok(validated) = validation::validate(kind, entry.image, true) {
                    entry.image = validated;
                    return Ok(Some(entry));
                }
            }
        }
        tracing::warn!(
            profile,
            kind = key,
            "ignoring malformed stored daemon image"
        );
    }
    Ok((kind == DaemonImageKind::Icon).then(Image::default_icon))
}

pub(crate) struct DaemonImages {
    db: Mutex<Connection>,
    profile: String,
    changes: watch::Sender<DaemonImageInfo>,
}

impl DaemonImages {
    /// Keep artwork independent of the database shared by the scheduler and
    /// agents. The installer must be able to roll back to older binaries.
    pub(crate) fn open(config: &Path) -> anyhow::Result<Self> {
        // macOS /var and /tmp are directory aliases. Resolve the parent
        // before asking SQLite to reject symlinks at the database itself.
        let parent = config
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        #[cfg(unix)]
        let parent = parent.canonicalize()?;
        let path = parent.join("daemon-images.sqlite3");
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
            {
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
        }
        let connection = Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::default() | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        Self::new(connection, profile_id_for_config_path(config))
    }

    #[cfg(test)]
    pub(crate) fn in_memory() -> anyhow::Result<Self> {
        Self::new(Connection::open_in_memory()?, "test".into())
    }

    fn new(mut db: Connection, profile: String) -> anyhow::Result<Self> {
        db.busy_timeout(Duration::from_secs(3))?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        match tx.pragma_query_value(None, "user_version", |row| row.get::<_, i32>(0))? {
            0 => {
                tx.execute_batch(include_str!("daemon_images/schema.sql"))?;
                tx.pragma_update(None, "user_version", 1)?;
            }
            1 => {}
            version => anyhow::bail!("Unsupported daemon image database version {version}"),
        }
        tx.commit()?;
        let icon = read(&db, &profile, DaemonImageKind::Icon, None)?.expect("built-in icon");
        let photo = read(&db, &profile, DaemonImageKind::Photo, None)?;
        let (changes, _) = watch::channel(DaemonImageInfo {
            icon_revision: icon.revision,
            icon_is_built_in: icon.built_in,
            photo_revision: photo.map(|p| p.revision),
        });
        Ok(Self {
            db: Mutex::new(db),
            profile,
            changes,
        })
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<DaemonImageInfo> {
        self.changes.subscribe()
    }

    fn current(&self, db: &Connection, kind: DaemonImageKind) -> ImageResult<Option<Image>> {
        let revision = {
            let info = self.changes.borrow();
            match kind {
                DaemonImageKind::Icon => Some(info.icon_revision.clone()),
                DaemonImageKind::Photo => info.photo_revision.clone(),
                DaemonImageKind::Unspecified => return Err(invalid("Select an icon or photo.")),
            }
        };
        read(db, &self.profile, kind, revision.as_deref()).map_err(failed)
    }

    fn publish(&self, kind: DaemonImageKind, image: Option<&Image>) {
        self.changes.send_if_modified(|info| {
            let old = info.clone();
            match kind {
                DaemonImageKind::Icon => {
                    let icon = image.expect("built-in icon");
                    info.icon_revision.clone_from(&icon.revision);
                    info.icon_is_built_in = icon.built_in;
                }
                DaemonImageKind::Photo => info.photo_revision = image.map(|i| i.revision.clone()),
                DaemonImageKind::Unspecified => unreachable!(),
            }
            *info != old
        });
    }

    pub(crate) fn get(&self, request: GetDaemonImageReq) -> ImageResult<DaemonImage> {
        check_revision(&request.revision)?;
        let db = self.db.lock().map_err(failed)?;
        let current = self.current(&db, request.kind)?;
        self.publish(request.kind, current.as_ref());
        current
            .filter(|i| i.revision == request.revision)
            .map(|i| i.image)
            .ok_or_else(conflict)
    }

    pub(crate) fn set(&self, request: SetDaemonImageReq) -> ImageResult<()> {
        let kind = request.kind;
        let key = kind_name(kind)?;
        if let Some(revision) = request.expected_revision.as_deref() {
            check_revision(revision)?;
        } else if kind == DaemonImageKind::Icon {
            return Err(invalid("The current icon revision is required."));
        }
        // Keep decoding and encoding outside the write lock and transaction.
        let replacement = match request.change {
            DaemonImageChange::Replace { image } => Some(Image::new(
                key,
                false,
                validation::validate(kind, image, false)?,
            )),
            DaemonImageChange::Clear => None,
        };
        let mut db = self.db.lock().map_err(failed)?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(failed)?;
        let current = self.current(&tx, kind)?;
        if current.as_ref().map(|i| &i.revision) != request.expected_revision.as_ref() {
            self.publish(kind, current.as_ref());
            return Err(conflict());
        }
        if let Some(entry) = &replacement {
            let (format, data) = parts(&entry.image);
            tx.execute(
                "INSERT INTO daemon_images (profile_id, kind, format, revision, data) VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(profile_id, kind) DO UPDATE SET
                    format = excluded.format, revision = excluded.revision, data = excluded.data",
                params![self.profile, key, format, entry.revision, data],
            ).map_err(failed)?;
        } else {
            tx.execute(
                "DELETE FROM daemon_images WHERE profile_id = ? AND kind = ?",
                params![self.profile, key],
            )
            .map_err(failed)?;
        }
        tx.commit().map_err(failed)?;
        let effective =
            replacement.or_else(|| (kind == DaemonImageKind::Icon).then(Image::default_icon));
        self.publish(kind, effective.as_ref());
        Ok(())
    }
}

#[cfg(test)]
mod tests;
