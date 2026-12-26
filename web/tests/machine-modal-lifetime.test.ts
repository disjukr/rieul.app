import { createRoot, flush as flushSolid } from "solid-js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { bunja, createBunjaStore, createReadScopeFn, override } from "bunja";
import { machineModalBunja } from "../src/state/machine-modal.ts";
import { machineStoreBunja } from "../src/state/machine-store.ts";
import { MachineIdScope } from "../src/state/machine-scopes.ts";
import { MachineStorageScope } from "../src/state/machine-storage.ts";
import { rpcSessionBunja } from "../src/state/rpc-session.ts";
import { rpcSessionStub } from "./helpers/rpc-session.ts";

async function flush() {
  for (let i = 0; i < 4; i++) {
    flushSolid();
    await Promise.resolve();
  }
}

test("pairing has a shared explicit target and rejects responses after retargeting or disposal", async () => {
  const calls: Array<{
    id: string | undefined;
    pending: ReturnType<
      typeof Promise.withResolvers<{ pairingCodeExpiresAtUnix: number }>
    >;
  }> = [];
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const store = createBunjaStore({
    wrapInstance: (init) => createRoot(init),
    overrides: [
      override(rpcSessionBunja, () => {
        const id = bunja.use(MachineIdScope);
        return rpcSessionStub({
          startPairingSession: () => {
            const pending = Promise.withResolvers<{
              pairingCodeExpiresAtUnix: number;
            }>();
            calls.push({ id, pending });
            return pending.promise;
          },
        });
      }),
    ],
  });
  const readA = createReadScopeFn(
    [
      [MachineStorageScope, storage],
      [MachineIdScope, "A"],
    ],
    () => {
      throw new Error("unexpected scope");
    },
  );
  const readB = createReadScopeFn(
    [
      [MachineStorageScope, storage],
      [MachineIdScope, "B"],
    ],
    () => {
      throw new Error("unexpected scope");
    },
  );
  try {
    const machines = store.get(machineStoreBunja, readA);
    const releaseMachines = machines.mount();
    machines.value.addMachine({
      id: "A",
      name: "A",
      baseUrl: "https://a.invalid",
    });
    machines.value.addMachine({
      id: "B",
      name: "B",
      baseUrl: "https://b.invalid",
    });
    await flush();
    const a = store.get(machineModalBunja, readA);
    const b = store.get(machineModalBunja, readB);
    assert.equal(a.value, b.value);
    const stopA = a.mount(),
      stopB = b.mount();
    const rpcA = store.get(rpcSessionBunja, readA),
      rpcB = store.get(rpcSessionBunja, readB);
    rpcA.mount();
    rpcB.mount();
    a.value.openPairMachineModal("missing");
    await flush();
    assert.equal(a.value.target(), undefined);
    a.value.openPairMachineModal("B");
    await flush();
    assert.equal(b.value.target()?.id, "B");
    b.value.requestPairingCode(rpcB.value);
    await flush();
    stopB();
    a.value.openPairMachineModal("A");
    await flush();
    a.value.requestPairingCode(rpcA.value);
    await flush();
    assert.deepEqual(
      calls.map((call) => call.id),
      ["B", "A"],
    );
    calls[0].pending.resolve({ pairingCodeExpiresAtUnix: 456 });
    await flush();
    assert.equal(a.value.pairingCodeExpiresAtUnix(), undefined);
    assert.equal(a.value.isRequestingPairingCode(), true);
    calls[1].pending.resolve({ pairingCodeExpiresAtUnix: 123 });
    await flush();
    assert.equal(a.value.pairingCodeExpiresAtUnix(), 123);
    assert.deepEqual(machines.value.expandedIds(), ["A", "B"]);
    a.value.requestPairingCode(rpcA.value);
    await flush();
    stopA();
    calls[2].pending.resolve({ pairingCodeExpiresAtUnix: 789 });
    await flush();
    assert.equal(a.value.pairingCodeExpiresAtUnix(), undefined);
    releaseMachines();
  } finally {
    store.dispose();
  }
});
