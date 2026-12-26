import * as rpc from "../protocol/generated/client.ts";
import {
  ProcId,
  type ClusterState,
  type ClusterRevocationIssue,
  type AuthenticateClusterClientReq,
  type ClusterHead,
  type ClusterMember,
  type ClusterPeerChallenge,
} from "../protocol/generated/rpc.ts";
import type { Machine } from "../state/machines.ts";
import {
  clusterKey,
  readCluster,
  readSavedClusters,
  storeHistory,
  resetGrantAfterPairing,
  resetExpiredGrant,
  type ClusterRecord,
} from "./storage.ts";
import {
  adoptionBody,
  endpoint,
  hex,
  same,
  sessionBody,
  sign,
  verify,
  verifyHistory,
} from "./trust.ts";
export interface ClusterStatus {
  message: string;
  supported: boolean;
  state?: ClusterState;
  record?: ClusterRecord;
  issues?: ClusterRevocationIssue[];
}
/** Suggest a route only. The new RPC session still has to prove the member key. */
export async function findSavedClusterBinding(
  baseUrl: string,
): Promise<Machine["cluster"]> {
  const url = new URL(baseUrl);
  if (url.pathname !== "/" || url.username || url.password) return undefined;
  // Non-browser tests and environments without IndexedDB can still pair.
  if (!globalThis.indexedDB) return undefined;
  let binding: Machine["cluster"];
  for (const saved of await readSavedClusters()) {
    if (!saved?.history || !saved.grantId) continue;
    try {
      const verified = await verifyHistory(saved.history);
      const grant = verified.grants.get(hex(saved.grantId));
      if (
        hex(verified.head.clusterId) !== saved.id ||
        !grant ||
        !same(grant.client, saved.publicKey) ||
        grant.expires * 1000 <= Date.now()
      )
        continue;
      for (const [admissionId, member] of verified.members) {
        if (endpoint(member.endpoint) !== url.origin) continue;
        // No automatic credential choice for an ambiguous address.
        if (binding) return undefined;
        binding = { id: saved.id, admissionId };
      }
    } catch {
      // A damaged record cannot authenticate or block unrelated saved records.
    }
  }
  return binding;
}
// A missing/expired local grant is distinct from a failed storage or network read.
export class ClusterAccessError extends Error {}
export async function authenticateCluster(
  transport: WebTransport,
  machine: Machine,
): Promise<ClusterRecord> {
  const binding = machine.cluster;
  if (!binding) throw new Error("Missing cluster membership");
  const saved = await readCluster(binding.id);
  if (!saved?.history || !saved.grantId)
    throw new ClusterAccessError(
      "Cluster key or accepted grant is missing. Pair with a cluster member again.",
    );
  const verified = await verifyHistory(saved.history);
  const target = verified.members.get(binding.admissionId);
  const grant = verified.grants.get(hex(saved.grantId));
  if (
    !target ||
    endpoint(target.endpoint) !== new URL(machine.baseUrl).origin ||
    !grant ||
    !same(grant.client, saved.publicKey) ||
    grant.expires * 1000 <= Date.now()
  )
    throw new ClusterAccessError("Cluster member or grant is no longer valid");
  const nonce = await rpc.getClusterPeerChallenge(transport);
  const request = await signSessionRequest(
    saved,
    target,
    verified.head,
    saved.grantId,
    nonce,
  );
  const history = await rpc.authenticateClusterClient(transport, request);
  await verifyHistory(history, saved.history);
  return storeHistory(history, saved.grantId);
}
export async function authenticateDetached(
  transport: WebTransport,
  machine: Machine,
): Promise<{
  record: ClusterRecord;
  binding: NonNullable<Machine["detached"]>;
}> {
  const route = machine.detached ?? machine.cluster;
  if (!route) throw new Error("Missing detached pairing");
  const saved = await readCluster(route.id);
  if (!saved?.history)
    throw new ClusterAccessError("Missing saved cluster identity");
  const grantId = machine.detached
    ? Uint8Array.from(machine.detached.grantId.match(/../g)!, (pair) =>
        parseInt(pair, 16),
      )
    : saved.grantId;
  if (!grantId) throw new ClusterAccessError("Missing saved cluster grant");
  const pinned = await verifyHistory(saved.history);
  const removal = pinned.removedMembers.get(route.admissionId);
  const target = removal?.member ?? pinned.members.get(route.admissionId);
  if (!target || endpoint(target.endpoint) !== new URL(machine.baseUrl).origin)
    throw new ClusterAccessError("Unknown detached daemon identity");
  const nonce = await rpc.getDetachedClientChallenge(transport, {
    clusterId: pinned.head.clusterId,
    admissionId: target.admissionId,
  });
  const request = await signSessionRequest(
    saved,
    target,
    removal?.prefix ?? pinned.head,
    grantId,
    nonce,
  );
  const history = await rpc.authenticateDetachedClient(transport, request);
  const verified = await (history.head.sequence < pinned.head.sequence
    ? verifyHistory(saved.history, history).then(() => verifyHistory(history))
    : verifyHistory(history, saved.history));
  const departed = verified.removedMembers.get(route.admissionId);
  if (
    !departed ||
    departed.prefix.sequence + 1 !== verified.head.sequence ||
    !same(departed.member.nodePublicKey, target.nodePublicKey)
  )
    throw new Error("Missing signed proof of the daemon's departure");
  return {
    record: await storeHistory(history),
    binding: {
      id: route.id,
      admissionId: route.admissionId,
      grantId: hex(grantId),
    },
  };
}
async function signSessionRequest(
  saved: ClusterRecord,
  target: ClusterMember,
  knownHead: ClusterHead,
  grantId: Uint8Array,
  nonce: ClusterPeerChallenge,
) {
  await verify(
    target.nodePublicKey,
    [
      "rieul.cluster.peer-server.v1",
      knownHead.clusterId,
      target.nodePublicKey,
      nonce.connectionId,
      nonce.nonce,
    ],
    nonce.serverProof,
  );
  const request: AuthenticateClusterClientReq = {
    knownHead,
    serverAdmissionId: target.admissionId,
    serverPublicKey: target.nodePublicKey,
    grantId,
    clientPublicKey: saved.publicKey,
    nonce: nonce.nonce,
    connectionId: nonce.connectionId,
    signature: new Uint8Array(),
  };
  request.signature = await sign(saved.privateKey, sessionBody(request));
  return request;
}
export async function synchronizeCluster(
  transport: WebTransport,
  machine: Machine,
  supportedProcIds: number[],
  newPairing = false,
  localOnly = false,
): Promise<ClusterStatus> {
  if (!supportedProcIds.includes(ProcId.AuthenticateClusterClient))
    return {
      supported: false,
      message:
        "Cluster enrollment is not supported by this daemon. Windows enrollment is currently unavailable.",
    };
  const state = await rpc.getClusterState(transport);
  const issues = await rpc.getClusterRevocationIssues(transport);
  if (localOnly && state.type === "member") {
    return {
      supported: true,
      state,
      message: "Paired with this daemon. Cluster access requires approval.",
    };
  }
  if (state.type !== "member")
    return {
      supported: true,
      state,
      issues: issues.issues,
      message:
        state.type === "unaffiliated"
          ? "Not in a cluster."
          : state.type === "joining"
            ? "Joining: waiting for primary approval and synchronization."
            : state.type === "leaving"
              ? "Leaving: waiting for primary removal."
              : state.type === "removalPending"
                ? "Join canceled locally; primary removal is still pending."
                : "This node was removed from its cluster.",
    };
  const history = await rpc.readClusterHistory(transport, {
    clusterId: state.head.clusterId,
  });
  let verified = await verifyHistory(history);
  const id = hex(verified.head.clusterId);
  if (machine.cluster && machine.cluster.id !== id)
    throw new Error(
      "Daemon cluster changed. Existing cluster trust was not transferred.",
    );
  let saved = await clusterKey(id);
  if (saved.history) await verifyHistory(history, saved.history);
  saved = await storeHistory(history);
  // storeHistory may return a newer head saved concurrently by another tab.
  verified = await verifyHistory(saved.history!);
  if (saved.grantId) {
    const grant = verified.grants.get(hex(saved.grantId));
    if (
      !grant ||
      !same(grant.client, saved.publicKey) ||
      grant.expires * 1000 <= Date.now()
    ) {
      const renewableExpiry =
        grant &&
        same(grant.client, saved.publicKey) &&
        grant.expires * 1000 <= Date.now() &&
        machine.clientId &&
        machine.clientSecret;
      if (!newPairing && !renewableExpiry)
        return {
          supported: true,
          state,
          issues: issues.issues,
          record: saved,
          message:
            "Cluster grant was revoked or expired. Local pairing remains available; pair again to request new cluster access.",
        };
      if (newPairing) await resetGrantAfterPairing(id, saved.grantId);
      else if (!(await resetExpiredGrant(saved))) {
        // A concurrent tab changed the decision's history. Do not use the stale
        // expiry decision to clear a revoked grant. Next sync re-evaluates it.
        return {
          supported: true,
          state,
          issues: issues.issues,
          record: await readCluster(id),
          message:
            "Cluster approval changed in another tab. Refreshing its status.",
        };
      }
      saved = await clusterKey(id);
    }
  }
  if (!saved.grantId && machine.clientId && machine.clientSecret) {
    const challenge = await rpc.beginClusterClientAdoption(transport, {
      clientPublicKey: saved.publicKey,
    });
    if (
      !same(challenge.clusterId, verified.head.clusterId) ||
      !same(challenge.clientPublicKey, saved.publicKey) ||
      !same(challenge.issuerAdmissionId, state.localAdmissionId) ||
      challenge.expiresAtUnix * 1000 <= Date.now()
    )
      throw new Error("Invalid pairing adoption challenge");
    const result = await rpc.completeClusterClientAdoption(transport, {
      grantId: challenge.grantId,
      clientProof: await sign(saved.privateKey, adoptionBody(challenge)),
    });
    if (result.type === "accepted") {
      await verifyHistory(result.history, saved.history);
      saved = await storeHistory(result.history, challenge.grantId);
    } else {
      return {
        supported: true,
        state,
        issues: issues.issues,
        message:
          result.type === "pending"
            ? "Local pairing is ready. Cluster access is waiting for the primary."
            : result.type === "cancellationNeedsActiveMember"
              ? "Grant cancellation needs an active cluster member."
              : "Cluster pairing was rejected. Local access remains available.",
      };
    }
  }
  return {
    supported: true,
    state,
    record: saved,
    issues: issues.issues,
    message: issues.issues.length
      ? "Cluster access is ready. A grant cancellation still needs an active member."
      : "Cluster access is ready.",
  };
}
