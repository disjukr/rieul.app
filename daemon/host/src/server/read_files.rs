use super::{
    stream_chunk_payload_message, stream_start_payload_message, write_reqres_message,
    HostRpcHandler, READ_FILE_CHUNK_SIZE,
};
use anyhow::Result;
use rieul_daemon_core::{
    generated::rpc::{
        ReadFileError, ReadFilesError, ReadFilesEvent, ReadFilesItemError, ReadFilesReq,
    },
    rpc::{ReadFileReq, RpcHandlerFuture, MAX_U53},
    traits::ServiceError,
    wire::{ReqResMessage, RpcErrorKind},
};
use std::future::Future;

const MAX_ITEMS: usize = 64;
const MAX_BYTES: usize = 16 * 1024 * 1024;

impl HostRpcHandler {
    pub(super) fn read_files_rpc(
        &mut self,
        request: ReadFilesReq,
    ) -> RpcHandlerFuture<'_, Result<()>> {
        Box::pin(async move {
            let files = self.files.clone();
            let send = self.response_stream();
            let mut send = send.lock().await;
            if !valid_batch(&request) {
                let error = ReadFilesError::InvalidBatch {
                    message: "ReadFiles requires between 1 and 64 file ranges.".into(),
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

            let mut remaining = MAX_BYTES;
            let mut started = false;
            for (index, request) in request.items.into_iter().enumerate() {
                let offset = request.offset.unwrap_or(0);
                let Some(result) = until_stopped(
                    send.stopped(),
                    read_item(request, remaining, |request| async {
                        files.read_file(request).await
                    }),
                )
                .await
                else {
                    return Ok(());
                };
                if let Ok(bytes) = &result {
                    remaining -= bytes.len();
                }
                for event in item_events(index as u64, offset, &result) {
                    let message = if started {
                        stream_chunk_payload_message(event.encode())
                    } else {
                        started = true;
                        stream_start_payload_message(event.encode())
                    };
                    write_reqres_message(&mut send, message).await?;
                }
            }
            Ok(())
        })
    }
}

fn valid_batch(request: &ReadFilesReq) -> bool {
    (1..=MAX_ITEMS).contains(&request.items.len())
}

async fn until_stopped<T>(stopped: impl Future, operation: impl Future<Output = T>) -> Option<T> {
    tokio::select! {
        biased;
        _ = stopped => None,
        result = operation => Some(result),
    }
}

async fn read_item(
    mut request: ReadFileReq,
    remaining: usize,
    read: impl AsyncFnOnce(ReadFileReq) -> Result<Vec<u8>, ServiceError>,
) -> Result<Vec<u8>, ReadFilesItemError> {
    let offset = request.offset.unwrap_or(0);
    // Read one sentinel byte at most past the budget to distinguish a complete
    // file at EOF from an oversized file, without leaking a partial item.
    let cap = remaining as u64 + 1;
    request.length = Some(request.length.unwrap_or(cap).min(cap));
    let bytes = read(request).await.map_err(item_error)?;
    if bytes.len() > remaining {
        return Err(ReadFilesItemError::BudgetExceeded {});
    }
    // Every byte offset must still fit the protocol's safe integer range.
    if !bytes.is_empty() && (bytes.len() - 1) as u64 > MAX_U53.saturating_sub(offset) {
        return Err(ReadFilesItemError::InvalidRange {});
    }
    Ok(bytes)
}

fn item_error(err: ServiceError) -> ReadFilesItemError {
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

fn item_events(
    index: u64,
    offset: u64,
    result: &Result<Vec<u8>, ReadFilesItemError>,
) -> impl Iterator<Item = ReadFilesEvent> + '_ {
    let data = result.as_deref().unwrap_or(&[]);
    let chunks = data
        .chunks(READ_FILE_CHUNK_SIZE)
        .enumerate()
        .map(move |(chunk, bytes)| ReadFilesEvent::Chunk {
            index,
            offset: offset + (chunk * READ_FILE_CHUNK_SIZE) as u64,
            bytes: bytes.to_vec(),
        });
    chunks.chain(std::iter::once_with(move || match result {
        Ok(_) => ReadFilesEvent::Complete { index },
        Err(error) => ReadFilesEvent::Failed {
            index,
            error: error.clone(),
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rieul_daemon_core::rpc::ProcId;
    use std::future::{pending, ready};

    fn range(offset: Option<u64>, length: Option<u64>) -> ReadFileReq {
        ReadFileReq {
            path: "fixture".into(),
            offset,
            length,
        }
    }

    #[test]
    fn requires_pairing_and_limits_item_count() {
        assert!(super::super::requires_authentication(
            ProcId::ReadFiles.as_u64()
        ));
        assert!(!valid_batch(&ReadFilesReq { items: vec![] }));
        assert!(valid_batch(&ReadFilesReq {
            items: vec![range(None, None); MAX_ITEMS],
        }));
        assert!(!valid_batch(&ReadFilesReq {
            items: vec![range(None, None); MAX_ITEMS + 1],
        }));
    }

    #[tokio::test]
    async fn batch_dispatch_authorizes_and_frames_each_item_on_webtransport() -> Result<()> {
        use super::super::{
            desktop_rpc::tests::Fixture, ReqResMessageReader, RpcErrorCode, RpcErrorPayload,
        };
        use std::time::Duration;

        async fn request(fixture: &Fixture, items: Vec<ReadFileReq>) -> Result<Vec<ReqResMessage>> {
            let (mut send, recv) = fixture.session.open_bi().await?;
            write_reqres_message(
                &mut send,
                ReqResMessage::RequestUnary {
                    proc_id: ProcId::ReadFiles.as_u64(),
                    payload: Some(ReadFilesReq { items }.encode()),
                },
            )
            .await?;
            send.finish()?;
            let mut recv = ReqResMessageReader::new(recv);
            let mut messages = Vec::new();
            while let Some(message) =
                tokio::time::timeout(Duration::from_secs(5), recv.next()).await??
            {
                messages.push(message);
            }
            Ok(messages)
        }

        let fixture = Fixture::new().await;
        let denied = request(&fixture, vec![range(None, None)]).await?;
        assert!(matches!(
            denied.as_slice(),
            [ReqResMessage::ResponseStreamErrorEnd {
                error_kind: RpcErrorKind::System,
                error,
            }] if RpcErrorPayload::decode(error).unwrap().code == RpcErrorCode::Unauthorized
        ));

        fixture.authenticate().await;
        let invalid = request(&fixture, vec![]).await?;
        assert!(matches!(
            invalid.as_slice(),
            [ReqResMessage::ResponseStreamErrorEnd {
                error_kind: RpcErrorKind::Method,
                error,
            }] if matches!(ReadFilesError::decode(error).unwrap(), ReadFilesError::InvalidBatch { .. })
        ));

        // The shared WebTransport fixture uses a file service that returns
        // Unsupported. Each item must still receive its own terminal event.
        let items = request(&fixture, vec![range(None, None), range(None, None)]).await?;
        assert!(matches!(
            items.as_slice(),
            [
                ReqResMessage::ResponseStreamStart { payload: Some(first) },
                ReqResMessage::ResponseStreamChunk { payload: second },
            ] if matches!(ReadFilesEvent::decode(first).unwrap(), ReadFilesEvent::Failed { index: 0, .. })
                && matches!(ReadFilesEvent::decode(second).unwrap(), ReadFilesEvent::Failed { index: 1, .. })
        ));
        Ok(())
    }

    #[tokio::test]
    async fn chunks_preserve_indices_and_absolute_offsets() {
        let result = read_item(
            range(Some(7), Some(1 + READ_FILE_CHUNK_SIZE as u64)),
            MAX_BYTES,
            async |request| {
                assert_eq!(request.offset, Some(7));
                assert_eq!(request.length, Some(1 + READ_FILE_CHUNK_SIZE as u64));
                Ok(vec![1; READ_FILE_CHUNK_SIZE + 1])
            },
        )
        .await;
        let events: Vec<_> = item_events(1, 7, &result).collect();
        assert!(matches!(
            &events[..],
            [
                ReadFilesEvent::Chunk { index: 1, offset: 7, bytes },
                ReadFilesEvent::Chunk { index: 1, offset, bytes: end },
                ReadFilesEvent::Complete { index: 1 },
            ] if bytes.len() == READ_FILE_CHUNK_SIZE &&
                *offset == 7 + READ_FILE_CHUNK_SIZE as u64 && end == &[1]
        ));
    }

    #[tokio::test]
    async fn budget_failure_does_not_emit_partial_bytes_or_consume_budget() {
        let failure = read_item(range(None, None), 4, async |request| {
            assert_eq!(request.length, Some(5));
            Ok(vec![1; 5])
        })
        .await;
        assert!(matches!(
            item_events(0, 0, &failure).collect::<Vec<_>>().as_slice(),
            [ReadFilesEvent::Failed {
                index: 0,
                error: ReadFilesItemError::BudgetExceeded { .. }
            }]
        ));
        let fits = read_item(range(None, None), 4, async |request| {
            assert_eq!(request.length, Some(5));
            Ok(vec![1; 4])
        })
        .await;
        assert_eq!(fits.unwrap().len(), 4);
    }

    #[tokio::test]
    async fn empty_items_complete_and_io_errors_are_per_item() {
        let empty = read_item(range(None, Some(0)), 0, async |request| {
            assert_eq!(request.length, Some(0));
            Ok(vec![])
        })
        .await;
        let missing = read_item(range(None, None), 8, async |_| Err(ServiceError::NotFound)).await;
        assert!(matches!(
            item_events(0, 0, &missing)
                .chain(item_events(1, 0, &empty))
                .collect::<Vec<_>>()
                .as_slice(),
            [
                ReadFilesEvent::Failed {
                    index: 0,
                    error: ReadFilesItemError::ReadError {
                        error: ReadFileError::NotFound { .. }
                    }
                },
                ReadFilesEvent::Complete { index: 1 }
            ]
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

    #[tokio::test]
    async fn byte_offsets_must_fit_a_safe_integer() {
        let result = read_item(range(Some(MAX_U53), None), 8, async |_| Ok(vec![1, 2])).await;
        assert!(matches!(
            result,
            Err(ReadFilesItemError::InvalidRange { .. })
        ));
    }
}
