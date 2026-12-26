use super::*;
use rieul_daemon_core::generated::rpc::{DaemonImageError, GetDaemonImageReq, SetDaemonImageReq};

// Leave room for the revision and CBOR envelopes. Reject large or deeply
// nested requests before the generated decoder allocates another byte string.
pub(super) fn reject_payload(proc_id: u64, payload: &[u8]) -> Option<ReqResMessage> {
    let limit = match ProcId::from_u64(proc_id)? {
        ProcId::GetDaemonImage => 512,
        ProcId::SetDaemonImage => 1024 * 1024 + 512,
        _ => return None,
    };
    let error = if payload.len() > limit {
        DaemonImageError::TooLarge {
            message: "Image request is too large.".into(),
        }
    } else if !cluster_rpc::bounded_cbor(payload) {
        DaemonImageError::Invalid {
            message: "Invalid image request.".into(),
        }
    } else {
        return None;
    };
    Some(image_outcome(Err(error)).into_message())
}

fn image_outcome(result: Result<RpcResponse, DaemonImageError>) -> UnaryRpcOutcome {
    match result {
        Ok(response) => response.into(),
        Err(error) => UnaryRpcOutcome::Message(ReqResMessage::ResponseUnaryError {
            error_kind: RpcErrorKind::Method,
            error: error.encode(),
        }),
    }
}

impl HostRpcHandler {
    pub(super) fn get_daemon_image_rpc<'a>(
        &'a mut self,
        request: GetDaemonImageReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        let images = self.images.clone();
        Box::pin(async move {
            let result = tokio::task::spawn_blocking(move || images.get(request)).await?;
            Ok(image_outcome(result.map(RpcResponse::GetDaemonImage)))
        })
    }

    pub(super) fn set_daemon_image_rpc<'a>(
        &'a mut self,
        request: SetDaemonImageReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        let images = self.images.clone();
        Box::pin(async move {
            // Bound simultaneous raster decodes across all clients. The worker
            // keeps its permit even if the originating connection goes away.
            static ENCODERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
            let permit = ENCODERS.acquire().await?;
            let result = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                images.set(request)
            })
            .await?;
            Ok(image_outcome(result.map(|()| RpcResponse::SetDaemonImage)))
        })
    }

    pub(super) fn subscribe_daemon_image_info_rpc<'a>(
        &'a mut self,
        _: (),
    ) -> RpcHandlerFuture<'a, Result<()>> {
        Box::pin(async move {
            let mut changes = self.images.subscribe();
            let send = self.response_stream();
            let mut send = send.lock().await;
            let mut first = true;
            // The connection loop cancels its streams on expiry or revocation.
            while is_authenticated(&self.session_state).await {
                let snapshot = changes.borrow_and_update().clone().encode();
                let message = if first {
                    stream_start_payload_message(snapshot)
                } else {
                    stream_chunk_payload_message(snapshot)
                };
                first = false;
                tokio::time::timeout(
                    Duration::from_secs(10),
                    write_reqres_message(&mut send, message),
                )
                .await??;
                tokio::select! {
                    result = changes.changed() => result?,
                    _ = send.stopped() => break,
                }
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::desktop_rpc::tests::Fixture;
    use rieul_daemon_core::generated::rpc::{
        DaemonImage, DaemonImageChange, DaemonImageInfo, DaemonImageKind,
    };

    async fn subscribe(f: &Fixture) -> ReqResMessageReader {
        let (mut send, recv) = f.session.open_bi().await.unwrap();
        send.write_all(
            &ReqResMessage::RequestUnary {
                proc_id: ProcId::SubscribeDaemonImageInfo.as_u64(),
                payload: None,
            }
            .encode(),
        )
        .await
        .unwrap();
        send.finish().unwrap();
        ReqResMessageReader::new(recv)
    }

    async fn snapshot(stream: &mut ReqResMessageReader) -> DaemonImageInfo {
        match stream.next().await.unwrap().unwrap() {
            ReqResMessage::ResponseStreamStart {
                payload: Some(bytes),
            }
            | ReqResMessage::ResponseStreamChunk { payload: bytes } => {
                DaemonImageInfo::decode(&bytes).unwrap()
            }
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn authenticated_snapshots_compare_and_set_and_reconnect() {
        tokio::time::timeout(Duration::from_secs(10), check_image_session())
            .await
            .unwrap();
    }

    async fn check_image_session() {
        let f = Fixture::new().await;
        let mut public = subscribe(&f).await;
        assert!(matches!(
            public.next().await.unwrap().unwrap(),
            ReqResMessage::ResponseStreamErrorEnd {
                error_kind: RpcErrorKind::System,
                ..
            }
        ));
        for proc in [ProcId::GetDaemonImage, ProcId::SetDaemonImage] {
            assert!(matches!(
                f.unary(proc, None).await,
                ReqResMessage::ResponseUnaryError {
                    error_kind: RpcErrorKind::System,
                    ..
                }
            ));
        }
        f.authenticate().await;
        for (proc, malformed) in [
            (ProcId::GetDaemonImage, vec![0; 513]),
            (ProcId::SetDaemonImage, vec![0x81; 20]),
        ] {
            let ReqResMessage::ResponseUnaryError {
                error_kind: RpcErrorKind::Method,
                error,
            } = f.unary(proc, Some(malformed)).await
            else {
                panic!("expected a validation error")
            };
            let typed = DaemonImageError::decode(&error).unwrap();
            match proc {
                ProcId::GetDaemonImage => {
                    assert!(matches!(typed, DaemonImageError::TooLarge { .. }))
                }
                _ => assert!(matches!(typed, DaemonImageError::Invalid { .. })),
            }
        }
        let mut stream = subscribe(&f).await;
        let before = snapshot(&mut stream).await;
        assert!(before.icon_is_built_in && before.photo_revision.is_none());
        let get_icon = GetDaemonImageReq {
            kind: DaemonImageKind::Icon,
            revision: before.icon_revision.clone(),
        };
        let ReqResMessage::ResponseUnaryOk {
            payload: Some(payload),
        } = f
            .unary(ProcId::GetDaemonImage, Some(get_icon.encode()))
            .await
        else {
            panic!("expected icon")
        };
        assert!(matches!(
            DaemonImage::decode(&payload).unwrap(),
            DaemonImage::Svg { .. }
        ));
        let request = SetDaemonImageReq {
                kind: DaemonImageKind::Icon,
                expected_revision: Some(before.icon_revision.clone()),
                change: DaemonImageChange::Replace {
                    image: DaemonImage::Svg {data: br#"<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="lime"/></svg>"#.to_vec()},
                },
            };
        assert!(matches!(
            f.unary(ProcId::SetDaemonImage, Some(request.encode()))
                .await,
            ReqResMessage::ResponseUnaryOk { .. }
        ));
        let after = snapshot(&mut stream).await;
        assert!(!after.icon_is_built_in);
        assert_ne!(before.icon_revision, after.icon_revision);
        for (proc, payload) in [
            (ProcId::GetDaemonImage, get_icon.encode()),
            (ProcId::SetDaemonImage, request.encode()),
        ] {
            let ReqResMessage::ResponseUnaryError {
                error_kind: RpcErrorKind::Method,
                error,
            } = f.unary(proc, Some(payload)).await
            else {
                panic!("expected method conflict")
            };
            assert!(matches!(
                DaemonImageError::decode(&error).unwrap(),
                DaemonImageError::Conflict { .. }
            ));
        }
        stream.recv.stop(0).unwrap();
        let mut resumed = subscribe(&f).await;
        assert_eq!(snapshot(&mut resumed).await, after);
        let _guard = f
            .gate
            .begin_drain()
            .expect("idle image streams must not block updates");
        resumed.recv.stop(0).unwrap();
    }
}
