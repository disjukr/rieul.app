import assert from "node:assert/strict";
import { test } from "node:test";
import type { RpcBidiCall } from "../src/protocol/client.ts";
import {
  UdpAddressFamily,
  type UdpAssociationRequest,
  type UdpAssociationResponse,
} from "../src/protocol/generated/rpc.ts";
import { createUdpAssociations } from "../src/protocol/udp-associations.ts";
import {
  DatagramMessageKind,
  decodeDatagramMessage,
} from "../src/protocol/wire.ts";

function lease(id: number) {
  let controller!: ReadableStreamDefaultController<UdpAssociationResponse>;
  const aborts: unknown[] = [];
  let fins = 0;
  let ended = false;
  const call: RpcBidiCall<UdpAssociationRequest, UdpAssociationResponse> = {
    readable: new ReadableStream({
      start(value) {
        controller = value;
        controller.enqueue({
          type: "opened",
          associationId: id,
          maxPayload: 3,
        });
      },
    }),
    writable: new WritableStream({
      close() {
        fins++;
        if (!ended) {
          ended = true;
          controller.close();
        }
      },
    }),
    abort(reason) {
      aborts.push(reason);
      if (!ended) {
        ended = true;
        controller.error(reason);
      }
    },
  };
  return {
    call,
    aborts,
    fins: () => fins,
    end() {
      ended = true;
      controller.close();
    },
  };
}

function packet(value: number) {
  return {
    peerAddress: "127.0.0.1",
    peerPort: 42,
    bytes: Uint8Array.of(value),
  };
}

function wirePacket(associationId: number, value: number) {
  return {
    kind: DatagramMessageKind.UdpPacket as const,
    associationId,
    ...packet(value),
  };
}

test("routes packets only to the matching association and drops overflow", async () => {
  const first = lease(11);
  const second = lease(12);
  const session = createUdpAssociations(() => true);
  const a = await session.open(UdpAddressFamily.Ipv4, async () => first.call);
  const b = await session.open(UdpAddressFamily.Ipv4, async () => second.call);
  const aReader = a.incoming.getReader();
  const bReader = b.incoming.getReader();
  session.receive(wirePacket(99, 99));
  session.receive(wirePacket(11, 1));
  session.receive(wirePacket(11, 2));
  session.receive(wirePacket(12, 3));
  assert.deepEqual(await aReader.read(), { done: false, value: packet(1) });
  assert.deepEqual(await bReader.read(), { done: false, value: packet(3) });
  session.receive(wirePacket(11, 4));
  assert.deepEqual(await aReader.read(), { done: false, value: packet(4) });
  a.close();
  session.receive(wirePacket(11, 5));
  assert.equal((await aReader.read()).done, true);
  assert.equal(first.fins(), 1);
  assert.equal(first.aborts.length, 0);
  assert.equal(a.send(packet(1)), false);
  second.end();
  assert.equal((await bReader.read()).done, true);
  assert.equal(b.send(packet(1)), false);
});

test("enforces the lease's payload bound and sends numeric addresses only", async () => {
  const sent: ReturnType<typeof decodeDatagramMessage>[] = [];
  const first = lease(11);
  const session = createUdpAssociations((bytes) => {
    sent.push(decodeDatagramMessage(bytes));
    return sent.length < 2;
  });
  const a = await session.open(UdpAddressFamily.Ipv4, async () => first.call);
  assert.equal(a.maxPayload, 3);
  assert.equal(a.send({ ...packet(1), bytes: new Uint8Array(4) }), false);
  assert.equal(a.send({ ...packet(1), peerPort: 65536 }), false);
  assert.equal(a.send({ ...packet(1), peerAddress: "localhost" }), false);
  assert.equal(a.send({ ...packet(1), peerAddress: "::1" }), false);
  assert.equal(a.send(packet(1)), true);
  assert.equal(a.send(packet(2)), false);
  assert.deepEqual(sent, [wirePacket(11, 1), wirePacket(11, 2)]);
  a.close();
});

test("session shutdown aborts live leases and late-opening leases", async () => {
  const first = lease(11);
  const late = lease(12);
  const deferred = Promise.withResolvers<typeof late.call>();
  const session = createUdpAssociations(() => true);
  const a = await session.open(UdpAddressFamily.Ipv4, async () => first.call);
  const pending = session.open(UdpAddressFamily.Ipv4, () => deferred.promise);
  const reader = a.incoming.getReader();
  await Promise.resolve();
  session.close();
  await assert.rejects(pending, /UDP session closed/);
  await assert.rejects(reader.read(), /UDP session closed/);
  assert.equal(a.send(packet(1)), false);
  assert.equal(first.aborts.length, 1);
  deferred.resolve(late.call);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(late.aborts.length, 1);
  await assert.rejects(
    session.open(UdpAddressFamily.Ipv4, async () => late.call),
    /UDP session closed/,
  );
});

test("cancellation revokes one association without affecting the others", async () => {
  const first = lease(11);
  const second = lease(12);
  const controller = new AbortController();
  const session = createUdpAssociations(() => true);
  const a = await session.open(
    UdpAddressFamily.Ipv4,
    async () => first.call,
    controller.signal,
  );
  const b = await session.open(UdpAddressFamily.Ipv4, async () => second.call);
  controller.abort(new Error("Caller stopped"));
  await assert.rejects(a.incoming.getReader().read(), /Caller stopped/);
  assert.equal(a.send(packet(1)), false);
  assert.equal(b.send(packet(1)), true);
  assert.equal(first.aborts.length, 1);
  assert.equal(second.aborts.length, 0);
  await b.incoming.cancel();
  assert.equal(second.fins(), 1);
});
