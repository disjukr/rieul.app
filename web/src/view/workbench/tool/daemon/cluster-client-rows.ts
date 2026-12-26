import { createEffect, createMemo, createSignal } from "solid-js";
import { useBunja } from "bunja/solid";
import { revokeClusterGrant } from "../../../../cluster/manage.ts";
import {
  equalHead,
  hex,
  verifyHistory,
  type VerifiedCluster,
} from "../../../../cluster/trust.ts";
import {
  machineBunja,
  machineStoreBunja,
} from "../../../../state/machine-store.ts";
import { rpcSessionBunja } from "../../../../state/rpc-session.ts";

export function useClusterClientRows() {
  const session = useBunja(rpcSessionBunja);
  const machines = useBunja(machineStoreBunja);
  const owner = useBunja(machineBunja);
  const status = () => session().cluster();
  const [verified, setVerified] = createSignal<VerifiedCluster>();
  createEffect(
    () => status().record?.history,
    (history) => {
      let current = true;
      if (!history) setVerified(undefined);
      else
        void verifyHistory(history).then(
          (snapshot) => {
            if (current) {
              setVerified((previous) =>
                previous && equalHead(previous.head, snapshot.head)
                  ? previous
                  : snapshot,
              );
            }
          },
          () => {
            if (current) setVerified(undefined);
          },
        );
      return () => {
        current = false;
      };
    },
  );
  const snapshot = createMemo(() => {
    const { state, record, supported } = status();
    const signed = verified();
    if (
      !supported ||
      state?.type !== "member" ||
      !record?.history ||
      !signed ||
      hex(state.head.clusterId) !== hex(signed.head.clusterId) ||
      signed.head.sequence < state.head.sequence ||
      (signed.head.sequence === state.head.sequence &&
        !equalHead(state.head, signed.head)) ||
      !signed.members.has(hex(state.localAdmissionId)) ||
      !equalHead(record.history.head, signed.head)
    )
      return undefined;
    return signed;
  });
  const grants = () => snapshot()?.grants;
  const subjectPrefix = createMemo(() => {
    const state = status().state;
    if (state?.type !== "member" || !snapshot()) return undefined;
    // Matches Principal::subject on the daemon, including this admission.
    return `cluster:${hex(state.head.clusterId)}:${hex(state.localAdmissionId)}:`;
  });
  const currentGrant = () => {
    const id = status().record?.grantId;
    return id ? hex(id) : undefined;
  };
  const issuerName = (issuer: Uint8Array) => {
    const cluster = snapshot();
    const key = hex(issuer);
    return (
      machines()
        .machines()
        .find(
          (machine) =>
            machine.cluster?.id === (cluster && hex(cluster.head.clusterId)) &&
            machine.cluster?.admissionId === key,
        )?.name ?? `issuer ${key.slice(0, 12)}`
    );
  };
  function row(id: string) {
    const grant = grants()?.get(id);
    const prefix = subjectPrefix();
    if (!grant || !prefix) return undefined;
    return {
      subject: prefix + id,
      grantId: id,
      label: grant.label ?? `Cluster client ${id.slice(0, 12)}`,
      current: currentGrant() === id,
      issuer: issuerName(grant.issuer),
      expiresAtUnix: grant.expires,
    };
  }
  function detail(subject: string) {
    const prefix = subjectPrefix();
    if (!prefix || !subject.startsWith(prefix)) return undefined;
    return row(subject.slice(prefix.length));
  }
  const detailsReady = () => {
    const { state } = status();
    return Boolean(subjectPrefix() || (state && state.type !== "member"));
  };
  async function revoke(subject: string) {
    const targetId = owner().machine()?.id;
    const grant = detail(subject);
    const { state, record } = status();
    if (!grant || state?.type !== "member" || !record?.history)
      throw new Error("The cluster approval is no longer current");
    const transport = await session().webTransport();
    if (owner().machine()?.id !== targetId || !detail(subject))
      throw new Error("The cluster approval is no longer current");
    try {
      await revokeClusterGrant(
        transport,
        Uint8Array.from(grant.grantId.match(/../g)!, (byte) =>
          parseInt(byte, 16),
        ),
        { history: record.history, admissionId: hex(state.localAdmissionId) },
      );
    } finally {
      if (owner().machine()?.id === targetId) await session().refreshCluster();
    }
  }
  return {
    grants,
    currentGrant,
    row,
    detail,
    detailsReady,
    issues: () => status().issues ?? [],
    revoke,
  };
}
