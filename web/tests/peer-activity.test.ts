import assert from "node:assert/strict";
import test from "node:test";
import type { ClusterPeerActivityEvent } from "../src/protocol/generated/rpc.ts";
import { PeerActivity } from "../src/state/peer-activity.ts";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const target = {
  name: "Windows",
  cluster: "abc",
  admission: "01",
  since: 1000,
};
function source(primary: boolean) {
  const streams: AbortSignal[] = [];
  let push: (event: ClusterPeerActivityEvent) => void = () =>
    assert.fail("no stream");
  return {
    member: {
      name: primary ? "Primary" : "Replica",
      cluster: "abc",
      admission: primary ? "02" : "03",
      observer: {
        primary,
        instance: "one",
        async *events(signal: AbortSignal) {
          streams.push(signal);
          while (!signal.aborted) {
            const next = Promise.withResolvers<ClusterPeerActivityEvent>();
            push = next.resolve;
            const stop = () => next.reject(signal.reason);
            signal.addEventListener("abort", stop, { once: true });
            try {
              yield await next.promise;
            } finally {
              signal.removeEventListener("abort", stop);
            }
          }
        },
      },
    },
    streams,
    async send(sequence: number, observedAgoMs: number, snapshot = false) {
      const peer = {
        sequence,
        observedAgoMs,
        admissionId: new Uint8Array([1]),
      };
      push(
        snapshot
          ? { type: "snapshot", peers: [peer] }
          : { type: "observed", peer },
      );
      await flush();
    },
  };
}

test("one observer per recovering cluster with primary preference, failover and cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 2000 });
  const calls: string[] = [];
  const activity = new PeerActivity((id) => !!calls.push(id));
  const a = source(true),
    b = source(false);
  activity.update("a", a.member);
  activity.update("b", b.member);
  activity.update("manual", { ...target, since: undefined });
  activity.update("another", { ...target, cluster: "xyz" });
  assert.equal(a.streams.length, 0);
  activity.update("target", target);
  activity.update("other", { ...target, admission: "05" });
  assert.equal(a.streams.length, 1);
  assert.equal(b.streams.length, 0);
  await a.send(1, 1200, true);
  assert.deepEqual(calls, []);
  activity.update("a");
  assert.ok(a.streams[0]?.aborted);
  assert.equal(b.streams.length, 1);
  await b.send(1, 50, true);
  assert.deepEqual(calls, ["target"]);
  assert.equal(activity.lastSeen("target")?.by, "Replica");
  activity.update("a", a.member);
  assert.ok(b.streams[0]?.aborted);
  assert.equal(a.streams.length, 2);
  activity.update("target");
  assert.equal(activity.lastSeen("target"), undefined);
  assert.equal(a.streams[1]?.aborted, false);
  activity.update("other");
  assert.ok(a.streams[1]?.aborted);
});

test("continuous verified traffic cannot defeat backoff when only the browser route is down", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 20000 });
  const calls: string[] = [];
  const activity = new PeerActivity((id) => !!calls.push(id));
  const a = source(true);
  activity.update("a", a.member);
  activity.update("target", target);
  await a.send(1, 15000, true);
  assert.deepEqual(calls, []);
  await a.send(2, 0);
  t.mock.timers.tick(31000);
  await a.send(2, 0, true);
  assert.equal(activity.lastSeen("target")?.at, 20000);
  await a.send(3, 0);
  for (let i = 4; i < 25; i++) {
    t.mock.timers.tick(2000);
    await a.send(i, 0);
  }
  assert.equal(calls.length, 2);
  activity.update("target");
});

test("a rejected observer falls back without changing either session", async () => {
  const activity = new PeerActivity(() => false);
  const a = source(true),
    b = source(false);
  activity.update("a", {
    ...a.member,
    observer: {
      ...a.member.observer,
      events() {
        throw new Error("denied");
      },
    },
  });
  activity.update("b", b.member);
  activity.update("target", target);
  await flush();
  assert.equal(b.streams.length, 1);
  activity.update("target");
  assert.ok(b.streams[0]?.aborted);
});
