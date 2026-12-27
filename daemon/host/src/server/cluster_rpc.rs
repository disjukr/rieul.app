//! Cluster RPC boundary. No cluster identity is created during server startup.
use super::*;
use crate::cluster::runtime::{self, Authorized, RuntimeError};
use rieul_daemon_core::generated::rpc::*;

pub(super) fn is_cluster_proc(proc: u64) -> bool {
    matches!(
        ProcId::from_u64(proc),
        Some(
            ProcId::AuthenticateClusterClient
                | ProcId::AuthenticateDetachedClient
                | ProcId::GetDetachedClientChallenge
                | ProcId::FinalizeClusterClientPromotion
                | ProcId::RenewClusterClientGrant
                | ProcId::SetClusterClientLabel
                | ProcId::ReadClusterJoinHistory
                | ProcId::ConfigureClusterJoinSync
                | ProcId::GetClusterRevocationIssues
                | ProcId::LeaveCluster
                | ProcId::GetClusterRemovalProof
                | ProcId::GetClusterPeerChallenge
                | ProcId::ExecuteClusterPeerRequest
                | ProcId::GetClusterState
                | ProcId::SubscribeClusterPeerActivity
                | ProcId::GetClusterHealth
                | ProcId::CreateCluster
                | ProcId::PrepareClusterJoin
                | ProcId::AdmitClusterMember
                | ProcId::FinishClusterJoin
                | ProcId::CancelClusterJoin
                | ProcId::RemoveClusterMember
                | ProcId::ReadClusterHistory
                | ProcId::PreparePrimaryTransfer
                | ProcId::SealPrimaryTransfer
                | ProcId::ActivateClusterPrimary
                | ProcId::ApplyClusterHistory
                | ProcId::BeginClusterClientAdoption
                | ProcId::CompleteClusterClientAdoption
                | ProcId::GetClusterClientAdoption
                | ProcId::AdoptClusterClient
                | ProcId::RevokeClusterClientGrant
        )
    )
}
// Bound nesting and item count before the generic CBOR decoder allocates/recurses.
pub(super) fn bounded_payload(bytes: &[u8]) -> bool {
    bytes.len() <= runtime::MAX_RPC_BYTES && bounded_cbor(bytes)
}

pub(super) fn bounded_cbor(bytes: &[u8]) -> bool {
    fn item(input: &[u8], at: &mut usize, depth: usize, budget: &mut usize) -> Option<()> {
        if depth > 16 || *budget == 0 {
            return None;
        }
        *budget -= 1;
        let header = *input.get(*at)?;
        *at += 1;
        let major = header >> 5;
        let ai = header & 31;
        let n = match ai {
            0..=23 => u64::from(ai),
            24..=27 => {
                let count = 1usize << (ai - 24);
                let end = at.checked_add(count)?;
                let encoded = input.get(*at..end)?;
                *at = end;
                encoded.iter().fold(0u64, |a, b| (a << 8) | u64::from(*b))
            }
            _ => return None,
        };
        match major {
            0 | 1 => {}
            2 | 3 => {
                let end = at.checked_add(usize::try_from(n).ok()?)?;
                input.get(*at..end)?;
                *at = end;
            }
            4 | 5 => {
                let count = n.checked_mul(if major == 5 { 2 } else { 1 })?;
                if count > *budget as u64 {
                    return None;
                }
                for _ in 0..count {
                    item(input, at, depth + 1, budget)?;
                }
            }
            7 if matches!(ai, 20..=22) => {}
            _ => return None,
        };
        Some(())
    }
    let mut at = 0;
    let mut budget = 24000;
    item(bytes, &mut at, 0, &mut budget).is_some() && at == bytes.len()
}
impl HostRpcHandler {
    pub(super) fn subscribe_cluster_peer_activity_rpc<'a>(
        &'a mut self,
        request: SubscribeClusterPeerActivityReq,
    ) -> RpcHandlerFuture<'a, Result<()>> {
        Box::pin(async move {
            let proc = ProcId::SubscribeClusterPeerActivity.as_u64();
            let mut changes = self.peer_activity.subscribe();
            let stream = self.response_stream();
            let mut send = stream.lock().await;
            let mut cursor = 0;
            let mut first = true;
            loop {
                if !self.cluster_health_authorized().await? {
                    write_reqres_message(
                        &mut send,
                        stream_error_message(proc, "unauthorized", "Access denied"),
                    )
                    .await?;
                    break;
                }
                let membership = match (
                    runtime::database_path(&self.config_path),
                    <[u8; 32]>::try_from(request.cluster_id.as_slice()),
                ) {
                    (Some(path), Ok(cluster)) => {
                        tokio::task::spawn_blocking(move || {
                            runtime::activity::members(&path, cluster)
                                .ok()
                                .map(|members| (cluster, members))
                        })
                        .await?
                    }
                    _ => None,
                };
                let Some((cluster, members)) = membership else {
                    write_reqres_message(
                        &mut send,
                        stream_error_message(proc, "invalid_state", "Cluster membership changed"),
                    )
                    .await?;
                    break;
                };
                let peers = changes
                    .borrow_and_update()
                    .read(cluster, &members, &mut cursor);
                let messages = if first {
                    first = false;
                    vec![stream_start_payload_message(
                        ClusterPeerActivityEvent::Snapshot { peers }.encode(),
                    )]
                } else {
                    peers
                        .into_iter()
                        .map(|peer| {
                            stream_chunk_payload_message(
                                ClusterPeerActivityEvent::Observed { peer }.encode(),
                            )
                        })
                        .collect()
                };
                tokio::time::timeout(Duration::from_secs(10), async {
                    for message in messages {
                        write_reqres_message(&mut send, message).await?;
                    }
                    Ok::<_, anyhow::Error>(())
                })
                .await??;
                tokio::select! {
                    result = changes.changed() => result?,
                    _ = tokio::time::sleep(Duration::from_secs(15)) => (),
                    _ = send.stopped() => break,
                }
            }
            Ok(())
        })
    }

    pub(super) fn get_cluster_health_rpc<'a>(
        &'a mut self,
        _: (),
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            let proc = ProcId::GetClusterHealth.as_u64();
            if !self.cluster_health_authorized().await? {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            }
            let path = runtime::database_path(&self.config_path)
                .ok_or_else(|| anyhow::anyhow!("cluster storage location unavailable"))?;
            let result = runtime::health::probe(path).await;
            if !self.cluster_health_authorized().await? {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            }
            Ok(match result {
                Ok(report) => {
                    for peer in &report.peers {
                        if !matches!(peer.status, ClusterPeerHealthStatus::Reachable) {
                            continue;
                        }
                        if let (Ok(cluster), Ok(admission)) = (
                            report.head.cluster_id.as_slice().try_into(),
                            peer.admission_id.as_slice().try_into(),
                        ) {
                            self.peer_activity.observe(cluster, admission);
                        }
                    }
                    RpcResponse::GetClusterHealth(report).into()
                }
                Err(RuntimeError::InvalidState) => UnaryRpcOutcome::Message(error_message(
                    proc,
                    "invalid_state",
                    "Daemon is not an active cluster member",
                )),
                Err(RuntimeError::Limit) => UnaryRpcOutcome::Message(error_message(
                    proc,
                    "limit_exceeded",
                    "Cluster health checks are busy",
                )),
                Err(_) => UnaryRpcOutcome::Message(error_message(
                    proc,
                    "failed",
                    "Cluster health could not be checked",
                )),
            })
        })
    }

    async fn cluster_health_authorized(&self) -> Result<bool> {
        let Some(client) = authenticated_client_id(&self.session_state).await else {
            return Ok(false);
        };
        {
            let state = self.session_state.lock().await;
            if state.detached_principal.is_some() {
                return Ok(false);
            }
            if state.cluster_principal.is_some() {
                return Ok(true); // authenticated_client_id revalidated this grant.
            }
        }
        // Don't run the mutating credential reconciliation used by membership
        // operations. Check only the live credential from disk.
        let records = load_client_credentials_or_default(&self.credentials_path)?;
        Ok(records.clients.iter().any(|record| {
            record.client_id == client && record.expires_at_unix > now_unix()
        }))
    }

    async fn cluster_call(&mut self, request: RpcRequest) -> Result<UnaryRpcOutcome> {
        let proc = request.proc_id().as_u64();
        let forwarding = runtime::peer::forwarding_payload(&request);
        let Some(client) = authenticated_client_id(&self.session_state).await else {
            return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
        };
        if load_runtime_client_credentials(&self.credentials_path, &self.client_credentials)
            .await
            .is_err()
        {
            return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
        }
        // Retain the credential guard through the transaction, serializing local
        // revocation with the operation. Expiry is rechecked inside the runtime.
        let records = self.client_credentials.clone().lock_owned().await;
        let (principal, detached) = {
            let state = self.session_state.lock().await;
            (state.cluster_principal.clone(), state.detached_principal.clone())
        };
        let record = records
            .clients
            .iter()
            .find(|r| r.client_id == client && r.expires_at_unix > now_unix());
        let expires_at_unix = if let Some((path, grant)) = principal.clone() {
            match tokio::task::spawn_blocking(move || runtime::client::validate(&path, &grant))
                .await?
            {
                Ok(expires) => expires,
                Err(_) => return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc))),
            }
        } else if let Some((path, subject)) = detached {
            // A detached credential remains a local pairing, not a member of
            // another cluster. It can set up local enrollment and manage this
            // daemon's own membership without relaying another cluster grant.
            if !matches!(&request,
                RpcRequest::GetClusterState(_)
                | RpcRequest::GetClusterRevocationIssues(_)
                | RpcRequest::ReadClusterHistory(_)
                | RpcRequest::CreateCluster(_)
                | RpcRequest::PrepareClusterJoin(_)
                | RpcRequest::ConfigureClusterJoinSync(_)
                | RpcRequest::FinishClusterJoin(_)
                | RpcRequest::CancelClusterJoin(_)
                | RpcRequest::LeaveCluster(_)
            ) {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            }
            match tokio::task::spawn_blocking(move || runtime::detached::expiry(&path, &subject)).await? {
                Ok(Some(expires)) => expires,
                _ => return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc))),
            }
        } else if let Some(record) = record {
            record.expires_at_unix
        } else {
            return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
        };
        let auth = Authorized {
            expires_at_unix,
            client_id: client.clone(),
            grant: principal.clone().map(|(_, grant)| grant),
            peer: None,
        };
        let path = runtime::database_path(&self.config_path)
            .ok_or_else(|| anyhow::anyhow!("cluster storage location unavailable"))?;
        let config = load_runtime_config(&self.config_path, &self.config_state).await?;
        let endpoint = format!("{}/rieul/rpc", pairing_daemon_url(&config));
        let forward_path = path.clone();
        let expires = auth.expires_at_unix;
        let result = tokio::task::spawn_blocking(move || {
            let active: Vec<_> = records
                .clients
                .iter()
                .filter(|r| r.expires_at_unix > now_unix())
                .map(|r| r.client_id.clone())
                .collect();
            let _credentials = records;
            runtime::reconcile_pairing_revocations(&path, &active)?;
            runtime::execute(&path, &auth, request, &endpoint)
        })
        .await
        .context("cluster runtime task failed")?;
        if matches!(result, Err(RuntimeError::PrimaryUnavailable)) {
            if let Some((inner, payload)) = forwarding {
                if expires <= now_unix() {
                    return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
                }
                load_runtime_client_credentials(&self.credentials_path, &self.client_credentials)
                    .await?;
                let records = self.client_credentials.clone().lock_owned().await;
                if principal.is_some() {
                    if !is_authenticated(&self.session_state).await {
                        return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
                    }
                } else if !records
                    .clients
                    .iter()
                    .any(|r| r.client_id == client && r.expires_at_unix > now_unix())
                {
                    return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
                }
                let forwarded = runtime::worker::forward(
                    forward_path,
                    inner,
                    payload,
                    principal
                        .as_ref()
                        .map(|(_, grant)| grant.origin())
                        .unwrap_or_else(|| ClusterOriginalPrincipal::LocalPairing {
                            client_id: client.clone(),
                        }),
                )
                .await;
                drop(records);
                return Ok(UnaryRpcOutcome::Message(match forwarded {
                    Ok(payload) => ok_payload_message(proc, payload),
                    Err(_) => error_message(
                        proc,
                        "primary_unavailable",
                        "Cluster management is pending primary connectivity",
                    ),
                }));
            }
        }
        match result {
            Ok(response) => Ok(response.into()),
            Err(RuntimeError::Unauthorized) => {
                Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)))
            }
            Err(error) => {
                let code = match error {
                    RuntimeError::InvalidProof => "invalid_proof",
                    RuntimeError::Conflict => "operation_conflict",
                    RuntimeError::PrimaryUnavailable => "primary_unavailable",
                    RuntimeError::AlreadyAffiliated => "already_affiliated",
                    RuntimeError::Retired => "retired",
                    RuntimeError::Limit => "limit_exceeded",
                    RuntimeError::InvalidState => "invalid_state",
                    _ => "failed",
                };
                Ok(UnaryRpcOutcome::Message(error_message(
                    proc,
                    code,
                    &format!("Cluster: {error:?}"),
                )))
            }
        }
    }
}
macro_rules! handler {
    ($fn:ident,$variant:ident,$req:ty) => {
        impl HostRpcHandler {
            pub(super) fn $fn<'a>(
                &'a mut self,
                request: $req,
            ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
                Box::pin(async move { self.cluster_call(RpcRequest::$variant(request)).await })
            }
        }
    };
}
handler!(
    get_cluster_removal_proof_rpc,
    GetClusterRemovalProof,
    ReadClusterHistoryReq
);
handler!(
    get_cluster_revocation_issues_rpc,
    GetClusterRevocationIssues,
    ()
);
handler!(leave_cluster_rpc, LeaveCluster, LeaveClusterReq);
handler!(
    configure_cluster_join_sync_rpc,
    ConfigureClusterJoinSync,
    ConfigureClusterJoinSyncReq
);
handler!(get_cluster_state_rpc, GetClusterState, ());
handler!(create_cluster_rpc, CreateCluster, CreateClusterReq);
handler!(
    prepare_cluster_join_rpc,
    PrepareClusterJoin,
    PrepareClusterJoinReq
);
handler!(
    admit_cluster_member_rpc,
    AdmitClusterMember,
    AdmitClusterMemberReq
);
handler!(
    finish_cluster_join_rpc,
    FinishClusterJoin,
    FinishClusterJoinReq
);
handler!(
    cancel_cluster_join_rpc,
    CancelClusterJoin,
    CancelClusterJoinReq
);
handler!(
    remove_cluster_member_rpc,
    RemoveClusterMember,
    RemoveClusterMemberReq
);
handler!(
    read_cluster_history_rpc,
    ReadClusterHistory,
    ReadClusterHistoryReq
);
handler!(
    prepare_primary_transfer_rpc,
    PreparePrimaryTransfer,
    PreparePrimaryTransferReq
);
handler!(
    seal_primary_transfer_rpc,
    SealPrimaryTransfer,
    SealPrimaryTransferReq
);
handler!(
    activate_cluster_primary_rpc,
    ActivateClusterPrimary,
    ActivateClusterPrimaryReq
);
handler!(
    apply_cluster_history_rpc,
    ApplyClusterHistory,
    ApplyClusterHistoryReq
);

#[cfg(test)]
mod tests {
    use super::super::desktop_rpc::tests::Fixture;
    use super::*;

    #[tokio::test]
    async fn cluster_health_is_authenticated_and_exact_peer_identity_fences_reachability() {
        let f = Fixture::new().await;
        assert!(matches!(
            f.unary(ProcId::GetClusterHealth, None).await,
            ReqResMessage::ResponseUnaryError { .. }
        ));
        f.authenticate().await;
        let (genesis, head, local_admission_id) = member(
            ClusterState::decode(
                &ok(&f, ProcId::CreateCluster, Some(CreateClusterReq {
                    operation_id: vec![1; 32],
                    confirmed: true,
                }.encode())).await
            ).unwrap()
        );
        let mut wrong = activity_stream(&f, vec![0; 32]).await;
        assert!(matches!(
            wrong.next().await.unwrap().unwrap(),
            ReqResMessage::ResponseStreamErrorEnd { .. } | ReqResMessage::ResponseUnaryError { .. }
        ));
        let report = ClusterHealth::decode(&ok(&f, ProcId::GetClusterHealth, None).await).unwrap();
        assert_eq!(report.head, head);
        assert_eq!(report.local_admission_id, local_admission_id);
        assert!(report.peers.is_empty());

        let cert = std::fs::read(f._dir.path().join("synthetic-cert.der")).unwrap();
        let client = web_transport_quinn::ClientBuilder::new()
            .with_server_certificates(vec![rustls::pki_types::CertificateDer::from(cert)])
            .unwrap();
        let cluster = head.cluster_id.try_into().unwrap();
        let mut target = ClusterMember {
            admission_id: local_admission_id,
            node_public_key: genesis.root_public_key.clone(),
            endpoint: genesis.root_endpoint,
        };
        assert!(matches!(
            runtime::health::check_peer(&client, cluster, &target).await,
            ClusterPeerHealthStatus::Reachable
        ));
        // Keep the same trusted TLS listener but pin a different cluster key.
        target.node_public_key[0] ^= 1;
        assert!(matches!(
            runtime::health::check_peer(&client, cluster, &target).await,
            ClusterPeerHealthStatus::Unverified
        ));
        drop(f);
        target.node_public_key = genesis.root_public_key;
        assert!(matches!(
            runtime::health::check_peer(&client, cluster, &target).await,
            ClusterPeerHealthStatus::Unreachable
        ));
    }

    #[tokio::test]
    async fn promotion_retires_only_the_proven_direct_pairing_after_cluster_login() {
        use ring::signature::{Ed25519KeyPair, KeyPair};
        use rieul_daemon_core::cbor::Value;

        let f = Fixture::new().await;
        f.authenticate().await;
        let direct = FinalizeClusterClientPromotionReq {
            client_id: f.client_id.clone(),
            client_secret: f.secret.clone(),
        };
        assert!(matches!(
            f.unary(ProcId::FinalizeClusterClientPromotion, Some(direct.encode())).await,
            ReqResMessage::ResponseUnaryError { .. }
        ));
        let other = issue_client_secret("independent pairing", now_unix());
        let mut records = load_client_credentials_or_default(&f.credentials_path).unwrap();
        records.clients.push(other.record.clone());
        save_client_credentials(&f.credentials_path, &records).unwrap();
        let state = ClusterState::decode(&ok(
            &f,
            ProcId::CreateCluster,
            Some(CreateClusterReq {
                operation_id: vec![1; 32],
                confirmed: true,
            }.encode()),
        ).await).unwrap();
        let (genesis, _, local_admission_id) = member(state);
        let pair = Ed25519KeyPair::from_seed_unchecked(&[91; 32]).unwrap();
        let challenge = ClusterClientAdoptionChallenge::decode(&ok(
            &f,
            ProcId::BeginClusterClientAdoption,
            Some(BeginClusterClientAdoptionReq {
                client_public_key: pair.public_key().as_ref().to_vec(),
            }.encode()),
        ).await).unwrap();
        let body = Value::Array(vec![
            Value::Text("rieul.cluster.client-possession.v1".into()),
            Value::Bytes(challenge.cluster_id.clone()),
            Value::Bytes(challenge.grant_id.clone()),
            Value::Bytes(challenge.issuer_admission_id.clone()),
            Value::Bytes(challenge.client_public_key.clone()),
            Value::U64(challenge.expires_at_unix as u64),
        ]).encode();
        let response = ClusterClientAdoptionState::decode(&ok(
            &f,
            ProcId::CompleteClusterClientAdoption,
            Some(CompleteClusterClientAdoptionReq {
                grant_id: challenge.grant_id.clone(),
                client_proof: pair.sign(&body).as_ref().to_vec(),
            }.encode()),
        ).await).unwrap();
        let ClusterClientAdoptionState::Accepted { history } = response else {
            panic!("single-node adoption did not complete")
        };
        let session = f._client.connect(url::Url::parse(&genesis.root_endpoint).unwrap()).await.unwrap();
        let ReqResMessage::ResponseUnaryOk { payload: Some(bytes) } =
            raw_join_call(&session, ProcId::GetClusterPeerChallenge, None).await
        else {
            panic!("missing peer challenge");
        };
        let nonce = ClusterPeerChallenge::decode(&bytes).unwrap();
        let mut proof = AuthenticateClusterClientReq {
            known_head: history.head,
            server_admission_id: local_admission_id,
            server_public_key: genesis.root_public_key,
            grant_id: challenge.grant_id,
            client_public_key: pair.public_key().as_ref().to_vec(),
            nonce: nonce.nonce,
            connection_id: nonce.connection_id,
            signature: Vec::new(),
        };
        proof.signature = pair.sign(&runtime::client::proof_body(&proof).unwrap()).as_ref().to_vec();
        assert!(matches!(
            raw_join_call(&session, ProcId::AuthenticateClusterClient, Some(proof.encode())).await,
            ReqResMessage::ResponseUnaryOk { .. }
        ));
        assert!(matches!(
            raw_join_call(&session, ProcId::FinalizeClusterClientPromotion, Some(direct.encode())).await,
            ReqResMessage::ResponseUnaryError { .. }
        ), "live proof alone must not retire a direct credential before renewal activation");
        let path = runtime::database_path(&f._dir.path().join("rieul.yaml")).unwrap();
        let (principal, _) = runtime::client::authenticate(&path, &proof).unwrap();
        assert!(matches!(
            runtime::renewal::renew(&path, &principal, Some([0; 32])),
            Err(RuntimeError::Conflict),
        ));
        let ReqResMessage::ResponseUnaryOk { payload: Some(bytes) } =
            raw_join_call(&session, ProcId::RenewClusterClientGrant, None).await
        else {
            panic!("single-node renewal activation failed");
        };
        let renewed = ClusterHistory::decode(&bytes).unwrap();
        assert_eq!(renewed.head.sequence, proof.known_head.sequence + 1);
        let change = &renewed.entries.last().unwrap().mutation;
        assert_eq!(change[0], 5);
        assert_eq!(&change[1..33], proof.grant_id.as_slice());
        assert!(matches!(
            raw_join_call(&session, ProcId::RenewClusterClientGrant, None).await,
            ReqResMessage::ResponseUnaryOk { payload: Some(replay) } if replay == bytes
        ));
        let label = SetClusterClientLabelReq { label: "Chrome on Windows".into() };
        assert!(matches!(
            f.unary(ProcId::SetClusterClientLabel, Some(label.encode())).await,
            ReqResMessage::ResponseUnaryError { .. }
        ), "a direct session must not label a cluster grant");
        assert!(matches!(
            runtime::label::register(&path, &principal, &label.label, Some([0; 32])),
            Err(RuntimeError::Conflict),
        ));
        assert!(matches!(
            runtime::label::register(&path, &principal, "bad\0label", None),
            Err(RuntimeError::InvalidState),
        ));
        let ReqResMessage::ResponseUnaryOk { payload: Some(named) } =
            raw_join_call(&session, ProcId::SetClusterClientLabel, Some(label.encode())).await
        else {
            panic!("verified primary should accept this grant's label")
        };
        let named_history = ClusterHistory::decode(&named).unwrap();
        assert_eq!(named_history.head.sequence, renewed.head.sequence + 1);
        let change = &named_history.entries.last().unwrap().mutation;
        assert_eq!(change[0], 6);
        assert_eq!(&change[1..33], proof.grant_id.as_slice());
        assert_eq!(&change[33..], label.label.as_bytes());
        let changed_label = SetClusterClientLabelReq { label: "Other label".into() };
        assert!(matches!(
            raw_join_call(&session, ProcId::SetClusterClientLabel, Some(changed_label.encode())).await,
            ReqResMessage::ResponseUnaryOk { payload: Some(replay) } if replay == named
        ), "registration may not overwrite a label or consume additional journal entries");
        let wrong = FinalizeClusterClientPromotionReq {
            client_id: other.client_id,
            client_secret: direct.client_secret.clone(),
        };
        assert!(matches!(
            raw_join_call(&session, ProcId::FinalizeClusterClientPromotion, Some(wrong.encode())).await,
            ReqResMessage::ResponseUnaryError { .. }
        ));
        for _ in 0..2 {
            assert!(matches!(
                raw_join_call(&session, ProcId::FinalizeClusterClientPromotion, Some(direct.encode())).await,
                ReqResMessage::ResponseUnaryOk { .. }
            ));
        }
        assert_eq!(
            load_client_credentials_or_default(&f.credentials_path).unwrap().clients,
            vec![other.record]
        );
        assert!(matches!(
            raw_join_call(&session, ProcId::GetDaemonEnvironment, None).await,
            ReqResMessage::ResponseUnaryOk { .. }
        ));
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if f.session.open_bi().await.is_err() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        }).await.expect("retired legacy session should close");
    }
    async fn ok(f: &Fixture, proc: ProcId, bytes: Option<Vec<u8>>) -> Vec<u8> {
        match f.unary(proc, bytes).await {
            ReqResMessage::ResponseUnaryOk {
                payload: Some(bytes),
            } => bytes,
            other => panic!("{proc:?}: {other:?}"),
        }
    }
    async fn activity_stream(f: &Fixture, cluster_id: Vec<u8>) -> ReqResMessageReader {
        let (mut send, recv) = f.session.open_bi().await.unwrap();
        send.write_all(
            &ReqResMessage::RequestUnary {
                proc_id: ProcId::SubscribeClusterPeerActivity.as_u64(),
                payload: Some(SubscribeClusterPeerActivityReq { cluster_id }.encode()),
            }
            .encode(),
        )
        .await
        .unwrap();
        send.finish().unwrap();
        ReqResMessageReader::new(recv)
    }

    async fn activity_event(stream: &mut ReqResMessageReader) -> ClusterPeerActivityEvent {
        match stream.next().await.unwrap().unwrap() {
            ReqResMessage::ResponseStreamStart {
                payload: Some(bytes),
            }
            | ReqResMessage::ResponseStreamChunk { payload: bytes } => {
                ClusterPeerActivityEvent::decode(&bytes).unwrap()
            }
            other => panic!("{other:?}"),
        }
    }

    async fn get(f: &Fixture) -> ClusterState {
        ClusterState::decode(&ok(f, ProcId::GetClusterState, None).await).unwrap()
    }
    async fn history(f: &Fixture, cluster: Vec<u8>) -> ClusterHistory {
        ClusterHistory::decode(
            &ok(
                f,
                ProcId::ReadClusterHistory,
                Some(
                    ReadClusterHistoryReq {
                        cluster_id: cluster,
                    }
                    .encode(),
                ),
            )
            .await,
        )
        .unwrap()
    }
    fn member(state: ClusterState) -> (ClusterGenesis, ClusterHead, Vec<u8>) {
        match state {
            ClusterState::Member {
                genesis,
                head,
                local_admission_id,
                ..
            } => (genesis, head, local_admission_id),
            other => panic!("{other:?}"),
        }
    }
    struct BrowserPairingNotifier(PathBuf);
    impl PairingNotifier for BrowserPairingNotifier {
        fn confirm_pairing_request(
            &self,
            _: PairingConfirmationRequest,
        ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + '_>> {
            Box::pin(async { Ok(()) })
        }
        fn notify_pairing_code(
            &self,
            n: PairingCodeNotification,
        ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + '_>> {
            Box::pin(async move {
                std::fs::write(&self.0, n.pairing_code)?;
                Ok(())
            })
        }
    }
    struct FixtureProcess(std::process::Child);
    impl Drop for FixtureProcess {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    fn spawn_browser_fixture(root: &std::path::Path) -> FixtureProcess {
        FixtureProcess(
            std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "browser_cluster_fixture_process",
                    "--ignored",
                    "--nocapture",
                ])
                .env("RIEUL_CLUSTER_FIXTURE_ROOT", root)
                .env("SSL_CERT_FILE", root.join("peer-roots.pem"))
                .env("SSL_CERT_DIR", root.join("empty-roots"))
                .spawn()
                .unwrap(),
        )
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "child process for isolated browser fixture only"]
    async fn browser_cluster_fixture_process() {
        let root = PathBuf::from(
            std::env::var_os("RIEUL_CLUSTER_FIXTURE_ROOT").expect("fixture root required"),
        );
        let code = root.join("pairing-code");
        let a = Fixture::persistent(
            root.join("a"),
            Arc::new(BrowserPairingNotifier(code.clone())),
        )
        .await;
        let b = Fixture::persistent(
            root.join("b"),
            Arc::new(BrowserPairingNotifier(code.clone())),
        )
        .await;
        a.authenticate().await;
        b.authenticate().await;
        if matches!(get(&a).await, ClusterState::Unaffiliated) {
            let state = ClusterState::decode(
                &ok(
                    &a,
                    ProcId::CreateCluster,
                    Some(
                        CreateClusterReq {
                            operation_id: vec![1; 32],
                            confirmed: true,
                        }
                        .encode(),
                    ),
                )
                .await,
            )
            .unwrap();
            let (genesis, head, _) = member(state);
            let consent = ClusterJoinConsent::decode(
                &ok(
                    &b,
                    ProcId::PrepareClusterJoin,
                    Some(
                        PrepareClusterJoinReq {
                            operation_id: vec![2; 32],
                            genesis: genesis.clone(),
                            confirmed: true,
                        }
                        .encode(),
                    ),
                )
                .await,
            )
            .unwrap();
            ok(
                &a,
                ProcId::AdmitClusterMember,
                Some(
                    AdmitClusterMemberReq {
                        operation_id: vec![3; 32],
                        expected_management_epoch: 1,
                        consent,
                    }
                    .encode(),
                ),
            )
            .await;
            ok(
                &b,
                ProcId::FinishClusterJoin,
                Some(
                    FinishClusterJoinReq {
                        operation_id: vec![2; 32],
                        history: history(&a, head.cluster_id).await,
                    }
                    .encode(),
                ),
            )
            .await;
        }
        let (genesis, _, _) = member(get(&a).await);
        let ClusterState::Member {
            members,
            local_admission_id,
            ..
        } = get(&b).await
        else {
            panic!()
        };
        let endpoint = members
            .iter()
            .find(|m| m.admission_id == local_admission_id)
            .unwrap()
            .endpoint
            .clone();
        // rustls-native-certs scopes this override to the child; it never reads
        // or modifies the user's keychain/system trust with these variables set.
        std::fs::create_dir_all(root.join("empty-roots")).unwrap();
        let roots = root.join("peer-roots.pem");
        assert_eq!(
            std::env::var_os("SSL_CERT_FILE").unwrap(),
            roots.as_os_str()
        );
        std::fs::write(&roots, "").unwrap();
        async fn tls_probe(url: &str) -> Result<web_transport_quinn::Session> {
            let client = web_transport_quinn::ClientBuilder::new().with_system_roots()?;
            Ok(tokio::time::timeout(
                Duration::from_secs(5),
                client.connect(web_transport_quinn::proto::ConnectRequest::new(
                    url::Url::parse(url)?,
                )),
            )
            .await??)
        }
        let rejected = tls_probe(&genesis.root_endpoint).await.unwrap_err();
        assert!(
            format!("{rejected:?}").contains("UnknownIssuer"),
            "expected certificate rejection, got {rejected:?}"
        );
        let pem = ["a", "b"]
            .iter()
            .map(|node| {
                std::fs::read_to_string(root.join(node).join("synthetic-cert.pem")).unwrap()
            })
            .collect::<Vec<_>>()
            .join("\n");
        std::fs::write(&roots, pem).unwrap();
        tls_probe(&genesis.root_endpoint)
            .await
            .unwrap()
            .close(0, b"trusted TLS probe complete");
        let unrelated = Fixture::new().await;
        let address = load_or_default(&unrelated._dir.path().join("rieul.yaml"))
            .unwrap()
            .listen_addr;
        let rejected = tls_probe(&format!("https://{address}/rieul/rpc"))
            .await
            .unwrap_err();
        assert!(
            format!("{rejected:?}").contains("invalid peer certificate")
                && (format!("{rejected:?}").contains("UnknownIssuer")
                    || format!("{rejected:?}").contains("BadSignature")),
            "expected unrelated certificate rejection, got {rejected:?}"
        );
        drop(unrelated);
        let metadata = serde_json::to_vec(&serde_json::json!({
            "a":genesis.root_endpoint, "b":endpoint,
            "certificateHashes":[a.certificate_hash,b.certificate_hash],
            "codeFile":code, "pid":std::process::id(),
            "restartRequest":root.join("restart-request"), "readyFile":root.join("browser.json")
        }))
        .unwrap();
        std::fs::write(root.join("browser-next.json"), metadata).unwrap();
        std::fs::rename(root.join("browser-next.json"), root.join("browser.json")).unwrap();
        // The child owns both synthetic servers. Restart kills actual processes,
        // not just a WebTransport object; persisted keys/log/port survive.
        let trust = web_transport_quinn::ClientBuilder::new()
            .with_server_certificates(vec![
                rustls::pki_types::CertificateDer::from(
                    std::fs::read(root.join("a/synthetic-cert.der")).unwrap(),
                ),
                rustls::pki_types::CertificateDer::from(
                    std::fs::read(root.join("b/synthetic-cert.der")).unwrap(),
                ),
            ])
            .unwrap();
        loop {
            for node in [&a, &b] {
                let _ = runtime::worker::tick(
                    &runtime::database_path(&node._dir.path().join("rieul.yaml")).unwrap(),
                    &trust,
                )
                .await;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "requires installed Chrome and isolated Vite/browser fixture"]
    async fn browser_cluster_pairing_adoption_and_second_node_access() {
        let dir = tempfile::tempdir().unwrap();
        let fixture = dir.path().join("browser.json");
        let mut child = spawn_browser_fixture(dir.path());
        tokio::time::timeout(Duration::from_secs(20), async {
            while !fixture.exists() {
                assert!(
                    child.0.try_wait().unwrap().is_none(),
                    "fixture exited before ready"
                );
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
        let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../scripts/testing/cluster-browser.mjs");
        let mut browser = FixtureProcess(
            std::process::Command::new("node")
                .arg(script)
                .arg(&fixture)
                .spawn()
                .unwrap(),
        );
        let result = tokio::time::timeout(Duration::from_secs(120), async {
            loop {
                if let Some(status) = browser.0.try_wait().unwrap() {
                    break status;
                }
                let request = dir.path().join("restart-request");
                if request.exists() {
                    std::fs::remove_file(&request).unwrap();
                    child.0.kill().unwrap();
                    child.0.wait().unwrap();
                    std::fs::remove_file(&fixture).unwrap();
                    child = spawn_browser_fixture(dir.path());
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
        assert!(result.success());
    }
    async fn raw_join_call(
        session: &web_transport_quinn::Session,
        proc: ProcId,
        payload: Option<Vec<u8>>,
    ) -> ReqResMessage {
        let (mut send, mut recv) = session.open_bi().await.unwrap();
        send.write_all(
            &ReqResMessage::RequestUnary {
                proc_id: proc.as_u64(),
                payload,
            }
            .encode(),
        )
        .await
        .unwrap();
        send.finish().unwrap();
        ReqResMessage::decode_sequence(
            &recv
                .read_to_end(runtime::MAX_RPC_BYTES + 4096)
                .await
                .unwrap(),
        )
        .unwrap()
        .remove(0)
    }
    async fn blocked_import_survives_disconnect(
        f: &Fixture,
        session: &web_transport_quinn::Session,
        history: ClusterHistory,
        expected_baseline: usize,
    ) {
        // The preceding response can arrive before its detached operation drops
        // its guard. Wait for the scenario's known persistent guards first.
        tokio::time::timeout(Duration::from_secs(2), async {
            while f.gate.active() != expected_baseline {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let path = runtime::database_path(&f._dir.path().join("rieul.yaml")).unwrap();
        let mut writer = rusqlite::Connection::open(path).unwrap();
        let held = writer
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        let baseline = f.gate.active();
        let (mut send, recv) = session.open_bi().await.unwrap();
        send.write_all(
            &ReqResMessage::RequestUnary {
                proc_id: ProcId::ApplyClusterHistory.as_u64(),
                payload: Some(ApplyClusterHistoryReq { history }.encode()),
            }
            .encode(),
        )
        .await
        .unwrap();
        send.finish().unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while f.gate.active() <= baseline {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        session.close(0, b"disconnect during blocked mutation");
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(
            f.gate.active() > 0,
            "admitted blocking operation retains its guard"
        );
        assert!(f.gate.begin_drain().is_none());
        held.rollback().unwrap();
        drop(recv);
        tokio::time::timeout(Duration::from_secs(3), async {
            while f.gate.active() != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(f.gate.begin_drain().is_some());
    }
    #[tokio::test]
    async fn paired_disconnect_does_not_release_drain_before_blocking_operation_finishes() {
        tokio::time::timeout(Duration::from_secs(10), async {
            let f = Fixture::new().await;
            f.authenticate().await;
            let state = ClusterState::decode(
                &ok(
                    &f,
                    ProcId::CreateCluster,
                    Some(
                        CreateClusterReq {
                            operation_id: vec![1; 32],
                            confirmed: true,
                        }
                        .encode(),
                    ),
                )
                .await,
            )
            .unwrap();
            let (_, head, _) = member(state);
            let history = history(&f, head.cluster_id).await;
            blocked_import_survives_disconnect(&f, &f.session, history, 0).await;
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn actual_webtransport_join_sync_is_consent_bound_and_never_authenticates_session() {
        tokio::time::timeout(Duration::from_secs(25), async {
            for cancel in [false, true] {
                let a = Fixture::new().await;
                let b = Fixture::new().await;
                a.authenticate().await;
                b.authenticate().await;
                let initial = ClusterState::decode(
                    &ok(
                        &a,
                        ProcId::CreateCluster,
                        Some(
                            CreateClusterReq {
                                operation_id: vec![1; 32],
                                confirmed: true,
                            }
                            .encode(),
                        ),
                    )
                    .await,
                )
                .unwrap();
                let (g, head, _) = member(initial);
                let c = ClusterJoinConsent::decode(
                    &ok(
                        &b,
                        ProcId::PrepareClusterJoin,
                        Some(
                            PrepareClusterJoinReq {
                                operation_id: vec![2; 32],
                                genesis: g.clone(),
                                confirmed: true,
                            }
                            .encode(),
                        ),
                    )
                    .await,
                )
                .unwrap();
                let bootstrap = history(&a, head.cluster_id.clone()).await;
                let mut wrong = bootstrap.clone();
                wrong.genesis.nonce[0] ^= 1;
                assert!(matches!(
                    b.unary(
                        ProcId::ConfigureClusterJoinSync,
                        Some(
                            ConfigureClusterJoinSyncReq {
                                operation_id: vec![2; 32],
                                bootstrap_history: wrong
                            }
                            .encode()
                        )
                    )
                    .await,
                    ReqResMessage::ResponseUnaryError { .. }
                ));
                ok(
                    &b,
                    ProcId::ConfigureClusterJoinSync,
                    Some(
                        ConfigureClusterJoinSyncReq {
                            operation_id: vec![2; 32],
                            bootstrap_history: bootstrap,
                        }
                        .encode(),
                    ),
                )
                .await;
                let path = runtime::database_path(&b._dir.path().join("rieul.yaml")).unwrap();
                let public: [u8; 32] = g.root_public_key.clone().try_into().unwrap();
                assert!(
                    runtime::worker::join_exchange(&a._client, &path, public, &g.root_endpoint)
                        .await
                        .is_err()
                );
                assert!(matches!(get(&b).await, ClusterState::Joining { .. }));
                ok(
                    &a,
                    ProcId::AdmitClusterMember,
                    Some(
                        AdmitClusterMemberReq {
                            operation_id: vec![3; 32],
                            expected_management_epoch: 1,
                            consent: c,
                        }
                        .encode(),
                    ),
                )
                .await;
                let session = a
                    ._client
                    .connect(web_transport_quinn::proto::ConnectRequest::new(
                        url::Url::parse(&g.root_endpoint).unwrap(),
                    ))
                    .await
                    .unwrap();
                let challenge =
                    match raw_join_call(&session, ProcId::GetClusterPeerChallenge, None).await {
                        ReqResMessage::ResponseUnaryOk {
                            payload: Some(bytes),
                        } => ClusterPeerChallenge::decode(&bytes).unwrap(),
                        x => panic!("{x:?}"),
                    };
                let request = runtime::join::sign(&path, public, &challenge).unwrap();
                let response = raw_join_call(
                    &session,
                    ProcId::ReadClusterJoinHistory,
                    Some(request.encode()),
                )
                .await;
                let h = match response {
                    ReqResMessage::ResponseUnaryOk {
                        payload: Some(bytes),
                    } => ClusterHistory::decode(&bytes).unwrap(),
                    x => panic!("{x:?}"),
                };
                assert!(matches!(
                    raw_join_call(
                        &session,
                        ProcId::ReadClusterJoinHistory,
                        Some(request.encode())
                    )
                    .await,
                    ReqResMessage::ResponseUnaryError { .. }
                ));
                assert!(matches!(
                    raw_join_call(
                        &session,
                        ProcId::ReadClusterHistory,
                        Some(
                            ReadClusterHistoryReq {
                                cluster_id: head.cluster_id
                            }
                            .encode()
                        )
                    )
                    .await,
                    ReqResMessage::ResponseUnaryError { .. }
                ));
                session.close(0, b"fixture complete");
                if cancel {
                    ok(
                        &b,
                        ProcId::CancelClusterJoin,
                        Some(
                            CancelClusterJoinReq {
                                operation_id: vec![2; 32],
                            }
                            .encode(),
                        ),
                    )
                    .await;
                    assert!(matches!(
                        b.unary(
                            ProcId::FinishClusterJoin,
                            Some(
                                FinishClusterJoinReq {
                                    operation_id: vec![2; 32],
                                    history: h
                                }
                                .encode()
                            )
                        )
                        .await,
                        ReqResMessage::ResponseUnaryError { .. }
                    ));
                    assert!(
                        runtime::worker::join_exchange(&a._client, &path, public, &g.root_endpoint)
                            .await
                            .is_err()
                    );
                    assert!(matches!(get(&b).await, ClusterState::RemovalPending { .. }));
                } else {
                    runtime::worker::tick(&path, &a._client).await.unwrap();
                    assert!(matches!(get(&b).await, ClusterState::Member { .. }));
                }
            }
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn actual_webtransport_leave_waits_for_primary_and_recovers_lost_remove_response() {
        use rieul_daemon_core::cbor::Value;
        use ring::signature::{Ed25519KeyPair, KeyPair};
        tokio::time::timeout(Duration::from_secs(25), async {
            for lose_response in [false, true] {
                let a = Fixture::new().await;
                let b = Fixture::new().await;
                a.authenticate().await;
                b.authenticate().await;
                let created = ClusterState::decode(
                    &ok(
                        &a,
                        ProcId::CreateCluster,
                        Some(
                            CreateClusterReq {
                                operation_id: vec![1; 32],
                                confirmed: true,
                            }
                            .encode(),
                        ),
                    )
                    .await,
                )
                .unwrap();
                let (genesis, head, _) = member(created);
                let consent = ClusterJoinConsent::decode(
                    &ok(
                        &b,
                        ProcId::PrepareClusterJoin,
                        Some(
                            PrepareClusterJoinReq {
                                operation_id: vec![2; 32],
                                genesis,
                                confirmed: true,
                            }
                            .encode(),
                        ),
                    )
                    .await,
                )
                .unwrap();
                let admission = consent.admission_id.clone();
                ok(
                    &a,
                    ProcId::AdmitClusterMember,
                    Some(
                        AdmitClusterMemberReq {
                            operation_id: vec![3; 32],
                            expected_management_epoch: 1,
                            consent,
                        }
                        .encode(),
                    ),
                )
                .await;
                ok(
                    &b,
                    ProcId::FinishClusterJoin,
                    Some(
                        FinishClusterJoinReq {
                            operation_id: vec![2; 32],
                            history: history(&a, head.cluster_id).await,
                        }
                        .encode(),
                    ),
                )
                .await;
                let pair = Ed25519KeyPair::from_seed_unchecked(&[81; 32]).unwrap();
                let challenge = ClusterClientAdoptionChallenge::decode(&ok(
                    &a,
                    ProcId::BeginClusterClientAdoption,
                    Some(BeginClusterClientAdoptionReq {
                        client_public_key: pair.public_key().as_ref().to_vec(),
                    }.encode()),
                ).await).unwrap();
                let body = Value::Array(vec![
                    Value::Text("rieul.cluster.client-possession.v1".into()),
                    Value::Bytes(challenge.cluster_id.clone()),
                    Value::Bytes(challenge.grant_id.clone()),
                    Value::Bytes(challenge.issuer_admission_id.clone()),
                    Value::Bytes(challenge.client_public_key.clone()),
                    Value::U64(challenge.expires_at_unix as u64),
                ]).encode();
                let ClusterClientAdoptionState::Accepted { history: approved } =
                    ClusterClientAdoptionState::decode(&ok(
                        &a,
                        ProcId::CompleteClusterClientAdoption,
                        Some(CompleteClusterClientAdoptionReq {
                            grant_id: challenge.grant_id.clone(),
                            client_proof: pair.sign(&body).as_ref().to_vec(),
                        }.encode()),
                    ).await).unwrap()
                else { panic!("grant was not accepted") };
                let (_, _, local_admission) = member(get(&b).await);
                let ClusterState::Member { members, .. } = get(&b).await else { panic!() };
                let target = members.iter().find(|member| member.admission_id == local_admission).unwrap();
                let leave = LeaveClusterReq {
                    operation_id: vec![4; 32],
                };
                assert!(matches!(
                    a.unary(ProcId::LeaveCluster, Some(leave.encode())).await,
                    ReqResMessage::ResponseUnaryError { .. }
                ));
                let pending = ok(&b, ProcId::LeaveCluster, Some(leave.encode())).await;
                assert!(matches!(
                    ClusterState::decode(&pending).unwrap(),
                    ClusterState::Leaving { .. }
                ));
                assert_eq!(
                    ok(&b, ProcId::LeaveCluster, Some(leave.encode())).await,
                    pending
                );
                let path = runtime::database_path(&b._dir.path().join("rieul.yaml")).unwrap();
                assert!(runtime::worker::tick(&path, &b._client).await.is_err());
                assert!(matches!(get(&b).await, ClusterState::Leaving { .. }));
                if lose_response {
                    // Commit at the primary but deliberately never apply the
                    // returned entry at B, modeling response loss/restart.
                    ok(
                        &a,
                        ProcId::RemoveClusterMember,
                        Some(
                            RemoveClusterMemberReq {
                                operation_id: leave.operation_id.clone(),
                                expected_management_epoch: 1,
                                admission_id: admission,
                            }
                            .encode(),
                        ),
                    )
                    .await;
                }
                runtime::worker::tick(&path, &a._client).await.unwrap();
                assert!(matches!(get(&b).await, ClusterState::Removed { .. }));
                assert!(matches!(
                    ClusterState::decode(&ok(&b, ProcId::LeaveCluster, Some(leave.encode())).await)
                        .unwrap(),
                    ClusterState::Removed { .. }
                ));
                assert!(matches!(
                    b.unary(
                        ProcId::LeaveCluster,
                        Some(
                            LeaveClusterReq {
                                operation_id: vec![5; 32]
                            }
                            .encode()
                        )
                    )
                    .await,
                    ReqResMessage::ResponseUnaryError { .. }
                ));
                assert_eq!(member(get(&a).await).1.sequence, 3);
                let session = b._client.connect(url::Url::parse(&target.endpoint).unwrap()).await.unwrap();
                // A normal cluster auth attempt fails on the same connection,
                // but must not rate-limit or consume its detached nonce.
                assert!(matches!(
                    raw_join_call(&session, ProcId::GetClusterPeerChallenge, None).await,
                    ReqResMessage::ResponseUnaryError { .. }
                ));
                let ReqResMessage::ResponseUnaryOk { payload: Some(bytes) } = raw_join_call(
                    &session,
                    ProcId::GetDetachedClientChallenge,
                    Some(GetDetachedClientChallengeReq {
                        cluster_id: approved.head.cluster_id.clone(),
                        admission_id: target.admission_id.clone(),
                    }.encode()),
                ).await else { panic!("missing detached challenge") };
                let nonce = ClusterPeerChallenge::decode(&bytes).unwrap();
                let mut proof = AuthenticateClusterClientReq {
                    known_head: approved.head,
                    server_admission_id: target.admission_id.clone(),
                    server_public_key: target.node_public_key.clone(),
                    grant_id: challenge.grant_id,
                    client_public_key: pair.public_key().as_ref().to_vec(),
                    nonce: nonce.nonce,
                    connection_id: nonce.connection_id,
                    signature: Vec::new(),
                };
                proof.signature = pair.sign(&runtime::client::proof_body(&proof).unwrap()).as_ref().to_vec();
                assert!(matches!(
                    raw_join_call(&session, ProcId::AuthenticateDetachedClient, Some(proof.encode())).await,
                    ReqResMessage::ResponseUnaryOk { .. }
                ));
                assert!(matches!(
                    raw_join_call(&session, ProcId::GetDaemonEnvironment, None).await,
                    ReqResMessage::ResponseUnaryOk { .. }
                ));
                assert!(matches!(
                    raw_join_call(&session, ProcId::RenewClientCredential, None).await,
                    ReqResMessage::ResponseUnaryOk { .. }
                ));
                let rows = runtime::detached::clients(&path).unwrap();
                assert_eq!(rows.len(), 1);
                assert!(matches!(
                    b.unary(
                        ProcId::RemoveClient,
                        Some(RemoveClientReq { client_id: rows[0].client_id.clone() }.encode()),
                    ).await,
                    ReqResMessage::ResponseUnaryOk { payload: None }
                ));
                tokio::time::timeout(Duration::from_secs(2), session.closed())
                    .await.expect("removing a detached pairing closes its existing session");
                ok(
                    &b,
                    ProcId::CreateCluster,
                    Some(
                        CreateClusterReq {
                            operation_id: vec![6; 32],
                            confirmed: true,
                        }
                        .encode(),
                    ),
                )
                .await;
                assert!(matches!(
                    b.unary(ProcId::LeaveCluster, Some(leave.encode())).await,
                    ReqResMessage::ResponseUnaryError { .. }
                ));
                assert!(matches!(get(&b).await, ClusterState::Member { .. }));
            }
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn actual_webtransport_discovers_transferred_primary_after_old_primary_stops() {
        tokio::time::timeout(Duration::from_secs(25), async {
            let a = Fixture::new().await;
            let b = Fixture::new().await;
            let c = Fixture::new().await;
            for f in [&a, &b, &c] {
                f.authenticate().await;
            }
            let initial = ClusterState::decode(
                &ok(
                    &a,
                    ProcId::CreateCluster,
                    Some(
                        CreateClusterReq {
                            operation_id: vec![101; 32],
                            confirmed: true,
                        }
                        .encode(),
                    ),
                )
                .await,
            )
            .unwrap();
            let (genesis, head, _) = member(initial);
            for (f, operation) in [(&b, 102), (&c, 104)] {
                let consent = ClusterJoinConsent::decode(
                    &ok(
                        f,
                        ProcId::PrepareClusterJoin,
                        Some(
                            PrepareClusterJoinReq {
                                operation_id: vec![operation; 32],
                                genesis: genesis.clone(),
                                confirmed: true,
                            }
                            .encode(),
                        ),
                    )
                    .await,
                )
                .unwrap();
                ok(
                    &a,
                    ProcId::AdmitClusterMember,
                    Some(
                        AdmitClusterMemberReq {
                            operation_id: vec![operation + 1; 32],
                            expected_management_epoch: 1,
                            consent,
                        }
                        .encode(),
                    ),
                )
                .await;
                ok(
                    f,
                    ProcId::FinishClusterJoin,
                    Some(
                        FinishClusterJoinReq {
                            operation_id: vec![operation; 32],
                            history: history(&a, head.cluster_id.clone()).await,
                        }
                        .encode(),
                    ),
                )
                .await;
            }
            let before = history(&a, head.cluster_id.clone()).await;
            ok(
                &b,
                ProcId::ApplyClusterHistory,
                Some(
                    ApplyClusterHistoryReq {
                        history: before.clone(),
                    }
                    .encode(),
                ),
            )
            .await;
            let acceptance = ClusterTransferAcceptance::decode(
                &ok(
                    &b,
                    ProcId::PreparePrimaryTransfer,
                    Some(
                        PreparePrimaryTransferReq {
                            operation_id: vec![106; 32],
                            expected_head: before.head.clone(),
                        }
                        .encode(),
                    ),
                )
                .await,
            )
            .unwrap();
            ok(
                &a,
                ProcId::SealPrimaryTransfer,
                Some(SealPrimaryTransferReq { acceptance }.encode()),
            )
            .await;
            let transferred = history(&a, head.cluster_id).await;
            ok(
                &b,
                ProcId::ActivateClusterPrimary,
                Some(
                    ActivateClusterPrimaryReq {
                        operation_id: vec![106; 32],
                        history: transferred.clone(),
                    }
                    .encode(),
                ),
            )
            .await;
            // C only knows A as primary. The newly active B is one of its
            // already authenticated cached members, not an external hint.
            assert_eq!(member(get(&c).await).1.management_epoch, 1);
            let cluster = transferred.head.cluster_id.clone();
            let mut events = activity_stream(&b, cluster.clone()).await;
            assert!(matches!(activity_event(&mut events).await, ClusterPeerActivityEvent::Snapshot { peers } if peers.is_empty()));
            drop(a);
            let path = runtime::database_path(&c._dir.path().join("rieul.yaml")).unwrap();
            runtime::worker::tick(&path, &b._client).await.unwrap();
            assert_eq!(member(get(&c).await).1, transferred.head);
            let admission = member(get(&c).await).2;
            assert!(matches!(activity_event(&mut events).await, ClusterPeerActivityEvent::Observed { peer } if peer.admission_id == admission));
            let mut replay = activity_stream(&b, cluster).await;
            assert!(matches!(activity_event(&mut replay).await, ClusterPeerActivityEvent::Snapshot { peers } if peers.len() == 1 && peers[0].admission_id == admission));
            // Repeat remains idempotent and cannot elect or manufacture a log.
            runtime::worker::tick(&path, &b._client).await.unwrap();
            assert_eq!(member(get(&c).await).1, transferred.head);
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn actual_webtransport_opt_in_join_transfer_and_revoked_receipt_access() {
        tokio::time::timeout(Duration::from_secs(20), async {
            let a = Fixture::new().await;
            let b = Fixture::new().await;
            let path = runtime::database_path(&a._dir.path().join("rieul.yaml")).unwrap();
            assert!(!path.exists());
            assert!(matches!(
                a.unary(ProcId::GetClusterState, None).await,
                ReqResMessage::ResponseUnaryError { .. }
            ));
            assert!(matches!(
                a.unary(ProcId::GetClusterRevocationIssues, None).await,
                ReqResMessage::ResponseUnaryError { .. }
            ));
            a.authenticate().await;
            b.authenticate().await;
            assert!(
                ClusterRevocationIssues::decode(
                    &ok(&a, ProcId::GetClusterRevocationIssues, None).await
                )
                .unwrap()
                .issues
                .is_empty()
            );
            assert_eq!(get(&a).await, ClusterState::Unaffiliated);
            assert!(!path.exists());
            let create = CreateClusterReq {
                operation_id: vec![10; 32],
                confirmed: true,
            };
            let mut unconfirmed = create.clone();
            unconfirmed.confirmed = false;
            assert!(matches!(
                a.unary(ProcId::CreateCluster, Some(unconfirmed.encode()))
                    .await,
                ReqResMessage::ResponseUnaryError { .. }
            ));
            assert!(!path.exists());
            let initial =
                ClusterState::decode(&ok(&a, ProcId::CreateCluster, Some(create.encode())).await)
                    .unwrap();
            let (genesis, initial_head, _) = member(initial);
            let consent = ClusterJoinConsent::decode(
                &ok(
                    &b,
                    ProcId::PrepareClusterJoin,
                    Some(
                        PrepareClusterJoinReq {
                            operation_id: vec![11; 32],
                            genesis,
                            confirmed: true,
                        }
                        .encode(),
                    ),
                )
                .await,
            )
            .unwrap();
            let admit = AdmitClusterMemberReq {
                operation_id: vec![12; 32],
                expected_management_epoch: 1,
                consent: consent.clone(),
            };
            let mut forged = admit.clone();
            forged.consent.signature[0] ^= 1;
            assert!(matches!(
                a.unary(ProcId::AdmitClusterMember, Some(forged.encode()))
                    .await,
                ReqResMessage::ResponseUnaryError { .. }
            ));
            ok(&a, ProcId::AdmitClusterMember, Some(admit.encode())).await;
            let joined_history = history(&a, initial_head.cluster_id.clone()).await;
            ok(
                &b,
                ProcId::FinishClusterJoin,
                Some(
                    FinishClusterJoinReq {
                        operation_id: vec![11; 32],
                        history: joined_history.clone(),
                    }
                    .encode(),
                ),
            )
            .await;
            let (_, target_head, _) = member(get(&b).await);
            assert_eq!(target_head, joined_history.head);
            let acceptance = ClusterTransferAcceptance::decode(
                &ok(
                    &b,
                    ProcId::PreparePrimaryTransfer,
                    Some(
                        PreparePrimaryTransferReq {
                            operation_id: vec![13; 32],
                            expected_head: target_head,
                        }
                        .encode(),
                    ),
                )
                .await,
            )
            .unwrap();
            // A durable acceptance cannot be discarded by Cancel, either
            // before sealing or after activation.
            assert!(matches!(
                b.unary(
                    ProcId::CancelClusterJoin,
                    Some(
                        CancelClusterJoinReq {
                            operation_id: vec![12; 32],
                        }
                        .encode()
                    )
                )
                .await,
                ReqResMessage::ResponseUnaryError { .. }
            ));
            let seal = SealPrimaryTransferReq { acceptance };
            let first = ok(&a, ProcId::SealPrimaryTransfer, Some(seal.encode())).await;
            assert_eq!(
                ok(&a, ProcId::SealPrimaryTransfer, Some(seal.encode())).await,
                first
            );
            let transferred = history(&a, initial_head.cluster_id).await;
            assert!(matches!(
                b.unary(
                    ProcId::ApplyClusterHistory,
                    Some(
                        ApplyClusterHistoryReq {
                            history: transferred.clone()
                        }
                        .encode()
                    )
                )
                .await,
                ReqResMessage::ResponseUnaryError { .. }
            ));
            ok(
                &b,
                ProcId::ActivateClusterPrimary,
                Some(
                    ActivateClusterPrimaryReq {
                        operation_id: vec![13; 32],
                        history: transferred,
                    }
                    .encode(),
                ),
            )
            .await;
            let (_, new_head, _) = member(get(&b).await);
            assert_eq!(new_head.management_epoch, 2);
            assert!(matches!(
                get(&a).await,
                ClusterState::Member {
                    primary_transition: ClusterPrimaryTransition::Sealed,
                    ..
                }
            ));
            save_client_credentials(&a.credentials_path, &ClientCredentials::default()).unwrap();
            assert!(matches!(
                a.unary(ProcId::SealPrimaryTransfer, Some(seal.encode()))
                    .await,
                ReqResMessage::ResponseUnaryError { .. }
            ));
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn actual_webtransport_cancelled_join_rejects_old_admit_and_confirms_remote_removal() {
        tokio::time::timeout(Duration::from_secs(20), async {
            let a = Fixture::new().await;
            let b = Fixture::new().await;
            a.authenticate().await;
            b.authenticate().await;
            let (genesis, head, _) = member(
                ClusterState::decode(
                    &ok(
                        &a,
                        ProcId::CreateCluster,
                        Some(
                            CreateClusterReq {
                                operation_id: vec![1; 32],
                                confirmed: true,
                            }
                            .encode(),
                        ),
                    )
                    .await,
                )
                .unwrap(),
            );
            let consent = ClusterJoinConsent::decode(
                &ok(
                    &b,
                    ProcId::PrepareClusterJoin,
                    Some(
                        PrepareClusterJoinReq {
                            operation_id: vec![2; 32],
                            genesis,
                            confirmed: true,
                        }
                        .encode(),
                    ),
                )
                .await,
            )
            .unwrap();
            let admit = AdmitClusterMemberReq {
                operation_id: vec![3; 32],
                expected_management_epoch: 1,
                consent: consent.clone(),
            };
            ok(&a, ProcId::AdmitClusterMember, Some(admit.encode())).await;
            let stale = history(&a, head.cluster_id.clone()).await;
            ok(
                &b,
                ProcId::CancelClusterJoin,
                Some(
                    CancelClusterJoinReq {
                        operation_id: vec![2; 32],
                    }
                    .encode(),
                ),
            )
            .await;
            assert!(matches!(get(&b).await, ClusterState::RemovalPending { .. }));
            assert!(matches!(
                b.unary(
                    ProcId::FinishClusterJoin,
                    Some(
                        FinishClusterJoinReq {
                            operation_id: vec![2; 32],
                            history: stale
                        }
                        .encode()
                    )
                )
                .await,
                ReqResMessage::ResponseUnaryError { .. }
            ));
            ok(
                &a,
                ProcId::RemoveClusterMember,
                Some(
                    RemoveClusterMemberReq {
                        operation_id: vec![4; 32],
                        expected_management_epoch: 1,
                        admission_id: consent.admission_id,
                    }
                    .encode(),
                ),
            )
            .await;
            let latest = history(&a, head.cluster_id).await;
            ok(
                &b,
                ProcId::ApplyClusterHistory,
                Some(ApplyClusterHistoryReq { history: latest }.encode()),
            )
            .await;
            assert!(matches!(get(&b).await, ClusterState::Removed { .. }));
            // Old successful receipt is replayable but cannot recreate membership.
            ok(&a, ProcId::AdmitClusterMember, Some(admit.encode())).await;
            assert!(matches!(get(&b).await, ClusterState::Removed { .. }));
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn actual_webtransport_node_proof_and_automatic_adoption_retry() {
        tokio::time::timeout(Duration::from_secs(25), async {
            use rieul_daemon_core::cbor::Value;
            use ring::signature::{Ed25519KeyPair, KeyPair};
            let a = Fixture::new().await;
            let b = Fixture::new().await;
            a.authenticate().await;
            b.authenticate().await;
            let (genesis, head, _) = member(
                ClusterState::decode(
                    &ok(
                        &a,
                        ProcId::CreateCluster,
                        Some(
                            CreateClusterReq {
                                operation_id: vec![1; 32],
                                confirmed: true,
                            }
                            .encode(),
                        ),
                    )
                    .await,
                )
                .unwrap(),
            );
            let consent = ClusterJoinConsent::decode(
                &ok(
                    &b,
                    ProcId::PrepareClusterJoin,
                    Some(
                        PrepareClusterJoinReq {
                            operation_id: vec![2; 32],
                            genesis,
                            confirmed: true,
                        }
                        .encode(),
                    ),
                )
                .await,
            )
            .unwrap();
            ok(
                &a,
                ProcId::AdmitClusterMember,
                Some(
                    AdmitClusterMemberReq {
                        operation_id: vec![3; 32],
                        expected_management_epoch: 1,
                        consent,
                    }
                    .encode(),
                ),
            )
            .await;
            let h = history(&a, head.cluster_id.clone()).await;
            ok(
                &b,
                ProcId::FinishClusterJoin,
                Some(
                    FinishClusterJoinReq {
                        operation_id: vec![2; 32],
                        history: h,
                    }
                    .encode(),
                ),
            )
            .await;
            let path = runtime::database_path(&b._dir.path().join("rieul.yaml")).unwrap();
            let challenge =
                ClusterPeerChallenge::decode(&ok(&a, ProcId::GetClusterPeerChallenge, None).await)
                    .unwrap();
            let root_public: [u8; 32] = member(get(&a).await).0.root_public_key.try_into().unwrap();
            let proof = runtime::peer::sign(
                &path,
                root_public,
                &challenge,
                ProcId::ReadClusterHistory,
                ReadClusterHistoryReq {
                    cluster_id: head.cluster_id,
                }
                .encode(),
                ClusterOriginalPrincipal::LocalPairing {
                    client_id: "fixture".into(),
                },
            )
            .unwrap();
            ok(&a, ProcId::ExecuteClusterPeerRequest, Some(proof.encode())).await;
            assert!(matches!(
                a.unary(ProcId::ExecuteClusterPeerRequest, Some(proof.encode()))
                    .await,
                ReqResMessage::ResponseUnaryError { .. }
            ));
            let pair = Ed25519KeyPair::from_seed_unchecked(&[91; 32]).unwrap();
            let begin = BeginClusterClientAdoptionReq {
                client_public_key: pair.public_key().as_ref().to_vec(),
            };
            let challenge = ClusterClientAdoptionChallenge::decode(
                &ok(&b, ProcId::BeginClusterClientAdoption, Some(begin.encode())).await,
            )
            .unwrap();
            assert_eq!(
                ClusterClientAdoptionChallenge::decode(
                    &ok(&b, ProcId::BeginClusterClientAdoption, Some(begin.encode())).await
                )
                .unwrap(),
                challenge
            );
            let body = Value::Array(vec![
                Value::Text("rieul.cluster.client-possession.v1".into()),
                Value::Bytes(challenge.cluster_id.clone()),
                Value::Bytes(challenge.grant_id.clone()),
                Value::Bytes(challenge.issuer_admission_id.clone()),
                Value::Bytes(challenge.client_public_key.clone()),
                Value::U64(challenge.expires_at_unix as u64),
            ])
            .encode();
            let complete = CompleteClusterClientAdoptionReq {
                grant_id: challenge.grant_id.clone(),
                client_proof: pair.sign(&body).as_ref().to_vec(),
            };
            assert_eq!(
                ClusterClientAdoptionState::decode(
                    &ok(
                        &b,
                        ProcId::CompleteClusterClientAdoption,
                        Some(complete.encode())
                    )
                    .await
                )
                .unwrap(),
                ClusterClientAdoptionState::Pending
            );
            assert!(runtime::worker::tick(&path, &b._client).await.is_err());
            assert_eq!(
                ClusterClientAdoptionState::decode(
                    &ok(
                        &b,
                        ProcId::GetClusterClientAdoption,
                        Some(
                            GetClusterClientAdoptionReq {
                                grant_id: challenge.grant_id.clone()
                            }
                            .encode()
                        )
                    )
                    .await
                )
                .unwrap(),
                ClusterClientAdoptionState::Pending
            );
            runtime::worker::tick(&path, &a._client).await.unwrap();
            let response = ClusterClientAdoptionState::decode(
                &ok(
                    &b,
                    ProcId::GetClusterClientAdoption,
                    Some(
                        GetClusterClientAdoptionReq {
                            grant_id: challenge.grant_id.clone(),
                        }
                        .encode(),
                    ),
                )
                .await,
            )
            .unwrap();
            assert!(matches!(
                response,
                ClusterClientAdoptionState::Accepted { .. }
            ));
            // New connections possess only the adopted client key, never a paired secret.
            let mut grant_sessions = Vec::new();
            let mut held_streams = Vec::new();
            for fixture in [&a, &b] {
                let ClusterState::Member {
                    head,
                    local_admission_id,
                    members,
                    ..
                } = get(fixture).await
                else {
                    panic!()
                };
                let target = members
                    .iter()
                    .find(|m| m.admission_id == local_admission_id)
                    .unwrap();
                let session = fixture
                    ._client
                    .connect(url::Url::parse(&target.endpoint).unwrap())
                    .await
                    .unwrap();
                assert!(matches!(
                    raw_join_call(&session, ProcId::GetDaemonEnvironment, None).await,
                    ReqResMessage::ResponseUnaryError { .. }
                ));
                let ReqResMessage::ResponseUnaryOk {
                    payload: Some(bytes),
                } = raw_join_call(&session, ProcId::GetClusterPeerChallenge, None).await
                else {
                    panic!()
                };
                let nonce = ClusterPeerChallenge::decode(&bytes).unwrap();
                let mut request = AuthenticateClusterClientReq {
                    known_head: head,
                    server_admission_id: local_admission_id,
                    server_public_key: target.node_public_key.clone(),
                    grant_id: challenge.grant_id.clone(),
                    client_public_key: pair.public_key().as_ref().to_vec(),
                    nonce: nonce.nonce,
                    connection_id: nonce.connection_id,
                    signature: Vec::new(),
                };
                request.signature = pair
                    .sign(&runtime::client::proof_body(&request).unwrap())
                    .as_ref()
                    .to_vec();
                assert!(matches!(
                    raw_join_call(
                        &session,
                        ProcId::AuthenticateClusterClient,
                        Some(request.encode())
                    )
                    .await,
                    ReqResMessage::ResponseUnaryOk { .. }
                ));
                assert!(matches!(
                    raw_join_call(
                        &session,
                        ProcId::AuthenticateClusterClient,
                        Some(request.encode())
                    )
                    .await,
                    ReqResMessage::ResponseUnaryError { .. }
                ));
                assert!(matches!(
                    raw_join_call(&session, ProcId::GetDaemonEnvironment, None).await,
                    ReqResMessage::ResponseUnaryOk { .. }
                ));
                assert!(matches!(
                    raw_join_call(&session, ProcId::GetDesktopCapabilities, None).await,
                    ReqResMessage::ResponseUnaryOk { .. }
                ));
                assert!(matches!(
                    raw_join_call(
                        &session,
                        ProcId::ReadClusterHistory,
                        Some(
                            ReadClusterHistoryReq {
                                cluster_id: challenge.cluster_id.clone()
                            }
                            .encode()
                        )
                    )
                    .await,
                    ReqResMessage::ResponseUnaryOk { .. }
                ));
                held_streams.push(fixture.hold_key_on(&session).await);
                grant_sessions.push(session);
            }
            // Grant-authenticated connection cancellation has the same drain boundary.
            let latest = history(&b, challenge.cluster_id.clone()).await;
            // One desktop attachment and one ordered input stream remain open.
            blocked_import_survives_disconnect(&b, &grant_sessions[1], latest, 2).await;
            b.assert_control_released().await;
            // Reconnect explicitly so later removal still tests a live grant session.
            let ClusterState::Member {
                head,
                local_admission_id,
                members,
                ..
            } = get(&b).await
            else {
                panic!()
            };
            let target = members
                .iter()
                .find(|m| m.admission_id == local_admission_id)
                .unwrap();
            let reconnected = b
                ._client
                .connect(url::Url::parse(&target.endpoint).unwrap())
                .await
                .unwrap();
            let ReqResMessage::ResponseUnaryOk {
                payload: Some(bytes),
            } = raw_join_call(&reconnected, ProcId::GetClusterPeerChallenge, None).await
            else {
                panic!()
            };
            let nonce = ClusterPeerChallenge::decode(&bytes).unwrap();
            let mut request = AuthenticateClusterClientReq {
                known_head: head,
                server_admission_id: local_admission_id,
                server_public_key: target.node_public_key.clone(),
                grant_id: challenge.grant_id.clone(),
                client_public_key: pair.public_key().as_ref().to_vec(),
                nonce: nonce.nonce,
                connection_id: nonce.connection_id,
                signature: vec![],
            };
            request.signature = pair
                .sign(&runtime::client::proof_body(&request).unwrap())
                .as_ref()
                .to_vec();
            assert!(matches!(
                raw_join_call(
                    &reconnected,
                    ProcId::AuthenticateClusterClient,
                    Some(request.encode())
                )
                .await,
                ReqResMessage::ResponseUnaryOk { .. }
            ));
            held_streams.push(b.hold_key_on(&reconnected).await);
            grant_sessions[1] = reconnected;
            let before = member(get(&a).await).1.sequence;
            runtime::worker::tick(&path, &a._client).await.unwrap();
            assert_eq!(member(get(&a).await).1.sequence, before);
            let (_, head, bid) = member(get(&b).await);
            ok(
                &a,
                ProcId::RemoveClusterMember,
                Some(
                    RemoveClusterMemberReq {
                        operation_id: vec![110; 32],
                        expected_management_epoch: 1,
                        admission_id: bid,
                    }
                    .encode(),
                ),
            )
            .await;
            // An unrelated later record must not be exposed to the removed node.
            ok(
                &a,
                ProcId::RevokeClusterClientGrant,
                Some(
                    RevokeClusterClientGrantReq {
                        operation_id: vec![111; 32],
                        expected_management_epoch: 1,
                        grant_id: vec![112; 32],
                    }
                    .encode(),
                ),
            )
            .await;
            let endpoint = member(get(&a).await).0.root_endpoint;
            assert!(
                runtime::worker::call(
                    &a._client,
                    &path,
                    root_public,
                    &endpoint,
                    ProcId::ReadClusterHistory,
                    ReadClusterHistoryReq {
                        cluster_id: head.cluster_id.clone()
                    }
                    .encode(),
                    ClusterOriginalPrincipal::Node
                )
                .await
                .is_err()
            );
            let proof = runtime::worker::call(
                &a._client,
                &path,
                root_public,
                &endpoint,
                ProcId::GetClusterRemovalProof,
                ReadClusterHistoryReq {
                    cluster_id: head.cluster_id,
                }
                .encode(),
                ClusterOriginalPrincipal::Node,
            )
            .await
            .unwrap();
            let proof = ClusterHistory::decode(&proof).unwrap();
            assert_eq!(proof.head.sequence, before + 1);
            assert_eq!(member(get(&a).await).1.sequence, before + 2);
            runtime::worker::tick(&path, &a._client).await.unwrap();
            assert!(matches!(get(&b).await, ClusterState::Removed { .. }));
            // Issuer removal does not revoke the already adopted grant on A.
            assert!(matches!(
                raw_join_call(&grant_sessions[0], ProcId::GetDaemonEnvironment, None).await,
                ReqResMessage::ResponseUnaryOk { .. }
            ));
            tokio::time::timeout(Duration::from_secs(2), grant_sessions[1].closed())
                .await
                .unwrap();
            b.assert_control_released().await;
            ok(
                &a,
                ProcId::RevokeClusterClientGrant,
                Some(
                    RevokeClusterClientGrantReq {
                        operation_id: vec![113; 32],
                        expected_management_epoch: 1,
                        grant_id: challenge.grant_id,
                    }
                    .encode(),
                ),
            )
            .await;
            tokio::time::timeout(Duration::from_secs(2), grant_sessions[0].closed())
                .await
                .unwrap();
            a.assert_control_released().await;
        })
        .await
        .unwrap();
    }
    #[test]
    fn raw_cluster_input_limits_precede_generic_decoding() {
        assert!(bounded_payload(
            &CreateClusterReq {
                operation_id: vec![1; 32],
                confirmed: true
            }
            .encode()
        ));
        let mut deep = vec![0x81; 18];
        deep.push(0xf6);
        assert!(!bounded_payload(&deep));
        assert!(!bounded_payload(&vec![0; runtime::MAX_RPC_BYTES + 1]));
        assert!(!bounded_payload(&[
            0x9b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff
        ]));
    }
}

handler!(
    begin_cluster_client_adoption_rpc,
    BeginClusterClientAdoption,
    BeginClusterClientAdoptionReq
);
handler!(
    complete_cluster_client_adoption_rpc,
    CompleteClusterClientAdoption,
    CompleteClusterClientAdoptionReq
);
handler!(
    get_cluster_client_adoption_rpc,
    GetClusterClientAdoption,
    GetClusterClientAdoptionReq
);
handler!(
    adopt_cluster_client_rpc,
    AdoptClusterClient,
    AdoptClusterClientReq
);
handler!(
    revoke_cluster_client_grant_rpc,
    RevokeClusterClientGrant,
    RevokeClusterClientGrantReq
);

struct PendingPeerChallenge {
    nonce: [u8; 32],
    issued: std::time::Instant,
    used: bool,
    scope: ChallengeScope,
}
#[derive(PartialEq, Eq)]
enum ChallengeScope {
    Cluster,
    Detached { cluster: [u8; 32], admission: [u8; 32] },
}
impl ChallengeScope {
    fn detached(&self) -> bool {
        matches!(self, Self::Detached { .. })
    }
}
fn detached_scope(cluster: &[u8], admission: &[u8]) -> Option<ChallengeScope> {
    Some(ChallengeScope::Detached { cluster: cluster.try_into().ok()?, admission: admission.try_into().ok()? })
}
type PeerChallengeKey = (u64, bool);
static PEER_CHALLENGES: std::sync::OnceLock<std::sync::Mutex<BTreeMap<PeerChallengeKey, PendingPeerChallenge>>> =
    std::sync::OnceLock::new();
fn peer_challenges() -> &'static std::sync::Mutex<BTreeMap<PeerChallengeKey, PendingPeerChallenge>> {
    PEER_CHALLENGES.get_or_init(Default::default)
}
pub(super) struct ConnectionCleanup(pub u64);
impl Drop for ConnectionCleanup {
    fn drop(&mut self) {
        if let Ok(mut challenges) = peer_challenges().lock() {
            challenges.remove(&(self.0, false));
            challenges.remove(&(self.0, true));
        }
    }
}
fn fresh_peer_challenge(connection: u64) -> Option<[u8; 32]> {
    fresh_scoped_challenge(connection, ChallengeScope::Cluster)
}
fn fresh_scoped_challenge(connection: u64, scope: ChallengeScope) -> Option<[u8; 32]> {
    use ring::rand::SecureRandom;
    let mut challenges = peer_challenges().lock().ok()?;
    let now = std::time::Instant::now();
    challenges.retain(|_, c| now.duration_since(c.issued) < Duration::from_secs(5));
    let slot = (connection, scope.detached());
    if challenges
        .get(&slot)
        .is_some_and(|c| now.duration_since(c.issued) < Duration::from_secs(1))
        || challenges.len() >= 128 && !challenges.contains_key(&slot)
    {
        return None;
    }
    let mut nonce = [0; 32];
    ring::rand::SystemRandom::new().fill(&mut nonce).ok()?;
    challenges.insert(
        slot,
        PendingPeerChallenge {
            nonce,
            issued: now,
            used: false,
            scope,
        },
    );
    Some(nonce)
}
fn consume_peer_challenge(connection: u64, nonce: &[u8]) -> bool {
    consume_scoped_challenge(connection, nonce, ChallengeScope::Cluster)
}
fn consume_scoped_challenge(connection: u64, nonce: &[u8], scope: ChallengeScope) -> bool {
    let Ok(mut challenges) = peer_challenges().lock() else {
        return false;
    };
    let Some(challenge) = challenges.get_mut(&(connection, scope.detached())) else {
        return false;
    };
    if challenge.used
        || challenge.issued.elapsed() >= Duration::from_secs(5)
        || challenge.nonce != nonce
        || challenge.scope != scope
    {
        return false;
    }
    challenge.used = true;
    true
}
#[cfg(test)]
#[test]
fn detached_challenge_is_single_use_and_scoped_to_the_archive() {
    let connection = next_rpc_session_id();
    let _cleanup = ConnectionCleanup(connection);
    let scope = || detached_scope(&[1; 32], &[2; 32]).unwrap();
    let normal = fresh_peer_challenge(connection).unwrap();
    let nonce = fresh_scoped_challenge(connection, scope()).unwrap();
    assert!(!consume_peer_challenge(connection, &nonce));
    assert!(!consume_scoped_challenge(connection, &normal, scope()));
    assert!(consume_peer_challenge(connection, &normal));
    assert!(!consume_scoped_challenge(
        connection,
        &nonce,
        detached_scope(&[1; 32], &[3; 32]).unwrap(),
    ));
    assert!(consume_scoped_challenge(connection, &nonce, scope()));
    assert!(!consume_scoped_challenge(connection, &nonce, scope()));
}
impl HostRpcHandler {
    pub(super) fn get_detached_client_challenge_rpc<'a>(
        &'a mut self,
        request: GetDetachedClientChallengeReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            let connection = rpc_session_id(&self.session_state).await;
            let proc = ProcId::GetDetachedClientChallenge.as_u64();
            let Some(scope) = detached_scope(&request.cluster_id, &request.admission_id) else {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            };
            let Some(nonce) = fresh_scoped_challenge(connection, scope) else {
                return Ok(UnaryRpcOutcome::Message(error_message(proc, "limit_exceeded", "Cluster challenge rate or capacity limit")));
            };
            let path = runtime::database_path(&self.config_path)
                .ok_or_else(|| anyhow::anyhow!("cluster storage location unavailable"))?;
            match tokio::task::spawn_blocking(move || runtime::detached::challenge(&path, &request, connection, nonce)).await? {
                Ok(challenge) => Ok(RpcResponse::GetDetachedClientChallenge(challenge).into()),
                Err(_) => Ok(UnaryRpcOutcome::Message(unauthorized_message(proc))),
            }
        })
    }

    pub(super) fn authenticate_detached_client_rpc<'a>(
        &'a mut self,
        request: AuthenticateClusterClientReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            let connection = rpc_session_id(&self.session_state).await;
            let proc = ProcId::AuthenticateDetachedClient.as_u64();
            let Some(scope) = detached_scope(&request.known_head.cluster_id, &request.server_admission_id) else {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            };
            if request.connection_id != connection as i64 || !consume_scoped_challenge(connection, &request.nonce, scope) {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            }
            let path = runtime::database_path(&self.config_path)
                .ok_or_else(|| anyhow::anyhow!("cluster storage location unavailable"))?;
            let db = path.clone();
            match tokio::task::spawn_blocking(move || runtime::detached::authenticate(&db, &request)).await? {
                Ok((subject, history)) => {
                    let mut state = self.session_state.lock().await;
                    if state.authenticated_client_id.is_some() || state.cluster_principal.is_some() || state.detached_principal.is_some() {
                        return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
                    }
                    state.authenticated_client_id = Some(subject.clone());
                    state.detached_principal = Some((path, subject));
                    Ok(RpcResponse::AuthenticateDetachedClient(history).into())
                }
                Err(_) => Ok(UnaryRpcOutcome::Message(unauthorized_message(proc))),
            }
        })
    }
}
impl HostRpcHandler {
    pub(super) fn get_cluster_peer_challenge_rpc<'a>(
        &'a mut self,
        _: (),
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            let connection = rpc_session_id(&self.session_state).await;
            let proc = ProcId::GetClusterPeerChallenge.as_u64();
            let Some(nonce) = fresh_peer_challenge(connection) else {
                return Ok(UnaryRpcOutcome::Message(error_message(
                    proc,
                    "limit_exceeded",
                    "Cluster challenge rate or capacity limit",
                )));
            };
            let path = runtime::database_path(&self.config_path)
                .ok_or_else(|| anyhow::anyhow!("cluster storage location unavailable"))?;
            match tokio::task::spawn_blocking(move || {
                runtime::peer::challenge(&path, connection, nonce)
            })
            .await?
            {
                Ok(challenge) => Ok(RpcResponse::GetClusterPeerChallenge(challenge).into()),
                Err(_) => Ok(UnaryRpcOutcome::Message(unauthorized_message(proc))),
            }
        })
    }
    pub(super) fn execute_cluster_peer_request_rpc<'a>(
        &'a mut self,
        r: ClusterPeerRequest,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            let proc = ProcId::ExecuteClusterPeerRequest.as_u64();
            let connection = rpc_session_id(&self.session_state).await;
            if r.connection_id <= 0
                || r.connection_id as u64 != connection
                || !consume_peer_challenge(connection, &r.nonce)
            {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            }
            let Some(inner) = u64::try_from(r.procedure_id)
                .ok()
                .and_then(ProcId::from_u64)
            else {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            };
            if !runtime::peer::permitted(inner) || !bounded_payload(&r.payload) {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            }
            let path = runtime::database_path(&self.config_path)
                .ok_or_else(|| anyhow::anyhow!("cluster storage location unavailable"))?;
            let config = load_runtime_config(&self.config_path, &self.config_state).await?;
            let endpoint = format!("{}/rieul/rpc", pairing_daemon_url(&config));
            load_runtime_client_credentials(&self.credentials_path, &self.client_credentials)
                .await?;
            let records = self.client_credentials.clone().lock_owned().await;
            let activity = self.peer_activity.clone();
            let result = tokio::task::spawn_blocking(move || {
                let auth = runtime::peer::authenticate(&path, &r)?;
                let active: Vec<_> = records
                    .clients
                    .iter()
                    .filter(|r| r.expires_at_unix > now_unix())
                    .map(|r| r.client_id.clone())
                    .collect();
                let _credentials = records;
                runtime::reconcile_pairing_revocations(&path, &active)?;
                let request = RpcRequest::decode(inner.as_u64(), Some(&r.payload))
                    .map_err(|_| RuntimeError::InvalidProof)?;
                let response = runtime::execute(&path, &auth, request, &endpoint)?;
                if let (ProcId::ReadClusterHistory, Some((admission, _)), Ok(cluster)) =
                    (inner, auth.peer, r.cluster_id.as_slice().try_into())
                {
                    activity.observe(cluster, admission);
                }
                Ok::<_, RuntimeError>(response)
            })
            .await?;
            match result {
                Ok(response) => Ok(RpcResponse::ExecuteClusterPeerRequest(ClusterPeerResponse {
                    payload: response.encode_payload().unwrap_or_default(),
                })
                .into()),
                Err(RuntimeError::PrimaryUnavailable) => {
                    Ok(UnaryRpcOutcome::Message(error_message(
                        proc,
                        "primary_unavailable",
                        "Cluster primary is unavailable or management epoch changed",
                    )))
                }
                Err(RuntimeError::Limit) => Ok(UnaryRpcOutcome::Message(error_message(
                    proc,
                    "limit_exceeded",
                    "Cluster history or request exceeds limits",
                ))),
                Err(_) => Ok(UnaryRpcOutcome::Message(unauthorized_message(proc))),
            }
        })
    }
}

impl HostRpcHandler {
    pub(super) fn read_cluster_join_history_rpc<'a>(
        &'a mut self,
        r: ReadClusterJoinHistoryReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            let proc = ProcId::ReadClusterJoinHistory.as_u64();
            let connection = self.session_state.lock().await.session_id;
            if r.connection_id != connection as i64 || !consume_peer_challenge(connection, &r.nonce)
            {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            }
            let path = runtime::database_path(&self.config_path)
                .ok_or_else(|| anyhow::anyhow!("cluster storage location unavailable"))?;
            let result = tokio::task::spawn_blocking(move || runtime::join::read(&path, r)).await?;
            Ok(match result {
                Ok(history) => RpcResponse::ReadClusterJoinHistory(history).into(),
                Err(_) => UnaryRpcOutcome::Message(unauthorized_message(proc)),
            })
        })
    }
}

impl HostRpcHandler {
    pub(super) fn authenticate_cluster_client_rpc<'a>(
        &'a mut self,
        request: AuthenticateClusterClientReq,
    ) -> RpcHandlerFuture<'a, Result<UnaryRpcOutcome>> {
        Box::pin(async move {
            let proc = ProcId::AuthenticateClusterClient.as_u64();
            let connection = rpc_session_id(&self.session_state).await;
            if request.connection_id != connection as i64
                || !consume_peer_challenge(connection, &request.nonce)
            {
                return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
            }
            let path = runtime::database_path(&self.config_path)
                .ok_or_else(|| anyhow::anyhow!("cluster storage location unavailable"))?;
            let auth_path = path.clone();
            let result = tokio::task::spawn_blocking(move || {
                runtime::client::authenticate(&auth_path, &request)
            })
            .await?;
            match result {
                Ok((principal, history)) => {
                    let mut state = self.session_state.lock().await;
                    if state.authenticated_client_id.is_some() || state.cluster_principal.is_some()
                    {
                        return Ok(UnaryRpcOutcome::Message(unauthorized_message(proc)));
                    }
                    state.authenticated_client_id = Some(principal.subject());
                    state.cluster_principal = Some((path, principal));
                    Ok(RpcResponse::AuthenticateClusterClient(history).into())
                }
                Err(_) => Ok(UnaryRpcOutcome::Message(unauthorized_message(proc))),
            }
        })
    }
}
