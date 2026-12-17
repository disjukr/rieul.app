import assert from "node:assert/strict";
import { test } from "node:test";
import { callServerStream, callUnary } from "../src/protocol/client.ts";
import { encodeCbor } from "../src/protocol/cbor.ts";
import { ProcId } from "../src/protocol/generated/rpc.ts";
import {
  encodeReqResMessage,
  ReqResMessageKind as Kind,
} from "../src/protocol/wire.ts";

const proc = {
  id: ProcId.GetDaemonInfo,
  name: "Read",
  stream: "unary",
  requestType: "string",
  responseType: "string",
  errorType: "void",
  encodeRequest: (value: string) => value,
  decodeResponse: (value: unknown) => String(value),
  decodeError: () => undefined,
};

function fixture() {
  const fin = Promise.withResolvers<void>();
  const acknowledged = Promise.withResolvers<void>();
  let response!: ReadableStreamDefaultController<Uint8Array>;
  let cancellation: unknown;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) { response = controller; },
    cancel(reason) { cancellation = reason; },
  });
  const writable = new WritableStream<Uint8Array>({
    close() {
      fin.resolve();
      return acknowledged.promise;
    },
  });
  const transport = {
    async createBidirectionalStream() { return { readable, writable }; },
  } as unknown as WebTransport;
  return {
    transport, fin, acknowledged, response, readable, writable,
    cancelled: () => cancellation,
  };
}

for (const stream of [false, true]) {
  const kind = stream ? "server stream" : "unary";
  async function call(transport: WebTransport) {
    if (!stream) return callUnary(transport, proc, "get");
    const values = [];
    for await (const value of callServerStream(transport, proc, "get")) {
      values.push(value);
    }
    return values;
  }

  test(`${kind} accepts a complete reply before the request FIN is acknowledged`, { timeout: 1500 }, async () => {
    const f = fixture();
    const pending = call(f.transport);
    await f.fin.promise;
    f.response.enqueue(encodeReqResMessage({
      kind: stream ? Kind.ResponseStreamStart : Kind.ResponseUnaryOk,
      payload: encodeCbor("ok"),
    }));
    f.response.close();
    try {
      assert.deepEqual(await pending, stream ? ["ok"] : "ok");
      assert.equal(f.readable.locked, false);
      assert.equal(f.writable.locked, false);
    } finally {
      // A late transport failure must not become an unhandled rejection.
      f.acknowledged.reject(new Error("connection closed after reply"));
    }
  });

  test(`${kind} propagates a failed request close while waiting for a reply`, { timeout: 1500 }, async () => {
    const f = fixture();
    const pending = call(f.transport);
    await f.fin.promise;
    const failure = new Error("request failed");
    f.acknowledged.reject(failure);
    await assert.rejects(pending, failure);
    assert.equal(f.cancelled(), failure);
    assert.equal(f.readable.locked, false);
    assert.equal(f.writable.locked, false);
  });
}

test("a subscription can be cancelled while request FIN is pending", { timeout: 1500 }, async () => {
  const f = fixture();
  const controller = new AbortController();
  const values = callServerStream(f.transport, proc, "get", controller.signal);
  const pending = values.next();
  await f.fin.promise;
  controller.abort();
  try {
    assert.equal((await pending).done, true);
    assert.equal(f.cancelled(), controller.signal.reason);
    assert.equal(f.readable.locked, false);
    assert.equal(f.writable.locked, false);
  } finally {
    f.acknowledged.resolve();
  }
});

test("a partial stream does not mask a request failure", { timeout: 1500 }, async () => {
  const f = fixture();
  const values = callServerStream(f.transport, proc, "get");
  const first = values.next();
  await f.fin.promise;
  f.response.enqueue(encodeReqResMessage({
    kind: Kind.ResponseStreamStart,
    payload: encodeCbor("start"),
  }));
  assert.deepEqual(await first, { value: "start", done: false });
  const next = values.next();
  const failure = new Error("stream reset");
  f.acknowledged.reject(failure);
  await assert.rejects(next, failure);
  assert.equal(f.cancelled(), failure);
});
