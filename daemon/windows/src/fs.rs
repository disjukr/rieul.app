use std::fs::{self, FileTimes, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use rieul_daemon_core::generated::ipc::{
    ReadUserAppsReq, ReadUserAppsRes, UserTrashRequest, UserTrashResponse, UserWindowsRegistryReq,
    UserWindowsRegistryRes,
};
use rieul_daemon_core::generated::rpc::{
    AppsList, MutateWindowsFileReq, MutateWindowsRegistryKeyReq, QueryWindowsFileInfoReq,
    QueryWindowsRegistryKeyReq, ReadWindowsRegistryValuesReq, ReadWindowsRegistryValuesRes,
    WindowsFileInfo, WindowsPackageContext, WindowsRegistryEntry, WindowsRegistryError,
    WindowsRegistryMutationResult, WriteWindowsRegistryValueReq,
};
use rieul_daemon_core::rpc::{
    CreateNodeOp, CreateNodeSpec, DeleteMode, FsEntry, FsEntryKind, TrashItem as RpcTrashItem,
    TrashItemSize as RpcTrashItemSize, TrashItemsTableEvent, WriteFileChunk, WriteFileMode,
    WriteFileResult, WriteFileStart, MAX_U53,
};
use rieul_daemon_core::traits::SystemApps;
use rieul_daemon_core::traits::{
    BoxFutureResult, FileService, ReadFileSource, ServiceError, WindowsFileFuture,
    WindowsRegistryFuture, WriteFileChunkSource,
};
use rieul_daemon_core::windows_registry::{validate_batch, validate_write, MAX_REQUEST_BYTES};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows::{
    core::PWSTR,
    Win32::{
        Foundation::{ERROR_INSUFFICIENT_BUFFER, HANDLE},
        System::RemoteDesktop::WTSQueryUserToken,
        UI::Shell::GetUserProfileDirectoryW,
    },
};

pub(crate) mod windows_file;

#[derive(Debug, Clone)]
pub struct WindowsFileService {
    profile: String,
}

impl Default for WindowsFileService {
    fn default() -> Self {
        Self::new(&rieul_daemon_core::config::windows_program_data_config_path())
    }
}

impl WindowsFileService {
    pub fn new(config: &Path) -> Self {
        Self {
            profile: rieul_daemon_core::config::profile_id_for_config_path(config),
        }
    }

    async fn trash(&self, request: UserTrashRequest) -> Result<UserTrashResponse, ServiceError> {
        let session = crate::terminal_ipc::current_process_session_id()
            .map_err(|error| ServiceError::OperationFailed(error.to_string()))?;
        if session == 0 {
            return crate::terminal_ipc::call_user_trash(&self.profile, request).await;
        }
        tokio::task::spawn_blocking(move || operate_trash(request))
            .await
            .map_err(|error| ServiceError::OperationFailed(error.to_string()))?
    }

    async fn registry(
        &self,
        request: UserWindowsRegistryReq,
    ) -> Result<UserWindowsRegistryRes, WindowsRegistryError> {
        let session = crate::terminal_ipc::current_process_session_id().map_err(|_| {
            WindowsRegistryError::Unavailable {
                message: "No active Windows registry user is available.".into(),
            }
        })?;
        let system = crate::terminal_ipc::running_as_local_system().map_err(|_| {
            WindowsRegistryError::Unavailable {
                message: "No active Windows registry user is available.".into(),
            }
        })?;
        if session == 0 || system {
            // Never fall back to using the service token if the helper is absent.
            return crate::terminal_ipc::call_user_windows_registry(&self.profile, request)
                .await
                .map_err(|error| match error {
                    ServiceError::PermissionDenied => WindowsRegistryError::AccessDenied {
                        message: "Access to this Windows registry value was denied.".into(),
                    },
                    _ => WindowsRegistryError::Unavailable {
                        message: "No active Windows registry user is available.".into(),
                    },
                });
        }
        Ok(crate::registry::operate_as_active_user(request).await)
    }

    async fn apps(&self, request: ReadUserAppsReq) -> Result<ReadUserAppsRes, ServiceError> {
        let session =
            crate::terminal_ipc::current_process_session_id().map_err(home_lookup_error)?;
        if session == 0 {
            return crate::terminal_ipc::call_user_apps(&self.profile, request).await;
        }
        read_user_apps(request).await
    }
}

impl FileService for WindowsFileService {
    fn app_user_scope(&self) -> BoxFutureResult<'_, String> {
        Box::pin(async { app_user_sid().map_err(home_lookup_error) })
    }

    fn system_apps(&self, expected_user: String) -> BoxFutureResult<'_, SystemApps> {
        Box::pin(async move {
            match self.apps(ReadUserAppsReq::List {}).await? {
                ReadUserAppsRes::Items {
                    user,
                    snapshot,
                    shortcuts,
                } if user == expected_user => AppsList::decode(&snapshot)
                    .map(|value| SystemApps {
                        entries: value.apps,
                        shortcuts: shortcuts.unwrap_or_default(),
                    })
                    .map_err(|error| ServiceError::OperationFailed(error.to_string())),
                _ => Err(ServiceError::PermissionDenied),
            }
        })
    }

    fn windows_package_context(
        &self,
        expected_user: String,
        family_name: String,
        executable_path: String,
    ) -> BoxFutureResult<'_, Option<WindowsPackageContext>> {
        Box::pin(async move {
            if !rieul_daemon_host::apps::windows::is_package_family_name(&family_name) {
                return Ok(None);
            }
            match self
                .apps(ReadUserAppsReq::PackageContext {
                    family_name,
                    executable_path,
                })
                .await?
            {
                ReadUserAppsRes::PackageContext { user, context } if user == expected_user => {
                    context
                        .map(|bytes| WindowsPackageContext::decode(&bytes))
                        .transpose()
                        .map_err(|error| ServiceError::OperationFailed(error.to_string()))
                }
                _ => Err(ServiceError::PermissionDenied),
            }
        })
    }

    fn inspect_app_path(&self, expected_user: String, path: String) -> BoxFutureResult<'_, bool> {
        Box::pin(async move {
            match self.apps(ReadUserAppsReq::InspectPath { path }).await? {
                ReadUserAppsRes::Path { user, directory } if user == expected_user => Ok(directory),
                ReadUserAppsRes::NotFound {} => Err(ServiceError::NotFound),
                _ => Err(ServiceError::PermissionDenied),
            }
        })
    }

    fn query_windows_file_info(
        &self,
        request: QueryWindowsFileInfoReq,
    ) -> WindowsFileFuture<'_, WindowsFileInfo> {
        Box::pin(windows_file::query(&self.profile, request))
    }

    fn create_windows_directory(&self, path: String) -> WindowsFileFuture<'_, ()> {
        Box::pin(windows_file::create_directory(&self.profile, path))
    }

    fn mutate_windows_file(&self, request: MutateWindowsFileReq) -> WindowsFileFuture<'_, ()> {
        Box::pin(windows_file::mutate(&self.profile, request))
    }

    fn query_windows_registry_key(
        &self,
        request: QueryWindowsRegistryKeyReq,
    ) -> WindowsRegistryFuture<'_, WindowsRegistryEntry> {
        Box::pin(async move {
            rieul_daemon_core::windows_registry::validate_query(&request)?;
            let reply = self
                .registry(UserWindowsRegistryReq::QueryKey {
                    request: request.encode(),
                })
                .await?;
            match reply {
                UserWindowsRegistryRes::KeyEntry { result } => {
                    WindowsRegistryEntry::decode(&result).map_err(|_| {
                        WindowsRegistryError::Failed {
                            message: "Invalid Windows registry entry.".into(),
                        }
                    })
                }
                UserWindowsRegistryRes::Failed { error } => Err(WindowsRegistryError::decode(
                    &error,
                )
                .unwrap_or(WindowsRegistryError::Failed {
                    message: "Invalid Windows registry error.".into(),
                })),
                _ => Err(WindowsRegistryError::Failed {
                    message: "Unexpected Windows registry response.".into(),
                }),
            }
        })
    }

    fn mutate_windows_registry_key(
        &self,
        request: MutateWindowsRegistryKeyReq,
    ) -> WindowsRegistryFuture<'_, WindowsRegistryMutationResult> {
        Box::pin(async move {
            rieul_daemon_core::windows_registry::validate_mutation(&request)?;
            let reply = self
                .registry(UserWindowsRegistryReq::MutateKey {
                    request: request.encode(),
                })
                .await?;
            match reply {
                UserWindowsRegistryRes::MutationResult { result } => {
                    WindowsRegistryMutationResult::decode(&result).map_err(|_| {
                        WindowsRegistryError::Failed {
                            message: "Invalid Windows registry mutation result.".into(),
                        }
                    })
                }
                UserWindowsRegistryRes::Failed { error } => Err(WindowsRegistryError::decode(
                    &error,
                )
                .unwrap_or(WindowsRegistryError::Failed {
                    message: "Invalid Windows registry error.".into(),
                })),
                _ => Err(WindowsRegistryError::Failed {
                    message: "Unexpected Windows registry response.".into(),
                }),
            }
        })
    }

    fn read_windows_registry_values(
        &self,
        request: ReadWindowsRegistryValuesReq,
    ) -> WindowsRegistryFuture<'_, ReadWindowsRegistryValuesRes> {
        Box::pin(async move {
            validate_batch(request.targets.len())?;
            let encoded = request.encode();
            if encoded.len() > MAX_REQUEST_BYTES {
                return Err(WindowsRegistryError::LimitExceeded {
                    message: "Windows registry request or value exceeds its size limit.".into(),
                });
            }
            match self
                .registry(UserWindowsRegistryReq::ReadValues { request: encoded })
                .await?
            {
                UserWindowsRegistryRes::ReadValues { result } => {
                    ReadWindowsRegistryValuesRes::decode(&result).map_err(|_| {
                        WindowsRegistryError::Failed {
                            message: "The Windows registry operation failed.".into(),
                        }
                    })
                }
                UserWindowsRegistryRes::Failed { error } => Err(WindowsRegistryError::decode(
                    &error,
                )
                .unwrap_or(WindowsRegistryError::Failed {
                    message: "The Windows registry operation failed.".into(),
                })),
                _ => Err(WindowsRegistryError::Failed {
                    message: "The Windows registry operation failed.".into(),
                }),
            }
        })
    }

    fn write_windows_registry_value(
        &self,
        request: WriteWindowsRegistryValueReq,
    ) -> WindowsRegistryFuture<'_, ()> {
        Box::pin(async move {
            validate_write(&request)?;
            match self
                .registry(UserWindowsRegistryReq::WriteValue {
                    request: request.encode(),
                })
                .await?
            {
                UserWindowsRegistryRes::Written {} => Ok(()),
                UserWindowsRegistryRes::Failed { error } => Err(WindowsRegistryError::decode(
                    &error,
                )
                .unwrap_or(WindowsRegistryError::Failed {
                    message: "The Windows registry operation failed.".into(),
                })),
                _ => Err(WindowsRegistryError::Failed {
                    message: "The Windows registry operation failed.".into(),
                }),
            }
        })
    }

    fn home_directory(&self) -> BoxFutureResult<'_, String> {
        Box::pin(async {
            if crate::terminal_ipc::current_process_session_id().map_err(home_lookup_error)? == 0 {
                return active_user_home().map_err(home_lookup_error);
            }
            Ok(rieul_daemon_core::rpc::DaemonEnvironment::current().home_directory)
        })
    }
    fn roots(&self) -> BoxFutureResult<'_, Vec<FsEntry>> {
        Box::pin(async move {
            let mut roots = Vec::new();
            for drive in b'A'..=b'Z' {
                let path = format!("{}:\\", drive as char);
                if Path::new(&path).exists() {
                    roots.push(FsEntry {
                        name: path.clone(),
                        path,
                        kind: FsEntryKind::Directory,
                        size: None,
                        modified_at_ms: None,
                        readonly: false,
                    });
                }
            }
            Ok(roots)
        })
    }

    fn list_directory(&self, path: String) -> BoxFutureResult<'_, Vec<FsEntry>> {
        Box::pin(async move {
            let mut entries = Vec::new();
            for entry in fs::read_dir(&path).map_err(map_io_error)? {
                let Ok(entry) = entry else {
                    continue;
                };
                let path = entry.path();
                entries.push(match fs::symlink_metadata(&path) {
                    Ok(metadata) => to_fs_entry(path, metadata),
                    Err(_) => fallback_fs_entry(path),
                });
            }
            entries.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
            Ok(entries)
        })
    }

    fn open_file_reader(
        &self,
        path: String,
        offset: u64,
        first_read: usize,
    ) -> BoxFutureResult<'_, Box<dyn ReadFileSource>> {
        Box::pin(rieul_daemon_host::file_reader::open(
            path, offset, first_read,
        ))
    }

    fn write_file<'a>(
        &'a self,
        start: WriteFileStart,
        mut chunks: Box<dyn WriteFileChunkSource + 'a>,
    ) -> BoxFutureResult<'a, WriteFileResult> {
        Box::pin(async move {
            let path = PathBuf::from(&start.path);
            ensure_parent_directory_exists(&path)?;
            let bytes_written = write_file_chunks(&path, start.mode, chunks.as_mut()).await?;
            set_modified_time_best_effort(&path, start.modified_at_ms);
            let metadata = fs::metadata(&path).map_err(map_io_error)?;
            let result_size = metadata.len();
            if result_size > MAX_U53 {
                return Err(ServiceError::OperationFailed(
                    "result file size exceeds u53".to_string(),
                ));
            }
            if start
                .expected_result_size
                .is_some_and(|expected| expected != result_size)
            {
                return Err(ServiceError::OperationFailed(
                    "result file size does not match expectedResultSize".to_string(),
                ));
            }
            Ok(WriteFileResult {
                bytes_written,
                result_size,
                modified_at_ms: metadata_modified_at_ms(&metadata),
            })
        })
    }

    fn create_node(&self, op: CreateNodeOp) -> BoxFutureResult<'_, ()> {
        Box::pin(async move {
            let path = PathBuf::from(&op.path);
            match op.spec {
                CreateNodeSpec::Directory => create_directory_node(&path),
                CreateNodeSpec::File => {
                    create_parent_directories(&path)?;
                    OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .open(path)
                        .map(|_| ())
                        .map_err(map_io_error)
                }
                CreateNodeSpec::Symlink { target } => {
                    create_parent_directories(&path)?;
                    create_symlink_node(&target, &path)
                }
                CreateNodeSpec::Hardlink { target } => {
                    create_parent_directories(&path)?;
                    let target_metadata = fs::symlink_metadata(&target).map_err(map_io_error)?;
                    if !target_metadata.is_file() {
                        return Err(ServiceError::NotFile);
                    }
                    fs::hard_link(target, path).map_err(map_io_error)
                }
            }
        })
    }

    fn rename_path(&self, from: String, to: String) -> BoxFutureResult<'_, ()> {
        Box::pin(async move { fs::rename(from, to).map_err(map_io_error) })
    }

    fn delete_path(&self, path: String, mode: DeleteMode) -> BoxFutureResult<'_, ()> {
        Box::pin(async move {
            match mode {
                DeleteMode::Trash => trash_done(self.trash(UserTrashRequest::Move { path }).await?),
                DeleteMode::Permanent => delete_permanently(Path::new(&path)),
            }
        })
    }

    fn trash_items(&self) -> BoxFutureResult<'_, Vec<RpcTrashItem>> {
        Box::pin(async move {
            if let UserTrashResponse::Items { snapshot } =
                self.trash(UserTrashRequest::List).await?
            {
                if let Ok(TrashItemsTableEvent::Snapshot { rows }) =
                    TrashItemsTableEvent::decode(&snapshot)
                {
                    return Ok(rows);
                }
            }
            Err(ServiceError::OperationFailed(
                "Invalid Recycle Bin list response".into(),
            ))
        })
    }

    fn restore_trash_item(&self, item_id: String) -> BoxFutureResult<'_, ()> {
        Box::pin(
            async move { trash_done(self.trash(UserTrashRequest::Restore { item_id }).await?) },
        )
    }

    fn purge_trash_item(&self, item_id: String) -> BoxFutureResult<'_, ()> {
        Box::pin(async move { trash_done(self.trash(UserTrashRequest::Purge { item_id }).await?) })
    }
}

fn home_lookup_error(error: anyhow::Error) -> ServiceError {
    ServiceError::OperationFailed(format!("Could not locate the Windows user home: {error:#}"))
}

pub(crate) async fn read_user_apps(
    request: ReadUserAppsReq,
) -> Result<ReadUserAppsRes, ServiceError> {
    if crate::terminal_ipc::current_process_session_id().map_err(home_lookup_error)? == 0 {
        return Err(ServiceError::PermissionDenied);
    }
    let user = app_user_sid().map_err(home_lookup_error)?;
    match request {
        ReadUserAppsReq::List {} => {
            let apps = rieul_daemon_host::apps::windows::list().await?;
            Ok(ReadUserAppsRes::Items {
                user,
                snapshot: AppsList { apps: apps.entries }.encode(),
                shortcuts: (!apps.shortcuts.is_empty()).then_some(apps.shortcuts),
            })
        }
        ReadUserAppsReq::PackageContext {
            family_name,
            executable_path,
        } => {
            let context = tokio::task::spawn_blocking(move || {
                rieul_daemon_host::apps::windows::read_package_context(
                    &family_name,
                    &executable_path,
                )
            })
            .await
            .map_err(|error| home_lookup_error(error.into()))??;
            Ok(ReadUserAppsRes::PackageContext {
                user,
                context: context.map(|value| value.encode()),
            })
        }
        ReadUserAppsReq::InspectPath { path } => {
            match tokio::task::spawn_blocking(move || {
                rieul_daemon_host::apps::windows::inspect_path(&path)
            })
            .await
            .map_err(|error| home_lookup_error(error.into()))?
            {
                Ok(directory) => Ok(ReadUserAppsRes::Path { user, directory }),
                Err(ServiceError::NotFound) => Ok(ReadUserAppsRes::NotFound {}),
                Err(error) => Err(error),
            }
        }
    }
}

fn app_user_sid() -> anyhow::Result<String> {
    use anyhow::{ensure, Context};
    use windows::Win32::{
        Foundation::{LocalFree, HLOCAL},
        Security::{
            Authorization::ConvertSidToStringSidW, GetTokenInformation, TokenUser, TOKEN_QUERY,
            TOKEN_USER,
        },
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    };
    let process_session = crate::terminal_ipc::current_process_session_id()?;
    let session = if process_session == 0 {
        crate::terminal_ipc::active_console_session_id()?
    } else {
        process_session
    };
    ensure!(
        session != 0,
        "No interactive Windows Apps user is available"
    );
    let mut token = HANDLE::default();
    if process_session == 0 {
        unsafe { WTSQueryUserToken(session, &mut token) }
            .context("query active Apps user token")?;
    } else {
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }
            .context("query process Apps user token")?;
    }
    let token = unsafe { OwnedHandle::from_raw_handle(token.0) };
    let mut needed = 0;
    let _ = unsafe {
        GetTokenInformation(
            HANDLE(token.as_raw_handle()),
            TokenUser,
            None,
            0,
            &mut needed,
        )
    };
    ensure!(
        needed >= std::mem::size_of::<TOKEN_USER>() as u32 && needed <= 4096,
        "Invalid Apps user token size"
    );
    let mut bytes = vec![0_usize; (needed as usize).div_ceil(std::mem::size_of::<usize>())];
    unsafe {
        GetTokenInformation(
            HANDLE(token.as_raw_handle()),
            TokenUser,
            Some(bytes.as_mut_ptr().cast()),
            needed,
            &mut needed,
        )
    }
    .context("read Apps user token")?;
    let user = unsafe { &*bytes.as_ptr().cast::<TOKEN_USER>() };
    let mut sid = PWSTR::null();
    unsafe { ConvertSidToStringSidW(user.User.Sid, &mut sid) }.context("convert Apps user SID")?;
    let result = unsafe { sid.to_string() };
    unsafe { LocalFree(Some(HLOCAL(sid.0.cast()))) };
    if process_session == 0 {
        ensure!(
            crate::terminal_ipc::active_console_session_id()? == session,
            "Apps login session changed"
        );
    }
    Ok(result?)
}

fn active_user_home() -> anyhow::Result<String> {
    use anyhow::{ensure, Context};

    let session = crate::terminal_ipc::active_console_session_id()?;
    ensure!(
        session != 0,
        "Windows has no active interactive login session"
    );
    let mut token = HANDLE::default();
    unsafe { WTSQueryUserToken(session, &mut token) }.context("query active user token")?;
    // The service uses the token only to read the profile path and owns the handle.
    let token = unsafe { OwnedHandle::from_raw_handle(token.0) };
    let home = user_profile_directory(&token)?;
    ensure!(
        crate::terminal_ipc::active_console_session_id()? == session,
        "the active Windows login session changed during home lookup"
    );
    Ok(home)
}

pub(crate) fn user_profile_directory(token: &OwnedHandle) -> anyhow::Result<String> {
    use anyhow::{ensure, Context};

    let token = HANDLE(token.as_raw_handle());
    let mut size = 0;
    let result = unsafe { GetUserProfileDirectoryW(token, None, &mut size) };
    if let Err(error) = result {
        if error.code() != ERROR_INSUFFICIENT_BUFFER.to_hresult() {
            return Err(error).context("measure the Windows user profile path");
        }
    }
    ensure!(size > 0, "Windows returned an empty user profile path");

    let mut buffer = vec![0u16; size as usize];
    unsafe { GetUserProfileDirectoryW(token, Some(PWSTR(buffer.as_mut_ptr())), &mut size) }
        .context("read the Windows user profile path")?;
    let end = buffer
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(buffer.len());
    let path =
        String::from_utf16(&buffer[..end]).context("decode the Windows user profile path")?;
    ensure!(
        Path::new(&path).is_absolute(),
        "Windows returned a non-absolute user profile path"
    );
    Ok(path)
}

fn trash_done(result: UserTrashResponse) -> Result<(), ServiceError> {
    match result {
        UserTrashResponse::Done => Ok(()),
        UserTrashResponse::NotFound => Err(ServiceError::NotFound),
        _ => Err(ServiceError::OperationFailed(
            "Invalid Recycle Bin operation response".into(),
        )),
    }
}

fn check_file_user_session(session: u32) -> Result<(), ServiceError> {
    if session == 0 {
        return Err(ServiceError::OperationFailed(
            "Trash requires an interactive Windows user session.".into(),
        ));
    }
    Ok(())
}

pub(crate) fn operate_trash(request: UserTrashRequest) -> Result<UserTrashResponse, ServiceError> {
    let session = crate::terminal_ipc::current_process_session_id()
        .map_err(|error| ServiceError::OperationFailed(error.to_string()))?;
    check_file_user_session(session)?;
    let failure = |error: trash::Error| ServiceError::OperationFailed(error.to_string());
    match request {
        UserTrashRequest::List => {
            let rows = trash::os_limited::list().map_err(failure)?;
            let mut items: Vec<_> = rows.iter().map(to_rpc_trash_item).collect();
            items.sort_by(|a, b| {
                b.deleted_at_ms
                    .cmp(&a.deleted_at_ms)
                    .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                    .then_with(|| a.id.cmp(&b.id))
            });
            Ok(UserTrashResponse::Items {
                snapshot: TrashItemsTableEvent::Snapshot { rows: items }.encode(),
            })
        }
        UserTrashRequest::Move { path } => {
            if !Path::new(&path).is_absolute() {
                return Err(ServiceError::InvalidPath);
            }
            trash::delete(path).map_err(failure)?;
            Ok(UserTrashResponse::Done)
        }
        operation @ (UserTrashRequest::Restore { .. } | UserTrashRequest::Purge { .. }) => {
            let (item_id, restore) = match operation {
                UserTrashRequest::Restore { item_id } => (item_id, true),
                UserTrashRequest::Purge { item_id } => (item_id, false),
                _ => unreachable!(),
            };
            let Some(item) = find_trash_item(&item_id)? else {
                return Ok(UserTrashResponse::NotFound);
            };
            if restore {
                trash::os_limited::restore_all([item]).map_err(failure)?;
            } else {
                trash::os_limited::purge_all([item]).map_err(failure)?;
            }
            Ok(UserTrashResponse::Done)
        }
    }
}

fn find_trash_item(item_id: &str) -> Result<Option<trash::TrashItem>, ServiceError> {
    let items =
        trash::os_limited::list().map_err(|err| ServiceError::OperationFailed(err.to_string()))?;
    Ok(items
        .into_iter()
        .find(|item| item.id.to_string_lossy() == item_id))
}

fn to_rpc_trash_item(item: &trash::TrashItem) -> RpcTrashItem {
    RpcTrashItem {
        read_only: None,
        id: item.id.to_string_lossy().to_string(),
        name: item.name.to_string_lossy().to_string(),
        original_parent: item.original_parent.to_string_lossy().to_string(),
        deleted_at_ms: unix_seconds_to_u53_ms(item.time_deleted),
        size: trash::os_limited::metadata(item)
            .ok()
            .and_then(|metadata| to_rpc_trash_item_size(metadata.size)),
    }
}

fn to_rpc_trash_item_size(size: trash::TrashItemSize) -> Option<RpcTrashItemSize> {
    match size {
        trash::TrashItemSize::Bytes(value) if value <= MAX_U53 => {
            Some(RpcTrashItemSize::Bytes { value })
        }
        trash::TrashItemSize::Entries(value) if (value as u64) <= MAX_U53 => {
            Some(RpcTrashItemSize::Entries {
                value: value as u64,
            })
        }
        _ => None,
    }
}

fn unix_seconds_to_u53_ms(seconds: i64) -> Option<u64> {
    if seconds < 0 {
        return None;
    }
    (seconds as u64)
        .checked_mul(1000)
        .filter(|value| *value <= MAX_U53)
}

async fn write_file_chunks(
    path: &Path,
    mode: WriteFileMode,
    chunks: &mut dyn WriteFileChunkSource,
) -> Result<u64, ServiceError> {
    let mut bytes_written = 0u64;
    match mode {
        WriteFileMode::Create => {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)
                .map_err(map_io_error)?;
            write_seekable_chunks(&mut file, chunks, false, &mut bytes_written).await?;
        }
        WriteFileMode::Replace => {
            if let Ok(metadata) = fs::symlink_metadata(path) {
                if !metadata.is_file() {
                    return Err(ServiceError::NotFile);
                }
            }
            let mut file = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(path)
                .map_err(map_io_error)?;
            write_seekable_chunks(&mut file, chunks, false, &mut bytes_written).await?;
        }
        WriteFileMode::Append => {
            ensure_regular_file_exists(path)?;
            let mut file = OpenOptions::new()
                .append(true)
                .open(path)
                .map_err(map_io_error)?;
            while let Some(chunk) = chunks.next_chunk().await? {
                if chunk.offset.is_some() {
                    return Err(ServiceError::InvalidPath);
                }
                file.write_all(&chunk.bytes).map_err(map_io_error)?;
                bytes_written = add_chunk_len(bytes_written, &chunk)?;
            }
        }
        WriteFileMode::Patch => {
            ensure_regular_file_exists(path)?;
            let mut file = OpenOptions::new()
                .write(true)
                .open(path)
                .map_err(map_io_error)?;
            write_seekable_chunks(&mut file, chunks, true, &mut bytes_written).await?;
        }
    }
    Ok(bytes_written)
}

async fn write_seekable_chunks(
    file: &mut fs::File,
    chunks: &mut dyn WriteFileChunkSource,
    require_offset: bool,
    bytes_written: &mut u64,
) -> Result<(), ServiceError> {
    while let Some(chunk) = chunks.next_chunk().await? {
        match chunk.offset {
            Some(offset) => {
                file.seek(SeekFrom::Start(offset)).map_err(map_io_error)?;
            }
            None if require_offset => return Err(ServiceError::InvalidPath),
            None => {}
        }
        file.write_all(&chunk.bytes).map_err(map_io_error)?;
        *bytes_written = add_chunk_len(*bytes_written, &chunk)?;
    }
    Ok(())
}

fn add_chunk_len(current: u64, chunk: &WriteFileChunk) -> Result<u64, ServiceError> {
    current
        .checked_add(chunk.bytes.len() as u64)
        .filter(|value| *value <= MAX_U53)
        .ok_or_else(|| ServiceError::OperationFailed("bytesWritten exceeds u53".to_string()))
}

fn ensure_regular_file_exists(path: &Path) -> Result<(), ServiceError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => Ok(()),
        Ok(_) => Err(ServiceError::NotFile),
        Err(err) => Err(map_io_error(err)),
    }
}

fn set_modified_time_best_effort(path: &Path, modified_at_ms: Option<u64>) {
    let Some(modified_at_ms) = modified_at_ms else {
        return;
    };
    let Some(modified_time) = UNIX_EPOCH.checked_add(Duration::from_millis(modified_at_ms)) else {
        return;
    };
    let Ok(file) = OpenOptions::new().write(true).open(path) else {
        return;
    };
    let times = FileTimes::new().set_modified(modified_time);
    let _ = file.set_times(times);
}

fn to_fs_entry(path: PathBuf, metadata: fs::Metadata) -> FsEntry {
    let file_type = metadata.file_type();
    let kind = if file_type.is_symlink() {
        FsEntryKind::Symlink
    } else if metadata.is_dir() {
        FsEntryKind::Directory
    } else if metadata.is_file() {
        FsEntryKind::File
    } else {
        FsEntryKind::Other
    };
    FsEntry {
        name: fs_entry_name(&path),
        path: path.to_string_lossy().to_string(),
        kind,
        size: metadata.is_file().then_some(metadata.len()),
        modified_at_ms: metadata_modified_at_ms(&metadata),
        readonly: metadata.permissions().readonly(),
    }
}

fn metadata_modified_at_ms(metadata: &fs::Metadata) -> Option<u64> {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
}

fn fallback_fs_entry(path: PathBuf) -> FsEntry {
    FsEntry {
        name: fs_entry_name(&path),
        path: path.to_string_lossy().to_string(),
        kind: FsEntryKind::Other,
        size: None,
        modified_at_ms: None,
        readonly: true,
    }
}

fn fs_entry_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string_lossy().to_string())
}

fn create_directory_node(path: &Path) -> Result<(), ServiceError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => Ok(()),
        Ok(_) => Err(ServiceError::AlreadyExists),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(path).map_err(map_io_error)
        }
        Err(err) => Err(map_io_error(err)),
    }
}

fn create_parent_directories(path: &Path) -> Result<(), ServiceError> {
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        fs::create_dir_all(parent).map_err(map_io_error)?;
    }
    Ok(())
}

fn ensure_parent_directory_exists(path: &Path) -> Result<(), ServiceError> {
    let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    else {
        return Ok(());
    };
    match fs::symlink_metadata(parent) {
        Ok(metadata) if metadata.is_dir() => Ok(()),
        Ok(_) => Err(ServiceError::NotDirectory),
        Err(err) => Err(map_io_error(err)),
    }
}

fn delete_permanently(path: &Path) -> Result<(), ServiceError> {
    let metadata = fs::symlink_metadata(path).map_err(map_io_error)?;
    if metadata.is_dir() && !metadata.file_type().is_symlink() {
        fs::remove_dir_all(path).map_err(map_io_error)
    } else {
        fs::remove_file(path).map_err(map_io_error)
    }
}

#[cfg(windows)]
fn create_symlink_node(target: &str, path: &Path) -> Result<(), ServiceError> {
    use std::os::windows::fs::{symlink_dir, symlink_file};

    let target_path = symlink_target_path(target, path);
    if target_path.is_dir() {
        symlink_dir(target, path).map_err(map_io_error)
    } else {
        symlink_file(target, path).map_err(map_io_error)
    }
}

#[cfg(unix)]
fn create_symlink_node(target: &str, path: &Path) -> Result<(), ServiceError> {
    std::os::unix::fs::symlink(target, path).map_err(map_io_error)
}

#[cfg(not(any(windows, unix)))]
fn create_symlink_node(_target: &str, _path: &Path) -> Result<(), ServiceError> {
    Err(ServiceError::Unsupported)
}

#[cfg(windows)]
fn symlink_target_path(target: &str, link_path: &Path) -> PathBuf {
    let target_path = PathBuf::from(target);
    if target_path.is_absolute() {
        target_path
    } else {
        link_path
            .parent()
            .map(|parent| parent.join(&target_path))
            .unwrap_or(target_path)
    }
}

fn map_io_error(err: std::io::Error) -> ServiceError {
    match err.kind() {
        std::io::ErrorKind::NotFound => ServiceError::NotFound,
        std::io::ErrorKind::PermissionDenied => ServiceError::PermissionDenied,
        std::io::ErrorKind::AlreadyExists => ServiceError::AlreadyExists,
        std::io::ErrorKind::InvalidInput | std::io::ErrorKind::InvalidData => {
            ServiceError::InvalidPath
        }
        std::io::ErrorKind::NotADirectory => ServiceError::NotDirectory,
        std::io::ErrorKind::IsADirectory => ServiceError::NotFile,
        _ => ServiceError::OperationFailed(err.to_string()),
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use rieul_daemon_core::generated::rpc::AppEntry;

    struct VecWriteFileChunkSource {
        chunks: std::vec::IntoIter<WriteFileChunk>,
    }

    impl WriteFileChunkSource for VecWriteFileChunkSource {
        fn next_chunk(&mut self) -> BoxFutureResult<'_, Option<WriteFileChunk>> {
            Box::pin(async move { Ok(self.chunks.next()) })
        }
    }

    #[test]
    fn system_session_cannot_expose_service_recycle_bin() {
        assert!(check_file_user_session(0).is_err());
        assert!(check_file_user_session(1).is_ok());
    }

    #[test]
    fn reads_home_from_a_windows_user_token() {
        use windows::Win32::{
            Security::TOKEN_QUERY,
            System::Threading::{GetCurrentProcess, OpenProcessToken},
        };

        let mut token = HANDLE::default();
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }.unwrap();
        let token = unsafe { OwnedHandle::from_raw_handle(token.0) };
        let home = user_profile_directory(&token).unwrap();
        assert!(Path::new(&home).is_dir());
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            assert_eq!(
                Path::new(&home).canonicalize().unwrap(),
                Path::new(&profile).canonicalize().unwrap()
            );
        }
    }

    #[tokio::test]
    #[ignore = "requires modern Notepad installed for the interactive Windows test user"]
    async fn packaged_notepad_launch_context_can_read_runtime_dll() {
        let files = WindowsFileService::default();
        let user = files.app_user_scope().await.unwrap();
        let family = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
        let catalog = files.system_apps(user.clone()).await.unwrap();
        let exe = catalog
            .entries
            .into_iter()
            .find_map(|app| match app {
                AppEntry::System {
                    os_app_id: Some(id),
                    windows_executable_path,
                    ..
                } if id.eq_ignore_ascii_case(family) => windows_executable_path,
                _ => None,
            })
            .expect("installed Notepad launcher");
        let package = files
            .windows_package_context(user, family.into(), exe.clone())
            .await
            .unwrap()
            .expect("registered Notepad package graph");
        assert!(package
            .package_full_name
            .starts_with("Microsoft.WindowsNotepad_"));
        assert!(Path::new(&exe).starts_with(&package.search_paths[0]));
        eprintln!("Notepad package roots: {:?}", package.search_paths);
        let runtime = package
            .search_paths
            .iter()
            .find(|path| {
                Path::new(path)
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("Microsoft.WindowsAppRuntime.")
            })
            .expect("specific registered Windows App Runtime");
        let dll = Path::new(runtime).join("Microsoft.UI.Windowing.Core.dll");
        let rows = files.list_directory(runtime.clone()).await.unwrap();
        assert!(rows.iter().any(|row| Path::new(&row.path) == dll));
        let mut file = files
            .open_file_reader(dll.to_str().unwrap().into(), 0, 2)
            .await
            .unwrap();
        let mut magic = [0; 2];
        assert_eq!(file.read_chunk(&mut magic).await.unwrap(), 2);
        assert_eq!(&magic, b"MZ");
    }

    #[tokio::test]
    async fn list_directory_tolerates_profile_entries_without_metadata() {
        let Some(profile) = std::env::var_os("USERPROFILE") else {
            return;
        };

        let rows = WindowsFileService::default()
            .list_directory(PathBuf::from(profile).to_string_lossy().to_string())
            .await
            .unwrap();

        assert!(!rows.is_empty());
    }

    #[tokio::test]
    async fn recycle_bin_moves_and_restores_a_fixture_file() {
        // Use the interactive user's profile volume, regardless of the runner's TEMP location.
        let profile = std::env::var_os("USERPROFILE").expect("interactive user profile");
        let directory = tempfile::tempdir_in(profile).unwrap();
        let original_parent = directory.path().canonicalize().unwrap();
        let name = "rieul-recycle-bin-fixture.txt";
        let path = directory.path().join(name);
        fs::write(&path, b"fixture").unwrap();
        let files = WindowsFileService::default();
        files
            .delete_path(path.to_str().unwrap().into(), DeleteMode::Trash)
            .await
            .unwrap();
        assert!(!path.exists());
        let item = files
            .trash_items()
            .await
            .unwrap()
            .into_iter()
            .find(|item| {
                // Shell paths may use a different spelling of the same directory.
                item.name == name
                    && Path::new(&item.original_parent)
                        .canonicalize()
                        .is_ok_and(|parent| parent == original_parent)
            })
            .expect("fixture listed in Windows Recycle Bin with its original extension");
        files.restore_trash_item(item.id).await.unwrap();
        assert_eq!(fs::read(path).unwrap(), b"fixture");
    }

    #[test]
    fn fallback_entry_preserves_name_and_marks_unknown_readonly() {
        let entry = fallback_fs_entry(PathBuf::from(r"C:\Users\user\nul"));

        assert_eq!(entry.name, "nul");
        assert_eq!(entry.kind, FsEntryKind::Other);
        assert_eq!(entry.size, None);
        assert_eq!(entry.modified_at_ms, None);
        assert!(entry.readonly);
    }

    #[tokio::test]
    async fn write_file_reports_best_effort_modified_time() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file.txt");
        let modified_at_ms = 1_710_000_000_000;

        let result = WindowsFileService::default()
            .write_file(
                WriteFileStart {
                    path: path.to_string_lossy().to_string(),
                    mode: WriteFileMode::Replace,
                    expected_result_size: Some(5),
                    modified_at_ms: Some(modified_at_ms),
                },
                Box::new(VecWriteFileChunkSource {
                    chunks: vec![WriteFileChunk {
                        offset: None,
                        bytes: b"hello".to_vec(),
                    }]
                    .into_iter(),
                }),
            )
            .await
            .unwrap();

        assert_eq!(result.bytes_written, 5);
        assert_eq!(result.result_size, 5);
        let returned = result.modified_at_ms.unwrap();
        assert!(returned.abs_diff(modified_at_ms) <= 1_000);
    }
}
