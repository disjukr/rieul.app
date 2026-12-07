use super::{HostRpcHandler, UnaryRpcOutcome};
use rieul_daemon_core::{
    generated::rpc::{ResolveHostError, ResolveHostFamily, ResolveHostReq, ResolveHostRes},
    rpc::{RpcHandlerFuture, RpcResponse},
    wire::{ReqResMessage, RpcErrorKind},
};
use std::{
    collections::HashSet,
    net::{IpAddr, SocketAddr, SocketAddrV6, ToSocketAddrs},
    time::Duration,
};
use tokio::sync::Semaphore;

pub(super) const MAX_REQUEST: usize = 1024;
const MAX_ADDRESSES: usize = 64;
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);
static LOOKUPS: Semaphore = Semaphore::const_new(16);

enum Target {
    Address(SocketAddr),
    Name(String),
}

fn target(host: String) -> Result<Target, ResolveHostError> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(Target::Address(SocketAddr::new(ip, 0)));
    }
    if host.len() <= 64 && host.contains('%') {
        if let Ok(address) = format!("[{host}]:0").parse::<SocketAddrV6>() {
            return Ok(Target::Address(SocketAddr::V6(address)));
        }
    }
    let name = host.strip_suffix('.').unwrap_or(&host);
    if name.len() <= 253
        && name.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        })
    {
        Ok(Target::Name(host))
    } else {
        Err(ResolveHostError::InvalidHost {
            message: "Expected a hostname or numeric IP address without a port.".into(),
        })
    }
}

fn addresses(
    entries: impl IntoIterator<Item = SocketAddr>,
    family: Option<ResolveHostFamily>,
) -> Vec<String> {
    let mut seen = HashSet::new();
    entries
        .into_iter()
        .filter(|addr| match family {
            Some(ResolveHostFamily::Ipv4) => addr.is_ipv4(),
            Some(ResolveHostFamily::Ipv6) => addr.is_ipv6(),
            None => true,
        })
        .map(|addr| match addr {
            SocketAddr::V6(addr) if addr.scope_id() != 0 => {
                format!("{}%{}", addr.ip(), addr.scope_id())
            }
            _ => addr.ip().to_string(),
        })
        .filter(|address| seen.insert(address.clone()))
        .take(MAX_ADDRESSES)
        .collect()
}

async fn resolve(request: ResolveHostReq) -> Result<ResolveHostRes, ResolveHostError> {
    let ResolveHostReq { host, family } = request;
    let addresses = match target(host)? {
        Target::Address(address) => addresses([address], family),
        Target::Name(host) => {
            let permit = LOOKUPS.try_acquire().map_err(|_| ResolveHostError::Busy {
                message: "Too many concurrent hostname lookups.".into(),
            })?;
            let lookup = tokio::task::spawn_blocking(move || {
                // A timed-out or abandoned request must not free this slot
                // before the OS returns from its blocking name lookup.
                let _permit = permit;
                (host.as_str(), 0)
                    .to_socket_addrs()
                    .map(|entries| addresses(entries, family))
            });
            match tokio::time::timeout(LOOKUP_TIMEOUT, lookup).await {
                Ok(Ok(Ok(addresses))) => addresses,
                Ok(_) => {
                    return Err(ResolveHostError::LookupFailed {
                        message: "The daemon could not resolve the hostname.".into(),
                    });
                }
                Err(_) => {
                    return Err(ResolveHostError::TimedOut {
                        message: "The daemon timed out resolving the hostname.".into(),
                    });
                }
            }
        }
    };
    Ok(ResolveHostRes { addresses })
}

impl HostRpcHandler {
    pub(super) fn resolve_host_rpc(
        &mut self,
        request: ResolveHostReq,
    ) -> RpcHandlerFuture<'_, anyhow::Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            Ok(match resolve(request).await {
                Ok(result) => RpcResponse::ResolveHost(result).into(),
                Err(error) => UnaryRpcOutcome::Message(ReqResMessage::ResponseUnaryError {
                    error: error.encode(),
                    error_kind: RpcErrorKind::Method,
                }),
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::desktop_rpc::tests::Fixture;
    use super::*;
    use rieul_daemon_core::rpc::{ProcId, RpcErrorCode, RpcErrorPayload};

    #[test]
    fn addresses_keep_order_deduplicate_filter_and_cap() {
        let entries = ["[::1]:0", "127.0.0.1:0", "[::1]:42", "[fe80::1%3]:0"]
            .map(|entry| entry.parse().unwrap());
        assert_eq!(addresses(entries, None), ["::1", "127.0.0.1", "fe80::1%3"]);
        assert_eq!(
            addresses(entries, Some(ResolveHostFamily::Ipv4)),
            ["127.0.0.1"]
        );
        assert_eq!(
            addresses(entries, Some(ResolveHostFamily::Ipv6)),
            ["::1", "fe80::1%3"]
        );
        let entries = (0..100).map(|last| SocketAddr::from(([127, 0, 0, last], 0)));
        assert_eq!(addresses(entries, None).len(), MAX_ADDRESSES);
    }

    #[test]
    fn only_accepts_names_and_ip_literals() {
        for host in ["localhost", "host.local.", "_work", "::1", "fe80::1%3"] {
            assert!(target(host.into()).is_ok(), "{host}");
        }
        for host in [
            "",
            ".",
            "a..local",
            "host:80",
            "http://host",
            "[::1]",
            "a b",
            "a\0b",
            " host",
        ] {
            assert!(matches!(
                target(host.into()),
                Err(ResolveHostError::InvalidHost { .. })
            ));
        }
        assert!(target("a".repeat(64)).is_err());
    }

    #[tokio::test]
    async fn paired_resolve_host_uses_daemon_host_resolver() {
        let fixture = Fixture::new().await;
        assert!(super::super::build_rpc_handlers(None, None, None, None)
            .supported_procs()
            .contains(&ProcId::ResolveHost));

        let request = |host: &str, family| {
            Some(
                ResolveHostReq {
                    host: host.into(),
                    family,
                }
                .encode(),
            )
        };
        let response = fixture
            .unary(ProcId::ResolveHost, request("localhost", None))
            .await;
        let ReqResMessage::ResponseUnaryError { error, .. } = response else {
            panic!("expected authentication error");
        };
        assert_eq!(
            RpcErrorPayload::decode(&error).unwrap().code,
            RpcErrorCode::Unauthorized
        );
        fixture.authenticate().await;

        async fn lookup(fixture: &Fixture, request: Option<Vec<u8>>) -> Vec<String> {
            let response = fixture.unary(ProcId::ResolveHost, request).await;
            let ReqResMessage::ResponseUnaryOk {
                payload: Some(payload),
            } = response
            else {
                panic!("expected successful lookup, got {response:?}");
            };
            ResolveHostRes::decode(&payload).unwrap().addresses
        }

        let v4 = Some(ResolveHostFamily::Ipv4);
        let v6 = Some(ResolveHostFamily::Ipv6);
        assert!(lookup(&fixture, request("localhost", v4))
            .await
            .contains(&"127.0.0.1".into()));
        let ipv6 = lookup(&fixture, request("localhost", v6)).await;
        // A host may not have IPv6 in its localhost configuration.
        assert!(ipv6.is_empty() || ipv6.contains(&"::1".into()));
        assert_eq!(lookup(&fixture, request("::1", v6)).await, ["::1"]);
        assert!(lookup(&fixture, request("127.0.0.1", v6)).await.is_empty());

        let response = fixture
            .unary(ProcId::ResolveHost, request("http://host", None))
            .await;
        let ReqResMessage::ResponseUnaryError { error, error_kind } = response else {
            panic!("expected invalid-host response");
        };
        assert!(matches!(error_kind, RpcErrorKind::Method));
        assert!(matches!(
            ResolveHostError::decode(&error).unwrap(),
            ResolveHostError::InvalidHost { .. }
        ));

        let response = fixture
            .unary(ProcId::ResolveHost, request(&"a".repeat(MAX_REQUEST), None))
            .await;
        let ReqResMessage::ResponseUnaryError { error, .. } = response else {
            panic!("expected oversize request rejection");
        };
        assert_eq!(
            RpcErrorPayload::decode(&error).unwrap().code,
            RpcErrorCode::BadMessage
        );
    }
}
