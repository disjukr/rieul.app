import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { decodeCbor, encodeCbor } from "../src/protocol/cbor.ts";
import {
  decodeSubscribeDirectoryReqValue,
  type DirectoryTableEvent,
  encodeDirectoryTableEventValue,
  encodeSubscribeDirectoryErrorValue,
  FsEntryKind,
  ProcId,
  type SubscribeDirectoryError,
} from "../src/protocol/generated/rpc.ts";
import { RpcErrorKind } from "../src/protocol/generated/wire.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
  ReqResMessageKind,
} from "../src/protocol/wire.ts";
import {
  daemonFileSystem,
  executeGuestPath,
} from "../src/view/workbench/tool/files/content/file-viewer/impl/execute/daemon-file-system.ts";

function mockTransport() {
  let nextRequest: ((stream: WatchStream) => void) | undefined;
  const streams: WatchStream[] = [];
  let seen = 0;
  type WatchStream = {
    path: string;
    emit(event: DirectoryTableEvent): void;
    reject(code?: SubscribeDirectoryError["type"]): void;
    end(): void;
    disconnect(reason: Error): void;
    readonly canceled: boolean;
    readonly released: boolean;
  };
  const transport = {
    async createBidirectionalStream() {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let canceled = false;
      const readable = new ReadableStream<Uint8Array>({
        start(value) {
          controller = value;
        },
        cancel() {
          canceled = true;
        },
      });
      let first = true;
      const writable = new WritableStream<Uint8Array>({
        write(bytes) {
          const [request] = decodeReqResMessageSequence(bytes);
          assert.equal(request.kind, ReqResMessageKind.RequestUnary);
          assert.equal(request.procId, ProcId.SubscribeDirectory);
          const { path } = decodeSubscribeDirectoryReqValue(
            decodeCbor(request.payload!),
          );
          const stream: WatchStream = {
            path,
            emit(event) {
              controller.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: first
                      ? ReqResMessageKind.ResponseStreamStart
                      : ReqResMessageKind.ResponseStreamChunk,
                    payload: encodeCbor(encodeDirectoryTableEventValue(event)),
                  },
                ]),
              );
              first = false;
            },
            reject(code = "permissionDenied") {
              controller.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseStreamErrorEnd,
                    errorKind: RpcErrorKind.Method,
                    error: encodeCbor(
                      encodeSubscribeDirectoryErrorValue({
                        type: code,
                        message: "watch denied",
                      }),
                    ),
                  },
                ]),
              );
              controller.close();
            },
            end() {
              controller.close();
            },
            disconnect(reason) {
              controller.error(reason);
            },
            get canceled() {
              return canceled;
            },
            get released() {
              return !readable.locked && !writable.locked;
            },
          };
          streams.push(stream);
          if (nextRequest) {
            const resolve = nextRequest;
            nextRequest = undefined;
            ++seen;
            resolve(stream);
          }
        },
      });
      return { readable, writable };
    },
  } as unknown as WebTransport;
  return {
    transport,
    streams,
    nextRequest: () =>
      seen < streams.length
        ? Promise.resolve(streams[seen++])
        : new Promise<WatchStream>((resolve) => {
            assert.equal(nextRequest, undefined);
            nextRequest = resolve;
          }),
  };
}

function filesystem(
  transport: WebTransport | (() => Promise<WebTransport>),
  daemonPath = "C:\\Game\\app.exe",
) {
  const session = new AbortController();
  return {
    session,
    fs: daemonFileSystem({
      daemonPath,
      guestPath: executeGuestPath(daemonPath, "app.exe"),
      workingDirectory: "/usr/work",
      file: new Blob([]),
      webTransport:
        typeof transport === "function" ? transport : async () => transport,
      signal: session.signal,
    }),
  };
}
const snapshot: DirectoryTableEvent = { type: "snapshot", rows: [] };
const patch: DirectoryTableEvent = {
  type: "patch",
  removes: [{ name: "old.txt" }],
  upserts: [
    {
      name: "new.txt",
      path: "C:\\Game\\new.txt",
      kind: FsEntryKind.File,
      readonly: false,
    },
  ],
};

test(
  "directory patches deliver file names, entry kinds and Windows notification filters",
  { timeout: 2500 },
  async () => {
    const mock = mockTransport();
    const { fs } = filesystem(mock.transport);
    const signal = new AbortController().signal;
    const opening = fs.watchDirectory("C:\\", { signal });
    const wire = await mock.nextRequest();
    const note = {
      name: "한글.txt",
      path: "C:\\한글.txt",
      kind: FsEntryKind.File,
      readonly: false,
      size: 5,
      modifiedAtMs: 123,
    };
    const folder = {
      name: "docs",
      path: "C:\\docs",
      kind: FsEntryKind.Directory,
      readonly: false,
    };
    wire.emit({ type: "snapshot", rows: [note, folder] });
    const itr = (await opening)[Symbol.asyncIterator]();
    const updated = { ...note, size: 10, modifiedAtMs: 456 };
    wire.emit({
      type: "patch",
      removes: [{ name: folder.name }],
      upserts: [updated, { ...note, name: "next.txt", path: "C:\\next.txt" }],
    });
    assert.deepEqual((await itr.next()).value, {
      kind: "removed",
      path: folder.path,
      entryKind: "directory",
    });
    assert.deepEqual((await itr.next()).value, {
      kind: "changed",
      path: note.path,
      entryKind: "file",
      changes: 0x18,
    });
    assert.deepEqual((await itr.next()).value, {
      kind: "added",
      path: "C:\\next.txt",
      entryKind: "file",
    });
    wire.emit({
      type: "patch",
      removes: [],
      upserts: [{ ...updated, readonly: true }],
    });
    assert.deepEqual((await itr.next()).value, {
      kind: "changed",
      path: note.path,
      entryKind: "file",
      changes: 4,
    });
    wire.emit({ type: "patch", removes: [{ name: note.name }], upserts: [] });
    wire.emit({ type: "patch", removes: [], upserts: [folder] });
    await setImmediate();
    assert.deepEqual((await itr.next()).value, { kind: "rescan" });
    wire.emit({ type: "patch", removes: [], upserts: [note] });
    assert.deepEqual((await itr.next()).value, {
      kind: "added",
      path: note.path,
      entryKind: "file",
    });
    await itr.return!();
  },
);

test(
  "unknown removals, patch bursts and replacement snapshots trigger a rescan",
  { timeout: 2500 },
  async () => {
    const mock = mockTransport();
    const { fs } = filesystem(mock.transport);
    const caller = new AbortController();
    let ready = false;
    const opening = fs
      .watchDirectory("c:/Game/", { signal: caller.signal })
      .then((stream) => {
        ready = true;
        return stream;
      });
    const wire = await mock.nextRequest();
    assert.equal(wire.path, "C:\\Game");
    assert.equal(ready, false);
    wire.emit(snapshot);
    const watch = await opening;
    assert.equal(ready, true);
    const itr = watch[Symbol.asyncIterator]();
    let received = false;
    const pending = itr.next().then((result) => {
      received = true;
      return result;
    });
    await setImmediate();
    assert.equal(received, false, "the opening snapshot is not a change");
    wire.emit(patch);
    assert.deepEqual(await pending, { value: { kind: "rescan" }, done: false });
    for (let index = 0; index < 16; ++index) wire.emit(patch);
    wire.emit(snapshot); // A later snapshot can replace the table under this protocol.
    await setImmediate();
    assert.deepEqual(await itr.next(), {
      value: { kind: "rescan" },
      done: false,
    });
    received = false;
    const noBacklog = itr.next().then((value) => {
      received = true;
      return value;
    });
    await setImmediate();
    assert.equal(received, false, "backlog is O(1), not an event queue");
    await itr.return!();
    assert.equal((await noBacklog).done, true);
    assert.equal(wire.canceled, true);
    assert.equal(wire.released, true);
    assert.equal(mock.streams.length, 1);
  },
);

test(
  "watches dynamic Windows paths separately, including drive root and updates arriving before first iteration",
  { timeout: 2500 },
  async () => {
    const mock = mockTransport();
    const { fs } = filesystem(mock.transport);
    const signal = new AbortController().signal;
    const one = fs.watchDirectory("C:\\", { signal });
    const wire1 = await mock.nextRequest();
    const two = fs.watchDirectory("D:\\Family", { signal });
    const wire2 = await mock.nextRequest();
    assert.deepEqual(
      mock.streams.map((item) => item.path),
      ["C:\\", "D:\\Family"],
    );
    wire1.emit(snapshot);
    wire1.emit(patch);
    wire2.emit(snapshot);
    const first = (await one)[Symbol.asyncIterator]();
    const second = (await two)[Symbol.asyncIterator]();
    assert.deepEqual(await first.next(), {
      value: { kind: "rescan" },
      done: false,
    });
    await first.return!();
    assert.equal(wire1.released, true);
    assert.equal(wire2.canceled, false);
    wire2.emit(snapshot);
    assert.deepEqual(await second.next(), {
      value: { kind: "rescan" },
      done: false,
    });
    await second.return!();
  },
);

test(
  "maps POSIX mounts and nested names but watches only the resolved directory",
  { timeout: 2500 },
  async () => {
    const mock = mockTransport();
    const { fs } = filesystem(mock.transport, "/home/guest/app.exe");
    const signal = new AbortController().signal;
    const openMount = fs.watchDirectory("C:\\Rieul\\", { signal });
    const root = await mock.nextRequest();
    assert.equal(root.path, "/home/guest");
    root.emit(snapshot);
    const mount = await openMount;
    await mount[Symbol.asyncIterator]().return!();
    const openNested = fs.watchDirectory("C:\\RieulCwd\\assets", { signal });
    const parent = await mock.nextRequest();
    assert.equal(parent.path, "/usr/work");
    parent.emit({
      type: "snapshot",
      rows: [
        {
          name: "Assets",
          path: "/usr/work/Assets",
          kind: FsEntryKind.Directory,
          readonly: false,
        },
      ],
    });
    const nested = await mock.nextRequest();
    assert.equal(parent.canceled, true);
    assert.equal(parent.released, true);
    assert.equal(nested.path, "/usr/work/Assets");
    nested.emit(snapshot);
    const stream = await openNested;
    const itr = stream[Symbol.asyncIterator]();
    const row = {
      name: "child.txt",
      path: "/usr/work/Assets/child.txt",
      kind: FsEntryKind.File,
      readonly: false,
    };
    nested.emit({ type: "patch", removes: [], upserts: [row] });
    assert.deepEqual((await itr.next()).value, {
      kind: "added",
      path: "C:\\RieulCwd\\assets\\child.txt",
      entryKind: "file",
    });
    for (const name of ["../outside", "..\\other", "NUL", "bad:name", "doc."]) {
      nested.emit({ type: "patch", removes: [], upserts: [{ ...row, name }] });
      assert.deepEqual((await itr.next()).value, { kind: "rescan" });
    }
    await itr.return!();
  },
);

test("recursive and invalid paths reject without opening a stream", async () => {
  let acquired = 0;
  const { fs } = filesystem(async () => {
    ++acquired;
    throw new Error("must not open");
  });
  const signal = new AbortController().signal;
  await assert.rejects(
    fs.watchDirectory("C:\\Game", { signal, recursive: true }),
    /subtrees/,
  );
  await assert.rejects(
    fs.watchDirectory("C:relative", { signal }),
    /unsupported/i,
  );
  assert.equal(acquired, 0);
});

test(
  "abort while acquiring a session, while waiting for first snapshot, and with no consumer",
  { timeout: 2500 },
  async () => {
    const mock = mockTransport();
    let supplyTransport!: (transport: WebTransport) => void;
    const acquisition = new Promise<WebTransport>((resolve) => {
      supplyTransport = resolve;
    });
    const delayed = filesystem(() => acquisition);
    const stop = new AbortController();
    const abortReason = new Error("guest canceled");
    const pending = delayed.fs.watchDirectory("C:\\Game", {
      signal: stop.signal,
    });
    stop.abort(abortReason);
    await assert.rejects(pending, { message: "guest canceled" });
    supplyTransport(mock.transport);
    await setImmediate();
    assert.equal(mock.streams.length, 0, "a late session must not open an RPC");

    const { fs, session } = filesystem(mock.transport);
    const caller = new AbortController();
    const open = fs.watchDirectory("C:\\Game", { signal: caller.signal });
    const beforeReady = await mock.nextRequest();
    caller.abort(abortReason);
    await assert.rejects(open, { message: "guest canceled" });
    await setImmediate();
    assert.equal(beforeReady.canceled, true);
    assert.equal(beforeReady.released, true);

    const noConsumer = fs.watchDirectory("C:\\Other", {
      signal: new AbortController().signal,
    });
    const live = await mock.nextRequest();
    live.emit(snapshot);
    const watch = await noConsumer;
    session.abort();
    await setImmediate();
    assert.equal(live.canceled, true);
    assert.equal(live.released, true);
    assert.equal((await watch[Symbol.asyncIterator]().next()).done, true);
  },
);

test(
  "bad start, rejected open, protocol closure and transport loss do not pretend success",
  { timeout: 2500 },
  async () => {
    const mock = mockTransport();
    const { fs } = filesystem(mock.transport);
    const signal = new AbortController().signal;

    const malformed = fs.watchDirectory("C:\\Game", { signal });
    const earlyPatch = await mock.nextRequest();
    earlyPatch.emit(patch);
    await assert.rejects(malformed, /did not start with a snapshot/);
    assert.equal(earlyPatch.released, true);

    const denied = fs.watchDirectory("C:\\Denied", { signal });
    const notOpened = await mock.nextRequest();
    notOpened.reject();
    await assert.rejects(denied, {
      name: "RpcError",
      code: "permissionDenied",
      message: "watch denied",
    });
    assert.equal(notOpened.released, true);

    const ending = fs.watchDirectory("C:\\Ended", { signal });
    const ended = await mock.nextRequest();
    ended.end();
    await assert.rejects(ending, /ended unexpectedly/);
    assert.equal(ended.released, true);

    const moved = fs.watchDirectory("C:\\Moved", { signal });
    const moving = await mock.nextRequest();
    moving.emit(snapshot);
    const movingIterator = (await moved)[Symbol.asyncIterator]();
    moving.emit({
      type: "closed",
      reason: { type: "moved", to: "C:\\Elsewhere" },
    });
    await assert.rejects(movingIterator.next(), /directory closed \(moved\)/);
    assert.equal(moving.released, true);
    assert.equal(
      mock.streams.length,
      4,
      "do not infer a rename or rebind to another path",
    );

    const disconnected = fs.watchDirectory("C:\\Offline", { signal });
    const live = await mock.nextRequest();
    live.emit(snapshot);
    const itr = (await disconnected)[Symbol.asyncIterator]();
    live.disconnect(new Error("session lost"));
    await assert.rejects(itr.next(), /session lost/);
    assert.equal(live.released, true);
  },
);

test(
  "the Execute Shell stat prerequisite uses authoritative types and closes one-shot RPCs",
  { timeout: 2500 },
  async () => {
    const mock = mockTransport();
    const { fs } = filesystem(mock.transport);
    const rows = [
      {
        name: "Folder.ext",
        path: "C:\\Game\\Folder.ext",
        kind: FsEntryKind.Directory,
        readonly: false,
      },
      {
        name: "extensionless",
        path: "C:\\Game\\extensionless",
        kind: FsEntryKind.File,
        readonly: false,
      },
      {
        name: "Link",
        path: "C:\\Game\\Link",
        kind: FsEntryKind.Symlink,
        readonly: false,
      },
    ];
    for (const [path, result] of [
      ["C:/Game/Folder.ext", { kind: "directory" }],
      ["C:\\Game\\extensionless", { kind: "file" }],
      ["C:\\Game\\absent", undefined],
    ] as const) {
      const read = fs.stat!(path);
      const stream = await mock.nextRequest();
      assert.equal(stream.path, "C:\\Game");
      stream.emit({ type: "snapshot", rows });
      assert.deepEqual(await read, result);
      assert.equal(stream.canceled, true);
      assert.equal(stream.released, true);
    }

    const alias = fs.stat!("c:/Game/folder.ext");
    const aliases = await mock.nextRequest();
    aliases.emit({ type: "snapshot", rows });
    const caseSensitive = await mock.nextRequest();
    assert.equal(caseSensitive.path, "C:\\Game\\folder.ext");
    caseSensitive.reject("notFound");
    assert.equal(await alias, undefined);

    const link = fs.stat!("C:\\Game\\Link");
    const listing = await mock.nextRequest();
    listing.emit({ type: "snapshot", rows });
    await assert.rejects(Promise.resolve(link), /file or directory kind/);
    assert.equal(listing.released, true);

    const denied = fs.stat!("D:\\Hidden\\App");
    const deniedStream = await mock.nextRequest();
    deniedStream.reject();
    await assert.rejects(Promise.resolve(denied), { code: "permissionDenied" });

    const root = fs.stat!("D:\\", { driveType: true });
    const rootStream = await mock.nextRequest();
    assert.equal(rootStream.path, "D:\\");
    rootStream.emit(snapshot);
    assert.deepEqual(await root, { kind: "directory" });

    const missingRoot = fs.stat!("E:\\");
    const missingStream = await mock.nextRequest();
    missingStream.reject("notFound");
    assert.equal(await missingRoot, undefined);
  },
);

test(
  "the Execute Shell stat prerequisite follows only mapped directories and rejects folded ambiguity",
  { timeout: 2500 },
  async () => {
    const mock = mockTransport();
    const { fs } = filesystem(mock.transport, "/home/guest/app.exe");
    assert.equal(await fs.stat!("C:\\Outside"), undefined);
    await assert.rejects(
      Promise.resolve(fs.stat!("C:\\", { driveType: true })),
      /volume type/,
    );
    assert.equal(mock.streams.length, 0);

    const mount = fs.stat!("C:\\Rieul\\");
    const mountStream = await mock.nextRequest();
    assert.equal(mountStream.path, "/home/guest");
    mountStream.emit(snapshot);
    assert.deepEqual(await mount, { kind: "directory" });

    const nested = fs.stat!("C:\\RieulCwd\\asset");
    const directory = await mock.nextRequest();
    assert.equal(directory.path, "/usr/work");
    directory.emit({
      type: "snapshot",
      rows: ["Asset", "ASSET"].map((name) => ({
        name,
        path: "/usr/work/" + name,
        kind: FsEntryKind.Directory,
        readonly: false,
      })),
    });
    await assert.rejects(
      Promise.resolve(nested),
      /matches multiple host paths/,
    );
    assert.equal(directory.released, true);
  },
);
