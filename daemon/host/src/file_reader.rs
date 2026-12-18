use rieul_daemon_core::traits::{BoxFutureResult, ReadFileSource, ServiceError};
use std::io::{Cursor, Error, ErrorKind, Read, Seek, SeekFrom};
use tokio::{fs::File, io::AsyncReadExt};

/// Give each range its own handle. Check the final component, open, seek and
/// fill the first chunk in one trip through Tokio's blocking pool. Never
/// reuse a previous request's bytes, even when the path and offset match.
pub async fn open(
    path: String,
    offset: u64,
    first_read: usize,
) -> Result<Box<dyn ReadFileSource>, ServiceError> {
    let (file, first) = tokio::task::spawn_blocking(move || {
        let metadata = std::fs::symlink_metadata(&path).map_err(map_io_error)?;
        if !metadata.is_file() {
            return Err(ServiceError::NotFile);
        }
        let mut file = std::fs::File::open(path).map_err(map_io_error)?;
        if offset != 0 {
            file.seek(SeekFrom::Start(offset)).map_err(map_io_error)?;
        }
        let first = if first_read == 0 {
            None
        } else {
            let mut bytes = vec![0; first_read.min(crate::server::READ_FILE_CHUNK_SIZE)];
            let count = file.read(&mut bytes).map_err(map_io_error)?;
            bytes.truncate(count);
            Some(Cursor::new(bytes))
        };
        Ok((file, first))
    })
    .await
    .map_err(|error| ServiceError::OperationFailed(error.to_string()))??;
    Ok(Box::new(NativeFileSource {
        file: File::from_std(file),
        first,
    }))
}

struct NativeFileSource {
    file: File,
    first: Option<Cursor<Vec<u8>>>,
}

impl ReadFileSource for NativeFileSource {
    fn read_chunk<'a>(&'a mut self, buffer: &'a mut [u8]) -> BoxFutureResult<'a, usize> {
        Box::pin(async move {
            if let Some(first) = &mut self.first {
                let count = Read::read(first, buffer).map_err(map_io_error)?;
                if first.position() == first.get_ref().len() as u64 {
                    self.first = None;
                }
                return Ok(count);
            }
            self.file.read(buffer).await.map_err(map_io_error)
        })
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn prefetched_prefix_preserves_cursor_and_reopens_each_range() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample");
        let name = path.to_string_lossy().into_owned();
        std::fs::write(&path, b"abcdefgh").unwrap();
        let mut source = open(name.clone(), 1, 3).await.unwrap();
        let mut bytes = [0; 2];
        for expected in [b"bc".as_slice(), b"d", b"ef", b"gh", b""] {
            let n = source.read_chunk(&mut bytes).await.unwrap();
            assert_eq!(&bytes[..n], expected);
        }
        drop(source);
        std::fs::write(&path, b"xyz").unwrap();
        for size in [0, 2, usize::MAX] {
            let mut source = open(name.clone(), 1, size).await.unwrap();
            assert_eq!(source.read_chunk(&mut bytes).await.unwrap(), 2);
            assert_eq!(&bytes, b"yz");
        }
        let mut source = open(name, 100, 5).await.unwrap();
        assert_eq!(source.read_chunk(&mut bytes).await.unwrap(), 0);
        assert!(matches!(
            open(dir.path().to_string_lossy().into_owned(), 0, 1).await,
            Err(ServiceError::NotFile)
        ));
    }
}
