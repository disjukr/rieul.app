import { createRoot, createEffect, flush as flushSolid } from "solid-js";
import { test } from "node:test";
import {
  createBunjaStore,
  createReadScopeFn,
  type ScopeValuePairs,
} from "bunja";
const readScopes = (pairs: ScopeValuePairs) =>
  createReadScopeFn(pairs, () => {
    throw new Error("unexpected scope");
  });
import { isPaired, machineStoreBunja } from "../src/state/machine-store.ts";
import {
  inferMachineNameFromUrl,
  machineColors,
} from "../src/state/machines.ts";
import {
  type MachineStorage,
  MachineStorageScope,
} from "../src/state/machine-storage.ts";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
function memoryStorage() {
  const values = new Map<string, string>();
  let writes = 0;
  const storage: MachineStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      writes++;
      values.set(key, value);
    },
    removeItem: (key) => {
      writes++;
      values.delete(key);
    },
  };
  return { storage, values, writes: () => writes };
}

test("daemon names update auto labels and preserve explicit aliases", () => {
  assert(inferMachineNameFromUrl("https://123.example.test") === "123");
  assert(inferMachineNameFromUrl("https://192.0.2.1") === "192.0.2.1");
  assert(inferMachineNameFromUrl("https://[2001:db8::1]") === "[2001:db8::1]");
  const { storage, values } = memoryStorage();
  const bunjas = createBunjaStore({ wrapInstance: (init) => createRoot(init) });
  const owner = bunjas.get(
    machineStoreBunja,
    readScopes([[MachineStorageScope, storage]]),
  );
  const stop = owner.mount();
  const node = {
    id: "cluster:node",
    name: "studio",
    baseUrl: "https://studio.example.test:9012",
  };
  owner.value.addMachine(node);
  owner.value.addMachine({
    ...node,
    id: "alias",
    name: "Local alias",
    nameSource: "client",
  });
  owner.value.setReportedDaemonName(node.id, "리을 Studio");
  owner.value.setReportedDaemonName("alias", "Reported daemon");
  flushSolid();
  assert(owner.value.findMachine(node.id)?.name === "리을 Studio");
  assert(owner.value.findMachine("alias")?.name === "Local alias");
  assert(
    JSON.parse(values.get("rieul.machines.v1")!).find(
      (m: { id: string }) => m.id === node.id,
    ).nameSource === "daemon",
  );
  owner.value.setReportedDaemonName(node.id, undefined);
  flushSolid();
  assert(owner.value.findMachine(node.id)?.name === "studio");
  stop();
  bunjas.dispose();
});
const machine = { id: "one", name: "One", baseUrl: "https://one.example:9012" };

test("machine colors fill unused slots first and stay with the same ID after reordering", () => {
  const { storage, values } = memoryStorage();
  values.set(
    "rieul.machines.v1",
    JSON.stringify([machine, { ...machine, id: "chosen", color: "blue" }]),
  );
  const bunjas = createBunjaStore({ wrapInstance: (init) => createRoot(init) });
  const owner = bunjas.get(
    machineStoreBunja,
    readScopes([[MachineStorageScope, storage]]),
  );
  const stop = owner.mount();
  const state = owner.value;
  for (let i = 2; i < machineColors.length; i++)
    state.addMachine({ ...machine, id: String(i) });
  flushSolid();
  const colors = new Map(state.machines().map((item) => [item.id, item.color]));
  assert(colors.get("chosen") === "blue");
  assert(new Set(colors.values()).size === machineColors.length);
  state.moveMachine("chosen", machine.id);
  flushSolid();
  assert(state.machines()[0].id === "chosen");
  for (const item of JSON.parse(values.get("rieul.machines.v1")!))
    assert(item.color === colors.get(item.id));
  stop();
  bunjas.dispose();
});

test("machine persistence is shared until final consumer leaves and reloads on remount", () => {
  const persistence = memoryStorage();
  const bunjas = createBunjaStore({ wrapInstance: (init) => createRoot(init) });
  const read = readScopes([[MachineStorageScope, persistence.storage]]);
  const first = bunjas.get(machineStoreBunja, read);
  const stopFirst = first.mount();
  const second = bunjas.get(machineStoreBunja, read);
  const stopSecond = second.mount();
  assert(first.value === second.value, "consumers must share state");
  first.value.addMachine(machine);
  flushSolid();
  assert(
    persistence.writes() === 2,
    "one writer per signal despite multiple consumers",
  );
  stopFirst();
  second.value.toggleMachine(machine.id);
  flushSolid();
  assert(
    persistence.writes() === 3,
    "partial unmount must keep persistence alive",
  );
  stopSecond();
  second.value.revealMachine(machine.id);
  flushSolid();
  assert(persistence.writes() === 3, "final unmount must detach writers");
  persistence.values.set(
    "rieul.expanded-machines.v1",
    JSON.stringify([machine.id]),
  );
  const remounted = bunjas.get(machineStoreBunja, read);
  const stopRemounted = remounted.mount();
  assert(remounted.value !== first.value);
  assert((flushSolid(), remounted.value.expandedIds()[0]) === machine.id);
  assert((flushSolid(), remounted.value.machines())[0].id === machine.id);
  flushSolid();
  assert(persistence.writes() === 3, "mount must not overwrite stored data");
  stopRemounted();
  bunjas.dispose();
});

test("storage replacement and Bunja stores isolate identity and persistence", () => {
  const a = memoryStorage();
  const b = memoryStorage();
  b.values.set("rieul.machines.v1", JSON.stringify([machine]));
  b.values.set("rieul.expanded-machines.v1", "missing");
  const bunjas = createBunjaStore({ wrapInstance: (init) => createRoot(init) });
  const isolatedStore = createBunjaStore({
    wrapInstance: (init) => createRoot(init),
  });
  const get = (storage: MachineStorage, owner = bunjas) =>
    owner.get(machineStoreBunja, readScopes([[MachineStorageScope, storage]]));
  const first = get(a.storage);
  const replacement = get(b.storage);
  const isolated = get(b.storage, isolatedStore);
  const stops = [first.mount(), replacement.mount(), isolated.mount()];
  assert(first.value !== replacement.value);
  assert(replacement.value !== isolated.value);
  assert((flushSolid(), first.value.machines()).length === 0);
  assert(
    (flushSolid(), replacement.value.expandedIds()[0]) === machine.id,
    "invalid disclosure state falls back to first machine",
  );
  replacement.value.updateMachine(machine.id, (item) => ({
    ...item,
    name: "Changed",
  }));
  flushSolid();
  assert(a.writes() === 0);
  assert(b.writes() === 1);
  assert((flushSolid(), isolated.value.machines())[0].name === "One");
  first.value.addMachine({ ...machine, id: "two" });
  assert((flushSolid(), replacement.value.machines()).length === 1);
  stops.forEach((stop) => stop());
  isolatedStore.dispose();
  bunjas.dispose();
});

test("external storage edits are read on the next lifetime without live synchronization", () => {
  const persistence = memoryStorage();
  const bunjas = createBunjaStore({ wrapInstance: (init) => createRoot(init) });
  const read = readScopes([[MachineStorageScope, persistence.storage]]);
  const first = bunjas.get(machineStoreBunja, read);
  const stop = first.mount();
  persistence.values.set(
    "rieul.machines.v1",
    JSON.stringify([machine, { ...machine, id: "two" }]),
  );
  persistence.values.set("rieul.expanded-machines.v1", JSON.stringify(["two"]));
  assert(
    (flushSolid(), first.value.machines()).length === 0,
    "no new cross-tab synchronization behavior",
  );
  stop();
  const next = bunjas.get(machineStoreBunja, read);
  const stopNext = next.mount();
  assert((flushSolid(), next.value.expandedIds()[0]) === "two");
  stopNext();
  persistence.values.set("rieul.machines.v1", "invalid JSON");
  const corrupt = bunjas.get(machineStoreBunja, read);
  const stopCorrupt = corrupt.mount();
  assert(
    (flushSolid(), corrupt.value.machines()).length === 0 &&
      (flushSolid(), corrupt.value.expandedIds()[0]) === undefined,
  );
  stopCorrupt();
  bunjas.dispose();
});

test("unavailable storage keeps the existing error contract instead of silently losing data", () => {
  const bunjas = createBunjaStore({ wrapInstance: (init) => createRoot(init) });
  const denied = new Error("storage unavailable");
  const storage: MachineStorage = {
    getItem() {
      throw denied;
    },
    setItem() {
      throw denied;
    },
    removeItem() {
      throw denied;
    },
  };
  let received: unknown;
  try {
    bunjas.get(machineStoreBunja, readScopes([[MachineStorageScope, storage]]));
  } catch (error) {
    received = error;
  }
  assert(received === denied);
  bunjas.dispose();
});

test("machines expand independently and deleting one leaves the other expanded", () => {
  const persistence = memoryStorage(),
    bunjas = createBunjaStore({ wrapInstance: (init) => createRoot(init) });
  const owner = bunjas.get(
    machineStoreBunja,
    readScopes([[MachineStorageScope, persistence.storage]]),
  );
  const stop = owner.mount();
  owner.value.addMachine(machine);
  owner.value.addMachine({ ...machine, id: "two" });
  flushSolid();
  assert(owner.value.expandedIds().join(",") === "one,two");
  owner.value.toggleMachine("two");
  flushSolid();
  assert(owner.value.expandedIds().join(",") === "one");
  owner.value.revealMachine("two");
  flushSolid();
  const seen: string[][] = [];
  const off = createRoot((dispose) => {
    createEffect(owner.value.expandedIds, (ids) => {
      seen.push(ids);
    });
    return dispose;
  });
  flushSolid();
  seen.length = 0;
  const removed = owner.value.deleteMachine("one");
  flushSolid();
  assert(removed?.id === "one");
  assert(seen.length === 1 && seen[0].join(",") === "two");
  off();
  stop();
  bunjas.dispose();
});

test("cluster refresh preserves identity while still applying expiry, revocation and new local binding", async () => {
  const { fixture, id, concat } = await import("./helpers/cluster-history.ts");
  const { hex } = await import("../src/cluster/trust.ts");
  const f = await fixture();
  await f.admit();
  await f.adopt();
  const persistence = memoryStorage();
  const bunjas = createBunjaStore({ wrapInstance: (init) => createRoot(init) });
  const owner = bunjas.get(
    machineStoreBunja,
    readScopes([[MachineStorageScope, persistence.storage]]),
  );
  const stop = owner.mount();
  const state = owner.value;
  const record = () => ({
    id: hex(f.history.head.clusterId),
    privateKey: f.client.private,
    publicKey: f.client.public,
    grantId: id(5),
    history: f.history,
  });
  try {
    state.addMachine({
      id: "local",
      name: "Local",
      baseUrl: "https://root.test",
      clientSecret: "fixture",
    });
    await state.applyCluster(record(), "local", hex(id(2)));
    flushSolid();
    const first = state.machines(),
      selected = state.findMachine("local"),
      writes = persistence.writes();
    assert(first.length === 2 && selected?.cluster?.admissionId === hex(id(2)));
    await state.applyCluster(record(), "local", hex(id(2)));
    flushSolid();
    assert(
      state.machines() === first && state.findMachine("local") === selected,
      "identical poll must retain machine and list identity",
    );
    assert(
      persistence.writes() === writes,
      "identical poll must not persist again",
    );
    // An unchanged journal must still bind a newly paired source.
    state.addMachine({
      id: "second",
      name: "Second",
      baseUrl: "https://member.test",
      clientSecret: "fixture",
    });
    await state.applyCluster(record(), "second", hex(id(3)));
    flushSolid();
    assert(state.findMachine("second")?.cluster?.admissionId === hex(id(3)));
    // Expiry changes authorization without changing the journal head.
    const now = Date.now;
    try {
      Date.now = () => 2_000_000_001_000;
      await state.applyCluster(record(), "local", hex(id(2)));
      flushSolid();
      assert(
        state.machines().length === 2,
        "expired grant removes discovered-only member",
      );
      const expired = state.machines();
      await state.applyCluster(record(), "local", hex(id(2)));
      flushSolid();
      assert(
        state.machines() === expired,
        "unchanged unauthorized poll is also a no-op",
      );
    } finally {
      Date.now = now;
    }
    await f.append([4, id(5)], concat(new Uint8Array([4]), id(5)));
    await state.applyCluster(record());
    flushSolid();
    assert(
      state.machines().every((m) => m.clientSecret),
      "revocation preserves only local pairing access",
    );
  } finally {
    stop();
    bunjas.dispose();
  }
});

test("cluster discovery adds a signed route to the original shortcut and preserves the direct credentials", async () => {
  const { fixture, id, concat } = await import("./helpers/cluster-history.ts");
  const { hex } = await import("../src/cluster/trust.ts");
  const f = await fixture();
  await f.admit();
  await f.adopt();
  const record = {
    id: hex(f.history.head.clusterId),
    privateKey: f.client.private,
    publicKey: f.client.public,
    grantId: id(5),
    history: f.history,
  };
  const admissionId = hex(id(3));
  const duplicateId = `cluster:${record.id}:${admissionId}`;
  const { storage, values } = memoryStorage();
  const bunjas = createBunjaStore({ wrapInstance: (init) => createRoot(init) });
  const owner = bunjas.get(
    machineStoreBunja,
    readScopes([[MachineStorageScope, storage]]),
  );
  const stop = owner.mount();
  const state = owner.value;
  const direct = {
    id: "existing",
    name: "My Windows PC",
    baseUrl: "https://member.test:443",
    icon: "pc-case" as const,
    clientId: "direct-client",
    clientSecret: "direct-secret",
  };
  try {
    state.addMachine({
      ...direct,
      id: "alternate-port",
      baseUrl: "https://member.test:9012",
    });
    state.addMachine({
      ...direct,
      id: "alternate-path",
      baseUrl: "https://member.test:443/proxy",
    });
    await state.applyCluster(record);
    flushSolid();
    assert(
      new Set(state.machines().map((item) => item.color)).size ===
        state.machines().length,
    );
    assert(
      state.findMachine(duplicateId)?.name === "member",
      "use the short default name",
    );
    state.updateMachine(duplicateId, (m) => ({
      ...m,
      name: "member.test",
      nameSource: undefined,
    }));
    await state.applyCluster(record);
    flushSolid();
    assert(
      state.findMachine(duplicateId)?.name === "member",
      "shorten old generated names",
    );
    state.updateMachine(duplicateId, (m) => ({
      ...m,
      name: "Custom cluster name",
    }));
    await state.applyCluster(record);
    flushSolid();
    assert(state.findMachine(duplicateId)?.name === "Custom cluster name");

    state.addMachine(direct);
    state.revealMachine(duplicateId);
    await state.applyCluster(record);
    flushSolid();
    assert(
      !state.findMachine(duplicateId),
      "remove the redundant generated shortcut",
    );
    assert(
      state.expandedIds().join(",") ===
        "alternate-port,alternate-path,existing",
    );
    assert(state.findMachine(direct.id)?.baseUrl === direct.baseUrl);
    assert(state.findMachine(direct.id)?.icon === direct.icon);
    assert(state.findMachine(direct.id)?.clientId === direct.clientId);
    assert(state.findMachine(direct.id)?.cluster?.admissionId === admissionId);
    assert(
      values.get("rieul.expanded-machines.v1") ===
        JSON.stringify(state.expandedIds()),
    );
    await state.applyCluster(record, direct.id, admissionId);
    flushSolid();
    assert(state.findMachine(direct.id)?.cluster?.admissionId === admissionId);
    assert(state.findMachine(direct.id)?.name === direct.name);
    assert(state.findMachine(direct.id)?.clientSecret === direct.clientSecret);
    assert(!state.findMachine(duplicateId));
    state.clearMachineCredentials(direct.id);
    flushSolid();
    assert(
      isPaired(state.findMachine(direct.id)),
      "the granted route does not require a direct credential",
    );
    await f.append([4, id(5)], concat(new Uint8Array([4]), id(5)));
    await state.applyCluster({ ...record, history: f.history });
    flushSolid();
    assert(
      state.findMachine(direct.id)?.id === direct.id &&
        state.findMachine(direct.id)?.name === direct.name,
    );
    assert(
      !isPaired(state.findMachine(direct.id)),
      "revoked cluster access cannot authorize the shortcut",
    );
    assert(
      JSON.parse(values.get("rieul.machines.v1")!).find(
        (m: { id: string }) => m.id === direct.id,
      )?.baseUrl === "https://member.test:443",
    );
  } finally {
    stop();
    bunjas.dispose();
  }
});
