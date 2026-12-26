import { browserClientLabel } from "./client-label.ts";
import { findSavedClusterBinding } from "../cluster/connection.ts";
import { createSignal, createMemo, untrack } from "solid-js";
import { bunja } from "bunja";
import { machineStoreBunja } from "./machine-store.ts";
import {
  Machine,
  inferMachineNameFromUrl,
  normalizeMachineUrl,
} from "./machines.ts";
import type { rpcSessionBunja } from "./rpc-session.ts";
import type { MachineModalMode } from "./types.ts";

type PairingRpc = Pick<
  ReturnType<typeof rpcSessionBunja.init>,
  "startPairingSession" | "completePairingSession"
>;
export const machineModalBunja = bunja(() => {
  const machines = bunja.use(machineStoreBunja);
  const [targetId, setTargetId] = createSignal<string>();
  const target = createMemo(() =>
    machines.machines().find((m) => m.id === targetId()),
  );
  const [machineName, setMachineName] = createSignal("");
  const [machineNameEdited, setMachineNameEdited] = createSignal(false);
  const [baseUrl, setBaseUrl] = createSignal("");
  const [configNameDraft, setConfigNameDraft] = createSignal("");
  const [configUrlDraft, setConfigUrlDraft] = createSignal("");
  const [machineModalMode, setMachineModalMode] = createSignal<
    MachineModalMode | undefined
  >(undefined);
  const [machineFormError, setMachineFormError] = createSignal("");
  const [pairingCode, setPairingCode] = createSignal("");
  const [pairingConfirmationCode, setPairingConfirmationCode] = createSignal<
    string | undefined
  >(undefined);
  const [pairingCodeExpiresAtUnix, setPairingCodeExpiresAtUnix] = createSignal<
    number | undefined
  >(undefined);
  const [isRequestingPairingCode, setIsRequestingPairingCode] =
    createSignal(false);
  const [isPairing, setIsPairing] = createSignal(false);
  const [isAddingMachine, setIsAddingMachine] = createSignal(false);
  const modalTitle = createMemo(() => machineModalTitle(machineModalMode()));
  let pairingRequestSerial = 0;
  let addRequestSerial = 0;
  let addInFlight = false;
  let active = false;
  let pairingInFlight = false;
  bunja.effect(() => {
    active = true;
    return () => {
      active = false;
      pairingRequestSerial++;
      addRequestSerial++;
    };
  });
  async function addMachine() {
    if (addInFlight) return;
    setMachineFormError("");
    let normalizedBaseUrl;
    try {
      normalizedBaseUrl = normalizeMachineUrl(untrack(baseUrl));
    } catch (err) {
      setMachineFormError(errorMessage(err));
      return;
    }
    const draftName = untrack(machineName);
    const draftUrl = untrack(baseUrl);
    const draftMode = untrack(machineModalMode);
    const machine: Machine = {
      id: crypto.randomUUID(),
      name: draftName.trim() || inferMachineNameFromUrl(normalizedBaseUrl),
      nameSource:
        untrack(machineNameEdited) && draftName.trim() ? "client" : "daemon",
      baseUrl: normalizedBaseUrl,
    };
    const serial = ++addRequestSerial;
    const isCurrentAdd = () =>
      active &&
      serial === addRequestSerial &&
      untrack(machineModalMode) === draftMode &&
      untrack(machineName) === draftName &&
      untrack(baseUrl) === draftUrl;
    addInFlight = true;
    setIsAddingMachine(true);
    try {
      machine.cluster = await findSavedClusterBinding(machine.baseUrl);
    } catch {
      // Do not silently initiate a new direct pairing when recovery is unknown.
      if (isCurrentAdd())
        setMachineFormError("Could not check saved cluster access. Try again.");
      return;
    } finally {
      if (serial === addRequestSerial) {
        addInFlight = false;
        if (active) setIsAddingMachine(false);
      }
    }
    if (!isCurrentAdd()) return;
    const binding = machine.cluster;
    const existing = untrack(machines.machines).find(
      (item) =>
        item.baseUrl === machine.baseUrl ||
        (binding &&
          item.cluster?.id === binding.id &&
          item.cluster.admissionId === binding.admissionId &&
          !item.clientSecret &&
          new URL(item.baseUrl).pathname === "/" &&
          new URL(item.baseUrl).origin === new URL(machine.baseUrl).origin),
    );
    if (existing) machines.revealMachine(existing.id);
    else machines.addMachine(machine);
    setMachineName("");
    setMachineNameEdited(false);
    setBaseUrl("");
    resetPairingCode();
    if (binding || existing) setMachineModalMode(undefined);
    else {
      setTargetId(machine.id);
      setMachineModalMode("pair");
    }
  }
  function closeMachineModal() {
    if (
      untrack(machines.machines).length === 0 &&
      untrack(machineModalMode) !== "add"
    )
      return;
    setMachineName("");
    setMachineNameEdited(false);
    setBaseUrl("");
    setTargetId(undefined);
    setMachineModalMode(undefined);
    setMachineFormError("");
    cancelPairingRequest();
    resetPairingCode();
  }
  function openAddMachineModal() {
    setTargetId(undefined);
    setMachineName("");
    setMachineNameEdited(false);
    setBaseUrl("");
    setMachineFormError("");
    cancelPairingRequest();
    resetPairingCode();
    if (untrack(machines.machines).length === 0) {
      setTargetId(undefined);
      setMachineModalMode(undefined);
      return;
    }
    setMachineModalMode("add");
  }
  function openAddMachineModalFromUrl(daemonUrl: string) {
    setTargetId(undefined);
    setMachineName(inferMachineNameFromUrl(daemonUrl));
    setMachineNameEdited(false);
    setBaseUrl(daemonUrl);
    setMachineFormError("");
    cancelPairingRequest();
    resetPairingCode();
    setMachineModalMode("add");
  }
  function openConfigMachineModal(machineId: string) {
    const machine = machines.findMachine(machineId);
    if (!machine) return;
    setTargetId(machine.id);
    setConfigNameDraft(machine.name);
    setConfigUrlDraft(machine.baseUrl);
    setMachineFormError("");
    cancelPairingRequest();
    resetPairingCode();
    setMachineModalMode("config");
  }
  function openPairMachineModal(machineId: string) {
    const machine = machines.findMachine(machineId);
    if (!machine) return;
    setTargetId(machine.id);
    cancelPairingRequest();
    resetPairingCode();
    setMachineFormError("");
    setMachineModalMode("pair");
  }
  function openDeleteMachineModal(machineId: string) {
    const machine = machines.findMachine(machineId);
    if (!machine) return;
    setTargetId(machine.id);
    setMachineFormError("");
    cancelPairingRequest();
    resetPairingCode();
    setMachineModalMode("delete");
  }
  function saveMachineConfig() {
    const selected = untrack(target);
    if (!selected) return;
    const name = untrack(configNameDraft).trim();
    if (!name) {
      setMachineFormError("Name is required");
      return;
    }
    let normalizedBaseUrl;
    try {
      normalizedBaseUrl = normalizeMachineUrl(untrack(configUrlDraft));
    } catch (err) {
      setMachineFormError(errorMessage(err));
      return;
    }
    machines.updateMachine(selected.id, (machine) => ({
      ...machine,
      name,
      nameSource: name === machine.name ? machine.nameSource : "client",
      baseUrl: normalizedBaseUrl,
    }));
    setMachineFormError("");
    setTargetId(undefined);
    setMachineModalMode(undefined);
  }
  function deleteTargetMachine() {
    const id = untrack(targetId);
    if (!id || untrack(machineModalMode) !== "delete") return;
    const deleted = machines.deleteMachine(id);
    if (!deleted) return;
    setMachineFormError("");
    cancelPairingRequest();
    resetPairingCode();
    setTargetId(undefined);
    setMachineModalMode(undefined);
    return deleted;
  }
  async function pairTarget(rpcSession: PairingRpc) {
    const selected = untrack(target);
    if (!selected || pairingInFlight || untrack(machineModalMode) !== "pair")
      return;
    const code = untrack(pairingCode).trim();
    if (!code) return;
    const serial = pairingRequestSerial;
    pairingInFlight = true;
    setIsPairing(true);
    setMachineFormError("");
    try {
      const credentials = await rpcSession.completePairingSession(code);
      if (!isCurrentPairingRequest(selected, serial)) return;
      machines.setMachineCredentials(selected.id, credentials);
      resetPairingCode();
      setTargetId(undefined);
      setMachineModalMode(undefined);
    } catch (err) {
      if (isCurrentPairingRequest(selected, serial)) {
        setMachineFormError(errorMessage(err));
      }
    } finally {
      if (active && serial === pairingRequestSerial) {
        pairingInFlight = false;
        setIsPairing(false);
      }
    }
  }
  function requestPairingCode(rpcSession: PairingRpc) {
    const machine = untrack(target);
    if (!machine || untrack(machineModalMode) !== "pair") return;
    const serial = ++pairingRequestSerial;
    const confirmationCode = createPairingConfirmationCode();
    const clientLabel = browserClientLabel();
    setMachineFormError("");
    resetPairingCode();
    setPairingConfirmationCode(confirmationCode);
    setIsRequestingPairingCode(true);
    void (async () => {
      try {
        const { pairingCodeExpiresAtUnix } =
          await rpcSession.startPairingSession(confirmationCode, clientLabel);
        if (!isCurrentPairingRequest(machine, serial)) return;
        setPairingCodeExpiresAtUnix(pairingCodeExpiresAtUnix);
      } catch (err) {
        if (!isCurrentPairingRequest(machine, serial)) return;
        setMachineFormError(errorMessage(err));
      } finally {
        if (active && serial === pairingRequestSerial) {
          setIsRequestingPairingCode(false);
        }
      }
    })();
  }
  function cancelPairingRequest() {
    addRequestSerial++;
    addInFlight = false;
    setIsAddingMachine(false);
    pairingRequestSerial++;
    pairingInFlight = false;
    setIsPairing(false);
    setIsRequestingPairingCode(false);
  }
  function resetPairingCode() {
    setPairingCode("");
    setPairingConfirmationCode(undefined);
    setPairingCodeExpiresAtUnix(undefined);
  }
  function isCurrentPairingRequest(machine: Machine, serial: number) {
    return (
      active &&
      serial === pairingRequestSerial &&
      untrack(machineModalMode) === "pair" &&
      untrack(target)?.id === machine.id &&
      machines.findMachine(machine.id)?.baseUrl === machine.baseUrl
    );
  }
  function updateMachineNameDraft(value: string) {
    setMachineName(value);
    setMachineNameEdited(value.trim().length > 0);
  }
  function updateBaseUrlDraft(value: string) {
    setBaseUrl(value);
    if (!untrack(machineNameEdited)) {
      setMachineName(inferMachineNameFromUrl(value));
    }
  }
  return {
    machineName,
    setMachineName,
    baseUrl,
    setBaseUrl,
    configNameDraft,
    setConfigNameDraft,
    configUrlDraft,
    setConfigUrlDraft,
    machineModalMode,
    machineFormError,
    pairingCode,
    setPairingCode,
    pairingConfirmationCode,
    pairingCodeExpiresAtUnix,
    isRequestingPairingCode,
    isPairing,
    isAddingMachine,
    modalTitle,
    addMachine,
    closeMachineModal,
    openAddMachineModal,
    openAddMachineModalFromUrl,
    openConfigMachineModal,
    openPairMachineModal,
    openDeleteMachineModal,
    saveMachineConfig,
    target,
    deleteTargetMachine,
    pairTarget,
    requestPairingCode,
    updateMachineNameDraft,
    updateBaseUrlDraft,
  };
});
function machineModalTitle(mode?: MachineModalMode): string {
  switch (mode) {
    case "pair":
      return "Pair machine";
    case "config":
      return "Machine config";
    case "delete":
      return "Delete machine";
    case "add":
    case undefined:
      return "Add machine";
  }
}
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
function createPairingConfirmationCode(): string {
  const bytes = new Uint8Array(1);
  crypto.getRandomValues(bytes);
  return (bytes[0] % 100).toString().padStart(2, "0");
}
