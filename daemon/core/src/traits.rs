use std::future::Future;
use std::pin::Pin;

use crate::generated::rpc::{
    MutateWindowsFileReq, MutateWindowsRegistryKeyReq, QueryWindowsFileInfoReq,
    QueryWindowsRegistryKeyReq, ReadWindowsRegistryValuesReq, ReadWindowsRegistryValuesRes,
    WindowsFileError, WindowsFileInfo, WindowsPackageContext, WindowsRegistryEntry,
    WindowsRegistryError, WindowsRegistryMutationResult, WriteWindowsRegistryValueReq,
};
use crate::rpc::{
    CreateNodeOp, DeleteMode, FsEntry, ProcessModuleInfo, ProcessResourceInUseInfo,
    ProcessSocketInUseInfo, TrashItem, WindowDetail, WriteFileChunk, WriteFileResult,
    WriteFileStart,
};

pub type BoxFutureResult<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, ServiceError>> + Send + 'a>>;

/// A full Windows path in UTF-8 plus both CBOR envelopes.
pub const MAX_WINDOWS_FILE_REQUEST: usize = 32_767 * 3 + 128;

pub type WindowsFileFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, WindowsFileError>> + Send + 'a>>;

pub type WindowsRegistryFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, WindowsRegistryError>> + Send + 'a>>;

pub trait WriteFileChunkSource: Send {
    fn next_chunk(&mut self) -> BoxFutureResult<'_, Option<WriteFileChunk>>;
}

/// A single open regular file with a cursor, where a zero-byte read means EOF.
pub trait ReadFileSource: Send {
    fn read_chunk<'a>(&'a mut self, buffer: &'a mut [u8]) -> BoxFutureResult<'a, usize>;
}

#[derive(Debug, thiserror::Error)]
pub enum ServiceError {
    #[error("permission denied")]
    PermissionDenied,
    #[error("not found")]
    NotFound,
    #[error("already exists")]
    AlreadyExists,
    #[error("not a directory")]
    NotDirectory,
    #[error("not a regular file")]
    NotFile,
    #[error("invalid path")]
    InvalidPath,
    #[error("unsupported operation")]
    Unsupported,
    #[error("operation failed: {0}")]
    OperationFailed(String),
}

/// One active-user scan. Shortcut arguments stay local until that app is selected.
#[derive(Clone, Debug, Default)]
pub struct SystemApps {
    pub entries: Vec<crate::generated::rpc::AppEntry>,
    pub shortcuts: Vec<crate::generated::ipc::WindowsAppShortcut>,
}

pub trait FileService: Send + Sync {
    fn app_user_scope(&self) -> BoxFutureResult<'_, String> {
        self.home_directory()
    }
    fn system_apps(&self, _user: String) -> BoxFutureResult<'_, SystemApps> {
        Box::pin(async { Err(ServiceError::Unsupported) })
    }
    /// Returns the registered Windows package graph for a validated system launcher.
    fn windows_package_context(
        &self,
        _user: String,
        _family_name: String,
        _executable_path: String,
    ) -> BoxFutureResult<'_, Option<WindowsPackageContext>> {
        Box::pin(async { Ok(None) })
    }
    /// Returns whether the accessible native path is a directory.
    fn inspect_app_path(&self, _user: String, _path: String) -> BoxFutureResult<'_, bool> {
        Box::pin(async { Err(ServiceError::Unsupported) })
    }
    fn query_windows_file_info(
        &self,
        _request: QueryWindowsFileInfoReq,
    ) -> WindowsFileFuture<'_, WindowsFileInfo> {
        Box::pin(async {
            Err(WindowsFileError::Failed {
                message: "Native Windows file queries are unavailable.".into(),
            })
        })
    }
    fn create_windows_directory(&self, _path: String) -> WindowsFileFuture<'_, ()> {
        Box::pin(async {
            Err(WindowsFileError::Failed {
                message: "Native Windows directory creation is unavailable.".into(),
            })
        })
    }
    fn mutate_windows_file(&self, _request: MutateWindowsFileReq) -> WindowsFileFuture<'_, ()> {
        Box::pin(async {
            Err(WindowsFileError::Failed {
                message: "Native Windows file mutations are unavailable.".into(),
            })
        })
    }
    fn query_windows_registry_key(
        &self,
        _request: QueryWindowsRegistryKeyReq,
    ) -> WindowsRegistryFuture<'_, WindowsRegistryEntry> {
        Box::pin(async {
            Err(WindowsRegistryError::Unavailable {
                message: "No active Windows registry user is available.".into(),
            })
        })
    }
    fn mutate_windows_registry_key(
        &self,
        _request: MutateWindowsRegistryKeyReq,
    ) -> WindowsRegistryFuture<'_, WindowsRegistryMutationResult> {
        Box::pin(async {
            Err(WindowsRegistryError::Unavailable {
                message: "No active Windows registry user is available.".into(),
            })
        })
    }
    fn read_windows_registry_values(
        &self,
        _request: ReadWindowsRegistryValuesReq,
    ) -> WindowsRegistryFuture<'_, ReadWindowsRegistryValuesRes> {
        Box::pin(async {
            Err(WindowsRegistryError::Unavailable {
                message: "No active Windows registry user is available.".into(),
            })
        })
    }
    fn write_windows_registry_value(
        &self,
        _request: WriteWindowsRegistryValueReq,
    ) -> WindowsRegistryFuture<'_, ()> {
        Box::pin(async {
            Err(WindowsRegistryError::Unavailable {
                message: "No active Windows registry user is available.".into(),
            })
        })
    }
    fn home_directory(&self) -> BoxFutureResult<'_, String> {
        Box::pin(async { Ok(crate::rpc::DaemonEnvironment::current().home_directory) })
    }
    fn roots(&self) -> BoxFutureResult<'_, Vec<FsEntry>>;
    fn list_directory(&self, path: String) -> BoxFutureResult<'_, Vec<FsEntry>>;
    /// Each range gets an independent cursor. A provider may prefetch at
    /// most first_read bytes when opening a regular file.
    fn open_file_reader(
        &self,
        path: String,
        offset: u64,
        first_read: usize,
    ) -> BoxFutureResult<'_, Box<dyn ReadFileSource>>;
    fn write_file<'a>(
        &'a self,
        start: WriteFileStart,
        chunks: Box<dyn WriteFileChunkSource + 'a>,
    ) -> BoxFutureResult<'a, WriteFileResult>;
    fn create_node(&self, op: CreateNodeOp) -> BoxFutureResult<'_, ()>;
    fn rename_path(&self, from: String, to: String) -> BoxFutureResult<'_, ()>;
    fn delete_path(&self, path: String, mode: DeleteMode) -> BoxFutureResult<'_, ()>;
    fn trash_items(&self) -> BoxFutureResult<'_, Vec<TrashItem>>;
    fn restore_trash_item(&self, item_id: String) -> BoxFutureResult<'_, ()>;
    fn purge_trash_item(&self, item_id: String) -> BoxFutureResult<'_, ()>;
}

pub trait WindowService: Send + Sync {
    fn windows(&self) -> BoxFutureResult<'_, Vec<WindowDetail>>;
}

pub trait ProcessResourcesInUseService: Send + Sync {
    fn resources_in_use(&self, pid: u64) -> BoxFutureResult<'_, Vec<ProcessResourceInUseInfo>>;
}

pub trait ProcessSocketsInUseService: Send + Sync {
    fn sockets_in_use(&self, pid: u64) -> BoxFutureResult<'_, Vec<ProcessSocketInUseInfo>>;
}

pub trait ProcessModulesService: Send + Sync {
    fn modules(&self, pid: u64) -> BoxFutureResult<'_, Vec<ProcessModuleInfo>>;
}
