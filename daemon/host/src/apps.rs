use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, Weak};
use std::time::Duration;

use anyhow::{Context, Result};
use rieul_daemon_core::config::profile_id_for_config_path;
use rieul_daemon_core::generated::ipc::WindowsAppShortcut;
use rieul_daemon_core::generated::rpc::{
    AddCustomAppReq, AppArg, AppEntry, AppLaunchResult, ResolveAppLaunchReq,
};
use rieul_daemon_core::traits::{FileService, ServiceError, SystemApps};
use ring::digest::{digest, SHA256};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(windows)]
pub mod windows;

const MAX_CUSTOM_APPS: usize = 128;
pub const MAX_SYSTEM_APPS: usize = 384;
pub const MAX_APP_NAME: usize = 256;
pub const MAX_APP_PATH: usize = 4096;
pub const MAX_APP_ICON_BYTES: usize = 16 * 1024;
const MAX_TOTAL_ICON_BYTES: usize = 2 * 1024 * 1024;
static DISCOVERY_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

#[derive(Debug)]
pub(crate) enum AppsFailure {
    Invalid(&'static str),
    NotFound(&'static str),
    Failed(anyhow::Error),
}

impl From<anyhow::Error> for AppsFailure {
    fn from(error: anyhow::Error) -> Self {
        Self::Failed(error)
    }
}

fn digest_id(input: &str) -> String {
    digest(&SHA256, input.as_bytes())
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn path_key(path: &str) -> String {
    #[cfg(windows)]
    return path
        .strip_prefix(r"\\?\")
        .unwrap_or(path)
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase();
    #[cfg(not(windows))]
    path.trim_end_matches('/').to_owned()
}

pub fn validate_local_platform_path(path: &str) -> Result<(), ServiceError> {
    let p = Path::new(path);
    if path.is_empty()
        || path.len() > MAX_APP_PATH
        || path.contains('\0')
        || !p.is_absolute()
        || p.components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(ServiceError::InvalidPath);
    }
    #[cfg(windows)]
    {
        use std::path::Prefix;
        if !matches!(
            p.components().next(),
            Some(Component::Prefix(prefix))
                if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        ) || path.matches(':').count() != 1
        {
            // Do not cause the service or helper to open remote shares, a device
            // namespace, or alternate data streams while inspecting a registration.
            return Err(ServiceError::InvalidPath);
        }
    }
    Ok(())
}

fn normalize_extension(extension: &str) -> Option<String> {
    let suffix = extension
        .strip_prefix('.')
        .unwrap_or(extension)
        .to_ascii_lowercase();
    (1..=24)
        .contains(&suffix.len())
        .then_some(())
        .filter(|_| {
            suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        })
        .map(|_| format!(".{suffix}"))
}

#[cfg(any(test, target_os = "macos"))]
pub fn system_entry(
    name: String,
    path: String,
    os_app_id: Option<String>,
    icon_png: Option<Vec<u8>>,
    extensions: Vec<String>,
) -> Option<AppEntry> {
    validate_local_platform_path(&path).ok()?;
    let key = path_key(&path);
    system_entry_by_identity(name, Some(path), &key, os_app_id, icon_png, extensions)
}

#[cfg(any(test, target_os = "macos", windows))]
fn system_entry_by_identity(
    name: String,
    path: Option<String>,
    identity: &str,
    os_app_id: Option<String>,
    icon_png: Option<Vec<u8>>,
    extensions: Vec<String>,
) -> Option<AppEntry> {
    let name = name.trim().to_owned();
    if name.is_empty()
        || name.len() > MAX_APP_NAME
        || name.chars().any(char::is_control)
        || identity.is_empty()
    {
        return None;
    }
    let mut extensions = extensions
        .iter()
        .take(128)
        .filter_map(|value| normalize_extension(value))
        .collect::<Vec<_>>();
    extensions.sort();
    extensions.dedup();
    extensions.truncate(32);
    Some(AppEntry::System {
        id: format!("system:{}", digest_id(identity)),
        name,
        path,
        icon_png: icon_png.filter(|b| valid_icon(b)),
        os_app_id: os_app_id.filter(|id| !id.is_empty() && id.len() <= MAX_APP_NAME),
        extensions,
        windows_executable_path: None,
    })
}

fn valid_icon(bytes: &[u8]) -> bool {
    (24..=MAX_APP_ICON_BYTES).contains(&bytes.len())
        && bytes.starts_with(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR")
        && bytes[16..24].chunks_exact(4).all(|part| {
            (1..=96).contains(&u32::from_be_bytes(part.try_into().expect("four bytes")))
        })
}

fn normalize_custom(mut request: AddCustomAppReq) -> Result<AddCustomAppReq, AppsFailure> {
    request.name = request.name.trim().to_owned();
    if request.name.is_empty()
        || request.name.len() > MAX_APP_NAME
        || request.name.chars().any(char::is_control)
    {
        return Err(AppsFailure::Invalid("Enter a valid application name."));
    }
    if request.extensions.len() > 32 {
        return Err(AppsFailure::Invalid(
            "An app can have at most 32 extensions.",
        ));
    }
    request.extensions = request
        .extensions
        .iter()
        .map(|extension| {
            normalize_extension(extension).ok_or(AppsFailure::Invalid(
                "Enter valid file extensions, for example .txt.",
            ))
        })
        .collect::<Result<_, _>>()?;
    request.extensions.sort();
    request.extensions.dedup();
    if let Some(launch) = &request.launch {
        if launch.args.len() > 64
            || launch
                .args
                .iter()
                .try_fold(0usize, |total, arg| match arg {
                    AppArg::Literal { value } if value.contains('\0') || value.len() > 4096 => None,
                    AppArg::Literal { value } => total.checked_add(value.len()),
                    AppArg::InputFile {} => Some(total),
                })
                .is_none_or(|length| length > 8192)
        {
            return Err(AppsFailure::Invalid(
                "Application arguments are too large or invalid.",
            ));
        }
    }
    Ok(request)
}

async fn user_scope(files: &dyn FileService) -> Result<String, AppsFailure> {
    let user = files
        .app_user_scope()
        .await
        .context("resolve active Apps user")?;
    if user.is_empty() || user.contains('\0') || user.len() > MAX_APP_PATH {
        return Err(AppsFailure::Failed(anyhow::anyhow!(
            "invalid active Apps user"
        )));
    }
    Ok(user)
}

async fn inspect(
    files: &dyn FileService,
    user: &str,
    path: &str,
    directory: Option<bool>,
) -> Result<(), AppsFailure> {
    validate_local_platform_path(path)
        .map_err(|_| AppsFailure::Invalid("Use an absolute path on a local drive or volume."))?;
    match files
        .inspect_app_path(user.to_owned(), path.to_owned())
        .await
    {
        Ok(actual) if directory.is_none_or(|expected| expected == actual) => Ok(()),
        Ok(_) => Err(AppsFailure::Invalid(
            "The path points to the wrong kind of item.",
        )),
        Err(ServiceError::NotFound) => {
            Err(AppsFailure::NotFound("The application path was not found."))
        }
        Err(ServiceError::PermissionDenied | ServiceError::InvalidPath) => Err(
            AppsFailure::Invalid("The active user cannot access that path."),
        ),
        Err(error) => Err(AppsFailure::Failed(error.into())),
    }
}

struct Registry {
    db: Connection,
}

impl Registry {
    fn open(config: &Path) -> Result<Self> {
        let profile = profile_id_for_config_path(config);
        let db = Connection::open(config.with_file_name(format!("apps-{profile}.sqlite3")))?;
        db.busy_timeout(Duration::from_secs(3))?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS custom_apps (
                user_scope TEXT NOT NULL,
                id TEXT NOT NULL,
                path_key TEXT NOT NULL,
                entry BLOB NOT NULL,
                PRIMARY KEY (user_scope, id),
                UNIQUE (user_scope, path_key)
            )",
        )?;
        Ok(Self { db })
    }

    fn list(&self, user: &str) -> Result<Vec<AppEntry>> {
        let mut stmt = self
            .db
            .prepare("SELECT entry FROM custom_apps WHERE user_scope = ?1 ORDER BY id LIMIT ?2")?;
        let bytes = stmt.query_map(params![user, MAX_CUSTOM_APPS as u32], |row| {
            row.get::<_, Vec<u8>>(0)
        })?;
        bytes
            .map(|item| {
                let entry = AppEntry::decode(&item?)?;
                anyhow::ensure!(
                    matches!(entry, AppEntry::Custom { .. }),
                    "invalid Apps registry entry"
                );
                Ok(entry)
            })
            .collect()
    }

    fn find(&self, user: &str, id: &str) -> Result<Option<AppEntry>> {
        self.db
            .query_row(
                "SELECT entry FROM custom_apps WHERE user_scope = ?1 AND id = ?2",
                params![user, id],
                |row| row.get::<_, Vec<u8>>(0),
            )
            .optional()?
            .map(|bytes| AppEntry::decode(&bytes).context("decode saved Apps registration"))
            .transpose()
    }

    fn add(&mut self, user: &str, request: AddCustomAppReq) -> Result<AppEntry, AppsFailure> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .context("lock Apps registry")?;
        let lookup = path_key(&request.path);
        let old = tx
            .query_row(
                "SELECT entry FROM custom_apps WHERE user_scope = ?1 AND path_key = ?2",
                params![user, lookup],
                |row| row.get::<_, Vec<u8>>(0),
            )
            .optional()
            .context("check for duplicate Apps registration")?;
        if let Some(old) = old {
            return AppEntry::decode(&old)
                .context("decode saved Apps registration")
                .map_err(Into::into);
        }
        let count: u32 = tx
            .query_row(
                "SELECT count(*) FROM custom_apps WHERE user_scope = ?1",
                [user],
                |row| row.get(0),
            )
            .context("count Apps registrations")?;
        if count as usize >= MAX_CUSTOM_APPS {
            return Err(AppsFailure::Invalid(
                "Too many custom apps are already registered.",
            ));
        }
        let id = format!("custom:{:032x}", rand::random::<u128>());
        let entry = AppEntry::Custom {
            id: id.clone(),
            name: request.name,
            path: request.path,
            icon_png: None,
            launch: request.launch,
            extensions: request.extensions,
        };
        tx.execute(
            "INSERT INTO custom_apps(user_scope,id,path_key,entry) VALUES (?1,?2,?3,?4)",
            params![user, id, lookup, entry.encode()],
        )
        .context("save Apps registration")?;
        tx.commit().context("commit Apps registration")?;
        Ok(entry)
    }

    fn remove(&self, user: &str, id: &str) -> Result<(), AppsFailure> {
        if !id
            .strip_prefix("custom:")
            .is_some_and(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err(AppsFailure::Invalid("Only a custom app can be removed."));
        }
        self.db
            .execute(
                "DELETE FROM custom_apps WHERE user_scope = ?1 AND id = ?2",
                params![user, id],
            )
            .context("remove Apps registration")?;
        // Idempotent after the ID has disappeared, including when it is not in this scope.
        Ok(())
    }
}

fn catalog(rows: Vec<AppEntry>, mut custom: Vec<AppEntry>) -> Vec<AppEntry> {
    #[cfg(not(windows))]
    let mut custom_indices = HashMap::new();
    #[cfg(not(windows))]
    for (index, entry) in custom.iter().enumerate() {
        if let AppEntry::Custom { path, .. } = entry {
            custom_indices.insert(path_key(path), index);
        }
    }
    let mut seen = HashSet::new();
    let mut icons = 0;
    for mut row in rows.into_iter().take(MAX_SYSTEM_APPS) {
        let AppEntry::System { id, icon_png, .. } = &mut row else {
            continue;
        };
        if !seen.insert(id.clone()) {
            continue;
        }
        if icon_png
            .as_ref()
            .is_some_and(|b| valid_icon(b) && icons + b.len() <= MAX_TOTAL_ICON_BYTES)
        {
            icons += icon_png.as_ref().map_or(0, Vec::len);
        } else {
            *icon_png = None;
        }
        #[cfg(not(windows))]
        if let AppEntry::System {
            path: Some(path),
            icon_png,
            ..
        } = &mut row
        {
            if let Some(index) = custom_indices.get(&path_key(path)) {
                if let AppEntry::Custom {
                    icon_png: custom_icon,
                    ..
                } = &mut custom[*index]
                {
                    *custom_icon = icon_png.take();
                }
                continue;
            }
        }
        custom.push(row);
    }
    fn name(entry: &AppEntry) -> &str {
        match entry {
            AppEntry::System { name, .. } | AppEntry::Custom { name, .. } => name,
        }
    }
    custom.sort_by_cached_key(|entry| name(entry).to_lowercase());
    custom
}

type ScanResult = Result<SystemApps, String>;
type Scan = tokio::sync::OnceCell<ScanResult>;
type ScanKey = (PathBuf, String);

// Only live requests keep scans alive. Never share results across daemon
// profiles or active users, and never reuse the result for a later refresh.
static ACTIVE_SCANS: LazyLock<Mutex<HashMap<ScanKey, Weak<Scan>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

async fn discover_system_apps(
    config: &Path,
    user: &str,
    scan: impl std::future::Future<Output = Result<SystemApps>>,
) -> Result<SystemApps> {
    let scan_key = (config.to_owned(), user.to_owned());
    let shared = {
        let mut scans = ACTIVE_SCANS
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        scans.retain(|_, scan| scan.strong_count() > 0);
        if let Some(shared) = scans.get(&scan_key).and_then(Weak::upgrade) {
            shared
        } else {
            let shared = Arc::new(Scan::new());
            scans.insert(scan_key, Arc::downgrade(&shared));
            shared
        }
    };
    shared
        .get_or_init(|| async {
            let _permit = tokio::time::timeout(Duration::from_secs(5), DISCOVERY_SLOTS.acquire())
                .await
                .context("Apps discovery is busy")
                .and_then(|permit| permit.context("Apps discovery stopped"))
                .map_err(|error| format!("{error:#}"))?;
            scan.await.map_err(|error| format!("{error:#}"))
        })
        .await
        .clone()
        .map_err(anyhow::Error::msg)
}

pub(crate) async fn list(
    files: &dyn FileService,
    config: PathBuf,
) -> Result<Vec<AppEntry>, AppsFailure> {
    let user = user_scope(files).await?;
    let system = discover_system_apps(&config, &user, async {
        files
            .system_apps(user.clone())
            .await
            .context("discover system apps")
    })
    .await?;
    if user_scope(files).await? != user {
        return Err(AppsFailure::Failed(anyhow::anyhow!(
            "active user changed during Apps discovery"
        )));
    }
    let scope = digest_id(&user);
    let custom = tokio::task::spawn_blocking(move || Registry::open(&config)?.list(&scope))
        .await
        .context("join Apps registry reader")??;
    if user_scope(files).await? != user {
        return Err(AppsFailure::Failed(anyhow::anyhow!(
            "active user changed during Apps discovery"
        )));
    }
    Ok(catalog(system.entries, custom))
}

pub(crate) async fn resolve_launch(
    files: &dyn FileService,
    config: PathBuf,
    request: ResolveAppLaunchReq,
) -> Result<AppLaunchResult, AppsFailure> {
    let app_id = request.app_id;
    let (prefix, value) = app_id
        .split_once(':')
        .ok_or(AppsFailure::Invalid("Invalid app ID."))?;
    if !matches!((prefix, value.len()), ("custom", 32) | ("system", 64))
        || !value.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(AppsFailure::Invalid("Invalid app ID."));
    }

    let open_files = request.open_files.unwrap_or_default();
    if open_files.len() > 8 {
        return Err(AppsFailure::Invalid("Open at most eight files at once."));
    }
    for path in &open_files {
        validate_local_platform_path(path)
            .map_err(|_| AppsFailure::Invalid("Use absolute local file paths."))?;
    }

    let user = user_scope(files).await?;
    let mut shortcut = None;
    let entry = if prefix == "custom" {
        let scope = digest_id(&user);
        tokio::task::spawn_blocking(move || Registry::open(&config)?.find(&scope, &app_id))
            .await
            .context("join Apps registry reader")??
    } else {
        let system = discover_system_apps(&config, &user, async {
            files
                .system_apps(user.clone())
                .await
                .context("discover system apps")
        })
        .await?;
        shortcut = system.shortcuts.into_iter().find(|s| s.app_id == app_id);
        system
            .entries
            .into_iter()
            .take(MAX_SYSTEM_APPS)
            .find(|row| matches!(row, AppEntry::System { id, .. } if id == &app_id))
    };
    if user_scope(files).await? != user {
        return Err(AppsFailure::Invalid("The active user changed; try again."));
    }
    let Some(entry) = entry else {
        return Err(AppsFailure::NotFound(
            "This app is no longer in the catalog.",
        ));
    };
    let family_name = match &entry {
        AppEntry::System { os_app_id, .. } => os_app_id.clone(),
        AppEntry::Custom { .. } => None,
    };
    let mut plan = launch_plan(entry, open_files.clone(), cfg!(windows), shortcut)?;
    if let AppLaunchResult::WindowsPe {
        exe,
        cwd,
        package_context,
        ..
    } = &mut plan
    {
        inspect(files, &user, exe, Some(false)).await?;
        if let Some(directory) = cwd {
            inspect(files, &user, directory, Some(true)).await?;
        }
        for path in &open_files {
            inspect(files, &user, path, Some(false)).await?;
        }
        if let Some(family_name) = family_name {
            *package_context = match files
                .windows_package_context(user.clone(), family_name, exe.clone())
                .await
            {
                Ok(context) => context,
                Err(ServiceError::PermissionDenied) => {
                    return Err(AppsFailure::Invalid("The active user changed; try again."));
                }
                Err(error) => {
                    // A registration may change during resolution, or an older
                    // helper may be running. Do not lose a valid EXE plan.
                    tracing::warn!(%error, "Windows launch package context unavailable");
                    None
                }
            };
        }
        if user_scope(files).await? != user {
            return Err(AppsFailure::Invalid("The active user changed; try again."));
        }
    }
    Ok(plan)
}

fn launch_plan(
    entry: AppEntry,
    open_files: Vec<String>,
    host_is_windows: bool,
    shortcut: Option<WindowsAppShortcut>,
) -> Result<AppLaunchResult, AppsFailure> {
    fn unsupported(reason: &str) -> AppLaunchResult {
        AppLaunchResult::Unsupported {
            reason: reason.into(),
        }
    }

    if !host_is_windows {
        return Ok(unsupported(
            "This host does not provide Windows executable paths.",
        ));
    }
    let (exe, cwd, templates) = match entry {
        AppEntry::System {
            windows_executable_path: Some(exe),
            ..
        } => (exe, None, Vec::new()),
        AppEntry::System { id, .. } => {
            if let Some(shortcut) = shortcut.filter(|s| s.app_id == id) {
                let args = shortcut
                    .arguments
                    .into_iter()
                    .map(|value| AppArg::Literal { value })
                    .collect();
                (shortcut.executable_path, None, args)
            } else {
                return Ok(unsupported(
                    "No Windows executable was found for this installed app.",
                ));
            }
        }
        AppEntry::Custom {
            launch: Some(launch),
            ..
        } => (
            launch.executable_path,
            launch.working_directory,
            launch.args,
        ),
        AppEntry::Custom { path, .. } => (path, None, Vec::new()),
    };
    if !Path::new(&exe)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("exe"))
    {
        return Ok(unsupported(
            "This app does not point to a Windows .exe file.",
        ));
    }

    // One placeholder consumes at most one input; unplaced files follow the
    // literal arguments. No response ever contains a shell command line.
    let mut open_files = open_files.into_iter();
    let mut args = Vec::with_capacity(templates.len() + open_files.len());
    for template in templates {
        match template {
            AppArg::Literal { value } => args.push(value),
            AppArg::InputFile {} => args.extend(open_files.next()),
        }
    }
    args.extend(open_files);
    if args.iter().map(String::len).sum::<usize>() > 8192 {
        return Err(AppsFailure::Invalid("Application arguments are too large."));
    }
    Ok(AppLaunchResult::WindowsPe {
        exe,
        args,
        cwd,
        package_context: None,
    })
}

pub(crate) async fn add(
    files: &dyn FileService,
    config: PathBuf,
    request: AddCustomAppReq,
) -> Result<AppEntry, AppsFailure> {
    let request = normalize_custom(request)?;
    let user = user_scope(files).await?;
    inspect(files, &user, &request.path, None).await?;
    if let Some(launch) = &request.launch {
        inspect(files, &user, &launch.executable_path, Some(false)).await?;
        if let Some(directory) = &launch.working_directory {
            inspect(files, &user, directory, Some(true)).await?;
        }
    }
    if user_scope(files).await? != user {
        return Err(AppsFailure::Invalid("The active user changed; try again."));
    }
    tokio::task::spawn_blocking(move || Registry::open(&config)?.add(&digest_id(&user), request))
        .await
        .context("join Apps registry writer")?
}

pub(crate) async fn remove(
    files: &dyn FileService,
    config: PathBuf,
    id: String,
) -> Result<(), AppsFailure> {
    let user = user_scope(files).await?;
    tokio::task::spawn_blocking(move || Registry::open(&config)?.remove(&digest_id(&user), &id))
        .await
        .context("join Apps registry remover")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use rieul_daemon_core::generated::rpc::CustomAppLaunch;

    #[tokio::test]
    async fn open_apps_tabs_join_one_scan_and_later_refresh_runs_again() {
        use std::cell::Cell;

        let config = Path::new("combined-scan-config");
        let count = Cell::new(0);
        let scan = || async {
            count.set(count.get() + 1);
            tokio::task::yield_now().await;
            Ok(SystemApps::default())
        };
        let (a, b, c) = tokio::join!(
            discover_system_apps(config, "user", scan()),
            discover_system_apps(config, "user", scan()),
            discover_system_apps(config, "user", scan()),
        );
        for result in [a, b, c] {
            assert!(result.unwrap().entries.is_empty());
        }
        assert_eq!(count.get(), 1);
        discover_system_apps(config, "user", scan()).await.unwrap();
        assert_eq!(count.get(), 2);
    }

    #[tokio::test]
    async fn scan_result_is_isolated_by_profile_and_user_and_failures_are_not_cached() {
        let a = Path::new("isolated-profile-a");
        let b = Path::new("isolated-profile-b");
        let fail = || async {
            tokio::task::yield_now().await;
            anyhow::bail!("test scan failure")
        };
        let (failed, same, other_user, other_profile) = tokio::join!(
            discover_system_apps(a, "user-a", fail()),
            discover_system_apps(a, "user-a", async {
                panic!("must reuse the failure in flight")
            }),
            discover_system_apps(a, "user-b", async { Ok(SystemApps::default()) }),
            discover_system_apps(b, "user-a", async { Ok(SystemApps::default()) }),
        );
        assert_eq!(failed.unwrap_err().to_string(), "test scan failure");
        assert_eq!(same.unwrap_err().to_string(), "test scan failure");
        assert!(other_user.unwrap().entries.is_empty());
        assert!(other_profile.unwrap().entries.is_empty());
        assert!(
            discover_system_apps(a, "user-a", async { Ok(SystemApps::default()) })
                .await
                .unwrap()
                .entries
                .is_empty()
        );
    }

    #[test]
    fn custom_registry_persists_per_profile_user_and_removes_only_the_registration() {
        let temp = tempfile::tempdir().unwrap();
        let config = temp.path().join("daemon.toml");
        let file = temp.path().join("app.exe");
        std::fs::write(&file, b"app").unwrap();
        let path = file.to_str().unwrap().to_owned();
        let request = normalize_custom(AddCustomAppReq {
            name: " App ".into(),
            path: path.clone(),
            launch: Some(CustomAppLaunch {
                executable_path: path.clone(),
                working_directory: None,
                args: vec![
                    AppArg::Literal {
                        value: "--readonly".into(),
                    },
                    AppArg::InputFile {},
                ],
            }),
            extensions: vec![".TXT".into(), "txt".into()],
        })
        .unwrap();
        let first = Registry::open(&config)
            .unwrap()
            .add("user-a", request.clone())
            .unwrap();
        let AppEntry::Custom { id, extensions, .. } = &first else {
            panic!()
        };
        assert_eq!(extensions, &[".txt"]);
        let mut reopened = Registry::open(&config).unwrap();
        assert_eq!(reopened.add("user-a", request.clone()).unwrap(), first);
        assert_eq!(reopened.list("user-a").unwrap(), [first.clone()]);
        assert!(reopened.list("user-b").unwrap().is_empty());
        assert!(Registry::open(&temp.path().join("other.toml"))
            .unwrap()
            .list("user-a")
            .unwrap()
            .is_empty());
        let system = system_entry(
            "Discovered".into(),
            path,
            Some("os-id".into()),
            None,
            vec!["md".into()],
        )
        .unwrap();
        #[cfg(not(windows))]
        assert_eq!(
            catalog(vec![system.clone()], vec![first.clone()]),
            [first.clone()]
        );
        #[cfg(windows)]
        assert_eq!(
            catalog(vec![system.clone()], vec![first.clone()]),
            [first.clone(), system.clone()]
        );
        reopened.remove("user-b", id).unwrap();
        assert_eq!(reopened.list("user-a").unwrap(), [first.clone()]);
        reopened.remove("user-a", id).unwrap();
        reopened.remove("user-a", id).unwrap();
        assert_eq!(
            catalog(vec![system.clone()], reopened.list("user-a").unwrap()),
            [system]
        );
        assert_eq!(std::fs::read(file).unwrap(), b"app");
    }

    #[test]
    fn windows_launch_uses_verified_entrypoint_not_the_install_path() {
        let id = format!("system:{}", digest_id("fixture"));
        let entry = |windows_executable_path| AppEntry::System {
            id: id.clone(),
            name: "Fixture".into(),
            path: Some(r"C:\Apps\Uninstall.exe".into()),
            icon_png: None,
            os_app_id: None,
            extensions: vec![],
            windows_executable_path,
        };
        assert!(matches!(
            launch_plan(entry(None), vec![], true, None).unwrap(),
            AppLaunchResult::Unsupported { .. }
        ));
        let exe = r"C:\Apps\Fixture.EXE";
        assert_eq!(
            launch_plan(entry(Some(exe.into())), vec![], true, None).unwrap(),
            AppLaunchResult::WindowsPe {
                exe: exe.into(),
                args: vec![],
                cwd: None,
                package_context: None,
            }
        );
        let shortcut = |app_id: &str| WindowsAppShortcut {
            app_id: app_id.into(),
            executable_path: exe.into(),
            arguments: vec!["--source-shortcut-location=start-menu".into(), "a b".into()],
        };
        assert!(matches!(
            launch_plan(entry(None), vec![], true, Some(shortcut("unrelated"))).unwrap(),
            AppLaunchResult::Unsupported { .. }
        ));
        assert_eq!(
            launch_plan(
                entry(None),
                vec![r"C:\docs\read me.txt".into()],
                true,
                Some(shortcut(&id))
            )
            .unwrap(),
            AppLaunchResult::WindowsPe {
                exe: exe.into(),
                args: vec![
                    "--source-shortcut-location=start-menu".into(),
                    "a b".into(),
                    r"C:\docs\read me.txt".into()
                ],
                cwd: None,
                package_context: None,
            }
        );
        assert!(matches!(
            launch_plan(entry(Some(exe.into())), vec![], false, None).unwrap(),
            AppLaunchResult::Unsupported { .. }
        ));
    }

    #[test]
    fn packaged_app_returns_its_verified_executable_without_runtime_policy() {
        let exe = r"C:\Program Files\WindowsApps\Calculator\CalculatorApp.exe";
        let app = AppEntry::System {
            id: "system:calculator".into(),
            name: "Calculator".into(),
            path: Some(r"C:\Program Files\WindowsApps\Calculator".into()),
            icon_png: None,
            os_app_id: Some("Microsoft.WindowsCalculator_8wekyb3d8bbwe".into()),
            extensions: vec![],
            windows_executable_path: Some(exe.into()),
        };
        assert_eq!(
            launch_plan(app, vec![], true, None).unwrap(),
            AppLaunchResult::WindowsPe {
                exe: exe.into(),
                args: vec![],
                cwd: None,
                package_context: None,
            }
        );
    }

    #[test]
    fn launch_args_keep_literals_and_native_open_paths_separate() {
        let exe = r"C:\Fixture\App.exe";
        let cwd = r"C:\Fixture\Documents";
        let entry = AppEntry::Custom {
            id: "custom:fixture".into(),
            name: "Fixture".into(),
            path: r"C:\Fixture".into(),
            icon_png: None,
            launch: Some(CustomAppLaunch {
                executable_path: exe.into(),
                working_directory: Some(cwd.into()),
                args: vec![
                    AppArg::Literal {
                        value: "--read only".into(),
                    },
                    AppArg::InputFile {},
                    AppArg::Literal {
                        value: "--label=foo & bar".into(),
                    },
                ],
            }),
            extensions: vec![],
        };
        let a = r"C:\Fixture\a file.txt";
        let b = r"C:\Fixture\b file.txt";
        assert_eq!(
            launch_plan(entry.clone(), vec![a.into(), b.into()], true, None).unwrap(),
            AppLaunchResult::WindowsPe {
                exe: exe.into(),
                args: vec![
                    "--read only".into(),
                    a.into(),
                    "--label=foo & bar".into(),
                    b.into()
                ],
                cwd: Some(cwd.into()),
                package_context: None,
            }
        );
        assert_eq!(
            launch_plan(entry, vec![], true, None).unwrap(),
            AppLaunchResult::WindowsPe {
                exe: exe.into(),
                args: vec!["--read only".into(), "--label=foo & bar".into()],
                cwd: Some(cwd.into()),
                package_context: None,
            }
        );
    }

    #[test]
    fn invalid_paths_and_nonliteral_arguments_rejected_before_storage() {
        assert!(validate_local_platform_path("../app").is_err());
        assert!(validate_local_platform_path("app\0more").is_err());
        assert_eq!(normalize_extension("TXT").as_deref(), Some(".txt"));
        assert_eq!(normalize_extension("*.txt"), None);
        let request = AddCustomAppReq {
            name: "Test".into(),
            path: "unused".into(),
            extensions: vec![],
            launch: Some(CustomAppLaunch {
                executable_path: "unused".into(),
                working_directory: None,
                args: vec![AppArg::Literal {
                    value: "bad\0input".into(),
                }],
            }),
        };
        assert!(matches!(
            normalize_custom(request),
            Err(AppsFailure::Invalid(_))
        ));
    }
}
