import assert from "node:assert/strict";
import { test } from "node:test";
import { callBidi } from "../src/protocol/client.ts";
import { encodeCbor } from "../src/protocol/cbor.ts";
import { ProcId } from "../src/protocol/generated/rpc.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessage,
  ReqResMessageKind as Kind,
} from "../src/protocol/wire.ts";

const proc = {
  id: ProcId.GetDaemonInfo,
  name: "TestBidi",
  stream: "bidi",
  requestType: "string",
  responseType: "string",
  errorType: "void",
  encodeRequest: (value: string) => value,
  decodeResponse: (value: unknown) => String(value),
  decodeError: () => undefined,
};

function fixture() {
  const request = new TransformStream<Uint8Array>();
  const response = new TransformStream<Uint8Array>();
  const transport = {
    async createBidirectionalStream() {
      return { readable: response.readable, writable: request.writable };
    },
  } as unknown as WebTransport;
  const inbound = request.readable.getReader();
  const outbound = response.writable.getWriter();
  return { transport, inbound, outbound };
}

test("bidi receives server-first data before request FIN and keeps reading after FIN", { timeout: 1500 }, async () => {
  const { transport, inbound, outbound } = fixture();
  const opening = callBidi(transport, proc, "open");
  const start = await inbound.read();
  assert.deepEqual(decodeReqResMessageSequence(start.value!), [{
    kind: Kind.RequestStreamStart,
    procId: proc.id,
    payload: encodeCbor("open"),
  }]);
  const rpc = await opening;
  const read = rpc.readable.getReader();
  const write = rpc.writable.getWriter();

  const banner = read.read();
  const frame = encodeReqResMessage({
    kind: Kind.ResponseStreamStart,
    payload: encodeCbor("banner"),
  });
  await outbound.write(frame.subarray(0, 2));
  await outbound.write(frame.subarray(2));
  assert.deepEqual(await banner, { done: false, value: "banner" });

  const outgoing = write.write("request");
  const chunk = await inbound.read();
  assert.deepEqual(decodeReqResMessageSequence(chunk.value!), [{
    kind: Kind.RequestStreamChunk,
    payload: encodeCbor("request"),
  }]);
  await outgoing;
  await write.close();
  assert.equal((await inbound.read()).done, true);

  const tail = read.read();
  await outbound.write(encodeReqResMessage({
    kind: Kind.ResponseStreamChunk,
    payload: encodeCbor("after FIN"),
  }));
  assert.deepEqual(await tail, { done: false, value: "after FIN" });
  await outbound.close();
  assert.equal((await read.read()).done, true);
});

test("bidi response FIN does not close the request direction", { timeout: 1500 }, async () => {
  const { transport, inbound, outbound } = fixture();
  const opening = callBidi(transport, proc, "open");
  await inbound.read();
  const rpc = await opening;
  const read = rpc.readable.getReader();
  const done = read.read();
  await outbound.write(encodeReqResMessage({ kind: Kind.ResponseStreamStart }));
  await outbound.close();
  assert.equal((await done).done, true);
  const writer = rpc.writable.getWriter();
  const outgoing = writer.write("after response FIN");
  assert.equal((await inbound.read()).done, false);
  await outgoing;
  await writer.close();
  assert.equal((await inbound.read()).done, true);
});

test("bidi rejects a response chunk before start and aborts the request", { timeout: 1500 }, async () => {
  const { transport, inbound, outbound } = fixture();
  const opening = callBidi(transport, proc, "open");
  await inbound.read();
  const rpc = await opening;
  const readError = assert.rejects(rpc.readable.getReader().read(), /unexpected bidi/);
  const writeError = assert.rejects(rpc.writable.getWriter().closed, /unexpected bidi/);
  const inboundError = assert.rejects(inbound.closed, /unexpected bidi/);
  await outbound.write(encodeReqResMessage({
    kind: Kind.ResponseStreamChunk,
    payload: encodeCbor("invalid"),
  }));
  await Promise.all([readError, writeError, inboundError]);
});

test("bidi abort cancels a pending reader and errors the request side", { timeout: 1500 }, async () => {
  const { transport, inbound, outbound } = fixture();
  const opening = callBidi(transport, proc, "open");
  await inbound.read();
  const rpc = await opening;
  const reason = new Error("cancelled by caller");
  const readError = assert.rejects(rpc.readable.getReader().read(), reason);
  const writeError = assert.rejects(rpc.writable.getWriter().closed, reason);
  const inboundError = assert.rejects(inbound.closed, reason);
  const outboundError = assert.rejects(outbound.closed, reason);
  rpc.abort(reason);
  await Promise.all([readError, writeError, inboundError, outboundError]);
});

test("bidi rejects EOF in the middle of a response frame", { timeout: 1500 }, async () => {
  const { transport, inbound, outbound } = fixture();
  const opening = callBidi(transport, proc, "open");
  await inbound.read();
  const rpc = await opening;
  const readError = assert.rejects(rpc.readable.getReader().read(), /incomplete bidi/);
  const inboundError = assert.rejects(inbound.closed, /incomplete bidi/);
  const start = encodeReqResMessage({
    kind: Kind.ResponseStreamStart,
    payload: encodeCbor("truncated"),
  });
  await outbound.write(start.subarray(0, -1));
  await outbound.close();
  await Promise.all([readError, inboundError]);
});
