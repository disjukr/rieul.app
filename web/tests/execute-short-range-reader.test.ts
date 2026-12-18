import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { decodeCbor, encodeCbor } from "../src/protocol/cbor.ts";
import {
  decodeReadFileReqValue,
  encodeReadFileChunkValue,
  encodeReadFilesEventValue,
  type ReadFileChunk,
  type ReadFileReq,
  type ReadFilesEvent,
  ProcId,
} from "../src/protocol/generated/rpc.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessage,
  ReqResMessageKind as Kind,
} from "../src/protocol/wire.ts";
import { joinFileRange } from "../src/view/workbench/tool/files/content/file-viewer/impl/execute/file-range.ts";
import { daemonFileSystem } from "../src/view/workbench/tool/files/content/file-viewer/impl/execute/daemon-file-system.ts";

const path = "C:\\data\\test.bin";

function fixture(enabled = true, chunks?: ReadFileChunk[]) {
  const controller = new AbortController();
  const requests: ReadFileReq[] = [];
  const ids: number[] = [];
  let cancelled = 0;
  let send: (event: ReadFilesEvent) => void;
  const transport = {
    async createBidirectionalStream() {
      let inbound!: ReadableStreamDefaultController<Uint8Array>;
      let started = false;
      const respond = (payload: Parameters<typeof encodeCbor>[0]) => {
        inbound.enqueue(
          encodeReqResMessage({
            kind: started ? Kind.ResponseStreamChunk : Kind.ResponseStreamStart,
            payload: encodeCbor(payload),
          }),
        );
        started = true;
      };
      return {
        readable: new ReadableStream<Uint8Array>({
          start(next) {
            inbound = next;
          },
          cancel() {
            cancelled++;
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(data) {
            const [frame] = decodeReqResMessageSequence(data);
            if (
              frame.kind === Kind.RequestStreamStart ||
              frame.kind === Kind.RequestUnary
            ) {
              assert(frame.procId !== undefined);
              ids.push(frame.procId);
            } else {
              assert.equal(frame.kind, Kind.RequestStreamChunk);
            }
            const req = decodeReadFileReqValue(decodeCbor(frame.payload!));
            requests.push(req);
            if (frame.kind === Kind.RequestUnary) {
              const reply = chunks ?? [
                { offset: req.offset!, bytes: Uint8Array.of(9) },
              ];
              for (const chunk of reply) respond(encodeReadFileChunkValue(chunk));
              inbound.close();
            } else {
              send = (event) => respond(encodeReadFilesEventValue(event));
            }
          },
        }),
      };
    },
  } as unknown as WebTransport;
  const fs = daemonFileSystem({
    daemonPath: "C:\\data\\app.exe",
    guestPath: "C:\\data\\app.exe",
    workingDirectory: "C:\\data",
    file: new Blob([]),
    canReadFileRanges: enabled,
    webTransport: async () => transport,
    signal: controller.signal,
  });
  return {
    fs,
    requests,
    ids,
    send: (event: ReadFilesEvent) => send(event),
    cancelled: () => cancelled,
    dispose: () => controller.abort(),
  };
}

test("file ranges reuse only exact, independently transferable buffers", () => {
  const data = Uint8Array.of(1, 2, 3, 4);
  assert.equal(joinFileRange([data], 4), data.buffer);
  const part = joinFileRange([data.subarray(1, 3)], 2);
  assert.notEqual(part, data.buffer);
  assert.deepEqual(new Uint8Array(part), Uint8Array.of(2, 3));
  const shared = new Uint8Array(new SharedArrayBuffer(2));
  shared.set([7, 8]);
  const copy = joinFileRange([shared], 2);
  assert.ok(copy instanceof ArrayBuffer);
  assert.deepEqual(new Uint8Array(copy), Uint8Array.of(7, 8));
});

test("a full short range still waits for completion and rejects excess data", async () => {
  const f = fixture();
  try {
    const pending = Promise.resolve(f.fs.readRange(path, 7, 2));
    await setImmediate();
    f.send({ type: "chunk", index: 0, offset: 7, bytes: Uint8Array.of(1, 2) });
    await setImmediate();
    f.send({ type: "chunk", index: 0, offset: 9, bytes: Uint8Array.of(3) });
    await assert.rejects(pending, /file range/);
    const retry = f.fs.readRange(path, 7, 2);
    await setImmediate();
    f.send({ type: "chunk", index: 0, offset: 7, bytes: Uint8Array.of(4, 5) });
    f.send({ type: "complete", index: 0 });
    assert.deepEqual(new Uint8Array((await retry)!), Uint8Array.of(4, 5));
  } finally {
    f.dispose();
  }
});

test("small file reads reopen through a single reader, including short reads and EOF", async () => {
  const f = fixture();
  try {
    const first = f.fs.readRange(path, 2, 5);
    await setImmediate();
    f.send({ type: "chunk", index: 0, offset: 2, bytes: Uint8Array.of(1, 2) });
    f.send({ type: "chunk", index: 0, offset: 4, bytes: Uint8Array.of(3) });
    f.send({ type: "complete", index: 0 });
    assert.deepEqual(new Uint8Array((await first)!), Uint8Array.of(1, 2, 3));

    const second = f.fs.readRange(path, 2, 5);
    await setImmediate();
    f.send({ type: "complete", index: 1 });
    assert.equal((await second)?.byteLength, 0);

    const missing = f.fs.readRange(path, 5, 10);
    await setImmediate();
    f.send({
      type: "failed",
      index: 2,
      error: {
        type: "readError",
        error: { type: "notFound", message: "missing" },
      },
    });
    assert.equal(await missing, undefined);
    assert.deepEqual(f.ids, [ProcId.ReadFileRanges]);
    assert.deepEqual(f.requests, [
      { path, offset: 2, length: 5 },
      { path, offset: 2, length: 5 },
      { path, offset: 5, length: 10 },
    ]);
  } finally {
    f.dispose();
  }
});

test("concurrent and large reads and older daemons keep ordinary ReadFile streams", async () => {
  const legacy = fixture(false);
  const f = fixture();
  try {
    assert.equal((await legacy.fs.readRange(path, 7, 1))?.byteLength, 1);
    assert.deepEqual(legacy.ids, [ProcId.ReadFile]);
    const pending = f.fs.readRange(path, 2, 10);
    await setImmediate();
    assert.equal((await f.fs.readRange(path, 7, 1))?.byteLength, 1);
    f.send({ type: "complete", index: 0 });
    assert.equal((await pending)?.byteLength, 0);
    assert.equal((await f.fs.readRange(path, 0, 65537))?.byteLength, 1);
    assert.deepEqual(f.ids, [
      ProcId.ReadFileRanges,
      ProcId.ReadFile,
      ProcId.ReadFile,
    ]);
  } finally {
    f.dispose();
    legacy.dispose();
  }
});

test("ordinary reads join multiple chunks and return only bytes before EOF", async () => {
  const prefix = new Uint8Array(65536).fill(19);
  const f = fixture(true, [
    { offset: 3, bytes: prefix },
    { offset: 65539, bytes: Uint8Array.of(7, 8) },
  ]);
  try {
    const data = await f.fs.readRange(path, 3, 1024 * 1024);
    assert(data);
    const bytes = new Uint8Array(data);
    assert.equal(bytes.length, 65538);
    assert.deepEqual(bytes.subarray(0, prefix.length), prefix);
    assert.deepEqual(bytes.subarray(prefix.length), Uint8Array.of(7, 8));
    assert.deepEqual(f.ids, [ProcId.ReadFile]);
  } finally {
    f.dispose();
  }
});

test("ordinary reads reject gaps or excess chunks and allow an empty result", async () => {
  const empty = fixture(false, []);
  try {
    assert.equal((await empty.fs.readRange(path, 7, 100))?.byteLength, 0);
  } finally {
    empty.dispose();
  }
  for (const offset of [8, 9]) {
    const f = fixture(false, [
      { offset: 7, bytes: Uint8Array.of(1) },
      { offset, bytes: Uint8Array.of(2, 3) },
    ]);
    try {
      await assert.rejects(
        Promise.resolve(f.fs.readRange(path, 7, offset === 8 ? 2 : 4)),
        /Invalid file range/,
      );
    } finally {
      f.dispose();
    }
  }
});

test("failed reads discard partial bytes and never retry an access denial", async () => {
  const f = fixture();
  try {
    const denied = f.fs.readRange(path, 0, 4);
    await setImmediate();
    f.send({ type: "chunk", index: 0, offset: 0, bytes: Uint8Array.of(42) });
    f.send({
      type: "failed",
      index: 0,
      error: {
        type: "readError",
        error: { type: "permissionDenied", message: "access denied" },
      },
    });
    await assert.rejects(Promise.resolve(denied), { code: "permissionDenied" });
    assert.deepEqual(f.ids, [ProcId.ReadFileRanges]);
    const fresh = f.fs.readRange(path, 0, 4);
    await setImmediate();
    f.send({ type: "complete", index: 0 });
    assert.equal((await fresh)?.byteLength, 0);
    assert.deepEqual(f.ids, [ProcId.ReadFileRanges, ProcId.ReadFileRanges]);
  } finally {
    f.dispose();
  }
});

test("idle streams are released between bursts without cancelling an active read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  try {
    const first = f.fs.readRange(path, 0, 1);
    await setImmediate();
    f.send({ type: "complete", index: 0 });
    await first;
    t.mock.timers.tick(100);

    const second = f.fs.readRange(path, 1, 1);
    await setImmediate();
    t.mock.timers.tick(1000);
    assert.equal(f.cancelled(), 0);
    f.send({ type: "complete", index: 1 });
    await second;
    t.mock.timers.tick(500);
    await setImmediate();
    assert.equal(f.cancelled(), 1);

    const next = f.fs.readRange(path, 2, 1);
    await setImmediate();
    f.send({ type: "complete", index: 0 });
    await next;
    assert.deepEqual(f.ids, [ProcId.ReadFileRanges, ProcId.ReadFileRanges]);
  } finally {
    f.dispose();
  }
});

test("malformed and cancelled file range replies cannot feed another read", async () => {
  const f = fixture();
  for (const bad of [
    { type: "complete", index: 1 },
    { type: "chunk", index: 0, offset: 0, bytes: Uint8Array.of(1) },
    { type: "chunk", index: 0, offset: 1, bytes: Uint8Array.of(1, 2) },
    { type: "chunk", index: 0, offset: 1, bytes: new Uint8Array() },
  ] satisfies ReadFilesEvent[]) {
    const pending = f.fs.readRange(path, 1, 1);
    await setImmediate();
    f.send(bad);
    await assert.rejects(Promise.resolve(pending), /file range/);
  }
  const last = f.fs.readRange(path, 1, 1);
  await setImmediate();
  f.dispose();
  await assert.rejects(Promise.resolve(last));
  assert.equal(f.cancelled(), 5);
  assert.deepEqual(f.ids, Array(5).fill(ProcId.ReadFileRanges));
});
