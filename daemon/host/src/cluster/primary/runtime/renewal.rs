//! Primary-ordered renewal of a live cluster grant, without issuing a second ID.
use super::*;

const RENEW_BEFORE: u64 = 14 * 24 * 3600;

pub(crate) struct CompatibilityCheck {
    pub(crate) head: Id,
    pub(crate) cluster: Id,
    pub(crate) peers: Vec<(Id, String)>,
}

fn has_renewal(entries: &[Entry]) -> bool {
    entries
        .iter()
        .any(|entry| matches!(entry.mutation, Mutation::Renew { .. }))
}

pub(crate) fn enabled(path: &Path) -> Result<bool, RuntimeError> {
    let (_, store) = opened(path)?;
    let entries = store.entries()?;
    // Do not retire fallback access when journal exhaustion is imminent.
    const PROMOTION_HISTORY_RESERVE: usize = 16;
    Ok(has_renewal(&entries) && entries.len() <= MAX_HISTORY - PROMOTION_HISTORY_RESERVE)
}

/// Before the first v1 renewal, prove every signed member speaks the new wire
/// version. Recheck the complete journal head before using this capability set.
pub(crate) fn compatibility_check(
    path: &Path,
    principal: &client::Principal,
) -> Result<Option<CompatibilityCheck>, RuntimeError> {
    let (node, store) = opened(path)?;
    let entries = store.entries()?;
    let state = replay(&node.g, &entries)?;
    principal.check(&node, &state)?;
    if state.primary != node.admission {
        return Err(RuntimeError::PrimaryUnavailable);
    }
    if has_renewal(&entries) {
        return Ok(None);
    }
    Ok(Some(compatibility_plan(&node, &state)?))
}

pub(super) fn compatibility_plan(node: &Node, state: &State) -> Result<CompatibilityCheck, RuntimeError> {
    let peers = state
        .members
        .iter()
        .filter(|(id, _)| **id != node.admission)
        .map(|(id, key)| {
            Ok((
                *key,
                state
                    .endpoints
                    .get(id)
                    .ok_or(RuntimeError::InvalidState)?
                    .clone(),
            ))
        })
        .collect::<Result<_, RuntimeError>>()?;
    Ok(CompatibilityCheck {
        head: state.head,
        cluster: state.cluster,
        peers,
    })
}

pub(crate) fn renew(
    path: &Path,
    principal: &client::Principal,
    checked_head: Option<Id>,
) -> Result<ClusterHistory, RuntimeError> {
    let (node, mut store) = opened(path)?;
    let tx = store
        .db
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current = load_node(&tx)?.ok_or(RuntimeError::InvalidState)?;
    if current.admission != node.admission || current.g != node.g {
        return Err(RuntimeError::Conflict);
    }
    let mut entries = load(&tx, current.g.cluster())?;
    let mut state = replay(&current.g, &entries)?;
    principal.check(&current, &state)?;
    if state.primary != current.admission {
        return Err(RuntimeError::PrimaryUnavailable);
    }
    let enabled = has_renewal(&entries);
    if !enabled && checked_head != Some(state.head) {
        return Err(RuntimeError::Conflict);
    }
    let grant = principal.grant_id();
    let previous_expires = state
        .grants
        .get(&grant)
        .ok_or(RuntimeError::Unauthorized)?
        .expires;
    let at = u64::try_from(now()).map_err(|_| RuntimeError::Storage)?;
    if previous_expires <= at {
        return Err(RuntimeError::Unauthorized);
    }
    if !enabled || previous_expires.saturating_sub(at) <= RENEW_BEFORE {
        let expires = (at + CLUSTER_CREDENTIAL_TTL).max(previous_expires + 1);
        let operation = hash(
            &Value::Array(vec![
                Value::Text("rieul.cluster.client-renewal.v1".into()),
                b(state.cluster),
                b(grant),
                Value::U64(previous_expires),
            ])
            .encode(),
        );
        let entry = append(
            &tx,
            &current.g,
            key(&current.pair),
            &current.pair,
            state.epoch,
            operation,
            Mutation::Renew {
                grant,
                previous_expires,
                expires,
            },
        )?;
        state.apply(&entry)?;
        entries.push(entry);
    }
    tx.commit()?;
    Ok(ClusterHistory {
        head: head(&state),
        genesis: wire_genesis(&current.g),
        entries: entries.iter().map(wire_entry).collect(),
    })
}
