use super::{
    stream_chunk_payload_message, stream_start_payload_message, write_reqres_message,
    HostRpcHandler, READ_FILE_CHUNK_SIZE,
};
use anyhow::Result;
use rieul_daemon_core::{
    generated::rpc::{
        ReadFileError, ReadFilesError, ReadFilesEvent, ReadFilesItemError, ReadFilesReq,
    },
    rpc::{ReadFileChunk, ReadFileReq, RpcHandlerFuture, MAX_U53},
    traits::{FileService, ReadFileSource, ServiceError},
    wire::{ReqResMessage, RpcErrorKind},
};
use std::future::Future;

impl HostRpcHandler {
    pub(super) fn read_files_rpc(
        &mut self,
        request: ReadFilesReq,
    ) -> RpcHandlerFuture<'_, Result<()>> {
        Box::pin(async move {
            let files = self.files.clone();
            let send = self.response_stream();
            let mut send = send.lock().await;
            if request.items.is_empty() {
                let error = ReadFilesError::InvalidBatch {
                    message: "ReadFiles requires at least one file range.".into(),
                };
                write_reqres_message(
                    &mut send,
                    ReqResMessage::ResponseStreamErrorEnd {
                        error: error.encode(),
                        error_kind: RpcErrorKind::Method,
                    },
                )
                .await?;
                return Ok(());
            }

            let mut started = false;
            for (index, request) in request.items.into_iter().enumerate() {
                let index = index as u64;
                let Some(opened) =
                    until_stopped(send.stopped(), FileRange::open(files.as_ref(), request)).await
                else {
                    return Ok(());
                };
                let terminal = match opened {
                    Err(error) => ReadFilesEvent::Failed {
                        index,
                        error: item_error(error),
                    },
                    Ok(mut range) => loop {
                        let Some(next) = until_stopped(send.stopped(), range.next()).await else {
                            return Ok(());
                        };
                        match next {
                            Ok(Some(ReadFileChunk { offset, bytes })) => {
                                let chunk = ReadFilesEvent::Chunk {
                                    index,
                                    offset,
                                    bytes,
                                };
                                send_payload(&mut send, &mut started, chunk.encode()).await?;
                            }
                            Ok(None) => break ReadFilesEvent::Complete { index },
                            Err(error) => {
                                break ReadFilesEvent::Failed {
                                    index,
                                    error: item_error(error),
                                };
                            }
                        }
                    },
                };
                send_payload(&mut send, &mut started, terminal.encode()).await?;
            }
            Ok(())
        })
    }
}

pub(super) async fn stream_read_file(
    send: &mut web_transport_quinn::SendStream,
    files: super::SharedFileService,
    proc_id: u64,
    request: ReadFileReq,
) -> Result<()> {
    let Some(range) = until_stopped(send.stopped(), FileRange::open(files.as_ref(), request)).await
    else {
        return Ok(());
    };
    let mut range = match range {
        Ok(range) => range,
        Err(error) => {
            write_reqres_message(send, super::stream_service_error_message(proc_id, error)).await?;
            return Ok(());
        }
    };
    let mut started = false;
    loop {
        match until_stopped(send.stopped(), range.next()).await {
            Some(Ok(Some(chunk))) => send_payload(send, &mut started, chunk.encode()).await?,
            Some(Err(error)) => {
                let error = match error {
                    RangeReadError::Io(error) => error,
                    RangeReadError::InvalidOffset => {
                        ServiceError::OperationFailed("file offset exceeds u53".into())
                    }
                };
                write_reqres_message(send, super::stream_service_error_message(proc_id, error))
                    .await?;
                return Ok(());
            }
            None | Some(Ok(None)) => return Ok(()),
        }
    }
}

async fn send_payload(
    send: &mut web_transport_quinn::SendStream,
    started: &mut bool,
    payload: Vec<u8>,
) -> Result<()> {
    let message = if *started {
        stream_chunk_payload_message(payload)
    } else {
        *started = true;
        stream_start_payload_message(payload)
    };
    write_reqres_message(send, message).await
}

async fn until_stopped<T>(stopped: impl Future, operation: impl Future<Output = T>) -> Option<T> {
    tokio::select! {
        biased;
        _ = stopped => None,
        result = operation => Some(result),
    }
}

#[derive(Debug)]
enum RangeReadError {
    Io(ServiceError),
    InvalidOffset,
}

struct FileRange {
    source: Box<dyn ReadFileSource>,
    offset: u64,
    remaining: Option<u64>,
}

impl FileRange {
    async fn open(files: &dyn FileService, request: ReadFileReq) -> Result<Self, ServiceError> {
        let offset = request.offset.unwrap_or(0);
        let source = files.open_file_reader(request.path, offset).await?;
        Ok(Self {
            source,
            offset,
            remaining: request.length,
        })
    }

    async fn next(&mut self) -> Result<Option<ReadFileChunk>, RangeReadError> {
        let remaining = self.remaining.unwrap_or(u64::MAX);
        if remaining == 0 {
            return Ok(None);
        }
        // Read at most one byte after the wire offset range to tell EOF
        // from an unreadable remainder, without reporting an invalid offset.
        let addressable = (MAX_U53 + 1).saturating_sub(self.offset);
        let count = remaining
            .min(addressable.max(1))
            .min(READ_FILE_CHUNK_SIZE as u64);
        let mut bytes = vec![0; count as usize];
        let count = self
            .source
            .read_chunk(&mut bytes)
            .await
            .map_err(RangeReadError::Io)?;
        if count == 0 {
            return Ok(None);
        }
        if addressable == 0 {
            return Err(RangeReadError::InvalidOffset);
        }
        bytes.truncate(count);
        let chunk = ReadFileChunk {
            offset: self.offset,
            bytes,
        };
        self.offset += count as u64;
        if let Some(remaining) = &mut self.remaining {
            *remaining -= count as u64;
        }
        Ok(Some(chunk))
    }
}

fn item_error(error: impl Into<RangeReadError>) -> ReadFilesItemError {
    let RangeReadError::Io(err) = error.into() else {
        return ReadFilesItemError::InvalidRange {};
    };
    let message = err.to_string();
    let error = match err {
        ServiceError::NotFound => ReadFileError::NotFound { message },
        ServiceError::NotFile | ServiceError::NotDirectory => ReadFileError::NotFile { message },
        ServiceError::PermissionDenied => ReadFileError::PermissionDenied { message },
        ServiceError::InvalidPath => ReadFileError::InvalidPath { message },
        _ => ReadFileError::Failed { message },
    };
    ReadFilesItemError::ReadError { error }
}

impl From<ServiceError> for RangeReadError {
    fn from(error: ServiceError) -> Self {
        Self::Io(error)
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        desktop_rpc::tests::Fixture, tests::native_read_fixture_files, ReqResMessageReader,
        RpcErrorCode, RpcErrorPayload,
    };
    use super::*;
    use rieul_daemon_core::{rpc::ProcId, traits::BoxFutureResult};
    use std::{
        future::{pending, ready},
        time::Duration,
    };

    async fn request(
        fixture: &Fixture,
        proc_id: ProcId,
        payload: Vec<u8>,
    ) -> Result<ReqResMessageReader> {
        let (mut send, recv) = fixture.session.open_bi().await?;
        write_reqres_message(
            &mut send,
            ReqResMessage::RequestUnary {
                proc_id: proc_id.as_u64(),
                payload: Some(payload),
            },
        )
        .await?;
        send.finish()?;
        Ok(ReqResMessageReader::new(recv))
    }

    async fn next(reader: &mut ReqResMessageReader) -> Result<Option<ReqResMessage>> {
        Ok(tokio::time::timeout(Duration::from_secs(10), reader.next()).await??)
    }

    fn file(path: &str, offset: Option<u64>, length: Option<u64>) -> ReadFileReq {
        ReadFileReq {
            path: path.into(),
            offset,
            length,
        }
    }

    #[tokio::test]
    async fn batch_dispatch_requires_pairing_and_rejects_an_empty_request() -> Result<()> {
        let fixture = Fixture::new().await;
        let mut denied = request(
            &fixture,
            ProcId::ReadFiles,
            ReadFilesReq {
                items: vec![file("missing", None, None)],
            }
            .encode(),
        )
        .await?;
        assert!(matches!(
            next(&mut denied).await?,
            Some(ReqResMessage::ResponseStreamErrorEnd {
                error_kind: RpcErrorKind::System,
                error,
            }) if RpcErrorPayload::decode(&error).unwrap().code == RpcErrorCode::Unauthorized
        ));

        fixture.authenticate().await;
        let mut invalid = request(
            &fixture,
            ProcId::ReadFiles,
            ReadFilesReq { items: vec![] }.encode(),
        )
        .await?;
        assert!(matches!(
            next(&mut invalid).await?,
            Some(ReqResMessage::ResponseStreamErrorEnd {
                error_kind: RpcErrorKind::Method,
                error,
            }) if matches!(ReadFilesError::decode(&error).unwrap(), ReadFilesError::InvalidBatch { .. })
        ));
        Ok(())
    }

    #[tokio::test]
    async fn batch_streams_native_unknown_length_large_file_and_more_than_64_items() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let fixture = Fixture::with_files(native_read_fixture_files(dir.path().to_owned())).await;
        fixture.authenticate().await;

        const SIZE: usize = 17 * 1024 * 1024 + 11;
        let contents: Vec<u8> = (0..SIZE).map(|i| (i % 251) as u8).collect();
        tokio::fs::write(dir.path().join("large"), &contents).await?;
        tokio::fs::write(dir.path().join("empty"), []).await?;
        let mut items = vec![
            file("missing", None, None),
            file("large", Some(7), None),
            file("large", Some(13), Some(9)),
            file("empty", None, None),
        ];
        items.extend((0..65).map(|_| file("large", Some(7), Some(0))));
        let count = items.len();
        let mut reader =
            request(&fixture, ProcId::ReadFiles, ReadFilesReq { items }.encode()).await?;
        let mut terminals = 0;
        let mut large_offset = 7;
        let mut range_offset = 13;
        let mut packets = 0;
        while let Some(message) = next(&mut reader).await? {
            let data = match message {
                ReqResMessage::ResponseStreamStart {
                    payload: Some(bytes),
                } if packets == 0 => bytes,
                ReqResMessage::ResponseStreamChunk { payload } if packets != 0 => payload,
                other => panic!("unexpected wire event: {other:?}"),
            };
            packets += 1;
            match ReadFilesEvent::decode(&data)? {
                ReadFilesEvent::Chunk {
                    index,
                    offset,
                    bytes,
                } => {
                    let expected = match index {
                        1 => &mut large_offset,
                        2 => &mut range_offset,
                        _ => panic!("unexpected data at index {index}"),
                    };
                    assert_eq!(index as usize, terminals);
                    assert_eq!(offset as usize, *expected);
                    assert!(!bytes.is_empty() && bytes.len() <= READ_FILE_CHUNK_SIZE);
                    assert_eq!(&bytes[..], &contents[*expected..*expected + bytes.len()]);
                    *expected += bytes.len();
                }
                ReadFilesEvent::Complete { index } => {
                    assert_eq!(index as usize, terminals);
                    assert_ne!(index, 0);
                    if index == 1 {
                        assert_eq!(large_offset, SIZE);
                    }
                    if index == 2 {
                        assert_eq!(range_offset, 22);
                    }
                    terminals += 1;
                }
                ReadFilesEvent::Failed {
                    index: 0,
                    error:
                        ReadFilesItemError::ReadError {
                            error: ReadFileError::NotFound { .. },
                        },
                } if terminals == 0 => terminals += 1,
                other => panic!("unexpected item event: {other:?}"),
            }
        }
        assert_eq!(terminals, count);
        Ok(())
    }

    #[tokio::test]
    async fn ordinary_read_file_preserves_range_and_wire_shape() -> Result<()> {
        let dir = tempfile::tempdir()?;
        tokio::fs::write(dir.path().join("file"), b"012345").await?;
        let fixture = Fixture::with_files(native_read_fixture_files(dir.path().to_owned())).await;
        fixture.authenticate().await;
        let mut reader = request(
            &fixture,
            ProcId::ReadFile,
            file("file", Some(2), Some(3)).encode(),
        )
        .await?;
        let Some(ReqResMessage::ResponseStreamStart {
            payload: Some(bytes),
        }) = next(&mut reader).await?
        else {
            panic!("expected a ReadFile chunk")
        };
        let chunk = ReadFileChunk::decode(&bytes)?;
        assert_eq!(chunk.offset, 2);
        assert_eq!(chunk.bytes, b"234");
        assert!(next(&mut reader).await?.is_none());
        Ok(())
    }

    struct MemorySource {
        bytes: std::io::Cursor<Vec<u8>>,
        fail_next: bool,
    }

    impl ReadFileSource for MemorySource {
        fn read_chunk<'a>(&'a mut self, buffer: &'a mut [u8]) -> BoxFutureResult<'a, usize> {
            Box::pin(async move {
                if self.fail_next {
                    return Err(ServiceError::PermissionDenied);
                }
                self.fail_next = true;
                Ok(std::io::Read::read(&mut self.bytes, buffer).unwrap())
            })
        }
    }

    #[tokio::test]
    async fn errors_after_a_chunk_stay_visible_and_offsets_remain_representable() {
        let mut source = FileRange {
            source: Box::new(MemorySource {
                bytes: std::io::Cursor::new(vec![88]),
                fail_next: false,
            }),
            offset: 2,
            remaining: None,
        };
        assert_eq!(source.next().await.unwrap().unwrap().bytes, [88]);
        assert!(matches!(
            item_error(source.next().await.unwrap_err()),
            ReadFilesItemError::ReadError {
                error: ReadFileError::PermissionDenied { .. }
            }
        ));
        let mut source = FileRange {
            source: Box::new(MemorySource {
                bytes: std::io::Cursor::new(vec![7]),
                fail_next: false,
            }),
            offset: MAX_U53 + 1,
            remaining: None,
        };
        assert!(matches!(
            item_error(source.next().await.unwrap_err()),
            ReadFilesItemError::InvalidRange {}
        ));
    }

    #[tokio::test]
    async fn cancellation_wins_before_another_read_begins() {
        assert!(until_stopped(ready(()), async {
            panic!("cancelled read should not start");
        })
        .await
        .is_none());
        assert_eq!(until_stopped(pending::<()>(), ready(123)).await, Some(123));
    }
}
