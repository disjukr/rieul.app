import { endpoint, hex, verifyHistory } from "../cluster/trust.ts";
import type { ClusterRecord } from "../cluster/storage.ts";
import {
  createSignal,
  createMemo,
  createEffect,
  createRoot,
  getOwner,
  runWithOwner,
  untrack,
} from "solid-js";
import { bunja } from "bunja";
import {
  inferMachineNameFromUrl,
  loadMachines,
  Machine,
  saveMachines,
} from "./machines.ts";
import { MachineIdScope } from "./machine-scopes.ts";
import { type MachineStorage, MachineStorageScope } from "./machine-storage.ts";
const SELECTED_MACHINE_STORAGE_KEY = "rieul.selected-machine-id.v1";
export const machineStoreBunja = bunja(() => {
  const storage = bunja.use(MachineStorageScope);
  const initialMachines = loadMachines(storage);
  const initialSelectedId = loadSelectedMachineId(initialMachines, storage);
  const [machines, setMachines] = createSignal<Machine[]>(initialMachines);
  const [selectedId, setSelectedId] = createSignal<string | undefined>(
    initialSelectedId,
  );
  const [pendingPairMachineId, setPendingPairMachineId] = createSignal<
    string | undefined
  >(undefined);
  const selected = createMemo(() => getMachine(machines(), selectedId()));
  const selectedIsPaired = createMemo(() => isPaired(selected()));
  function selectMachine(machineId?: string) {
    setSelectedId(machineId);
  }
  function findMachine(machineId?: string): Machine | undefined {
    return getMachine(untrack(machines), machineId);
  }
  function addMachine(machine: Machine) {
    setMachines((current) => [...current, machine]);
    setSelectedId(machine.id);
  }
  function moveMachine(sourceId: string, targetId: string) {
    if (sourceId === targetId) return;
    setMachines((current) => {
      const sourceIndex = current.findIndex((item) => item.id === sourceId);
      const targetIndex = current.findIndex((item) => item.id === targetId);
      if (sourceIndex < 0 || targetIndex < 0) return current;
      const next = current.slice();
      next.splice(sourceIndex, 1);
      next.splice(targetIndex, 0, current[sourceIndex]);
      return next;
    });
  }
  function updateMachine(
    machineId: string,
    update: (machine: Machine) => Machine,
  ) {
    setMachines((current) =>
      current.map((machine) =>
        machine.id === machineId ? update(machine) : machine,
      ),
    );
  }
  function setMachineCredentials(
    machineId: string,
    credentials: {
      clientId: string;
      clientSecret: string;
      clientCredentialExpiresAtUnix: number;
    },
  ) {
    updateMachine(machineId, (machine) => ({ ...machine, ...credentials }));
  }
  function clearMachineCredentials(machineId: string) {
    updateMachine(
      machineId,
      ({ clientSecret: _clientSecret, ...machine }) => machine,
    );
  }
  function setMachineCredentialExpiry(
    machineId: string,
    clientCredentialExpiresAtUnix: number,
  ) {
    updateMachine(machineId, (machine) => ({
      ...machine,
      clientCredentialExpiresAtUnix,
    }));
  }
  function requestPairingForMachine(machineId: string) {
    setPendingPairMachineId(machineId);
  }
  function clearPendingPairMachine(machineId: string) {
    setPendingPairMachineId((current) =>
      current === machineId ? undefined : current,
    );
  }
  function deleteSelectedMachine(): Machine | undefined {
    const current = untrack(selected);
    if (!current) return;
    setMachines((items) => {
      const remaining = items.filter((machine) => machine.id !== current.id);
      setSelectedId((id) => (id === current.id ? remaining[0]?.id : id));
      return remaining;
    });
    return current;
  }
  const owner = getOwner();
  bunja.effect(() =>
    runWithOwner(owner, () =>
      createRoot((dispose) => {
        let persistedMachines = initialMachines;
        let persistedSelectedId = initialSelectedId;
        createEffect(machines, (value) => {
          if (value === persistedMachines) return;
          saveMachines(value, storage);
          persistedMachines = value;
        });
        createEffect(selectedId, (value) => {
          if (value === persistedSelectedId) return;
          saveSelectedMachineId(value, storage);
          persistedSelectedId = value;
        });
        return dispose;
      }),
    ),
  );
  const appliedClusterHeads = new Map<
    string,
    { sequence: number; hash: string }
  >();
  async function applyCluster(
    record: ClusterRecord,
    sourceId?: string,
    sourceAdmission?: string,
  ) {
    if (!record.history || !record.grantId) return;
    const verified = await verifyHistory(record.history);
    if (hex(verified.head.clusterId) !== record.id) return;
    setMachines((current) => {
      const prior = appliedClusterHeads.get(record.id),
        nextHash = hex(verified.head.entryHash);
      if (prior && prior.sequence > verified.head.sequence) return current;
      if (
        prior &&
        prior.sequence === verified.head.sequence &&
        prior.hash !== nextHash
      )
        return current; // Fail closed without throwing from a deferred signal updater.
      appliedClusterHeads.set(record.id, {
        sequence: verified.head.sequence,
        hash: nextHash,
      });
      const valid = verified.grants.get(hex(record.grantId!));
      const authorized =
        valid &&
        valid.expires * 1000 > Date.now() &&
        hex(valid.client) === hex(record.publicKey);
      const bound = current.map((m) =>
        authorized &&
        m.id === sourceId &&
        sourceAdmission &&
        verified.members.has(sourceAdmission) &&
        new URL(m.baseUrl).pathname === "/" &&
        endpoint(verified.members.get(sourceAdmission)!.endpoint) ===
          new URL(m.baseUrl).origin &&
        (!m.cluster || m.cluster.id === record.id) &&
        m.cluster?.admissionId !== sourceAdmission
          ? { ...m, cluster: { id: record.id, admissionId: sourceAdmission } }
          : m,
      );
      let next = bound.flatMap((m) => {
        const binding = m.cluster;
        if (
          !binding ||
          binding.id !== record.id ||
          (authorized && verified.members.has(binding.admissionId))
        )
          return [m];
        if (
          !m.clientSecret &&
          m.id === `cluster:${record.id}:${binding.admissionId}`
        )
          return [];
        // Remove access from an invalid grant, not the user's saved machine.
        const url = new URL(m.baseUrl);
        return [
          {
            ...m,
            cluster: undefined,
            baseUrl: url.port ? m.baseUrl : `${url.origin}:443`,
          },
        ];
      });
      const replacements = new Map<string, string>();
      if (authorized) {
        const originCounts = new Map<string, number>();
        for (const member of verified.members.values()) {
          const origin = endpoint(member.endpoint);
          originCounts.set(origin, (originCounts.get(origin) ?? 0) + 1);
        }
        for (const member of verified.members.values()) {
          const baseUrl = endpoint(member.endpoint);
          const admissionId = hex(member.admissionId);
          const id = `cluster:${record.id}:${admissionId}`;
          const isBound = (m: Machine) =>
            m.cluster?.id === record.id &&
            m.cluster.admissionId === admissionId;
          const generated = next.find(
            (m) => m.id === id && !m.clientSecret && isBound(m),
          );
          // Keep the saved shortcut even if its direct credentials were cleared.
          // This binds only a signed cluster route, not the direct credential:
          // cluster authentication must still prove the member key at this origin.
          const direct =
            next.find((m) => m !== generated && isBound(m)) ??
            (originCounts.get(baseUrl) === 1
              ? next.find((m) => {
                  if (m.cluster) return false;
                  const url = new URL(m.baseUrl);
                  return (
                    !url.username &&
                    !url.password &&
                    url.pathname === "/" &&
                    url.origin === baseUrl
                  );
                })
              : undefined);
          if (direct) {
            if (!isBound(direct))
              next = next.map((m) =>
                m === direct
                  ? { ...m, cluster: { id: record.id, admissionId } }
                  : m,
              );
            if (generated) {
              next = next.filter((m) => m !== generated);
              replacements.set(id, direct.id);
            }
            continue;
          }
          if (next.some(isBound)) {
            if (
              generated &&
              generated.name === new URL(generated.baseUrl).host
            ) {
              const name = inferMachineNameFromUrl(generated.baseUrl);
              if (name !== generated.name)
                next = next.map((m) => (m === generated ? { ...m, name } : m));
            }
            continue;
          }
          next.push({
            id,
            name: inferMachineNameFromUrl(baseUrl),
            baseUrl,
            cluster: { id: record.id, admissionId },
          });
        }
      }
      setSelectedId((id) =>
        id && !next.some((m) => m.id === id)
          ? (replacements.get(id) ?? next[0]?.id)
          : id,
      );
      return next.length === current.length &&
        next.every((m, i) => m === current[i])
        ? current
        : next;
    });
  }
  return {
    applyCluster,
    machines,
    selectedId,
    selected,
    selectedIsPaired,
    pendingPairMachineId,
    selectMachine,
    findMachine,
    addMachine,
    moveMachine,
    updateMachine,
    setMachineCredentials,
    clearMachineCredentials,
    setMachineCredentialExpiry,
    requestPairingForMachine,
    clearPendingPairMachine,
    deleteSelectedMachine,
  };
});
export const machineBunja = bunja(() => {
  const machineId = bunja.use(MachineIdScope);
  const machines = bunja.use(machineStoreBunja);
  const machine = createMemo(() => getMachine(machines.machines(), machineId));
  const paired = createMemo(() => isPaired(machine()));
  return {
    machineId,
    machine,
    isPaired: paired,
  };
});
function getMachine(
  machines: Machine[],
  machineId?: string,
): Machine | undefined {
  return machines.find((machine) => machine.id === machineId);
}
function loadSelectedMachineId(
  machines: Machine[],
  storage: MachineStorage,
): string | undefined {
  const stored = storage.getItem(SELECTED_MACHINE_STORAGE_KEY);
  if (stored && getMachine(machines, stored)) return stored;
  return machines[0]?.id;
}
function saveSelectedMachineId(
  machineId: string | undefined,
  storage: MachineStorage,
) {
  if (machineId) {
    storage.setItem(SELECTED_MACHINE_STORAGE_KEY, machineId);
  } else {
    storage.removeItem(SELECTED_MACHINE_STORAGE_KEY);
  }
}
export function isPaired(machine?: Machine): boolean {
  return Boolean(
    machine?.cluster || (machine?.clientId && machine?.clientSecret),
  );
}
