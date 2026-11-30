//! Primary-ordered, display-only metadata written by the live grant holder.
use super::*;

fn has_labels(entries: &[Entry]) -> bool {
    entries
        .iter()
        .any(|entry| matches!(entry.mutation, Mutation::Label { .. }))
}

pub(crate) fn compatibility_check(
    path: &Path,
    principal: &client::Principal,
) -> Result<Option<renewal::CompatibilityCheck>, RuntimeError> {
    let (node, store) = opened(path)?;
    let entries = store.entries()?;
    let state = replay(&node.g, &entries)?;
    principal.check(&node, &state)?;
    if state.primary != node.admission {
        return Err(RuntimeError::PrimaryUnavailable);
    }
    if has_labels(&entries) {
        return Ok(None);
    }
    Ok(Some(renewal::compatibility_plan(&node, &state)?))
}

pub(crate) fn register(
    path: &Path,
    principal: &client::Principal,
    label: &str,
    checked_head: Option<Id>,
) -> Result<ClusterHistory, RuntimeError> {
    if !valid_client_label(label) {
        return Err(RuntimeError::InvalidState);
    }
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
    let grant = principal.grant_id();
    if state
        .grants
        .get(&grant)
        .ok_or(RuntimeError::Unauthorized)?
        .label
        .is_none()
    {
        if !has_labels(&entries) && checked_head != Some(state.head) {
            return Err(RuntimeError::Conflict);
        }
        // Preserve capacity for management and credential renewal; labels are
        // optional, and each grant may consume at most one journal entry.
        const MANAGEMENT_RESERVE: usize = 32;
        if entries.len() >= MAX_HISTORY - MANAGEMENT_RESERVE {
            return Err(RuntimeError::InvalidState);
        }
        let operation = hash(
            &Value::Array(vec![
                Value::Text("rieul.cluster.client-label.v1".into()),
                b(state.cluster),
                b(grant),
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
            Mutation::Label {
                grant,
                label: label.to_owned(),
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
