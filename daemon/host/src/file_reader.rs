use rieul_daemon_core::traits::{BoxFutureResult, ReadFileSource, ServiceError};
use std::io::{Error, ErrorKind, SeekFrom};
use tokio::{
    fs::{self, File},
    io::{AsyncReadExt, AsyncSeekExt},
};

/// Shared native reader for the macOS and Windows FileService implementations.
pub async fn open(path: String, offset: u64) -> Result<Box<dyn ReadFileSource>, ServiceError> {
    let metadata = fs::symlink_metadata(&path).await.map_err(map_io_error)?;
    if !metadata.is_file() {
        return Err(ServiceError::NotFile);
    }
    let mut file = File::open(path).await.map_err(map_io_error)?;
    file.seek(SeekFrom::Start(offset))
        .await
        .map_err(map_io_error)?;
    Ok(Box::new(NativeFileSource(file)))
}

struct NativeFileSource(File);

impl ReadFileSource for NativeFileSource {
    fn read_chunk<'a>(&'a mut self, buffer: &'a mut [u8]) -> BoxFutureResult<'a, usize> {
        Box::pin(async move { self.0.read(buffer).await.map_err(map_io_error) })
    }
}

fn map_io_error(error: Error) -> ServiceError {
    match error.kind() {
        ErrorKind::NotFound => ServiceError::NotFound,
        ErrorKind::PermissionDenied => ServiceError::PermissionDenied,
        ErrorKind::AlreadyExists => ServiceError::AlreadyExists,
        ErrorKind::InvalidInput | ErrorKind::InvalidData => ServiceError::InvalidPath,
        ErrorKind::NotADirectory => ServiceError::NotDirectory,
        ErrorKind::IsADirectory => ServiceError::NotFile,
        _ => ServiceError::OperationFailed(error.to_string()),
    }
}
