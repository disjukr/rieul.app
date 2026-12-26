import {
  createRoot,
  createEffect,
  flush as flushSolid,
  type Accessor,
} from "solid-js";
import type { StreamState } from "../src/state/types.ts";
import { after, test, mock } from "node:test";
import assert from "node:assert/strict";
import { bunja, createBunjaStore, createReadScopeFn, override } from "bunja";
import * as client from "../src/protocol/client.ts";
import { rpcSessionStub } from "./helpers/rpc-session.ts";
let subscribe: (
  transport: WebTransport,
  path?: string,
) => AsyncGenerator<RootsTableEvent | DirectoryTableEvent>;
mock.module("../src/protocol/client.ts", {
  namedExports: {
    ...client,
    callServerStream: (
      transport: WebTransport,
      _proc: unknown,
      request: { path: string } | undefined,
      signal: AbortSignal,
    ) => {
      const iterator = subscribe(transport, request?.path);
      signal.addEventListener("abort", () => void iterator.return(undefined), {
        once: true,
      });
      return iterator;
    },
  },
});
const {
  explorerRootsBunja: roots,
  explorerDirectoryBunja: directory,
  explorerNavigationBunja,
  explorerRefreshBunja,
} = await import("../src/state/explorer.ts");
const { rpcSessionBunja } = await import("../src/state/rpc-session.ts");
import { machineStoreBunja } from "../src/state/machine-store.ts";
import { MachineStorageScope } from "../src/state/machine-storage.ts";
import { MachineIdScope } from "../src/state/machine-scopes.ts";
import { WorkbenchTabIdScope } from "../src/state/workbench-scopes.ts";
import { RpcError } from "../src/protocol/client.ts";
import type {
  DirectoryTableEvent,
  FsEntry,
  RootsTableEvent,
} from "../src/protocol/generated/rpc.ts";
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
after(() => {
  if (originalWindow)
    Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});
async function flush() {
  for (let i = 0; i < 24; i++) await Promise.resolve();
  flushSolid();
}
function stream<T>() {
  let pending = Promise.withResolvers<IteratorResult<T>>();
  let returns = 0;
  const iterator: AsyncGenerator<T> = {
    next: () => pending.promise,
    return: () => {
      returns++;
      pending.resolve({ done: true, value: undefined });
      return Promise.resolve({ done: true, value: undefined });
    },
    throw: (error: unknown) => Promise.reject(error),
    [Symbol.asyncIterator]() {
      return this;
    },
    [Symbol.asyncDispose]() {
      return Promise.resolve();
    },
  };
  return {
    iterator,
    returns: () => returns,
    send(value: T) {
      const previous = pending;
      pending = Promise.withResolvers();
      previous.resolve({ done: false, value });
    },
    fail(error: unknown) {
      pending.reject(error);
    },
  };
}
const entry = (name: string): FsEntry => ({
  name,
  path: `/${name}`,
  kind: 1,
  readonly: false,
});
function fixture(kind: "roots" | "directory") {
  const machines = ["a", "b"].map((id) => ({
    id,
    name: id,
    baseUrl: `https://${id}.invalid:9012`,
    clientId: id,
    clientSecret: "fixture",
  }));
  const persistence = new Map([
    ["rieul.machines.v1", JSON.stringify(machines)],
  ]);
  const storage = {
    getItem: (key: string) => persistence.get(key) ?? null,
    setItem: (key: string, value: string) => {
      persistence.set(key, value);
    },
    removeItem: (key: string) => {
      persistence.delete(key);
    },
  };
  // Only this Node test worker gets a browser-storage fixture; nothing reaches disk.
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: storage },
  });
  const read = (machine = "a", tab = "one") =>
    createReadScopeFn(
      [
        [MachineStorageScope, storage],
        [MachineIdScope, machine],
        [WorkbenchTabIdScope, tab],
      ],
      () => {
        throw new Error("unexpected scope");
      },
    );
  const channels: {
    machine: string;
    path?: string;
    stream: ReturnType<typeof stream<RootsTableEvent | DirectoryTableEvent>>;
  }[] = [];
  let deferredTransport:
    | ReturnType<typeof Promise.withResolvers<WebTransport>>
    | undefined;
  let requests = 0,
    invalidations = 0;
  const session = rpcSessionBunja;
  const store = createBunjaStore({
    wrapInstance: (init) => createRoot(init),
    overrides: [
      override(session, () => {
        const machine = bunja.use(MachineIdScope)!;
        let alive = false;
        bunja.effect(() => {
          alive = true;
          return () => {
            alive = false;
          };
        });
        return rpcSessionStub({
          webTransport: () => {
            requests++;
            assert(alive, "stream must not use an unmounted RPC dependency");
            const waiting = deferredTransport;
            deferredTransport = undefined;
            return (
              waiting?.promise ??
              Promise.resolve({ machine } as unknown as WebTransport)
            );
          },
          closeRpcSession: () => {
            assert(
              alive,
              "consumer cleanup cannot call the disposed dependency",
            );
            invalidations++;
          },
        });
      }),
    ],
  });
  subscribe = (transport: WebTransport, path?: string) => {
    const channel = {
      machine: (transport as unknown as { machine: string }).machine,
      path,
      stream: stream<RootsTableEvent | DirectoryTableEvent>(),
    };
    channels.push(channel);
    return channel.stream.iterator;
  };
  const views = new WeakMap<
    object,
    { rows: Accessor<FsEntry[]>; state: Accessor<StreamState> }
  >();
  const navigation = (machine = "a", tab = "one") =>
    store.get(explorerNavigationBunja, read(machine, tab)).value;
  const get = (machine = "a", tab = "one") => {
    if (kind === "directory")
      navigation(machine, tab).replaceWithPath("/first");
    const entry =
      kind === "roots"
        ? store.get(roots, read(machine, tab))
        : store.get(directory, read(machine, tab));
    let value = views.get(entry.value);
    if (!value) {
      value =
        "roots" in entry.value
          ? {
              rows: entry.value.roots,
              state: entry.value.rootsState,
            }
          : {
              rows: entry.value.directoryRows,
              state: entry.value.directoryState,
            };
      views.set(entry.value, value);
    }
    return { ...entry, value };
  };
  return {
    store,
    read,
    get,
    session,
    channels,
    navigation,
    refresh: (machine = "a", tab = "one") =>
      store.get(explorerRefreshBunja, read(machine, tab)).value.refresh(),
    machines: () => store.get(machineStoreBunja, read()).value,
    requests: () => requests,
    invalidations: () => invalidations,
    delayNextTransport() {
      deferredTransport = Promise.withResolvers<WebTransport>();
      return deferredTransport;
    },
  };
}

for (const kind of ["roots", "directory"] as const) {
  test(`${kind}: row observation waits for its Bunja owner and final owner cleanup stops a retained observer`, async () => {
    const f = fixture(kind),
      first = f.get();
    const stopRows = createRoot((dispose) => {
      createEffect(first.value.rows, () => {});
      return dispose;
    });
    await flush();
    assert.equal(
      f.requests(),
      0,
      "observation before owner mount must stay lazy",
    );
    const stopFirst = first.mount();
    const second = f.get();
    const stopSecond = second.mount();
    const stopOtherRows = createRoot((dispose) => {
      createEffect(second.value.rows, () => {});
      return dispose;
    });
    await flush();
    assert.equal(f.requests(), 1);
    assert.equal(first.value, second.value);
    f.channels[0].stream.send({ type: "snapshot", rows: [entry("visible")] });
    await flush();
    assert.equal((flushSolid(), first.value.rows())[0].name, "visible");
    stopFirst();
    stopRows();
    assert.equal(
      f.channels[0].stream.returns(),
      0,
      "partial owner/observer cleanup must retain the stream",
    );
    const refreshOld = f.store.get(explorerRefreshBunja, f.read()).value
      .refresh;
    stopSecond();
    assert.equal(
      f.channels[0].stream.returns(),
      1,
      "final Bunja cleanup must stop the stream even while rows remain observed",
    );
    const calls = f.requests();
    refreshOld();
    await flush();
    assert.equal(
      f.requests(),
      calls,
      "disposed owner must detach key listeners",
    );
    stopOtherRows();
    const oldObserver = createRoot((dispose) => {
      createEffect(first.value.rows, () => {});
      return dispose;
    });
    await flush();
    assert.equal(
      f.requests(),
      calls,
      "old atoms must not resurrect disposed dependencies",
    );
    oldObserver();
    const fresh = f.get();
    const stopFresh = fresh.mount();
    const freshRows = createRoot((dispose) => {
      createEffect(fresh.value.rows, () => {});
      return dispose;
    });
    await flush();
    assert.notEqual(fresh.value, first.value);
    assert.equal(f.requests(), calls + 1);
    freshRows();
    stopFresh();
    f.store.dispose();
  });
  test(`${kind}: last row observer stops the stream, re-observation restarts it, and old asynchronous work is ignored`, async () => {
    const f = fixture(kind),
      owner = f.get(),
      stop = owner.mount();
    await flush();
    assert.equal(f.requests(), 0, "mount alone must not subscribe");
    const waiting = f.delayNextTransport();
    const off = createRoot((dispose) => {
      createEffect(owner.value.rows, () => {});
      return dispose;
    });
    await flush();
    f.refresh();
    await flush();
    assert.equal(
      f.channels.length,
      1,
      "replacement request can subscribe without waiting for old transport",
    );
    waiting.resolve({ machine: "a" } as unknown as WebTransport);
    await flush();
    assert.equal(
      f.channels.length,
      1,
      "cancelled transport cannot open a stream",
    );
    f.channels[0].stream.send({
      type: "snapshot",
      rows: [entry("old queued event")],
    });
    f.refresh();
    await flush();
    assert.deepEqual(
      (flushSolid(), owner.value.rows()),
      [],
      "queued old events must not populate the next subscription",
    );
    const latest = f.channels.at(-1)!;
    latest.stream.send({ type: "snapshot", rows: [entry("new")] });
    await flush();
    assert.equal((flushSolid(), owner.value.rows())[0].name, "new");
    off();
    assert.equal(latest.stream.returns(), 1);
    const calls = f.requests();
    f.refresh();
    await flush();
    assert.equal(f.requests(), calls, "unobserved refresh must not subscribe");
    const again = createRoot((dispose) => {
      createEffect(owner.value.rows, () => {});
      return dispose;
    });
    await flush();
    assert.equal(f.requests(), calls + 1);
    assert.deepEqual(
      (flushSolid(), owner.value.rows()).map((row) => row.name),
      kind === "roots" ? ["new"] : [],
      "keep roots cache and directory reload semantics",
    );
    stop();
    assert.equal(
      f.channels.at(-1)!.stream.returns(),
      1,
      "Bunja disposal must stop a still-observed stream",
    );
    again();
    f.store.dispose();
  });
  test(`${kind}: machine and tab scopes isolate streams and refresh while global selection changes`, async () => {
    const f = fixture(kind);
    const a = f.get("a", "one"),
      otherTab = f.get("a", "two"),
      b = f.get("b", "one");
    const stops = [a.mount(), otherTab.mount(), b.mount()];
    const rows = [a, otherTab, b].map((owner) =>
      createRoot((dispose) => {
        createEffect(owner.value.rows, () => {});
        return dispose;
      }),
    );
    await flush();
    assert.equal(f.channels.length, 3);
    assert.notEqual(a.value, otherTab.value);
    assert.notEqual(a.value, b.value);
    f.channels.forEach((channel, index) =>
      channel.stream.send({ type: "snapshot", rows: [entry(String(index))] }),
    );
    await flush();
    assert.equal((flushSolid(), a.value.rows())[0].name, "0");
    assert.equal((flushSolid(), otherTab.value.rows())[0].name, "1");
    assert.equal((flushSolid(), b.value.rows())[0].name, "2");
    f.machines().toggleMachine("b");
    await flush();
    assert.equal(
      f.channels.length,
      3,
      "selection must not change another scoped observer",
    );
    f.refresh("a", "one");
    await flush();
    assert.equal(f.channels.length, 4);
    assert.equal(f.channels[0].stream.returns(), 1);
    assert.equal(f.channels[1].stream.returns(), 0);
    assert.equal(f.channels[2].stream.returns(), 0);
    f.machines().setMachineCredentials("a", {
      clientId: "a",
      clientSecret: "replacement",
      clientCredentialExpiresAtUnix: 100,
    });
    await flush();
    assert.equal(
      f.channels.length,
      6,
      "credential replacement restarts both tabs of its machine",
    );
    assert.equal(f.channels[1].stream.returns(), 1);
    assert.equal(f.channels[3].stream.returns(), 1);
    assert.equal(
      f.channels[2].stream.returns(),
      0,
      "the other machine must remain subscribed",
    );
    rows.forEach((off) => off());
    stops.forEach((off) => off());
    f.store.dispose();
  });
}

test("directory navigation replaces only its stream and ignores an old moved event", async () => {
  const f = fixture("directory"),
    owner = f.get(),
    stop = owner.mount();
  const off = createRoot((dispose) => {
    createEffect(owner.value.rows, () => {});
    return dispose;
  });
  await flush();
  const navigation = f.navigation();
  f.channels[0].stream.send({
    type: "closed",
    reason: { type: "moved", to: "/stale" },
  });
  navigation.navigate("/second");
  await flush();
  assert.equal((flushSolid(), navigation.directoryPath()), "/second");
  assert.equal(f.channels.at(-1)!.path, "/second");
  f.channels
    .at(-1)!
    .stream.send({ type: "closed", reason: { type: "moved", to: "/renamed" } });
  await flush();
  assert.equal((flushSolid(), navigation.directoryPath()), "/renamed");
  assert.deepEqual((flushSolid(), navigation.history()), []);
  f.channels
    .at(-1)!
    .stream.send({ type: "snapshot", rows: [entry("renamed child")] });
  await flush();
  assert.equal((flushSolid(), owner.value.state()).phase, "live");
  off();
  stop();
  f.store.dispose();
});
test("credential errors in an explorer stream never clear pairing or close the shared session", async () => {
  for (const kind of ["roots", "directory"] as const) {
    const f = fixture(kind),
      owner = f.get(),
      stop = owner.mount();
    const off = createRoot((dispose) => {
      createEffect(owner.value.rows, () => {});
      return dispose;
    });
    await flush();
    f.channels[0].stream.fail(new RpcError("invalidCredentials", "old"));
    f.refresh();
    await flush();
    assert.equal(f.invalidations(), 0);
    assert.equal(f.machines().findMachine("a")!.clientSecret, "fixture");
    f.channels
      .at(-1)!
      .stream.fail(new RpcError("invalidCredentials", "current"));
    await flush();
    assert.equal(f.invalidations(), 0);
    assert.equal(f.machines().findMachine("a")!.clientSecret, "fixture");
    assert.deepEqual((flushSolid(), owner.value.state()), {
      phase: "error",
      message: "Access was rejected. Check this machine’s connection.",
    });
    off();
    stop();
    f.store.dispose();
  }
});

test("pending transports cannot open streams after owner disposal with rows retained", async () => {
  for (const kind of ["roots", "directory"] as const) {
    const f = fixture(kind),
      owner = f.get(),
      waiting = f.delayNextTransport();
    const stop = owner.mount();
    const off = createRoot((dispose) => {
      createEffect(owner.value.rows, () => {});
      return dispose;
    });
    await flush();
    assert.equal(f.requests(), 1);
    assert.equal(f.channels.length, 0);
    stop();
    waiting.resolve({ machine: "a" } as unknown as WebTransport);
    await flush();
    assert.equal(
      f.channels.length,
      0,
      "the dependency may resolve after its owner has gone",
    );
    off();
    f.store.dispose();
  }
});

test("navigation commands compose within one Solid update", () => {
  const f = fixture("roots");
  try {
    const navigation = f.navigation();
    navigation.navigate("/first");
    navigation.navigate("/second");
    navigation.goBack();
    flushSolid();
    assert.equal(navigation.currentPath(), "/first");
    assert.deepEqual(navigation.history(), [{ type: "root" }]);
    navigation.navigate("/third/child");
    navigation.goUp();
    flushSolid();
    assert.equal(navigation.currentPath(), "/third");
  } finally {
    f.store.dispose();
  }
});

test("a lost directory stream renews at the same path without losing selection or undoing a later navigation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture("directory"),
    owner = f.get(),
    stop = owner.mount();
  const off = createRoot((dispose) => {
    createEffect(owner.value.rows, () => {});
    return dispose;
  });
  t.after(() => {
    off();
    stop();
    f.store.dispose();
  });
  await flush();
  const navigation = f.navigation();
  const selected = entry("selected");
  f.channels[0].stream.send({ type: "snapshot", rows: [selected] });
  await flush();
  navigation.selectEntry(selected);
  f.channels[0].stream.fail(new Error("stream interrupted"));
  await flush();
  assert.equal(navigation.selectedPath(), selected.path);
  assert.equal(owner.value.rows()[0].name, "selected");
  t.mock.timers.tick(500);
  await flush();
  assert.equal(f.channels.length, 2);
  assert.equal(f.channels[1].path, "/first");
  f.channels[1].stream.send({
    type: "snapshot",
    rows: [selected, entry("new")],
  });
  await flush();
  assert.equal(navigation.selectedPath(), selected.path);
  assert.equal(owner.value.rows().length, 2);
  f.channels[1].stream.fail(new Error("another interruption"));
  await flush();
  navigation.navigate("/second");
  await flush();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(f.channels.length, 3);
  assert.equal(f.channels[2].path, "/second");
  assert.equal(navigation.selectedPath(), undefined);
});
