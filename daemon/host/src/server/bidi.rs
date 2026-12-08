//! The response pump is independent of the request reader. Never use request
//! EOF as a cancellation signal: QUIC permits either direction to finish first.
use super::{write_reqres_message, ReqResMessage};
use anyhow::{bail, Result};
use std::future::Future;
use tokio::sync::mpsc;
use web_transport_quinn::{SendStream, Session};

pub(super) type Responses = mpsc::Sender<ReqResMessage>;

// Dropping a Quinn send stream normally emits FIN, which could make a failed
// handler look like a successful response. Cancellation/errors must reset it.
struct ResetOnDrop(Option<SendStream>);

impl Drop for ResetOnDrop {
    fn drop(&mut self) {
        if let Some(send) = self.0.as_mut() {
            let _ = send.reset(1);
        }
    }
}

pub(super) async fn run<F, Fut>(send: SendStream, session: Session, handler: F) -> Result<()>
where
    F: FnOnce(Responses) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    // Keep the stream in this scope, not inside the pump: cancelling the
    // handler or losing the session must reset even an already-finished pump.
    let mut send = ResetOnDrop(Some(send));
    let (responses, mut pending) = mpsc::channel(1);
    let operation = handler(responses);
    let pump = async {
        let send = send.0.as_mut().unwrap();
        loop {
            let message = tokio::select! {
                biased;
                _ = send.stopped() => bail!("bidi response direction stopped"),
                message = pending.recv() => message,
            };
            let Some(message) = message else {
                break;
            };
            // Writes themselves observe STOP_SENDING, including backpressure.
            write_reqres_message(send, message).await?;
        }
        send.finish()?;
        Ok(())
    };
    tokio::select! {
        biased;
        _ = session.closed() => bail!("bidi session closed"),
        result = async { tokio::try_join!(operation, pump).map(|_| ()) } => result?,
    }
    // A response FIN doesn't cancel the request handler; both have completed.
    send.0.take();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::{
        stream_chunk_payload_message, stream_start_payload_message, ReqResMessageReader,
    };
    use std::time::Duration;
    use web_transport_quinn::{Client, RecvStream, Server};

    async fn pair() -> Result<(Server, Client, Session, Session)> {
        let key = rcgen::KeyPair::generate()?;
        let mut params = rcgen::CertificateParams::new(vec!["127.0.0.1".into()])?;
        params.not_before = time::OffsetDateTime::now_utc() - time::Duration::minutes(1);
        params.not_after = time::OffsetDateTime::now_utc() + time::Duration::hours(1);
        let certificate = params.self_signed(&key)?;
        let der = certificate.der().clone();
        let key = rustls::pki_types::PrivatePkcs8KeyDer::from(key.serialize_der());
        let mut server = web_transport_quinn::ServerBuilder::new()
            .with_addr("127.0.0.1:0".parse()?)
            .with_certificate(vec![der.clone()], key.into())?;
        let client =
            web_transport_quinn::ClientBuilder::new().with_server_certificates(vec![der])?;
        let url: url::Url = format!("https://{}/rpc", server.local_addr()?).parse()?;
        let (local, remote) = tokio::try_join!(
            async { Ok::<_, anyhow::Error>(client.connect(url).await?) },
            async {
                let request = server.accept().await.unwrap();
                Ok::<_, anyhow::Error>(
                    request
                        .respond(web_transport_quinn::proto::ConnectResponse::new(
                            http::StatusCode::OK,
                        ))
                        .await?,
                )
            }
        )?;
        Ok((server, client, local, remote))
    }

    async fn next(reader: &mut ReqResMessageReader) -> ReqResMessage {
        tokio::time::timeout(Duration::from_secs(3), reader.next())
            .await
            .expect("message timed out")
            .unwrap()
            .unwrap()
    }

    async fn open(
        client: &Session,
        server: &Session,
    ) -> (SendStream, RecvStream, SendStream, RecvStream) {
        let (mut send, recv) = client.open_bi().await.unwrap();
        // QUIC doesn't expose the stream at the peer until some bytes are sent.
        write_reqres_message(
            &mut send,
            ReqResMessage::RequestStreamStart {
                proc_id: 999,
                payload: Some(vec![1]),
            },
        )
        .await
        .unwrap();
        let (server_send, server_recv) = server.accept_bi().await.unwrap();
        (send, recv, server_send, server_recv)
    }

    #[tokio::test]
    async fn responds_before_request_fin_and_again_after_fin() -> Result<()> {
        let (_server, _client, client, server) = pair().await?;
        let (mut send, recv, server_send, server_recv) = open(&client, &server).await;
        let task = tokio::spawn(run(server_send, server, |responses| async move {
            let mut reader = ReqResMessageReader::new(server_recv);
            assert!(matches!(
                reader.next().await?,
                Some(ReqResMessage::RequestStreamStart { .. })
            ));
            responses
                .send(stream_start_payload_message(vec![10]))
                .await?;
            assert!(matches!(
                reader.next().await?,
                Some(ReqResMessage::RequestStreamChunk { .. })
            ));
            assert!(reader.next().await?.is_none());
            responses
                .send(stream_chunk_payload_message(vec![20]))
                .await?;
            Ok(())
        }));
        let mut reader = ReqResMessageReader::new(recv);
        assert_eq!(
            next(&mut reader).await,
            stream_start_payload_message(vec![10])
        );
        // Seeing the first response above must not require client request FIN.
        write_reqres_message(
            &mut send,
            ReqResMessage::RequestStreamChunk { payload: vec![2] },
        )
        .await?;
        send.finish()?;
        assert_eq!(
            next(&mut reader).await,
            stream_chunk_payload_message(vec![20])
        );
        assert!(tokio::time::timeout(Duration::from_secs(3), reader.next())
            .await??
            .is_none());
        task.await??;
        Ok(())
    }

    #[tokio::test]
    async fn response_fin_does_not_cancel_open_request_direction() -> Result<()> {
        let (_server, _client, client, server) = pair().await?;
        let (mut send, recv, server_send, server_recv) = open(&client, &server).await;
        let task = tokio::spawn(run(server_send, server, |responses| async move {
            let mut reader = ReqResMessageReader::new(server_recv);
            reader.next().await?;
            responses
                .send(stream_start_payload_message(vec![10]))
                .await?;
            drop(responses); // Independent server FIN before the client FIN.
            assert!(matches!(
                reader.next().await?,
                Some(ReqResMessage::RequestStreamChunk { .. })
            ));
            assert!(reader.next().await?.is_none());
            Ok(())
        }));
        let mut reader = ReqResMessageReader::new(recv);
        assert_eq!(
            next(&mut reader).await,
            stream_start_payload_message(vec![10])
        );
        assert!(tokio::time::timeout(Duration::from_secs(3), reader.next())
            .await??
            .is_none());
        assert!(!task.is_finished());
        write_reqres_message(
            &mut send,
            ReqResMessage::RequestStreamChunk { payload: vec![2] },
        )
        .await?;
        send.finish()?;
        tokio::time::timeout(Duration::from_secs(3), task).await???;
        Ok(())
    }

    #[tokio::test]
    async fn response_cancel_drops_handler_waiting_for_request() -> Result<()> {
        let (_server, _client, client, server) = pair().await?;
        let (_send, mut recv, server_send, server_recv) = open(&client, &server).await;
        let (dropped, observed) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(run(server_send, server, |responses| async move {
            let _dropped = dropped;
            let _responses = responses;
            let mut reader = ReqResMessageReader::new(server_recv);
            reader.next().await?;
            reader.next().await?;
            Ok(())
        }));
        recv.stop(42)?;
        assert!(tokio::time::timeout(Duration::from_secs(3), observed)
            .await?
            .is_err());
        assert!(task.await?.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn directory_subscription_stop_releases_idle_watcher_without_closing_session(
    ) -> Result<()> {
        use crate::server::{stream_directory_subscription, DirectoryTableEvent, ProcId};
        let (_listener, _connector, client, server) = pair().await?;
        let dir = tempfile::tempdir()?;
        let root = dir.path().to_owned();
        let path = root.to_str().expect("UTF-8 fixture directory").to_owned();
        let files = crate::server::tests::native_read_fixture_files(root);
        // Reuse the loopback transport fixture, but run the actual
        // server-stream directory handler rather than the bidi pump.
        let (mut send, recv, mut server_send, server_recv) = open(&client, &server).await;
        send.finish()?;
        let task = tokio::spawn(async move {
            let _request = server_recv;
            stream_directory_subscription(
                &mut server_send,
                files,
                ProcId::SubscribeDirectory.as_u64(),
                path,
            )
            .await
        });
        let mut reader = ReqResMessageReader::new(recv);
        let initial = next(&mut reader).await;
        assert!(matches!(initial, ReqResMessage::ResponseStreamStart { .. }));
        assert_eq!(
            DirectoryTableEvent::decode(initial.payload().unwrap()).unwrap(),
            DirectoryTableEvent::Snapshot { rows: Vec::new() }
        );
        assert!(!task.is_finished(), "the watcher is still listening");
        reader.recv.stop(42)?;
        // There is no mutation during this wait. Returning from the real
        // handler drops its local OS watcher without any further notification.
        tokio::time::timeout(Duration::from_secs(3), task).await???;
        // STOP_SENDING must not require closing the WebTransport session.
        let _another = tokio::time::timeout(Duration::from_secs(3), open(&client, &server)).await?;
        Ok(())
    }

    #[tokio::test]
    async fn session_disconnect_drops_handler_waiting_for_request() -> Result<()> {
        let (_server, _client, client, server) = pair().await?;
        let (_send, _recv, server_send, server_recv) = open(&client, &server).await;
        let (dropped, observed) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(run(server_send, server, |responses| async move {
            let _dropped = dropped;
            let _responses = responses;
            let mut reader = ReqResMessageReader::new(server_recv);
            reader.next().await?;
            std::future::pending::<()>().await;
            Ok(())
        }));
        // Wait until the handler owns its lifetime guard, then close the session.
        tokio::task::yield_now().await;
        client.close(0, b"test disconnect");
        assert!(tokio::time::timeout(Duration::from_secs(3), observed)
            .await?
            .is_err());
        assert!(task.await?.is_err());
        Ok(())
    }
}
