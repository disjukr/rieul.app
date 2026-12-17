import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeCbor,
  encodeCbor,
  type CborValue,
} from "../src/protocol/cbor.ts";
import {
  decodeResolveHostReqValue,
  encodeResolveHostResValue,
  decodeSocketProxyRequestValue,
  decodeUdpAssociationRequestValue,
  encodeSocketProxyResponseValue,
  encodeUdpAssociationResponseValue,
  ProcId,
  UdpAddressFamily,
} from "../src/protocol/generated/rpc.ts";
import { daemonNetwork } from "../src/view/workbench/tool/files/content/file-viewer/impl/execute/network-access.ts";
import { connectTcp, openUdp } from "../src/protocol/socket-streams.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessage,
  ReqResMessageKind as Kind,
} from "../src/protocol/wire.ts";

function fixture() {
  const inbound = new TransformStream<Uint8Array>();
  const outbound = new TransformStream<Uint8Array>();
  const read = inbound.readable.getReader();
  const write = outbound.writable.getWriter();
  return {
    transport: {
      async createBidirectionalStream() {
        return { readable: outbound.readable, writable: inbound.writable };
      },
    } as unknown as WebTransport,
    async read() {
      const frame = await read.read();
      return frame.done
        ? undefined
        : decodeReqResMessageSequence(frame.value)[0];
    },
    readClosed: read.closed,
    respond(
      kind:
        | Kind.ResponseStreamStart
        | Kind.ResponseStreamChunk
        | Kind.ResponseUnaryOk,
      value: CborValue,
    ) {
      return write.write(
        encodeReqResMessage({ kind, payload: encodeCbor(value) }),
      );
    },
    finish: () => write.close(),
  };
}

test(
  "TCP exposes byte streams, chunks writes and handles either half-close",
  { timeout: 2000 },
  async () => {
    const rpc = fixture();
    const opening = connectTcp(
      rpc.transport,
      { ip: "::1", port: 123 },
      new AbortController().signal,
    );
    const start = await rpc.read();
    assert.equal(start?.procId, ProcId.SocketProxy);
    assert.deepEqual(
      decodeSocketProxyRequestValue(decodeCbor(start!.payload!)),
      {
        type: "tcp",
        host: "::1",
        port: 123,
      },
    );
    await rpc.respond(
      Kind.ResponseStreamStart,
      encodeSocketProxyResponseValue({ type: "opened" }),
    );
    const socket = await opening;
    const reader = socket.readable.getReader();
    const writer = socket.writable.getWriter();
    const first = reader.read();
    await rpc.respond(
      Kind.ResponseStreamChunk,
      encodeSocketProxyResponseValue({
        type: "data",
        bytes: Uint8Array.of(7),
      }),
    );
    assert.deepEqual(await first, { done: false, value: Uint8Array.of(7) });
    const end = reader.read();
    await rpc.finish();
    assert.equal((await end).done, true);

    const bytes = new Uint8Array(65_537).fill(4);
    const sending = writer.write(bytes);
    for (const offset of [0, 65_536]) {
      const frame = await rpc.read();
      assert.deepEqual(
        decodeSocketProxyRequestValue(decodeCbor(frame!.payload!)),
        {
          type: "data",
          bytes: bytes.subarray(offset, offset + 65_536),
        },
      );
    }
    await sending;
    await writer.close();
    assert.equal(await rpc.read(), undefined);
  },
);

test(
  "UDP stream mode carries one intact large or empty packet per frame",
  { timeout: 2000 },
  async () => {
    const rpc = fixture();
    const opening = openUdp(rpc.transport, 6, new AbortController().signal);
    const start = await rpc.read();
    assert.equal(start?.procId, ProcId.AssociateUdpSocket);
    assert.deepEqual(
      decodeUdpAssociationRequestValue(decodeCbor(start!.payload!)),
      {
        type: "openStream",
        family: UdpAddressFamily.Ipv6,
      },
    );
    await rpc.respond(
      Kind.ResponseStreamStart,
      encodeUdpAssociationResponseValue({
        type: "streamOpened",
        maxPayload: 65_527,
      }),
    );
    const socket = await opening;
    assert.equal(socket.maxPayload, 65_527);
    const reader = socket.readable.getReader();
    const address = { ip: "fe80::1%3", port: 123 };
    await assert.rejects(
      socket.send(address, new Uint8Array(65_528)),
      /payload limit/,
    );
    for (const bytes of [new Uint8Array(4096).fill(3), new Uint8Array(0)]) {
      const sent = socket.send(address, bytes);
      const frame = await rpc.read();
      const packet = { peerAddress: address.ip, peerPort: address.port, bytes };
      assert.deepEqual(
        decodeUdpAssociationRequestValue(decodeCbor(frame!.payload!)),
        { type: "packet", packet },
      );
      await sent;
      const incoming = reader.read();
      await rpc.respond(
        Kind.ResponseStreamChunk,
        encodeUdpAssociationResponseValue({ type: "packet", packet }),
      );
      assert.deepEqual(await incoming, {
        done: false,
        value: { from: address, bytes },
      });
    }
    const closed = assert.rejects(rpc.readClosed, /bidi RPC aborted/);
    socket.close();
    await closed;
  },
);

test(
  "abort cancels TCP before Opened and tears down the wire request",
  { timeout: 2000 },
  async () => {
    const rpc = fixture();
    const controller = new AbortController();
    const rejected = assert.rejects(
      connectTcp(
        rpc.transport,
        { ip: "127.0.0.1", port: 42 },
        controller.signal,
      ),
      /aborted/,
    );
    await rpc.read();
    const closed = assert.rejects(rpc.readClosed, /aborted/);
    controller.abort(new Error("aborted by guest"));
    await Promise.all([rejected, closed]);
  },
);

test("Execute uses advertised network procedures and the viewer lifetime", async () => {
  const rpc = fixture();
  const viewer = new AbortController();
  const guest = new AbortController();
  assert.equal(daemonNetwork(rpc.transport, viewer.signal, []), undefined);
  const network = daemonNetwork(rpc.transport, viewer.signal, [
    ProcId.ResolveHost,
    ProcId.SocketProxy,
  ])!;
  await assert.rejects(network.openUdp(4, guest.signal), {
    code: "unsupported",
  });
  const lookup = network.resolve("example.test", {
    family: 6,
    signal: guest.signal,
  });
  const query = await rpc.read();
  assert.equal(query?.procId, ProcId.ResolveHost);
  assert.deepEqual(decodeResolveHostReqValue(decodeCbor(query!.payload!)), {
    host: "example.test",
    family: 6,
  });
  const addresses = ["fe80::2%4", "::1"];
  await rpc.respond(
    Kind.ResponseUnaryOk,
    encodeResolveHostResValue({ addresses }),
  );
  await rpc.finish();
  assert.deepEqual(await lookup, addresses);
  viewer.abort();
  await assert.rejects(
    network.connectTcp({ ip: "::1", port: 90 }, guest.signal),
    { name: "AbortError" },
  );
});

test("Closing Execute cancels a pending UDP association", async () => {
  const rpc = fixture();
  const viewer = new AbortController();
  const guest = new AbortController();
  const network = daemonNetwork(rpc.transport, viewer.signal, [
    ProcId.AssociateUdpSocket,
  ])!;
  const rejected = assert.rejects(network.openUdp(4, guest.signal), /closed/);
  const start = await rpc.read();
  assert.equal(start?.procId, ProcId.AssociateUdpSocket);
  const closed = assert.rejects(rpc.readClosed, /closed/);
  viewer.abort(new Error("viewer closed"));
  await Promise.all([rejected, closed]);
});
