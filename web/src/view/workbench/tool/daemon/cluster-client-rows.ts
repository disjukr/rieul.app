import { createEffect, createMemo, createSignal } from "solid-js";
import { useBunja } from "bunja/solid";
import { revokeClusterGrant } from "../../../../cluster/manage.ts";
import {
  equalHead,
  hex,
  verifyHistory,
  type VerifiedCluster,
} from "../../../../cluster/trust.ts";
import { machineStoreBunja } from "../../../../state/machine-store.ts";
import { rpcSessionBunja } from "../../../../state/rpc-session.ts";

export function useClusterClientRows() {
  const session = useBunja(rpcSessionBunja);
  const machines = useBunja(machineStoreBunja);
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
  async function revoke(id: string) {
    const targetId = machines().selectedId();
    const cluster = snapshot();
    if (!cluster?.grants.has(id))
      throw new Error("The cluster approval is no longer current");
    const transport = await session().webTransport();
    const latest = snapshot();
    if (
      machines().selectedId() !== targetId ||
      !latest?.grants.has(id) ||
      hex(latest.head.clusterId) !== hex(cluster.head.clusterId)
    )
      throw new Error("The cluster approval is no longer current");
    try {
      await revokeClusterGrant(
        transport,
        Uint8Array.from(id.match(/../g)!, (byte) => parseInt(byte, 16)),
      );
    } finally {
      if (machines().selectedId() === targetId)
        await session().refreshCluster();
    }
  }
  return {
    grants,
    currentGrant,
    issuerName,
    issues: () => status().issues ?? [],
    revoke,
  };
}
