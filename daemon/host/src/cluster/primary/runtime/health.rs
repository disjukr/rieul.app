//! Bounded, read-only outbound reachability from this daemon.
use super::*;
use rieul_daemon_core::generated::rpc::{
    ClusterHealth, ClusterMember, ClusterPeerHealth, ClusterPeerHealthStatus,
};
use tokio::task::JoinSet;
use tokio::time::{timeout, timeout_at, Instant};

const REPORT_TIMEOUT: Duration = Duration::from_secs(8);
const PEER_TIMEOUT: Duration = Duration::from_secs(3);
const PARALLEL_PEERS: usize = 4;
static REPORT_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

pub(crate) async fn probe(path: PathBuf) -> Result<ClusterHealth, RuntimeError> {
    let _slot = REPORT_SLOTS
        .try_acquire()
        .map_err(|_| RuntimeError::Limit)?;
    let ClusterState::Member {
        head,
        local_admission_id,
        members,
        ..
    } = tokio::task::spawn_blocking(move || state(&path))
        .await
        .map_err(|_| RuntimeError::Storage)??
    else {
        return Err(RuntimeError::InvalidState);
    };
    let cluster = id(&head.cluster_id)?;
    let targets: Vec<_> = members
        .into_iter()
        .filter(|peer| peer.admission_id != local_admission_id)
        .collect();
    let mut peers: Vec<_> = targets
        .iter()
        .map(|peer| ClusterPeerHealth {
            admission_id: peer.admission_id.clone(),
            status: ClusterPeerHealthStatus::NotChecked,
        })
        .collect();
    if !targets.is_empty() {
        let client = web_transport_quinn::ClientBuilder::new()
            .with_system_roots()
            .map_err(|_| RuntimeError::Storage)?;
        let deadline = Instant::now() + REPORT_TIMEOUT;
        let mut pending = targets.into_iter().enumerate();
        let mut active = JoinSet::new();
        loop {
            while active.len() < PARALLEL_PEERS {
                let Some((index, target)) = pending.next() else {
                    break;
                };
                let client = client.clone();
                active.spawn(async move { (index, check_peer(&client, cluster, &target).await) });
            }
            match timeout_at(deadline, active.join_next()).await {
                Ok(Some(Ok((index, status)))) => peers[index].status = status,
                Ok(Some(Err(_))) => {}
                Ok(None) | Err(_) => break,
            }
        }
        // Dropping the set aborts probes still running; unattempted routes keep
        // NotChecked, rather than claiming that a network link failed.
    }
    Ok(ClusterHealth {
        head,
        local_admission_id,
        peers,
    })
}

pub(crate) async fn check_peer(
    client: &web_transport_quinn::Client,
    cluster: Id,
    target: &ClusterMember,
) -> ClusterPeerHealthStatus {
    let result = timeout(PEER_TIMEOUT, async {
        worker::connect_verified_peer(
            client,
            cluster,
            id(&target.node_public_key)?,
            &target.endpoint,
        )
        .await?;
        Ok::<_, RuntimeError>(())
    })
    .await;
    match result {
        Ok(Ok(())) => ClusterPeerHealthStatus::Reachable,
        Ok(Err(RuntimeError::PrimaryUnavailable)) | Err(_) => ClusterPeerHealthStatus::Unreachable,
        Ok(Err(_)) => ClusterPeerHealthStatus::Unverified,
    }
}
