//! Retire precisely the direct credential proven by a cluster-authenticated caller.
use super::*;
use crate::cluster::runtime::{self, RuntimeError};
use rieul_daemon_core::generated::rpc::FinalizeClusterClientPromotionReq;
use rieul_daemon_core::pairing::verify_client_secret;

impl HostRpcHandler {
    pub(super) fn finalize_cluster_client_promotion_rpc<'a>(
        &'a mut self,
        request: FinalizeClusterClientPromotionReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            let proc_id = ProcId::FinalizeClusterClientPromotion.as_u64();
            let Some((path, principal)) = self.session_state.lock().await.cluster_principal.clone()
            else {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc_id)));
            };

            if request.client_id.is_empty()
                || request.client_id.len() > 256
                || request.client_secret.is_empty()
                || request.client_secret.len() > 256
            {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc_id)));
            }

            let mut records = self.client_credentials.lock().await;
            // Check the grant again under the credential lock used by local
            // membership operations and pairing reconciliation. No legacy
            // session, detached session or stale cluster grant may retire it.
            let authorized = tokio::task::spawn_blocking(move || {
                runtime::client::validate(&path, &principal).is_ok()
                    && runtime::renewal::enabled(&path).unwrap_or(false)
            })
            .await?;
            if !authorized {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc_id)));
            }

            let success = edit_runtime_client_credentials(
                &self.credentials_path,
                &self.client_credentials_events,
                &mut records,
                |state| retire_direct_pairing(state, &request.client_id, &request.client_secret),
            )?;
            if !success {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc_id)));
            }
            Ok(RpcResponse::FinalizeClusterClientPromotion.into())
        })
    }

    pub(super) fn set_cluster_client_label_rpc<'a>(
        &'a mut self,
        request: rieul_daemon_core::generated::rpc::SetClusterClientLabelReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            let proc = ProcId::SetClusterClientLabel.as_u64();
            let Some((path, principal)) = self.session_state.lock().await.cluster_principal.clone()
            else {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            };
            let result = async {
                let check_path = path.clone();
                let check_principal = principal.clone();
                let check = tokio::task::spawn_blocking(move || {
                    runtime::label::compatibility_check(&check_path, &check_principal)
                })
                .await
                .map_err(|_| RuntimeError::Storage)??;
                if let Some(check) = &check {
                    runtime::worker::verify_cluster_capability(check, ProcId::SetClusterClientLabel).await?;
                }
                tokio::task::spawn_blocking(move || {
                    runtime::label::register(&path, &principal, request.label.trim(), check.map(|plan| plan.head))
                })
                .await
                .map_err(|_| RuntimeError::Storage)?
            }
            .await;
            Ok(match result {
                Ok(history) => RpcResponse::SetClusterClientLabel(history).into(),
                Err(RuntimeError::Unauthorized) => UnaryRpcOutcome::Message(unauthorized_message(proc)),
                Err(RuntimeError::PrimaryUnavailable) => UnaryRpcOutcome::Message(error_message(
                    proc, "primary_unavailable", "Primary or an active member is unavailable",
                )),
                Err(RuntimeError::Conflict) => UnaryRpcOutcome::Message(error_message(
                    proc, "conflict", "Cluster history changed during compatibility check",
                )),
                Err(_) => UnaryRpcOutcome::Message(error_message(
                    proc, "invalid_state", "The client label or cluster state is not supported",
                )),
            })
        })
    }

    pub(super) fn renew_cluster_client_grant_rpc<'a>(
        &'a mut self,
        _: (),
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            let proc = ProcId::RenewClusterClientGrant.as_u64();
            let Some((path, principal)) = self.session_state.lock().await.cluster_principal.clone()
            else {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            };
            let result = async {
                let check_path = path.clone();
                let check_principal = principal.clone();
                let checked = tokio::task::spawn_blocking(move || {
                    runtime::renewal::compatibility_check(&check_path, &check_principal)
                })
                .await
                .map_err(|_| RuntimeError::Storage)??;
                if let Some(check) = &checked {
                    runtime::worker::verify_cluster_capability(check, ProcId::RenewClusterClientGrant).await?;
                }
                tokio::task::spawn_blocking(move || {
                    runtime::renewal::renew(&path, &principal, checked.map(|plan| plan.head))
                })
                .await
                .map_err(|_| RuntimeError::Storage)?
            }
            .await;
            Ok(match result {
                Ok(history) => RpcResponse::RenewClusterClientGrant(history).into(),
                Err(RuntimeError::Unauthorized) => {
                    UnaryRpcOutcome::Message(unauthorized_message(proc))
                }
                Err(RuntimeError::PrimaryUnavailable) => UnaryRpcOutcome::Message(error_message(
                    proc,
                    "primary_unavailable",
                    "Primary or an active member is unavailable",
                )),
                Err(RuntimeError::Conflict) => UnaryRpcOutcome::Message(error_message(
                    proc,
                    "conflict",
                    "Cluster history changed during compatibility check",
                )),
                Err(_) => UnaryRpcOutcome::Message(error_message(
                    proc,
                    "invalid_state",
                    "Cluster members must support same-grant renewal",
                )),
            })
        })
    }
}

fn retire_direct_pairing(state: &mut ClientCredentials, id: &str, secret: &str) -> (bool, bool) {
    // Compare the original secret even if that credential has expired: only
    // the holder of both credentials can retire the original pairing.
    // Fail closed if on-disk state contains duplicate IDs with different secrets.
    if state
        .clients
        .iter()
        .any(|record| record.client_id == id && !verify_client_secret(record, secret))
    {
        return (false, false);
    }
    let count = state.clients.len();
    state.clients.retain(|record| record.client_id != id);
    // Absent is success so an acknowledgement can be replayed, but a newly
    // re-paired client with a different secret is never removed by stale tabs.
    (true, state.clients.len() != count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retirement_matches_exact_secret_and_cannot_remove_reissued_pairing() {
        let old = issue_client_secret("Original", 10);
        let other = issue_client_secret("Other", 10);
        let id = old.client_id.clone();
        let current = reissue_client_secret(&old.record, "Replacement", 20);
        let mut state = ClientCredentials {
            clients: vec![current.record, other.record.clone()],
            ..Default::default()
        };
        assert_eq!(
            retire_direct_pairing(&mut state, &id, &old.client_secret),
            (false, false)
        );
        assert_eq!(state.clients.len(), 2);
        assert_eq!(
            retire_direct_pairing(&mut state, &id, &current.client_secret),
            (true, true)
        );
        assert_eq!(
            retire_direct_pairing(&mut state, &id, &current.client_secret),
            (true, false)
        );
        assert_eq!(state.clients, vec![other.record]);
    }
}
