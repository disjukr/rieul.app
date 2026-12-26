import assert from "node:assert/strict";
import { test } from "node:test";
import { RpcError } from "../src/protocol/client.ts";
import { encodeCbor } from "../src/protocol/cbor.ts";
import { encodeReadFileChunkValue } from "../src/protocol/generated/rpc.ts";
import {
  encodeReqResMessage,
  ReqResMessageKind,
} from "../src/protocol/wire.ts";
import { readFileSnapshot } from "../src/view/workbench/tool/files/content/file-viewer/read-file-bytes.ts";

function fileStream(bytes: number[], complete = false) {
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const lifetime = new AbortController();
  const transport = {
    async createBidirectionalStream() {
      return {
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encodeReqResMessage({
                kind: ReqResMessageKind.ResponseStreamStart,
                payload: encodeCbor(
                  encodeReadFileChunkValue({
                    offset: 0,
                    bytes: Uint8Array.from(bytes),
                  }),
                ),
              }),
            );
            if (complete) controller.close();
          },
          cancel() {
            cancelled.resolve();
          },
        }),
        writable: new WritableStream<Uint8Array>({
          close() {
            started.resolve();
          },
        }),
      };
    },
  } as unknown as WebTransport;
  return {
    started: started.promise,
    cancelled: cancelled.promise,
    lifetime,
    transport,
    signal: lifetime.signal,
  };
}

test(
  "file reads discard partial data and restart on the replacement connection",
  { timeout: 2000 },
  async () => {
    const partial = fileStream([1, 2, 3, 4]);
    const next = fileStream([5, 6], true);
    let generation = 0;
    const read = readFileSnapshot(
      {
        async waitForConnection() {
          return { ...(++generation === 1 ? partial : next), generation };
        },
      },
      "/file",
      new AbortController().signal,
    );
    await partial.started;
    await new Promise<void>((resolve) => setImmediate(resolve));
    partial.lifetime.abort();
    await partial.cancelled;
    assert.deepEqual(await read, Uint8Array.of(5, 6));
    assert.equal(generation, 2);
  },
);

test(
  "closing a file during a read cancels its stream without opening another",
  { timeout: 2000 },
  async () => {
    const partial = fileStream([1, 2]);
    const page = new AbortController();
    let requests = 0;
    const read = readFileSnapshot(
      {
        async waitForConnection() {
          return { ...partial, generation: ++requests };
        },
      },
      "/file",
      page.signal,
    );
    await partial.started;
    page.abort();
    await assert.rejects(read, { name: "AbortError" });
    await partial.cancelled;
    assert.equal(partial.signal.aborted, false);
    assert.equal(requests, 1);
  },
);

test(
  "a read reset just before session loss follows the next connection without replaying rejected reads",
  { timeout: 2000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const next = fileStream([7, 8], true);
    const first = new AbortController();
    let opens = 0;
    const reset = {
      async createBidirectionalStream() {
        throw new Error("Channel reset");
      },
    } as unknown as WebTransport;
    const read = readFileSnapshot(
      {
        async waitForConnection() {
          return ++opens === 1
            ? { transport: reset, generation: 1, signal: first.signal }
            : { ...next, generation: 2 };
        },
      },
      "/file",
      new AbortController().signal,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(opens, 1);
    first.abort();
    assert.deepEqual(await read, Uint8Array.of(7, 8));
    assert.equal(opens, 2);
    const denied = new RpcError("permissionDenied", "Read denied");
    const forbidden = {
      async createBidirectionalStream() {
        throw denied;
      },
    } as unknown as WebTransport;
    await assert.rejects(
      readFileSnapshot(
        {
          async waitForConnection() {
            return {
              transport: forbidden,
              generation: ++opens,
              signal: next.signal,
            };
          },
        },
        "/file",
        new AbortController().signal,
      ),
      denied,
    );
    assert.equal(opens, 3);
  },
);
