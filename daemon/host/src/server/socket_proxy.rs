use super::*;
use rieul_daemon_core::generated::rpc::{SocketProxyRequest, SocketProxyResponse};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::Semaphore;

const MAX_DATA: usize = 64 * 1024;
pub(super) const MAX_START: usize = 4096;
pub(super) const MAX_REQUEST: usize = MAX_DATA + 128;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
static SOCKETS: Semaphore = Semaphore::const_new(64);

trait Socket: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Socket for T {}

async fn connect(target: SocketProxyRequest) -> std::result::Result<Box<dyn Socket>, &'static str> {
    match target {
        SocketProxyRequest::Tcp { host, port }
            if !host.is_empty() && host.len() <= 253 && (1..=65535).contains(&port) =>
        {
            tokio::net::TcpStream::connect((host.as_str(), port as u16))
                .await
                .map(|socket| Box::new(socket) as Box<dyn Socket>)
                .map_err(|_| "connect_failed")
        }
        SocketProxyRequest::Unix { path }
            if Path::new(&path).is_absolute() && !path.as_bytes().contains(&0) =>
        {
            #[cfg(unix)]
            {
                tokio::net::UnixStream::connect(path)
                    .await
                    .map(|socket| Box::new(socket) as Box<dyn Socket>)
                    .map_err(|_| "connect_failed")
            }
            #[cfg(not(unix))]
            {
                Err("unsupported")
            }
        }
        _ => Err("invalid_target"),
    }
}

fn proxy_error(code: &str, message: &str) -> ReqResMessage {
    stream_error_message(ProcId::SocketProxy.as_u64(), code, message)
}

impl HostRpcHandler {
    pub(super) fn socket_proxy_rpc<'a>(
        &'a mut self,
        target: SocketProxyRequest,
    ) -> RpcHandlerFuture<'a, Result<()>> {
        Box::pin(self.socket_proxy(target))
    }

    async fn socket_proxy(&mut self, target: SocketProxyRequest) -> Result<()> {
        let responses = self
            .bidi_responses
            .take()
            .context("SocketProxy requires a response stream")?;
        let Some(RequestStreamSource::Live(reader)) = self.request_stream.as_mut() else {
            bail!("SocketProxy requires a live request stream");
        };
        reader.max_buffer = MAX_REQUEST;
        reader.max_total = usize::MAX;
        if reader.buffer.len() > MAX_REQUEST {
            bail!("SocketProxy frame exceeds implementation limit");
        }
        let Ok(_slot) = SOCKETS.try_acquire() else {
            responses
                .send(proxy_error("busy", "Too many open socket proxies"))
                .await?;
            return Ok(());
        };
        let socket = match tokio::time::timeout(CONNECT_TIMEOUT, connect(target)).await {
            Ok(Ok(socket)) => socket,
            result => {
                let (code, message) = match result {
                    Ok(Err("invalid_target")) => (
                        "invalid_target",
                        "Expected a TCP host and port or an absolute Unix socket path",
                    ),
                    Ok(Err("unsupported")) => (
                        "unsupported",
                        "Unix pathname sockets are unavailable on this daemon",
                    ),
                    Err(_) => ("connect_failed", "Connection timed out"),
                    _ => ("connect_failed", "Could not open target socket"),
                };
                responses.send(proxy_error(code, message)).await?;
                return Ok(());
            }
        };
        responses
            .send(stream_start_payload_message(
                SocketProxyResponse::Opened.encode(),
            ))
            .await?;
        let (mut read, mut write) = tokio::io::split(socket);
        let upload = async {
            while let Some(payload) = self.next_request_stream_chunk().await? {
                let SocketProxyRequest::Data { bytes } = SocketProxyRequest::decode(&payload)?
                else {
                    bail!("SocketProxy accepts only Data after its first request");
                };
                if bytes.is_empty() || bytes.len() > MAX_DATA {
                    bail!("SocketProxy Data frame is outside the allowed size");
                }
                write.write_all(&bytes).await?;
            }
            write.shutdown().await?;
            Result::<()>::Ok(())
        };
        let download = async move {
            let mut bytes = vec![0; MAX_DATA];
            loop {
                match read.read(&mut bytes).await {
                    Ok(0) => return Result::<()>::Ok(()),
                    Ok(count) => {
                        responses
                            .send(stream_chunk_payload_message(
                                SocketProxyResponse::Data {
                                    bytes: bytes[..count].to_vec(),
                                }
                                .encode(),
                            ))
                            .await?
                    }
                    Err(err) => return Err(err.into()),
                }
            }
        };
        tokio::try_join!(upload, download)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::desktop_rpc::tests::Fixture;
    use super::*;
    use tokio::net::TcpListener;
    use web_transport_quinn::SendStream;

    async fn open(
        fixture: &Fixture,
        target: SocketProxyRequest,
    ) -> Result<(SendStream, ReqResMessageReader)> {
        let (mut send, recv) = fixture.session.open_bi().await?;
        write_reqres_message(
            &mut send,
            ReqResMessage::RequestStreamStart {
                proc_id: ProcId::SocketProxy.as_u64(),
                payload: Some(target.encode()),
            },
        )
        .await?;
        Ok((send, ReqResMessageReader::new(recv)))
    }

    async fn next(reader: &mut ReqResMessageReader) -> Result<Option<ReqResMessage>> {
        tokio::time::timeout(Duration::from_secs(3), reader.next()).await?
    }

    async fn exchange(
        mut send: SendStream,
        mut read: ReqResMessageReader,
        socket: impl Socket + 'static,
    ) -> Result<()> {
        let target = tokio::spawn(async move {
            let mut socket = socket;
            socket.write_all(b"B").await?;
            let mut received = Vec::new();
            socket.read_to_end(&mut received).await?;
            assert_eq!(received, b"client");
            socket.write_all(b"E").await?;
            socket.shutdown().await?;
            Result::<()>::Ok(())
        });
        assert_eq!(
            next(&mut read).await?,
            Some(stream_start_payload_message(
                SocketProxyResponse::Opened.encode()
            ))
        );
        assert_eq!(
            next(&mut read).await?,
            Some(stream_chunk_payload_message(
                SocketProxyResponse::Data {
                    bytes: b"B".to_vec()
                }
                .encode()
            ))
        );
        write_reqres_message(
            &mut send,
            ReqResMessage::RequestStreamChunk {
                payload: SocketProxyRequest::Data {
                    bytes: b"client".to_vec(),
                }
                .encode(),
            },
        )
        .await?;
        send.finish()?;
        assert_eq!(
            next(&mut read).await?,
            Some(stream_chunk_payload_message(
                SocketProxyResponse::Data {
                    bytes: b"E".to_vec()
                }
                .encode()
            ))
        );
        assert!(next(&mut read).await?.is_none());
        tokio::time::timeout(Duration::from_secs(3), target).await???;
        Ok(())
    }

    #[tokio::test]
    async fn registered_tcp_proxy_preserves_both_directions() -> Result<()> {
        let fixture = Fixture::new().await;
        fixture.authenticate().await;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let (send, recv) = open(&fixture, tcp_target(addr)).await?;
        let (socket, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept()).await??;
        exchange(send, recv, socket).await
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn registered_unix_proxy_uses_pathname_sockets() -> Result<()> {
        let fixture = Fixture::new().await;
        fixture.authenticate().await;
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("target.sock");
        let listener = tokio::net::UnixListener::bind(&path)?;
        let (send, recv) = open(
            &fixture,
            SocketProxyRequest::Unix {
                path: path.to_str().unwrap().into(),
            },
        )
        .await?;
        let (socket, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept()).await??;
        exchange(send, recv, socket).await
    }

    #[tokio::test]
    async fn target_fin_keeps_upload_open_and_max_frame_can_follow_start() -> Result<()> {
        let fixture = Fixture::new().await;
        fixture.authenticate().await;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let (mut send, recv) = fixture.session.open_bi().await?;
        let data = vec![7; MAX_DATA];
        write_reqres_messages(
            &mut send,
            &[
                ReqResMessage::RequestStreamStart {
                    proc_id: ProcId::SocketProxy.as_u64(),
                    payload: Some(tcp_target(addr).encode()),
                },
                ReqResMessage::RequestStreamChunk {
                    payload: SocketProxyRequest::Data {
                        bytes: data.clone(),
                    }
                    .encode(),
                },
            ],
        )
        .await?;
        let (mut target, _) =
            tokio::time::timeout(Duration::from_secs(3), listener.accept()).await??;
        target.shutdown().await?;
        let mut recv = ReqResMessageReader::new(recv);
        assert_eq!(
            next(&mut recv).await?,
            Some(stream_start_payload_message(
                SocketProxyResponse::Opened.encode()
            ))
        );
        assert!(next(&mut recv).await?.is_none());
        write_reqres_message(
            &mut send,
            ReqResMessage::RequestStreamChunk {
                payload: SocketProxyRequest::Data { bytes: vec![8] }.encode(),
            },
        )
        .await?;
        send.finish()?;
        let mut received = Vec::new();
        tokio::time::timeout(Duration::from_secs(3), target.read_to_end(&mut received)).await??;
        assert_eq!(received.len(), MAX_DATA + 1);
        assert_eq!(received[..MAX_DATA], data);
        assert_eq!(received[MAX_DATA], 8);
        Ok(())
    }

    fn tcp_target(addr: SocketAddr) -> SocketProxyRequest {
        SocketProxyRequest::Tcp {
            host: addr.ip().to_string(),
            port: addr.port().into(),
        }
    }

    #[tokio::test]
    async fn unauthorized_proxy_does_not_dial_and_response_cancel_closes_socket() -> Result<()> {
        let fixture = Fixture::new().await;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let (_send, mut recv) = open(&fixture, tcp_target(addr)).await?;
        assert_eq!(
            next(&mut recv).await?,
            Some(stream_generic_error_message(
                ProcId::SocketProxy.as_u64(),
                RpcErrorCode::Unauthorized,
                "valid paired client credentials are required",
            ))
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(100), listener.accept())
                .await
                .is_err()
        );
        fixture.authenticate().await;
        let (_send, mut recv) = open(&fixture, tcp_target(addr)).await?;
        assert_eq!(
            next(&mut recv).await?,
            Some(stream_start_payload_message(
                SocketProxyResponse::Opened.encode()
            ))
        );
        let (mut target, _) =
            tokio::time::timeout(Duration::from_secs(3), listener.accept()).await??;
        recv.recv.stop(42)?;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), target.read(&mut [0])).await??,
            0
        );
        Ok(())
    }
}
