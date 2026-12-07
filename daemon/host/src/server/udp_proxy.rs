use super::*;
use rieul_daemon_core::generated::rpc::{
    UdpAddressFamily, UdpAssociationRequest, UdpAssociationResponse, UdpSocketPacket,
};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddrV6};
use std::sync::Mutex as SyncMutex;
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, Semaphore};

// Reserve more than the worst CBOR overhead (including IPv6 text and max id).
// A changing PMTU can reduce the actual limit: check the whole envelope again.
const ENVELOPE_RESERVE: usize = 80;
const MAX_PAYLOAD: usize = 1200;
pub(super) const MAX_START: usize = 1024;
const MAX_STREAM_REQUEST: usize = 65_527 + 128;
const PER_SESSION: usize = 16;
const SEND_QUEUE: usize = 16;
static SLOTS: Semaphore = Semaphore::const_new(64);

type Packet = (SocketAddr, Vec<u8>);

#[derive(Clone, Default)]
pub(super) struct Associations(Arc<SyncMutex<Registry>>);

#[derive(Default)]
struct Registry {
    next_id: u64,
    streams: usize,
    routes: HashMap<u64, Route>,
}

struct Route {
    family: UdpAddressFamily,
    max_payload: usize,
    tx: mpsc::Sender<Packet>,
}

struct Lease {
    registry: Associations,
    id: u64,
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.registry
            .0
            .lock()
            .expect("UDP registry")
            .routes
            .remove(&self.id);
    }
}

struct StreamLease {
    registry: Associations,
}

impl Drop for StreamLease {
    fn drop(&mut self) {
        self.registry.0.lock().expect("UDP registry").streams -= 1;
    }
}

fn addr_allowed(family: UdpAddressFamily, ip: IpAddr) -> bool {
    match (family, ip) {
        (UdpAddressFamily::Ipv4, IpAddr::V4(ip)) => !ip.is_unspecified(),
        (UdpAddressFamily::Ipv6, IpAddr::V6(ip)) => {
            !ip.is_unspecified() && ip.to_ipv4_mapped().is_none()
        }
        _ => false,
    }
}

impl Associations {
    fn register_stream(&self) -> Option<StreamLease> {
        let mut registry = self.0.lock().expect("UDP registry");
        if registry.routes.len() + registry.streams >= PER_SESSION {
            return None;
        }
        registry.streams += 1;
        Some(StreamLease {
            registry: self.clone(),
        })
    }

    fn register(
        &self,
        family: UdpAddressFamily,
        max_payload: usize,
    ) -> Option<(Lease, mpsc::Receiver<Packet>)> {
        let mut registry = self.0.lock().expect("UDP registry");
        if registry.routes.len() + registry.streams >= PER_SESSION || registry.next_id >= MAX_U53 {
            return None;
        }
        registry.next_id += 1;
        let id = registry.next_id;
        let (tx, rx) = mpsc::channel(SEND_QUEUE);
        registry.routes.insert(
            id,
            Route {
                family,
                max_payload,
                tx,
            },
        );
        Some((
            Lease {
                registry: self.clone(),
                id,
            },
            rx,
        ))
    }

    pub(super) fn deliver(&self, id: u64, address: String, port: u64, bytes: Vec<u8>) {
        let Ok(port) = u16::try_from(port) else {
            return;
        };
        if port == 0 || address.len() > 45 {
            return;
        }
        let Ok(ip) = address.parse::<IpAddr>() else {
            return;
        };
        let registry = self.0.lock().expect("UDP registry");
        let Some(route) = registry.routes.get(&id) else {
            return;
        };
        if bytes.len() <= route.max_payload && addr_allowed(route.family, ip) {
            // Never block the sole datagram reader or hold this lock over I/O.
            let _ = route.tx.try_send((SocketAddr::new(ip, port), bytes));
        }
    }
}

fn set_stream_socket_buffers(socket: &UdpSocket) -> std::io::Result<()> {
    // macOS otherwise uses a 9 KiB send buffer, below the UDP payload limit.
    let socket = socket2::SockRef::from(socket);
    socket.set_send_buffer_size(128 * 1024)?;
    socket.set_recv_buffer_size(128 * 1024)
}

fn stream_peer(packet: &UdpSocketPacket, family: UdpAddressFamily) -> Result<SocketAddr> {
    let port = u16::try_from(packet.peer_port)?;
    let peer = if let Some((ip, scope)) = packet.peer_address.split_once('%') {
        SocketAddrV6::new(ip.parse()?, port, 0, scope.parse()?).into()
    } else {
        SocketAddr::new(packet.peer_address.parse()?, port)
    };
    if port == 0 || !addr_allowed(family, peer.ip()) {
        bail!("UDP peer address is invalid for this socket");
    }
    Ok(peer)
}

fn stream_peer_address(peer: SocketAddr) -> String {
    match peer {
        SocketAddr::V6(address) if address.scope_id() != 0 => {
            format!("{}%{}", address.ip(), address.scope_id())
        }
        _ => peer.ip().to_string(),
    }
}

fn control_error(code: &str, message: &str) -> ReqResMessage {
    stream_error_message(ProcId::AssociateUdpSocket.as_u64(), code, message)
}

impl HostRpcHandler {
    pub(super) fn associate_udp_socket_rpc(
        &mut self,
        request: UdpAssociationRequest,
    ) -> RpcHandlerFuture<'_, Result<()>> {
        Box::pin(self.associate_udp_socket(request))
    }

    async fn associate_udp_stream(&mut self, family: UdpAddressFamily) -> Result<()> {
        let replies = self
            .bidi_responses
            .take()
            .context("UDP association requires response stream")?;
        let Some(RequestStreamSource::Live(reader)) = self.request_stream.as_mut() else {
            bail!("UDP association requires a live request stream");
        };
        reader.max_buffer = MAX_STREAM_REQUEST;
        reader.max_total = usize::MAX;
        if reader.buffer.len() > MAX_STREAM_REQUEST {
            bail!("UDP frame exceeds implementation limit");
        }
        let Ok(_slot) = SLOTS.try_acquire() else {
            replies
                .send(control_error("busy", "Too many open UDP associations"))
                .await?;
            return Ok(());
        };
        let registry = self.session_state.lock().await.udp.clone();
        let Some(_lease) = registry.register_stream() else {
            replies
                .send(control_error(
                    "busy",
                    "Too many open UDP associations on this session",
                ))
                .await?;
            return Ok(());
        };
        let (local, max_payload) = match family {
            UdpAddressFamily::Ipv4 => (IpAddr::V4(Ipv4Addr::UNSPECIFIED), 65_507),
            UdpAddressFamily::Ipv6 => (IpAddr::V6(Ipv6Addr::UNSPECIFIED), 65_527),
        };
        let socket = match UdpSocket::bind(SocketAddr::new(local, 0)).await {
            Ok(socket) => socket,
            Err(_) => {
                replies
                    .send(control_error("unavailable", "Could not bind UDP socket"))
                    .await?;
                return Ok(());
            }
        };
        if set_stream_socket_buffers(&socket).is_err() {
            replies
                .send(control_error(
                    "unavailable",
                    "Could not configure UDP socket buffers",
                ))
                .await?;
            return Ok(());
        }
        replies
            .send(stream_start_payload_message(
                UdpAssociationResponse::StreamOpened {
                    max_payload: max_payload as u64,
                }
                .encode(),
            ))
            .await?;
        let upload = async {
            while let Some(payload) = self.next_request_stream_chunk().await? {
                let UdpAssociationRequest::Packet { packet } =
                    UdpAssociationRequest::decode(&payload)?
                else {
                    bail!("UDP stream accepts only Packet after OpenStream");
                };
                if packet.bytes.len() > max_payload {
                    bail!("UDP packet exceeds maximum payload");
                }
                let peer = stream_peer(&packet, family)?;
                let _ = socket.send_to(&packet.bytes, peer).await;
            }
            Ok(())
        };
        let download = async {
            let mut buffer = vec![0; 65_536];
            loop {
                let (size, peer) = socket.recv_from(&mut buffer).await?;
                if size > max_payload || !addr_allowed(family, peer.ip()) {
                    continue;
                }
                replies
                    .send(stream_chunk_payload_message(
                        UdpAssociationResponse::Packet {
                            packet: UdpSocketPacket {
                                peer_address: stream_peer_address(peer),
                                peer_port: u64::from(peer.port()),
                                bytes: buffer[..size].to_vec(),
                            },
                        }
                        .encode(),
                    ))
                    .await?;
            }
        };
        tokio::select! {
            result = upload => result,
            result = download => result,
        }
    }

    async fn associate_udp_socket(&mut self, request: UdpAssociationRequest) -> Result<()> {
        let family = match request {
            UdpAssociationRequest::Open { family } => family,
            UdpAssociationRequest::OpenStream { family } => {
                return self.associate_udp_stream(family).await;
            }
            _ => bail!("UDP association must start with Open or OpenStream"),
        };
        let replies = self
            .bidi_responses
            .take()
            .context("UDP association requires response stream")?;
        let session = self
            .session
            .clone()
            .context("UDP association requires session")?;
        let max_payload = session
            .max_datagram_size()
            .saturating_sub(ENVELOPE_RESERVE)
            .min(MAX_PAYLOAD);
        if max_payload == 0 {
            replies
                .send(control_error(
                    "unavailable",
                    "WebTransport has no room for UDP packet payload",
                ))
                .await?;
            return Ok(());
        }
        let registry = self.session_state.lock().await.udp.clone();
        let Ok(_slot) = SLOTS.try_acquire() else {
            replies
                .send(control_error("busy", "Too many open UDP associations"))
                .await?;
            return Ok(());
        };
        let Some((lease, mut pending)) = registry.register(family, max_payload) else {
            replies
                .send(control_error(
                    "busy",
                    "Too many open UDP associations on this session",
                ))
                .await?;
            return Ok(());
        };
        let address = match family {
            UdpAddressFamily::Ipv4 => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            UdpAddressFamily::Ipv6 => IpAddr::V6(Ipv6Addr::UNSPECIFIED),
        };
        let socket = match UdpSocket::bind(SocketAddr::new(address, 0)).await {
            Ok(socket) => socket,
            Err(_) => {
                replies
                    .send(control_error("unavailable", "Could not bind UDP socket"))
                    .await?;
                return Ok(());
            }
        };
        replies
            .send(stream_start_payload_message(
                UdpAssociationResponse::Opened {
                    association_id: lease.id,
                    max_payload: max_payload as u64,
                }
                .encode(),
            ))
            .await?;
        // Keep replies open between Opened and FIN; the bidi pump observes STOP.
        let control = async {
            if self.next_request_stream_chunk().await?.is_some() {
                bail!("UDP data belongs on WebTransport datagrams, not the control stream");
            }
            Ok(())
        };
        let send = async {
            while let Some((peer, bytes)) = pending.recv().await {
                // Standard UDP errors (e.g. route unavailable) drop only this packet.
                let _ = socket.send_to(&bytes, peer).await;
            }
            Ok(())
        };
        let receive = async {
            let mut buffer = vec![0; 65_536];
            loop {
                let (size, peer) = socket.recv_from(&mut buffer).await?;
                // Receive whole packets even on platforms that error on truncation.
                if size > max_payload
                    || !addr_allowed(family, peer.ip())
                    || matches!(peer, SocketAddr::V6(addr) if addr.scope_id() != 0)
                {
                    continue;
                }
                let encoded = DatagramMessage::UdpPacket {
                    association_id: lease.id,
                    peer_address: peer.ip().to_string(),
                    peer_port: u64::from(peer.port()),
                    bytes: buffer[..size].to_vec(),
                }
                .encode();
                if encoded.len() <= session.max_datagram_size() {
                    let _ = session.send_datagram(encoded.into());
                }
            }
        };
        tokio::select! {
            biased;
            result = control => result,
            result = receive => result,
            result = send => result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::desktop_rpc::tests::Fixture;
    use super::*;

    const TIMEOUT: Duration = Duration::from_secs(3);

    fn packet(id: u64, peer: SocketAddr, data: &[u8]) -> DatagramMessage {
        DatagramMessage::UdpPacket {
            association_id: id,
            peer_address: peer.ip().to_string(),
            peer_port: peer.port().into(),
            bytes: data.to_vec(),
        }
    }

    async fn open(
        fixture: &Fixture,
        family: UdpAddressFamily,
    ) -> Result<(web_transport_quinn::SendStream, ReqResMessageReader)> {
        open_request(fixture, UdpAssociationRequest::Open { family }).await
    }

    async fn open_request(
        fixture: &Fixture,
        request: UdpAssociationRequest,
    ) -> Result<(web_transport_quinn::SendStream, ReqResMessageReader)> {
        let (mut send, recv) = fixture.session.open_bi().await?;
        write_reqres_message(
            &mut send,
            ReqResMessage::RequestStreamStart {
                proc_id: ProcId::AssociateUdpSocket.as_u64(),
                payload: Some(request.encode()),
            },
        )
        .await?;
        Ok((send, ReqResMessageReader::new(recv)))
    }

    async fn next(reader: &mut ReqResMessageReader) -> Result<Option<ReqResMessage>> {
        tokio::time::timeout(TIMEOUT, reader.next()).await?
    }

    async fn datagram(fixture: &Fixture) -> Result<DatagramMessage> {
        let bytes = tokio::time::timeout(TIMEOUT, fixture.session.read_datagram()).await??;
        Ok(DatagramMessage::decode(&bytes)?)
    }

    async fn exchange(family: UdpAddressFamily, addr: &str) -> Result<()> {
        let fixture = Fixture::new().await;
        fixture.authenticate().await;
        let (mut control, mut replies) = open(&fixture, family).await?;
        let Some(ReqResMessage::ResponseStreamStart {
            payload: Some(hello),
        }) = next(&mut replies).await?
        else {
            bail!("expected association start");
        };
        let UdpAssociationResponse::Opened {
            association_id,
            max_payload,
        } = UdpAssociationResponse::decode(&hello)?
        else {
            bail!("expected datagram association");
        };
        assert!((1..=1200).contains(&max_payload));
        let first = UdpSocket::bind(addr).await?;
        let second = UdpSocket::bind(addr).await?;
        let mut stable = None;
        for (peer, data) in [(&first, &b""[..]), (&second, &b"another peer"[..])] {
            fixture.session.send_datagram(
                packet(association_id, peer.local_addr()?, data)
                    .encode()
                    .into(),
            )?;
            let mut buffer = [0; 64];
            let (n, from) = tokio::time::timeout(TIMEOUT, peer.recv_from(&mut buffer)).await??;
            assert_eq!(&buffer[..n], data);
            assert_eq!(*stable.get_or_insert(from), from);
            peer.send_to(data, from).await?;
            assert_eq!(
                datagram(&fixture).await?,
                packet(association_id, peer.local_addr()?, data)
            );
        }

        // An oversized packet from the destination is not truncated/forwarded.
        first
            .send_to(&vec![3; max_payload as usize + 1], stable.unwrap())
            .await?;
        fixture
            .session
            .send_datagram(DatagramMessage::Ping { ping_id: 48 }.encode().into())?;
        assert_eq!(
            datagram(&fixture).await?,
            DatagramMessage::Pong { ping_id: 48 }
        );

        control.finish()?;
        assert!(next(&mut replies).await?.is_none());
        fixture.session.send_datagram(
            packet(association_id, first.local_addr()?, b"closed")
                .encode()
                .into(),
        )?;
        assert!(
            tokio::time::timeout(Duration::from_millis(100), first.recv_from(&mut [0; 16]))
                .await
                .is_err()
        );
        Ok(())
    }

    #[tokio::test]
    async fn route_ipv4_and_keep_ping_working() -> Result<()> {
        exchange(UdpAddressFamily::Ipv4, "127.0.0.1:0").await
    }

    #[tokio::test]
    async fn route_ipv6_and_keep_ping_working() -> Result<()> {
        exchange(UdpAddressFamily::Ipv6, "[::1]:0").await
    }

    #[test]
    fn stream_retains_numeric_ipv6_scope() -> Result<()> {
        let mut packet = UdpSocketPacket {
            peer_address: "fe80::1%12".into(),
            peer_port: 42,
            bytes: vec![],
        };
        let peer = stream_peer(&packet, UdpAddressFamily::Ipv6)?;
        assert_eq!(peer.to_string(), "[fe80::1%12]:42");
        assert_eq!(stream_peer_address(peer), packet.peer_address);
        assert!(stream_peer(&packet, UdpAddressFamily::Ipv4).is_err());
        packet.peer_address = "fe80::1%example".into();
        assert!(stream_peer(&packet, UdpAddressFamily::Ipv6).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn stream_preserves_large_and_empty_datagrams_and_one_source_port() -> Result<()> {
        let fixture = Fixture::new().await;
        fixture.authenticate().await;
        let (mut send, mut replies) = open_request(
            &fixture,
            UdpAssociationRequest::OpenStream {
                family: UdpAddressFamily::Ipv4,
            },
        )
        .await?;
        assert_eq!(
            next(&mut replies).await?,
            Some(stream_start_payload_message(
                UdpAssociationResponse::StreamOpened {
                    max_payload: 65_507
                }
                .encode(),
            ))
        );
        let first = UdpSocket::bind("127.0.0.1:0").await?;
        let second = UdpSocket::bind("127.0.0.1:0").await?;
        set_stream_socket_buffers(&first)?;
        set_stream_socket_buffers(&second)?;
        let max = vec![0x5a; 65_507];
        let mut source = None;
        for (peer, expected) in [(&first, &max[..]), (&second, &b""[..])] {
            let addr = peer.local_addr()?;
            let packet = UdpSocketPacket {
                peer_address: addr.ip().to_string(),
                peer_port: addr.port().into(),
                bytes: expected.to_vec(),
            };
            write_reqres_message(
                &mut send,
                ReqResMessage::RequestStreamChunk {
                    payload: UdpAssociationRequest::Packet {
                        packet: packet.clone(),
                    }
                    .encode(),
                },
            )
            .await?;
            let mut buffer = vec![0; 65_536];
            let (size, from) = tokio::time::timeout(TIMEOUT, peer.recv_from(&mut buffer)).await??;
            assert_eq!(&buffer[..size], expected);
            assert_eq!(*source.get_or_insert(from), from);
            peer.send_to(expected, from).await?;
            assert_eq!(
                next(&mut replies).await?,
                Some(stream_chunk_payload_message(
                    UdpAssociationResponse::Packet { packet }.encode(),
                ))
            );
        }
        send.finish()?;
        assert!(next(&mut replies).await?.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn unauthorized_control_cannot_create_association() -> Result<()> {
        let fixture = Fixture::new().await;
        let (_control, mut replies) = open(&fixture, UdpAddressFamily::Ipv4).await?;
        assert_eq!(
            next(&mut replies).await?,
            Some(stream_generic_error_message(
                ProcId::AssociateUdpSocket.as_u64(),
                RpcErrorCode::Unauthorized,
                "valid paired client credentials are required",
            ))
        );
        Ok(())
    }
}
