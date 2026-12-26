import {
  decodeDatagramMessage,
  encodeDatagramMessage,
  DatagramMessageKind,
} from "../src/protocol/wire.ts";
import { createRoot, createSignal, flush as flushSolid } from "solid-js";
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { bunja, createBunjaStore, createReadScopeFn, override } from "bunja";
import { nowBunja } from "../src/state/now.ts";
import * as protocol from "../src/protocol/client.ts";
import * as client from "../src/protocol/generated/client.ts";
import * as cluster from "../src/cluster/connection.ts";
import { machineBunja, machineStoreBunja } from "../src/state/machine-store.ts";
import {
  MachineIdScope,
  MachineBaseUrlScope,
} from "../src/state/machine-scopes.ts";
import { MachineStorageScope } from "../src/state/machine-storage.ts";
import { WorkbenchTabIdScope } from "../src/state/workbench-scopes.ts";
import {
  UdpAddressFamily,
  ProcId,
  type DaemonInfo,
  type UdpAssociationResponse,
} from "../src/protocol/generated/rpc.ts";
import { rpcSessionStub } from "./helpers/rpc-session.ts";
let open: typeof protocol.openWebTransport;
let getInfo: typeof client.getDaemonInfo;
let renew: typeof client.renewClientCredential;
let openUdp: typeof client.associateUdpSocket;
let authenticate: typeof protocol.authenticateWebTransport = async () => {};
let clusterAuthenticate = cluster.authenticateCluster;
let detachedAuthenticate = cluster.authenticateDetached;
let clusterSync = cluster.synchronizeCluster;
let finalizePromotion = client.finalizeClusterClientPromotion;
mock.module("../src/cluster/connection.ts", {
  namedExports: {
    ...cluster,
    authenticateCluster: (...args: Parameters<typeof clusterAuthenticate>) =>
      clusterAuthenticate(...args),
    authenticateDetached: (...args: Parameters<typeof detachedAuthenticate>) =>
      detachedAuthenticate(...args),
    synchronizeCluster: (...args: Parameters<typeof clusterSync>) =>
      clusterSync(...args),
  },
});
mock.module("../src/protocol/client.ts", {
  namedExports: {
    ...protocol,
    authenticateWebTransport: (...args: Parameters<typeof authenticate>) =>
      authenticate(...args),
    openWebTransport: (...args: Parameters<typeof open>) => open(...args),
  },
});
mock.module("../src/protocol/generated/client.ts", {
  namedExports: {
    ...client,
    associateUdpSocket: (...args: Parameters<typeof openUdp>) =>
      openUdp(...args),
    renewClientCredential: (...args: Parameters<typeof renew>) =>
      renew(...args),
    getDaemonInfo: (...args: Parameters<typeof getInfo>) => getInfo(...args),
    finalizeClusterClientPromotion: (
      ...args: Parameters<typeof finalizePromotion>
    ) => finalizePromotion(...args),
  },
});
const { rpcSessionBunja } = await import("../src/state/rpc-session.ts");
const { machineModalBunja } = await import("../src/state/machine-modal.ts");
const { fileViewerBunja, FsEntryPathScope: pathScope } = await import(
  "../src/view/workbench/tool/files/content/file-viewer/state.tsx"
);
async function flush() {
  for (let i = 0; i < 40; i++) {
    flushSolid();
    await Promise.resolve();
  }
  flushSolid();
}
function fixture(overrides: Parameters<typeof createBunjaStore>[0] = {}) {
  const store = createBunjaStore({
    wrapInstance: (init) => createRoot(init),
    overrides: [
      override(nowBunja, () => {
        const [value] = createSignal(0);
        return {
          now: value,
          nowEverySecond: value,
        };
      }),
      ...(overrides.overrides ?? []),
    ],
  });
  const storage = {
    getItem: (key: string) =>
      key === "rieul.machines.v1"
        ? JSON.stringify([{ id: "a", name: "A", baseUrl: "https://a" }])
        : "a",
    setItem() {},
    removeItem() {},
  };
  const readFor = (id: string) =>
    createReadScopeFn(
      [
        [MachineStorageScope, storage],
        [MachineIdScope, id],
        [MachineBaseUrlScope, "https://" + id],
        [WorkbenchTabIdScope, "tab"],
        [pathScope, "/file.txt"],
      ],
      () => undefined as never,
    );
  return { store, read: readFor("a"), readFor };
}
function transport() {
  const closed = Promise.withResolvers<void>();
  let reader!: ReadableStreamDefaultController<Uint8Array>;
  let ended = false;
  return {
    closed: closed.promise,
    datagrams: {
      readable: new ReadableStream<Uint8Array>({
        start(c) {
          reader = c;
        },
        cancel() {
          ended = true;
          closed.resolve();
        },
      }),
      writable: new WritableStream<Uint8Array>(),
    },
    close() {
      if (!ended) {
        ended = true;
        reader.close();
        closed.resolve();
      }
    },
  } as unknown as WebTransport;
}
const info = (instanceId: string): DaemonInfo => ({
  instanceId,
  version: "fixture",
  os: "fixture",
  supportedProcIds: [],
  startedAtMs: 0,
  serverTimeMs: 0,
});
test("pageshow does not replace an initial RPC connection that is still opening", async (t) => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const windowFixture = new EventTarget();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: windowFixture,
  });
  const opening = Promise.withResolvers<WebTransport>();
  let opens = 0;
  open = () => {
    opens++;
    return opening.promise;
  };
  getInfo = async () => info("initial");
  const f = fixture();
  const entry = f.store.get(rpcSessionBunja, f.read);
  const stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
    if (originalWindow)
      Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  await flush();
  assert.equal(opens, 1);
  windowFixture.dispatchEvent(
    Object.assign(new Event("pageshow"), { persisted: true }),
  );
  await flush();
  assert.equal(opens, 1);
  opening.resolve(transport());
  await flush();
  assert.equal(entry.value.daemonInstanceId(), "initial");
});
test("reconnected RPC ignores old daemon info success and failure", async (t) => {
  const requests: ReturnType<typeof Promise.withResolvers<DaemonInfo>>[] = [];
  open = async () => transport();
  getInfo = () => {
    const pending = Promise.withResolvers<DaemonInfo>();
    requests.push(pending);
    return pending.promise;
  };
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  entry.value.reconnect();
  await flush();
  requests[1].resolve(info("new"));
  await flush();
  requests[0].resolve(info("old"));
  await flush();
  assert.equal((flushSolid(), entry.value.daemonInstanceId()), "new");
  entry.value.reconnect();
  await flush();
  entry.value.reconnect();
  await flush();
  requests[3].resolve(info("newest"));
  await flush();
  requests[2].reject(new Error("old failure"));
  await flush();
  assert.equal((flushSolid(), entry.value.daemonInstanceId()), "newest");
});
test("pair completion cannot update credentials or a replacement modal after cancellation", async () => {
  const pending = Promise.withResolvers<{
    clientId: string;
    clientSecret: string;
    clientCredentialExpiresAtUnix: number;
  }>();
  const f = fixture({
    overrides: [
      override(rpcSessionBunja, () => {
        bunja.use(machineBunja);
        return rpcSessionStub({
          startPairingSession: async () => ({ pairingCodeExpiresAtUnix: 100 }),
          completePairingSession: () => pending.promise,
        });
      }),
    ],
  });
  const entry = f.store.get(machineModalBunja, f.read),
    stop = entry.mount();
  entry.value.openPairMachineModal("a");
  await flush();
  entry.value.setPairingCode("1234");
  flushSolid();
  const complete = entry.value.pairTarget(
    f.store.get(rpcSessionBunja, f.read).value,
  );
  entry.value.closeMachineModal();
  entry.value.openAddMachineModal();
  pending.resolve({
    clientId: "old",
    clientSecret: "old",
    clientCredentialExpiresAtUnix: 100,
  });
  await complete;
  assert.equal(
    f.store.get(machineStoreBunja, f.read).value.findMachine("a")?.clientSecret,
    undefined,
  );
  assert.equal((flushSolid(), entry.value.machineModalMode()), "add");
  stop();
  f.store.dispose();
});
test("file viewer exposes transport failure instead of staying in detection", async () => {
  const f = fixture({
    overrides: [
      override(rpcSessionBunja, () =>
        rpcSessionStub({
          webTransport: async () => {
            throw new Error("offline fixture");
          },
        }),
      ),
    ],
  });
  const entry = f.store.get(fileViewerBunja, f.read),
    stop = entry.mount();
  await flush();
  assert.deepEqual((flushSolid(), entry.value.state()), {
    phase: "error",
    message: "offline fixture",
  });
  stop();
  f.store.dispose();
});

test("a transport opened before reconnect cannot publish state after the new connection", async (t) => {
  const pending = Promise.withResolvers<WebTransport>();
  let first = true;
  open = () => {
    if (first) {
      first = false;
      return pending.promise;
    }
    return Promise.resolve(transport());
  };
  getInfo = async () => info("current");
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  entry.value.reconnect();
  await flush();
  assert.equal((flushSolid(), entry.value.daemonInstanceId()), "current");
  const old = transport();
  pending.resolve(old);
  await flush();
  await old.closed;
  assert.equal((flushSolid(), entry.value.daemonInstanceId()), "current");
  assert.equal((flushSolid(), entry.value.connection()).phase, "reachable");
});

test("pairing late failure cannot overwrite a new machine or a disposed modal", async () => {
  for (const dispose of [false, true]) {
    const pending = Promise.withResolvers<never>();
    const f = fixture({
      overrides: [
        override(rpcSessionBunja, () =>
          rpcSessionStub({
            startPairingSession: async () => ({
              pairingCodeExpiresAtUnix: 100,
            }),
            completePairingSession: () => pending.promise,
          }),
        ),
      ],
    });
    const entry = f.store.get(machineModalBunja, f.read),
      stop = entry.mount();
    entry.value.openPairMachineModal("a");
    await flush();
    entry.value.setPairingCode("1234");
    flushSolid();
    const complete = entry.value.pairTarget(
      f.store.get(rpcSessionBunja, f.read).value,
    );
    if (dispose) stop();
    else {
      f.store
        .get(machineStoreBunja, f.read)
        .value.addMachine({ id: "b", name: "B", baseUrl: "https://b" });
      flushSolid();
      entry.value.openPairMachineModal("b");
    }
    flushSolid();
    const currentError = entry.value.machineFormError();
    pending.reject(new Error("late pairing failure"));
    await complete;
    assert.equal((flushSolid(), entry.value.machineFormError()), currentError);
    if (!dispose) stop();
    f.store.dispose();
  }
});

test("file viewer late transport failure cannot write after unmount", async () => {
  const pending = Promise.withResolvers<WebTransport>();
  const f = fixture({
    overrides: [
      override(rpcSessionBunja, () =>
        rpcSessionStub({ webTransport: () => pending.promise }),
      ),
    ],
  });
  const entry = f.store.get(fileViewerBunja, f.read),
    stop = entry.mount();
  stop();
  const before = (flushSolid(), entry.value.state());
  pending.reject(new Error("late transport failure"));
  await flush();
  assert.equal((flushSolid(), entry.value.state()), before);
  f.store.dispose();
});

test("daemon info arriving after transport close cannot restore ready state", async (t) => {
  const remote = transport(),
    pending = Promise.withResolvers<DaemonInfo>();
  open = async () => remote;
  getInfo = () => pending.promise;
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  remote.close();
  await flush();
  pending.resolve(info("closed"));
  await flush();
  assert.equal((flushSolid(), entry.value.daemonInfo()).phase, "idle");
  assert.equal((flushSolid(), entry.value.connection()).phase, "offline");
});

test("credential renewal from a replaced RPC session cannot overwrite its successor", async (t) => {
  const old = Promise.withResolvers<{
    clientCredentialExpiresAtUnix: number;
  }>();
  let first = true;
  renew = () => {
    if (first) {
      first = false;
      return old.promise;
    }
    return Promise.resolve({ clientCredentialExpiresAtUnix: 200 });
  };
  open = async () => transport();
  getInfo = async () => info("current");
  const f = fixture(),
    machines = f.store.get(machineStoreBunja, f.read).value;
  machines.setMachineCredentials("a", {
    clientId: "client",
    clientSecret: "secret",
    clientCredentialExpiresAtUnix: 0,
  });
  flushSolid();
  const entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  entry.value.reconnect();
  await flush();
  assert.equal(machines.findMachine("a")?.clientCredentialExpiresAtUnix, 200);
  old.resolve({ clientCredentialExpiresAtUnix: 100 });
  await flush();
  assert.equal(machines.findMachine("a")?.clientCredentialExpiresAtUnix, 200);
});

function observableTransport(closeNotification = true, maxDatagramSize = 1200) {
  const closed = Promise.withResolvers<void>();
  let reader!: ReadableStreamDefaultController<Uint8Array>;
  let readableEnded = false;
  let writesFail = false;
  let closeCount = 0;
  const pings: number[] = [];
  const messages: ReturnType<typeof decodeDatagramMessage>[] = [];
  const remote = {
    closed: closed.promise,
    datagrams: {
      maxDatagramSize,
      readable: new ReadableStream<Uint8Array>({
        start(value) {
          reader = value;
        },
        cancel() {
          readableEnded = true;
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write(bytes) {
          if (writesFail) throw new Error("datagram write failed");
          const message = decodeDatagramMessage(bytes);
          messages.push(message);
          if (message.kind === DatagramMessageKind.Ping)
            pings.push(message.pingId);
        },
      }),
    },
    close() {
      closeCount++;
      if (!readableEnded) {
        readableEnded = true;
        reader.close();
      }
      if (closeNotification) closed.resolve();
    },
  } as unknown as WebTransport;
  return {
    remote,
    pings,
    messages,
    receive(message: Parameters<typeof encodeDatagramMessage>[0]) {
      reader.enqueue(encodeDatagramMessage(message));
    },
    closed,
    closeCount: () => closeCount,
    failWrites() {
      writesFail = true;
    },
    endDatagrams() {
      readableEnded = true;
      reader.close();
    },
    failDatagrams() {
      readableEnded = true;
      reader.error(new Error("receive failed"));
    },
    pong(id: number) {
      reader.enqueue(
        encodeDatagramMessage({ kind: DatagramMessageKind.Pong, pingId: id }),
      );
    },
  };
}

for (const failure of [
  "closed resolution",
  "closed rejection",
  "receive EOF",
  "receive failure",
  "write failure",
  "heartbeat timeout",
] as const) {
  test(`RPC stops reporting reachable on ${failure} even without a transport close notification`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const remote = observableTransport();
    open = async () => remote.remote;
    getInfo = async () => info("live");
    const f = fixture(),
      entry = f.store.get(rpcSessionBunja, f.read),
      stop = entry.mount();
    t.after(() => {
      stop();
      f.store.dispose();
    });
    await flush();
    assert.equal(entry.value.connection().phase, "reachable");
    assert.equal(entry.value.daemonInstanceId(), "live");
    switch (failure) {
      case "closed resolution":
        remote.closed.resolve();
        break;
      case "closed rejection":
        remote.closed.reject(new Error("daemon exited"));
        break;
      case "receive EOF":
        remote.endDatagrams();
        break;
      case "receive failure":
        remote.failDatagrams();
        break;
      case "write failure":
        remote.pong(remote.pings[0]);
        await flush();
        remote.failWrites();
        t.mock.timers.tick(5000);
        break;
      case "heartbeat timeout":
        t.mock.timers.tick(4999);
        await flush();
        assert.equal(entry.value.connection().phase, "reachable");
        t.mock.timers.tick(1);
        break;
    }
    await flush();
    assert.equal(entry.value.connection().phase, "offline");
    assert.equal(entry.value.daemonInfo().phase, "idle");
    assert.equal(entry.value.daemonInstanceId(), undefined);
    if (!failure.startsWith("closed")) assert.equal(remote.closeCount(), 1);
    const sent = remote.pings.length;
    open = () => new Promise(() => {});
    t.mock.timers.tick(20000);
    await flush();
    assert.equal(
      remote.pings.length,
      sent,
      "lost sessions release their heartbeat timer",
    );
  });
}

test("matching pongs keep a session live; unrelated pongs cannot extend its deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const remote = observableTransport();
  open = async () => remote.remote;
  getInfo = async () => info("live");
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  for (let index = 0; index < 3; index++) {
    remote.pong(remote.pings.at(-1)!);
    await flush();
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(entry.value.connection().phase, "reachable");
  }
  remote.pong(99999);
  await flush();
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(entry.value.connection().phase, "offline");
});

test("a heartbeat timeout invalidates pending daemon info and old closure cannot affect reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const old = observableTransport(),
    fresh = observableTransport();
  const pendingInfo = Promise.withResolvers<DaemonInfo>();
  open = async () => old.remote;
  getInfo = () => pendingInfo.promise;
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(entry.value.connection().phase, "offline");
  open = async () => fresh.remote;
  getInfo = async () => info("fresh");
  entry.value.reconnect();
  await flush();
  pendingInfo.resolve(info("stale"));
  await flush();
  assert.equal(entry.value.connection().phase, "reachable");
  assert.equal(entry.value.daemonInstanceId(), "fresh");
});

test("transport loss during credential renewal cannot leave a connecting session alive", async (t) => {
  const remote = observableTransport(),
    renewal = Promise.withResolvers<{
      clientCredentialExpiresAtUnix: number;
    }>();
  open = async () => remote.remote;
  renew = () => renewal.promise;
  getInfo = async () => info("must not arrive");
  const f = fixture(),
    machines = f.store.get(machineStoreBunja, f.read).value;
  machines.setMachineCredentials("a", {
    clientId: "client",
    clientSecret: "secret",
    clientCredentialExpiresAtUnix: 0,
  });
  await flush();
  const entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  remote.closed.reject(new Error("lost during renewal"));
  await flush();
  assert.equal(entry.value.connection().phase, "offline");
  assert.equal(remote.closeCount(), 1);
  renewal.resolve({ clientCredentialExpiresAtUnix: 200 });
  await flush();
  assert.equal(entry.value.daemonInstanceId(), undefined);
  assert.equal(machines.findMachine("a")?.clientCredentialExpiresAtUnix, 0);
});

test("saved pairing credentials do not imply a live connection when opening fails", async (t) => {
  open = async () => {
    throw new Error("daemon not running");
  };
  const f = fixture(),
    machines = f.store.get(machineStoreBunja, f.read).value;
  machines.setMachineCredentials("a", {
    clientId: "client",
    clientSecret: "secret",
    clientCredentialExpiresAtUnix: 0,
  });
  await flush();
  const entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  assert.equal(entry.value.connection().phase, "offline");
  assert.equal(entry.value.daemonInfo().phase, "idle");
  assert.equal(machines.findMachine("a")?.clientId, "client");
});

test("a replaced transport's delayed close rejection cannot disconnect its successor", async (t) => {
  const old = observableTransport(false),
    fresh = observableTransport();
  open = async () => old.remote;
  getInfo = async () => info("old");
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  open = async () => fresh.remote;
  getInfo = async () => info("fresh");
  entry.value.reconnect();
  await flush();
  old.closed.reject(new Error("delayed old close"));
  await flush();
  assert.equal(entry.value.connection().phase, "reachable");
  assert.equal(entry.value.daemonInstanceId(), "fresh");
});

for (const loss of ["close", "error", "half-open"] as const) {
  test(`RPC automatically reconnects after ${loss} without replaying an RPC`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    t.mock.method(Math, "random", () => 0);
    const old = observableTransport(),
      fresh = observableTransport();
    let opens = 0;
    open = async () => (++opens === 1 ? old.remote : fresh.remote);
    getInfo = async () => info(`instance-${opens}`);
    const f = fixture(),
      entry = f.store.get(rpcSessionBunja, f.read),
      stop = entry.mount();
    t.after(() => {
      stop();
      f.store.dispose();
    });
    await flush();
    if (loss === "close") old.closed.resolve();
    else if (loss === "error") old.closed.reject(new Error("restart"));
    else t.mock.timers.tick(5000);
    await flush();
    const offline = entry.value.connection();
    assert.ok(offline.phase === "offline");
    assert.equal(
      offline.recovery?.error,
      loss === "half-open"
        ? "Heartbeat timed out"
        : loss === "close"
          ? "WebTransport connection closed"
          : "restart",
    );
    t.mock.timers.tick(249);
    await flush();
    assert.equal(opens, 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(opens, 2);
    assert.equal(entry.value.daemonInstanceId(), "instance-2");
    assert.equal(entry.value.connection().phase, "reachable");
    assert.equal(old.closeCount(), 1);
  });
}

test("a queued WebTransport recovery keeps its place past the initial connection deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(Math, "random", () => 0);
  const initial = observableTransport();
  const next = observableTransport();
  const ready = Promise.withResolvers<void>();
  let opens = 0;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "WebTransport");
  Object.defineProperty(globalThis, "WebTransport", {
    configurable: true,
    value: class {
      constructor() {
        return ++opens === 1
          ? Object.assign(initial.remote, { ready: Promise.resolve() })
          : Object.assign(next.remote, { ready: ready.promise });
      }
    },
  });
  open = protocol.openWebTransport;
  getInfo = async (transport) =>
    info(transport === initial.remote ? "old" : "new");
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
    if (previous) Object.defineProperty(globalThis, "WebTransport", previous);
    else Reflect.deleteProperty(globalThis, "WebTransport");
  });
  await flush();
  assert.equal(entry.value.daemonInstanceId(), "old");
  initial.closed.resolve();
  await flush();
  t.mock.timers.tick(250);
  await flush();
  t.mock.timers.tick(35_000);
  await flush();
  assert.equal(entry.value.connection().phase, "offline");
  assert.equal(next.closeCount(), 0);
  entry.value.reconnect();
  await flush();
  assert.equal(opens, 2);
  ready.resolve();
  await flush();
  assert.equal(entry.value.daemonInstanceId(), "new");
  assert.equal(entry.value.connection().phase, "reachable");
});

test("a recovery still times out a stalled snapshot ten seconds after transport readiness", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(Math, "random", () => 0);
  const remote = observableTransport();
  const queued = Promise.withResolvers<WebTransport>();
  let attempts = 0;
  open = async () => {
    if (++attempts === 1) throw new Error("offline");
    return queued.promise;
  };
  getInfo = () => new Promise(() => {});
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  t.mock.timers.tick(250);
  await flush();
  t.mock.timers.tick(35_000);
  queued.resolve(remote.remote);
  await flush();
  for (let i = 0; i < 2; i++) {
    remote.pong(remote.pings.at(-1)!);
    await flush();
    t.mock.timers.tick(5000);
    await flush();
  }
  assert.equal(remote.closeCount(), 1);
  const state = entry.value.connection();
  assert.ok(state.phase === "offline");
  assert.equal(state.recovery?.error, "RPC connection timed out");
});

test("failed opening retries with capped jittered backoff; manual disconnect cancels retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(Math, "random", () => 0);
  let opens = 0;
  open = async () => {
    opens++;
    throw new Error("offline");
  };
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  const delays = [250, 500, 1000, 2000, 4000, 8000, 16000, 30000, 30000];
  for (const delay of delays) {
    const before = opens;
    t.mock.timers.tick(delay - 1);
    await flush();
    assert.equal(opens, before);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(opens, before + 1);
  }
  entry.value.closeRpcSession();
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(opens, delays.length + 1);
  entry.value.reconnect();
  await flush();
  assert.equal(opens, delays.length + 2);
});

test("hung renewal with healthy datagrams has a bounded attempt and cannot leak a late session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(Math, "random", () => 0);
  const old = observableTransport(),
    fresh = observableTransport();
  const pending = Promise.withResolvers<{
    clientCredentialExpiresAtUnix: number;
  }>();
  let opens = 0;
  open = async () => (++opens === 1 ? old.remote : fresh.remote);
  renew = () =>
    opens === 1
      ? pending.promise
      : Promise.resolve({ clientCredentialExpiresAtUnix: 200 });
  getInfo = async () => info("fresh");
  const f = fixture();
  f.store.get(machineStoreBunja, f.read).value.setMachineCredentials("a", {
    clientId: "id",
    clientSecret: "fixture",
    clientCredentialExpiresAtUnix: 0,
  });
  await flush();
  const entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  old.pong(old.pings.at(-1)!);
  await flush();
  t.mock.timers.tick(5000);
  await flush();
  old.pong(old.pings.at(-1)!);
  await flush();
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(old.closeCount(), 1);
  t.mock.timers.tick(250);
  await flush();
  assert.equal(entry.value.daemonInstanceId(), "fresh");
  pending.resolve({ clientCredentialExpiresAtUnix: 100 });
  await flush();
  assert.equal(entry.value.daemonInstanceId(), "fresh");
});

test("only the lost machine retries, and commands and subscriptions cannot bypass its backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(Math, "random", () => 0);
  const a = observableTransport(),
    b = observableTransport(),
    next = observableTransport();
  const opens: string[] = [];
  open = async (machine) => {
    opens.push(machine.id);
    if (machine.id === "b") return b.remote;
    if (opens.length === 3) throw new Error("still offline");
    return opens.length === 1 ? a.remote : next.remote;
  };
  getInfo = async (transport) => info(transport === b.remote ? "B" : "A");
  renew = async () => ({ clientCredentialExpiresAtUnix: 200 });
  const f = fixture(),
    machines = f.store.get(machineStoreBunja, f.read).value;
  machines.addMachine({ id: "b", name: "B", baseUrl: "https://b" });
  for (const id of ["a", "b"])
    machines.setMachineCredentials(id, {
      clientId: id,
      clientSecret: "fixture",
      clientCredentialExpiresAtUnix: 0,
    });
  await flush();
  const left = f.store.get(rpcSessionBunja, f.read),
    right = f.store.get(rpcSessionBunja, f.readFor("b"));
  const stopA = left.mount(),
    stopB = right.mount();
  t.after(() => {
    stopA();
    stopB();
    f.store.dispose();
  });
  await flush();
  const owner = new AbortController();
  const before = await left.value.waitForConnection(owner.signal);
  const unaffected = await right.value.waitForConnection(owner.signal);
  a.closed.resolve();
  await flush();
  assert.equal(before.signal.aborted, true);
  const first = left.value.waitForConnection(owner.signal);
  const second = left.value.waitForConnection(owner.signal);
  const closedTab = new AbortController();
  const canceled = assert.rejects(
    left.value.waitForConnection(closedTab.signal),
    { name: "AbortError" },
  );
  closedTab.abort();
  await canceled;
  for (let i = 0; i < 5; i++)
    await assert.rejects(left.value.webTransport(), /disconnected/);
  assert.deepEqual(opens, ["a", "b"]);
  t.mock.timers.tick(250);
  await flush();
  t.mock.timers.tick(499);
  await flush();
  assert.deepEqual(opens, ["a", "b", "a"]);
  t.mock.timers.tick(1);
  await flush();
  const [one, two] = await Promise.all([first, second]);
  assert.deepEqual(opens, ["a", "b", "a", "a"]);
  assert.equal(one.transport, next.remote);
  assert.equal(two.transport, next.remote);
  assert.notEqual(one.generation, before.generation);
  assert.equal(left.value.daemonInstanceId(), "A");
  assert.equal(unaffected.signal.aborted, false);
  assert.equal(await right.value.webTransport(), b.remote);
  assert.equal(b.closeCount(), 0);
  assert.equal(right.value.daemonInstanceId(), "B");
});

test("disposing a machine rejects pending subscribers and cancels the next attempt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let opens = 0;
  open = async () => {
    opens++;
    throw new Error("offline");
  };
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  await flush();
  const waiting = assert.rejects(
    entry.value.waitForConnection(new AbortController().signal),
    /disconnected/,
  );
  stop();
  f.store.dispose();
  await waiting;
  await assert.rejects(entry.value.webTransport(), /disconnected/);
  await assert.rejects(
    entry.value.waitForConnection(new AbortController().signal),
    /disconnected/,
  );
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(opens, 1);
});

test("subscriptions survive a pause or a replacement just as a reader joins, while commands fail during recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(Math, "random", () => 0);
  const original = observableTransport(),
    pending = Promise.withResolvers<WebTransport>();
  const next = observableTransport();
  let opens = 0;
  open = async () =>
    ++opens === 1
      ? original.remote
      : opens === 2
        ? pending.promise
        : next.remote;
  getInfo = async () => info("same");
  renew = async () => ({ clientCredentialExpiresAtUnix: 200 });
  const f = fixture();
  f.store.get(machineStoreBunja, f.read).value.setMachineCredentials("a", {
    clientId: "a",
    clientSecret: "s",
    clientCredentialExpiresAtUnix: 0,
  });
  await flush();
  const entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  const owner = new AbortController();
  const racing = entry.value.waitForConnection(owner.signal);
  original.closed.resolve();
  await flush();
  t.mock.timers.tick(250);
  await flush();
  assert.equal(opens, 2);
  entry.value.reconnect();
  await flush();
  assert.equal(opens, 2);
  await assert.rejects(entry.value.webTransport(), /disconnected/);
  entry.value.closeRpcSession();
  const waiting = entry.value.waitForConnection(owner.signal);
  pending.resolve(observableTransport().remote);
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(opens, 2);
  entry.value.reconnect();
  await flush();
  for (const connected of await Promise.all([racing, waiting])) {
    assert.equal(connected.transport, next.remote);
    assert.equal(connected.signal.aborted, false);
  }
  assert.equal(opens, 3);
});

test("a transient info failure after reconnect cannot strand a healthy transport", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(Math, "random", () => 0);
  const old = observableTransport(),
    fresh = observableTransport();
  let opens = 0,
    reads = 0;
  open = async () => (++opens === 1 ? old.remote : fresh.remote);
  getInfo = async () => {
    if (++reads === 2) throw new Error("temporary RPC failure");
    return info("same-daemon");
  };
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  old.closed.resolve();
  await flush();
  t.mock.timers.tick(250);
  await flush();
  assert.notEqual(entry.value.connection().phase, "reachable");
  fresh.pong(fresh.pings[0]);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(reads, 3);
  assert.equal(opens, 2);
  assert.equal(entry.value.daemonInstanceId(), "same-daemon");
  assert.equal(entry.value.connection().phase, "reachable");
});

test("hung daemon info times out even when heartbeat works and the late result is ignored", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(Math, "random", () => 0);
  const old = observableTransport(),
    fresh = observableTransport();
  const hung = Promise.withResolvers<DaemonInfo>();
  let opens = 0;
  open = async () => (++opens === 1 ? old.remote : fresh.remote);
  getInfo = async () => (opens === 1 ? hung.promise : info("fresh"));
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  for (let i = 0; i < 2; i++) {
    old.pong(old.pings.at(-1)!);
    await flush();
    t.mock.timers.tick(5000);
    await flush();
  }
  assert.equal(old.closeCount(), 1);
  t.mock.timers.tick(250);
  await flush();
  hung.resolve(info("stale"));
  await flush();
  assert.equal(entry.value.daemonInstanceId(), "fresh");
});

test("a network failure on the cluster route after direct rejection still retries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(Math, "random", () => 0);
  let attempts = 0;
  open = async () => observableTransport().remote;
  authenticate = async () => {
    throw new protocol.RpcError("invalidCredentials", "revoked");
  };
  clusterAuthenticate = async () => {
    attempts++;
    throw new Error("network interruption");
  };
  const f = fixture(),
    machines = f.store.get(machineStoreBunja, f.read).value;
  machines.updateMachine("a", (m) => ({
    ...m,
    clientId: "local",
    clientSecret: "old",
    cluster: { id: "cluster", admissionId: "node" },
  }));
  await flush();
  const entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    authenticate = async () => {};
    clusterAuthenticate = cluster.authenticateCluster;
    stop();
    f.store.dispose();
  });
  await flush();
  assert.equal(attempts, 1);
  t.mock.timers.tick(250);
  await flush();
  assert.equal(attempts, 2);
  assert.equal(entry.value.daemonInfo().phase, "idle");
  assert.equal(machines.findMachine("a")?.clientSecret, "old");
});

test("a rejected cluster grant only blocks recovery after the detached route also rejects access", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(Math, "random", () => 0);
  let attempts = 0;
  open = async () => observableTransport().remote;
  clusterAuthenticate = async () => {
    throw new protocol.RpcError("unauthorized", "grant rejected");
  };
  detachedAuthenticate = async () => {
    if (++attempts === 1) throw new Error("interrupted");
    throw new protocol.RpcError("unauthorized", "access denied");
  };
  const f = fixture(),
    machines = f.store.get(machineStoreBunja, f.read).value;
  machines.updateMachine("a", (m) => ({
    ...m,
    cluster: { id: "cluster", admissionId: "node" },
  }));
  await flush();
  const entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    clusterAuthenticate = cluster.authenticateCluster;
    detachedAuthenticate = cluster.authenticateDetached;
    stop();
    f.store.dispose();
  });
  await flush();
  assert.equal(attempts, 1);
  assert.equal(entry.value.daemonInfo().phase, "idle");
  t.mock.timers.tick(250);
  await flush();
  assert.equal(attempts, 2);
  const failure = entry.value.daemonInfo();
  assert.ok(failure.phase === "error" && failure.needsPairing);
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(attempts, 2);
  assert.equal(machines.findMachine("a")?.cluster?.admissionId, "node");
});

test("invalid credentials do not create an automatic authentication loop", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let opens = 0;
  open = async () => {
    opens++;
    return observableTransport().remote;
  };
  authenticate = async () => {
    throw new protocol.RpcError("invalidCredentials", "revoked");
  };
  const f = fixture();
  f.store.get(machineStoreBunja, f.read).value.setMachineCredentials("a", {
    clientId: "id",
    clientSecret: "fixture",
    clientCredentialExpiresAtUnix: 0,
  });
  await flush();
  const entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    authenticate = async () => {};
    stop();
    f.store.dispose();
  });
  await flush();
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(opens, 1);
  assert.equal(entry.value.connection().phase, "offline");
  assert.deepEqual(entry.value.daemonInfo(), {
    phase: "error",
    message: "Pairing expired or was revoked.",
    needsPairing: true,
  });
});

test("a newly discovered cluster route recovers rejected direct pairing on the original shortcut", async (t) => {
  const { fixture: signedHistory, id } = await import(
    "./helpers/cluster-history.ts"
  );
  const { hex } = await import("../src/cluster/trust.ts");
  const history = await signedHistory();
  await history.admit();
  await history.adopt();
  const record = {
    id: hex(history.history.head.clusterId),
    privateKey: history.client.private,
    publicKey: history.client.public,
    history: history.history,
    grantId: id(5),
  };
  let directAttempts = 0;
  let clusterAttempts = 0;
  let renewals = 0;
  authenticate = async () => {
    directAttempts++;
    throw new protocol.RpcError(
      "invalidCredentials",
      "revoked direct credential",
    );
  };
  clusterAuthenticate = async (_, machine) => {
    clusterAttempts++;
    assert.equal(machine.id, "a");
    assert.deepEqual(machine.cluster, {
      id: record.id,
      admissionId: hex(id(3)),
    });
    return record;
  };
  renew = async () => {
    renewals++;
    return { clientCredentialExpiresAtUnix: 100 };
  };
  open = async () => observableTransport().remote;
  getInfo = async () => info("joined-windows");
  const f = fixture();
  const machines = f.store.get(machineStoreBunja, f.read).value;
  machines.updateMachine("a", (m) => ({
    ...m,
    baseUrl: "https://member.test",
    clientId: "local",
    clientSecret: "old",
  }));
  await flush();
  const entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    authenticate = async () => {};
    clusterAuthenticate = cluster.authenticateCluster;
    stop();
    f.store.dispose();
  });
  await flush();
  assert.equal(entry.value.daemonInfo().phase, "error");
  assert.equal(directAttempts, 1);
  assert.equal(clusterAttempts, 0);
  await machines.applyCluster(record);
  // The fallback re-verifies the signed history before publishing ready.
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && entry.value.daemonInfo().phase !== "ready") {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    await flush();
  }
  assert.equal(entry.value.daemonInstanceId(), "joined-windows");
  assert.equal(entry.value.connection().phase, "reachable");
  assert.equal(machines.findMachine("a")?.id, "a");
  assert.equal(machines.findMachine("a")?.clientSecret, "old");
  await entry.value.webTransport();
  await entry.value.webTransport();
  assert.equal(directAttempts, 2);
  assert.equal(clusterAttempts, 1);
  assert.equal(renewals, 0);
});

test(
  "promotion retires only after the new cluster session works and retirement is acknowledged",
  { timeout: 5000 },
  async (t) => {
    const {
      fixture: signedHistory,
      id,
      concat,
      u64,
    } = await import("./helpers/cluster-history.ts");
    const { hex } = await import("../src/cluster/trust.ts");
    const history = await signedHistory();
    await history.admit();
    await history.adopt();
    const beforeRenewal = history.history;
    await history.append(
      [5, id(5), 2_000_000_000, 2_000_003_600],
      concat(
        new Uint8Array([5]),
        id(5),
        u64(2_000_000_000),
        u64(2_000_003_600),
      ),
    );
    const record = {
      id: hex(history.history.head.clusterId),
      privateKey: history.client.private,
      publicKey: history.client.public,
      history: history.history,
      grantId: id(5),
    };
    const status: cluster.ClusterStatus = {
      supported: true,
      message: "Cluster access is ready.",
      state: {
        type: "member",
        genesis: record.history.genesis,
        head: record.history.head,
        localAdmissionId: id(3),
        members: [],
        primaryTransition: { type: "replica" },
      },
      record,
    };
    const opens: WebTransport[] = [];
    open = async () => {
      const transport = observableTransport().remote;
      opens.push(transport);
      return transport;
    };
    authenticate = async () => {};
    let hasVerifiedFresh = false;
    const clusterHandshake = Promise.withResolvers<typeof record>();
    clusterAuthenticate = async (transport) => {
      assert.notEqual(transport, opens[0]);
      const accepted = await clusterHandshake.promise;
      hasVerifiedFresh = true;
      return accepted;
    };
    clusterSync = async () => ({
      ...status,
      record: { ...record, history: beforeRenewal },
    });
    const retiring = Promise.withResolvers<void>();
    let beganRetiring = false;
    const retireAck = Promise.withResolvers<undefined>();
    finalizePromotion = async (transport, req) => {
      assert.equal(transport, opens[1]);
      assert.equal(hasVerifiedFresh, true);
      assert.deepEqual(req, { clientId: "local", clientSecret: "old" });
      beganRetiring = true;
      retiring.resolve();
      return retireAck.promise;
    };
    getInfo = async () => ({
      ...info("fixture"),
      supportedProcIds: [ProcId.FinalizeClusterClientPromotion],
    });
    renew = async () => ({ clientCredentialExpiresAtUnix: 100 });
    const f = fixture();
    const machines = f.store.get(machineStoreBunja, f.read).value;
    machines.updateMachine("a", (m) => ({
      ...m,
      baseUrl: "https://member.test",
      clientId: "local",
      clientSecret: "old",
    }));
    await flush();
    const entry = f.store.get(rpcSessionBunja, f.read),
      stop = entry.mount();
    t.after(() => {
      authenticate = async () => {};
      clusterAuthenticate = cluster.authenticateCluster;
      clusterSync = cluster.synchronizeCluster;
      finalizePromotion = client.finalizeClusterClientPromotion;
      stop();
      f.store.dispose();
    });
    await flush();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !entry.value.cluster().record) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      await flush();
    }
    assert.ok(entry.value.cluster().record);
    assert.equal(machines.findMachine("a")?.clientSecret, "old");
    assert.equal(hasVerifiedFresh, false);
    assert.equal(
      opens.length,
      1,
      "an unrenewable grant must not start promotion",
    );
    clusterSync = async () => status;
    clusterHandshake.resolve(record);
    for (let i = 0; !beganRetiring && i < 80; i++) {
      await entry.value.refreshCluster();
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      await flush();
    }
    assert.ok(beganRetiring);
    await retiring.promise;
    assert.equal(machines.findMachine("a")?.clientSecret, "old");
    retireAck.resolve(undefined);
    await flush();
    assert.equal(machines.findMachine("a")?.clientSecret, undefined);
    assert.equal(machines.findMachine("a")?.cluster?.admissionId, hex(id(3)));
  },
);

test("online/pageshow/visible resume coalesce, probe live sessions and respect explicit disconnect/disposal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const win = new EventTarget(),
    doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const globals = globalThis as unknown as {
    window?: EventTarget;
    document?: EventTarget;
  };
  const previous = { window: globals.window, document: globals.document };
  globals.window = win;
  globals.document = doc;
  let opens = 0;
  const fresh = observableTransport();
  open = async () => {
    if (++opens === 1) throw new Error("offline");
    return fresh.remote;
  };
  getInfo = async () => info("resumed");
  const f = fixture(),
    entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
    Object.assign(globals, previous);
  });
  await flush();
  win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
  await flush();
  assert.equal(opens, 1);
  win.dispatchEvent(new Event("online"));
  win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  doc.dispatchEvent(new Event("visibilitychange"));
  await flush();
  assert.equal(opens, 2);
  assert.equal(entry.value.daemonInstanceId(), "resumed");
  const pings = fresh.pings.length;
  t.mock.timers.tick(300);
  doc.dispatchEvent(new Event("visibilitychange"));
  await flush();
  assert.equal(opens, 2);
  assert.equal(fresh.pings.length, pings + 1);
  entry.value.closeRpcSession();
  t.mock.timers.tick(60000);
  win.dispatchEvent(new Event("online"));
  await flush();
  assert.equal(opens, 2);
  stop();
  f.store.dispose();
  win.dispatchEvent(new Event("pageshow"));
  await flush();
  assert.equal(opens, 2);
});

test("disconnect aborts an opening attempt and late authentication cannot renew or publish", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const pending = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined,
    renewals = 0;
  const remote = observableTransport();
  open = async (_machine, _path, abort) => {
    signal = abort;
    return remote.remote;
  };
  authenticate = () => pending.promise;
  renew = async () => {
    renewals++;
    return { clientCredentialExpiresAtUnix: 200 };
  };
  getInfo = async () => info("must not publish");
  const f = fixture();
  f.store.get(machineStoreBunja, f.read).value.setMachineCredentials("a", {
    clientId: "id",
    clientSecret: "fixture",
    clientCredentialExpiresAtUnix: 0,
  });
  await flush();
  const entry = f.store.get(rpcSessionBunja, f.read),
    stop = entry.mount();
  t.after(() => {
    authenticate = async () => {};
    stop();
    f.store.dispose();
  });
  await flush();
  entry.value.closeRpcSession();
  await flush();
  assert.equal(signal?.aborted, true);
  assert.equal(remote.closeCount(), 1);
  pending.resolve();
  await flush();
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  await flush();
  assert.equal(renewals, 0);
  assert.equal(entry.value.daemonInstanceId(), undefined);
});

test("authenticated UDP packets share the heartbeat reader and session lifetime", async (t) => {
  const remote = observableTransport(true, 64);
  open = async () => remote.remote;
  getInfo = async () => info("live");
  let aborted = false;
  let leaseResponse!: ReadableStreamDefaultController<UdpAssociationResponse>;
  const response = new ReadableStream<UdpAssociationResponse>({
    start(controller) {
      leaseResponse = controller;
      controller.enqueue({ type: "opened", associationId: 8, maxPayload: 80 });
    },
  });
  openUdp = async (transport, request) => {
    assert.equal(transport, remote.remote);
    assert.deepEqual(request, { type: "open", family: UdpAddressFamily.Ipv4 });
    return {
      readable: response,
      writable: new WritableStream(),
      abort: (reason) => {
        aborted = true;
        leaseResponse.error(reason);
      },
    };
  };
  const f = fixture();
  authenticate = async () => {};
  renew = async () => ({ clientCredentialExpiresAtUnix: 9999999999 });
  f.store.get(machineStoreBunja, f.read).value.setMachineCredentials("a", {
    clientId: "client",
    clientSecret: "fixture",
    clientCredentialExpiresAtUnix: 9999999999,
  });
  await flush();
  const entry = f.store.get(rpcSessionBunja, f.read);
  const stop = entry.mount();
  t.after(() => {
    stop();
    f.store.dispose();
  });
  await flush();
  assert.equal(entry.value.connection().phase, "reachable");
  const udp = await entry.value.openUdpAssociation(UdpAddressFamily.Ipv4);
  const packet = {
    peerAddress: "127.0.0.1",
    peerPort: 5432,
    bytes: Uint8Array.of(10),
  };
  assert.equal(udp.send({ ...packet, bytes: new Uint8Array(64) }), false);
  assert.equal(udp.send(packet), true);
  remote.receive({
    kind: DatagramMessageKind.UdpPacket,
    associationId: 8,
    ...packet,
  });
  remote.pong(remote.pings[0]!);
  remote.receive({ kind: DatagramMessageKind.Ping, pingId: 123 });
  const reader = udp.incoming.getReader();
  assert.deepEqual(await reader.read(), { done: false, value: packet });
  await flush();
  assert.deepEqual(remote.messages.slice(1), [
    { kind: DatagramMessageKind.UdpPacket, associationId: 8, ...packet },
    { kind: DatagramMessageKind.Pong, pingId: 123 },
  ]);
  assert.equal(entry.value.connection().phase, "reachable");
  entry.value.closeRpcSession();
  await assert.rejects(reader.read(), /UDP session closed/);
  assert.equal(udp.send(packet), false);
  assert.equal(aborted, true);
});

test("canceling UDP open does not wait for or cancel shared authentication", async (t) => {
  const remote = observableTransport();
  const auth = Promise.withResolvers<void>();
  open = async () => remote.remote;
  getInfo = async () => info("live");
  authenticate = () => auth.promise;
  openUdp = async () => {
    throw new Error("Canceled call must not start a UDP lease");
  };
  const f = fixture();
  f.store.get(machineStoreBunja, f.read).value.setMachineCredentials("a", {
    clientId: "client",
    clientSecret: "fixture",
    clientCredentialExpiresAtUnix: 9999999999,
  });
  await flush();
  const entry = f.store.get(rpcSessionBunja, f.read);
  const stop = entry.mount();
  t.after(() => {
    authenticate = async () => {};
    stop();
    f.store.dispose();
  });
  await flush();
  const controller = new AbortController();
  const udp = entry.value.openUdpAssociation(
    UdpAddressFamily.Ipv4,
    controller.signal,
  );
  controller.abort(new Error("UDP canceled while connecting"));
  const canceled = assert.rejects(udp, /UDP canceled while connecting/);
  let settled = false;
  void canceled.then(() => {
    settled = true;
  });
  await flush();
  assert.equal(settled, true);
  await canceled;
  auth.resolve();
  await flush();
  assert.equal(entry.value.connection().phase, "reachable");
  assert.equal(await entry.value.webTransport(), remote.remote);
});
