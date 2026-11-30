//! A voluntary, signed departure freezes access into daemon-local key pairings.
use super::*;
use rieul_daemon_core::rpc::ClientInfo;

fn subject(cluster: Id, admission: Id, grant: Id) -> String {
    fn hex(value: Id) -> String {
        value.iter().map(|byte| format!("{byte:02x}")).collect()
    }
    format!(
        "detached:{}:{}:{}",
        hex(cluster),
        hex(admission),
        hex(grant)
    )
}

/// Called in the same transaction that installs the signed removal and retires
/// the node. A forced removal (including a different operation while the node
/// was leaving) may never manufacture daemon-local access.
pub(super) fn archive(
    tx: &Transaction<'_>,
    n: &Node,
    entries: &[Entry],
) -> Result<(), RuntimeError> {
    let cluster = n.g.cluster();
    let operation: Option<Vec<u8>> = tx
        .query_row(
            "SELECT operation FROM leaving WHERE cluster=?1 AND admission=?2",
            params![cluster, n.admission],
            |row| row.get(0),
        )
        .optional()?;
    let Some(operation) = operation else {
        return Ok(());
    };
    let Some(index) = entries
        .iter()
        .position(|entry| matches!(entry.mutation, Mutation::Remove { id } if id == n.admission))
    else {
        return Ok(());
    };
    if entries[index].operation.as_slice() != operation {
        return Ok(());
    }
    let before = replay(&n.g, &entries[..index])?;
    let public = key(&n.pair);
    if before.members.get(&n.admission) != Some(&public) {
        return Err(RuntimeError::InvalidProof);
    }
    let prefix = &entries[..=index];
    let after = replay(&n.g, prefix)?;
    let proof = ClusterHistory {
        genesis: wire_genesis(&n.g),
        head: head(&after),
        entries: prefix.iter().map(wire_entry).collect(),
    };
    let at = now();
    // Limit retained history to archives that still have usable local rows.
    tx.execute("DELETE FROM detached_clients WHERE expires<=?1", [at])?;
    tx.execute(
        "DELETE FROM detached_history WHERE NOT EXISTS (
            SELECT 1 FROM detached_clients WHERE
                detached_clients.cluster=detached_history.cluster AND
                detached_clients.admission=detached_history.admission)",
        [],
    )?;
    if !before
        .grants
        .values()
        .any(|grant| grant.expires > at as u64)
    {
        return Ok(());
    }
    // A reconnect must not resurrect a locally removed grant. Existing
    // archives are never overwritten, even if the delivery is replayed.
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO detached_history VALUES(?1,?2,?3,?4)",
        params![cluster, n.admission, public, proof.encode()],
    )?;
    if inserted == 0 {
        return Ok(());
    }
    for (grant, record) in before.grants {
        if !before.revoked.contains(&grant) && record.expires > at as u64 {
            tx.execute(
                "INSERT INTO detached_clients VALUES(?1,?2,?3,?4,?5,?6,?7)",
                params![
                    subject(cluster, n.admission, grant),
                    cluster,
                    n.admission,
                    grant,
                    record.client,
                    at,
                    record.expires
                ],
            )?;
        }
    }
    Ok(())
}

fn read(path: &Path) -> Result<Option<ClusterDb>, RuntimeError> {
    if !path.exists() {
        return Ok(None);
    }
    let storage = safe_file(path, false)?;
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.pragma_update(None, "temp_store", "MEMORY")?;
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='detached_clients' AND type='table')",
        [],
        |r| r.get(0),
    )?;
    Ok(exists.then_some(ClusterDb {
        connection: db,
        _storage: storage,
    }))
}

pub(crate) fn challenge(
    path: &Path,
    r: &GetDetachedClientChallengeReq,
    connection: u64,
    nonce: Id,
) -> Result<ClusterPeerChallenge, RuntimeError> {
    let cluster = id(&r.cluster_id)?;
    let admission = id(&r.admission_id)?;
    let db = read(path)?.ok_or(RuntimeError::Unauthorized)?;
    let n = load_node(&db)?.ok_or(RuntimeError::Unauthorized)?;
    let public = key(&n.pair);
    let archived: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM detached_history WHERE cluster=?1 AND admission=?2 AND public=?3)",
        params![cluster, admission, public],
        |r| r.get(0),
    )?;
    if !archived {
        return Err(RuntimeError::Unauthorized);
    }
    Ok(ClusterPeerChallenge {
        nonce: nonce.to_vec(),
        connection_id: connection as i64,
        server_proof: n
            .pair
            .sign(&peer::server_body(cluster, public, connection, nonce))
            .as_ref()
            .to_vec(),
    })
}

pub(crate) fn authenticate(
    path: &Path,
    r: &AuthenticateClusterClientReq,
) -> Result<(String, ClusterHistory), RuntimeError> {
    let cluster = id(&r.known_head.cluster_id)?;
    let admission = id(&r.server_admission_id)?;
    let grant = id(&r.grant_id)?;
    let public = id(&r.server_public_key)?;
    let client_key = id(&r.client_public_key)?;
    let subject = subject(cluster, admission, grant);
    let db = read(path)?.ok_or(RuntimeError::Unauthorized)?;
    let raw: Vec<u8> = db.query_row(
        "SELECT h.proof FROM detached_history h JOIN detached_clients c
         USING(cluster,admission) WHERE c.subject=?1 AND c.public=?2 AND h.public=?3 AND c.expires>?4",
        params![subject, client_key, public, now()],
        |row| row.get(0),
    ).optional()?.ok_or(RuntimeError::Unauthorized)?;
    // Query authorizes the locally retained key. Also validate the browser's
    // pinned prefix against the archived signed departure before responding.
    let proof = ClusterHistory::decode(&raw).map_err(|_| RuntimeError::Storage)?;
    let g = genesis(&proof.genesis)?;
    let entries = decoded_history(&proof, &g)?;
    let known = usize::try_from(r.known_head.sequence).map_err(|_| RuntimeError::InvalidProof)?;
    if g.cluster() != cluster
        || known > entries.len()
        || !matches_head(&r.known_head, &replay(&g, &entries[..known])?)
    {
        return Err(RuntimeError::InvalidProof);
    }
    verify(client_key, &client::proof_body(r)?, &r.signature)?;
    Ok((subject, proof))
}

pub(crate) fn active(path: &Path, subject: &str) -> Result<bool, RuntimeError> {
    Ok(expiry(path, subject)?.is_some())
}

pub(crate) fn expiry(path: &Path, subject: &str) -> Result<Option<i64>, RuntimeError> {
    let Some(db) = read(path)? else {
        return Ok(None);
    };
    Ok(db
        .query_row(
            "SELECT expires FROM detached_clients WHERE subject=?1 AND expires>?2",
            params![subject, now()],
            |row| row.get(0),
        )
        .optional()?)
}

pub(crate) fn clients(path: &Path) -> Result<Vec<ClientInfo>, RuntimeError> {
    let Some(db) = read(path)? else {
        return Ok(Vec::new());
    };
    let mut statement = db.prepare(
        "SELECT subject,created,expires FROM (
            SELECT subject,created,expires,ROW_NUMBER() OVER (
                PARTITION BY cluster,admission,public ORDER BY expires DESC,subject
            ) AS rank FROM detached_clients WHERE expires>?1
         ) WHERE rank=1 ORDER BY created,subject",
    )?;
    let rows = statement.query_map([now()], |row| {
        Ok(ClientInfo {
            client_id: row.get(0)?,
            label: "Former cluster client".into(),
            created_at_unix: row.get(1)?,
            expires_at_unix: row.get(2)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub(crate) fn remove(path: &Path, subject: &str) -> Result<bool, RuntimeError> {
    if !is_subject(subject) || !path.exists() {
        return Ok(false);
    }
    let db = database(path, false)?;
    // Multiple previously issued grants can prove the same browser key.
    // They are one local pairing: deleting it must retire every such alias.
    Ok(db.execute(
        "DELETE FROM detached_clients WHERE (cluster,admission,public) = (
            SELECT cluster,admission,public FROM detached_clients WHERE subject=?1
         )",
        [subject],
    )? != 0)
}

pub(crate) fn is_subject(subject: &str) -> bool {
    subject.starts_with("detached:")
}

pub(crate) fn renew(path: &Path, subject: &str) -> Result<Option<i64>, RuntimeError> {
    if !is_subject(subject) || !path.exists() {
        return Ok(None);
    }
    let db = database(path, false)?;
    let at = now();
    let renewed = at + rieul_daemon_core::pairing::CLIENT_CREDENTIAL_TTL_SECONDS;
    // Revoked or expired local rows cannot be re-created, and this cannot
    // update the grant on the remaining cluster.
    Ok(db
        .query_row(
            "UPDATE detached_clients SET expires=MAX(expires,?2)
             WHERE subject=?1 AND expires>?3 RETURNING expires",
            params![subject, renewed, at],
            |r| r.get(0),
        )
        .optional()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn approve(node: &Node, store: &mut Store, client: &Ed25519KeyPair, grant: Id, operation: Id) {
        let expires = now() as u64 + 3600;
        let client_proof = client.sign(&client_adoption_body(
            node.g.cluster(),
            grant,
            node.admission,
            key(client),
            expires,
        ));
        let client_proof: [u8; 64] = client_proof.as_ref().try_into().unwrap();
        let issuer_proof = node.pair.sign(&issuer_adoption_body(
            node.g.cluster(),
            grant,
            node.admission,
            key(client),
            expires,
            &client_proof,
        ));
        store
            .commit(
                &node.pair,
                1,
                operation,
                Mutation::Adopt {
                    grant,
                    issuer: node.admission,
                    client: key(client),
                    expires,
                    client_proof,
                    issuer_proof: issuer_proof.as_ref().try_into().unwrap(),
                },
            )
            .unwrap();
    }

    #[test]
    fn only_the_matching_signed_leave_archives_current_grants_without_resurrection() {
        for voluntary in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let primary_path = database_path(&dir.path().join("primary.yaml")).unwrap();
            let replica_path = database_path(&dir.path().join("replica.yaml")).unwrap();
            initialize(&primary_path, [1; 32], None, "https://primary/rieul/rpc").unwrap();
            let (primary, mut store) = opened(&primary_path).unwrap();
            initialize(
                &replica_path,
                [2; 32],
                Some(primary.g.clone()),
                "https://replica/rieul/rpc",
            )
            .unwrap();
            let (replica, _) = opened(&replica_path).unwrap();
            let public = key(&replica.pair);
            let cluster = primary.g.cluster();
            let client = Ed25519KeyPair::from_seed_unchecked(&[9; 32]).unwrap();
            store
                .commit(
                    &primary.pair,
                    1,
                    [3; 32],
                    Mutation::Admit {
                        id: replica.admission,
                        key: public,
                        consent: join::consent_digest(&consent(&replica)).unwrap(),
                        endpoint: replica.endpoint.clone(),
                    },
                )
                .unwrap();
            approve(&primary, &mut store, &client, [4; 32], [5; 32]);
            approve(&primary, &mut store, &client, [6; 32], [7; 32]);
            approve(&primary, &mut store, &client, [14; 32], [15; 32]);
            store
                .commit(
                    &primary.pair,
                    1,
                    [8; 32],
                    Mutation::Revoke { grant: [6; 32] },
                )
                .unwrap();
            let active_history = history(&store).unwrap();
            import(&replica_path, &active_history, Some([2; 32]), None, None).unwrap();
            let auth = Authorized {
                expires_at_unix: now() + 3600,
                client_id: "fixture".into(),
                grant: None,
                peer: None,
            };
            request_leave(&replica_path, &auth, [10; 32]).unwrap();
            store
                .commit(
                    &primary.pair,
                    1,
                    if voluntary { [10; 32] } else { [11; 32] },
                    Mutation::Remove {
                        id: replica.admission,
                    },
                )
                .unwrap();
            let departure = history(&store).unwrap();
            // A later cluster-wide revoke is not a revoke of the newly local pairing.
            store
                .commit(
                    &primary.pair,
                    1,
                    [12; 32],
                    Mutation::Revoke { grant: [4; 32] },
                )
                .unwrap();
            import(&replica_path, &history(&store).unwrap(), None, None, None).unwrap();
            let mut req = AuthenticateClusterClientReq {
                known_head: active_history.head,
                server_admission_id: replica.admission.to_vec(),
                server_public_key: public.to_vec(),
                grant_id: vec![4; 32],
                client_public_key: key(&client).to_vec(),
                nonce: vec![2; 32],
                connection_id: 1,
                signature: vec![],
            };
            req.signature = client
                .sign(&client::proof_body(&req).unwrap())
                .as_ref()
                .to_vec();
            assert!(client::authenticate(&replica_path, &req).is_err());
            if !voluntary {
                assert!(authenticate(&replica_path, &req).is_err());
                assert!(clients(&replica_path).unwrap().is_empty());
                continue;
            }
            let (id, returned) = authenticate(&replica_path, &req).unwrap();
            assert_eq!(returned, departure);
            assert_eq!(clients(&replica_path).unwrap().len(), 1);
            assert!(active(&replica_path, &id).unwrap());
            let mut alias = req.clone();
            alias.grant_id = vec![14; 32];
            alias.signature = client
                .sign(&client::proof_body(&alias).unwrap())
                .as_ref()
                .to_vec();
            assert!(authenticate(&replica_path, &alias).is_ok());
            let mut revoked = req.clone();
            revoked.grant_id = vec![6; 32];
            revoked.signature = client
                .sign(&client::proof_body(&revoked).unwrap())
                .as_ref()
                .to_vec();
            assert!(authenticate(&replica_path, &revoked).is_err());
            initialize(&replica_path, [13; 32], None, "https://replica/rieul/rpc").unwrap();
            challenge(
                &replica_path,
                &GetDetachedClientChallengeReq {
                    cluster_id: cluster.to_vec(),
                    admission_id: replica.admission.to_vec(),
                },
                1,
                [2; 32],
            )
            .unwrap();
            assert_eq!(authenticate(&replica_path, &req).unwrap().0, id);
            let refreshed = renew(&replica_path, &id).unwrap().unwrap();
            assert!(refreshed >= now() + 86400);
            assert!(remove(&replica_path, &id).unwrap());
            assert_eq!(renew(&replica_path, &id).unwrap(), None);
            assert!(!active(&replica_path, &id).unwrap());
            assert!(authenticate(&replica_path, &req).is_err());
            assert!(authenticate(&replica_path, &alias).is_err());
        }
    }
}
