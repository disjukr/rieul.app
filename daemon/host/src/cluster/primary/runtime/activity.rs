use super::*;
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};
use tokio::sync::watch;

#[derive(Default)]
pub(crate) struct Recent {
    sequence: i64,
    observations: BTreeMap<(Id, Id), (i64, Instant)>,
}

#[derive(Clone)]
pub(crate) struct Tracker(watch::Sender<Recent>);
impl Default for Tracker {
    fn default() -> Self {
        Self(watch::channel(Recent::default()).0)
    }
}

const TTL: Duration = Duration::from_secs(60);

impl Tracker {
    pub(crate) fn observe(&self, cluster: Id, admission: Id) {
        self.0.send_if_modified(|recent| {
            let key = (cluster, admission);
            if recent
                .observations
                .get(&key)
                .is_some_and(|(_, at)| at.elapsed() < Duration::from_secs(1))
            {
                return false;
            }
            recent.observations.retain(|_, (_, at)| at.elapsed() < TTL);
            recent.sequence += 1;
            recent
                .observations
                .insert(key, (recent.sequence, Instant::now()));
            true
        });
    }
    pub(crate) fn subscribe(&self) -> watch::Receiver<Recent> {
        self.0.subscribe()
    }
}

pub(crate) fn members(path: &Path, cluster: Id) -> Result<Vec<Id>, RuntimeError> {
    let ClusterState::Member {
        head,
        local_admission_id,
        members,
        ..
    } = state(path)?
    else {
        return Err(RuntimeError::InvalidState);
    };
    if head.cluster_id != cluster {
        return Err(RuntimeError::InvalidState);
    }
    members
        .into_iter()
        .filter(|m| m.admission_id != local_admission_id)
        .map(|m| id(&m.admission_id))
        .collect()
}

impl Recent {
    pub(crate) fn read(
        &self,
        cluster: Id,
        members: &[Id],
        cursor: &mut i64,
    ) -> Vec<ClusterPeerActivity> {
        let mut peers: Vec<_> = members
            .iter()
            .filter_map(|admission| {
                let (sequence, at) = self.observations.get(&(cluster, *admission))?;
                let age = at.elapsed();
                (*sequence > *cursor && age < TTL).then(|| ClusterPeerActivity {
                    admission_id: admission.to_vec(),
                    sequence: *sequence,
                    observed_ago_ms: age.as_millis() as i64,
                })
            })
            .collect();
        peers.sort_by_key(|p| p.sequence);
        *cursor = self.sequence;
        peers
    }
}

#[test]
fn activity_is_scoped_coalesced_and_ephemeral() {
    let tracker = Tracker::default();
    let mut rx = tracker.subscribe();
    tracker.observe([1; 32], [2; 32]);
    tracker.observe([1; 32], [3; 32]);
    tracker.observe([4; 32], [2; 32]);
    let mut cursor = 0;
    let peers = rx
        .borrow_and_update()
        .read([1; 32], &[[2; 32]], &mut cursor);
    assert_eq!(peers.len(), 1);
    assert_eq!(peers[0].sequence, 1);
    tracker.observe([1; 32], [2; 32]);
    assert!(!rx.has_changed().unwrap());
    tracker.observe([1; 32], [5; 32]);
    let next = rx.borrow().read([1; 32], &[[2; 32], [5; 32]], &mut cursor);
    assert_eq!(next[0].sequence, 4);
    tracker.0.send_modify(|r| {
        for (_, at) in r.observations.values_mut() {
            *at -= TTL;
        }
    });
    assert!(rx.borrow().read([1; 32], &[[2; 32]], &mut 0).is_empty());
}
