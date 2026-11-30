import { browserClientLabel } from "./client-label.ts";
import { findSavedClusterBinding } from "../cluster/connection.ts";
import {
  createSignal,
  createMemo,
  createEffect,
  createRoot,
  getOwner,
  runWithOwner,
  onFlush,
  untrack,
} from "solid-js";
import { bunja } from "bunja";
import { machineMenuBunja } from "./machine-menu.ts";
import { machineBunja, machineStoreBunja } from "./machine-store.ts";
import {
  Machine,
  inferMachineNameFromUrl,
  normalizeMachineUrl,
} from "./machines.ts";
import { rpcSessionBunja } from "./rpc-session.ts";
import { MachineModalMode } from "./types.ts";
export const machineModalBunja = bunja(() => {
  const machines = bunja.use(machineStoreBunja);
  const machineState = bunja.use(machineBunja);
  const menu = bunja.use(machineMenuBunja);
  const rpcSession = bunja.use(rpcSessionBunja);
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
  const owner = getOwner();
  bunja.effect(() => {
    active = true;
    function consumePendingPair() {
      if (!active) return;
      const machineId = untrack(machines.pendingPairMachineId);
      if (!machineId) return;
      if (!machines.findMachine(machineId)) {
        machines.clearPendingPairMachine(machineId);
        return;
      }
      // Selection changes the UI's scope. An old instance must not start a
      // request on its previous RPC session; the new instance consumes on mount.
      if (untrack(machines.selectedId) !== machineId) {
        machines.selectMachine(machineId);
      }
      if (machineState.machineId !== machineId) return;
      machines.clearPendingPairMachine(machineId);
      openPairMachineModal(machineId);
    }
    const dispose = runWithOwner(owner, () =>
      createRoot((dispose) => {
        createEffect(machines.pendingPairMachineId, () => {
          // Consume a queued command after this reaction, never write its
          // observed source from the effect callback itself.
          onFlush(consumePendingPair);
        });
        return dispose;
      }),
    );
    return () => {
      active = false;
      dispose();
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
    const initialSelection = untrack(machines.selectedId);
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
      untrack(machines.selectedId) === initialSelection &&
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
    const existing =
      binding &&
      untrack(machines.machines).find(
        (item) =>
          item.cluster?.id === binding.id &&
          item.cluster.admissionId === binding.admissionId &&
          !item.clientSecret &&
          new URL(item.baseUrl).pathname === "/" &&
          new URL(item.baseUrl).origin === new URL(machine.baseUrl).origin,
      );
    if (existing) machines.selectMachine(existing.id);
    else machines.addMachine(machine);
    setMachineName("");
    setMachineNameEdited(false);
    setBaseUrl("");
    resetPairingCode();
    if (binding) setMachineModalMode(undefined);
    else machines.requestPairingForMachine(machine.id);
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
    setMachineModalMode(undefined);
    setMachineFormError("");
    cancelPairingRequest();
    resetPairingCode();
  }
  function openAddMachineModal() {
    menu.closeMachineMenu();
    setMachineName("");
    setMachineNameEdited(false);
    setBaseUrl("");
    setMachineFormError("");
    cancelPairingRequest();
    resetPairingCode();
    if (untrack(machines.machines).length === 0) {
      setMachineModalMode(undefined);
      return;
    }
    setMachineModalMode("add");
  }
  function openAddMachineModalFromUrl(daemonUrl: string) {
    menu.closeMachineMenu();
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
    machines.selectMachine(machine.id);
    setConfigNameDraft(machine.name);
    setConfigUrlDraft(machine.baseUrl);
    setMachineFormError("");
    cancelPairingRequest();
    resetPairingCode();
    menu.closeMachineMenu();
    setMachineModalMode("config");
  }
  function openPairMachineModal(machineId: string) {
    const machine = machines.findMachine(machineId);
    if (!machine) return;
    machines.selectMachine(machine.id);
    cancelPairingRequest();
    resetPairingCode();
    setMachineFormError("");
    menu.closeMachineMenu();
    setMachineModalMode("pair");
    requestPairingCode(machine);
  }
  function openDeleteMachineModal(machineId: string) {
    const machine = machines.findMachine(machineId);
    if (!machine) return;
    machines.selectMachine(machine.id);
    setMachineFormError("");
    cancelPairingRequest();
    resetPairingCode();
    menu.closeMachineMenu();
    setMachineModalMode("delete");
  }
  function saveMachineConfig() {
    const selected = untrack(machines.selected);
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
    setMachineModalMode(undefined);
  }
  function deleteSelectedMachine() {
    const deleted = machines.deleteSelectedMachine();
    if (!deleted) return;
    setMachineFormError("");
    cancelPairingRequest();
    resetPairingCode();
    setMachineModalMode(undefined);
  }
  async function pairSelected() {
    const selected = untrack(machines.selected);
    if (!selected || pairingInFlight) return;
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
  function requestPairingCode(machine: Machine) {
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
  function requestSelectedPairingCode() {
    const selected = untrack(machines.selected);
    if (!selected) return;
    requestPairingCode(selected);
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
      untrack(machines.selected)?.id === machine.id &&
      !!machines.findMachine(machine.id)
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
    deleteSelectedMachine,
    pairSelected,
    requestSelectedPairingCode,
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
