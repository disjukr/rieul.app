import assert from "node:assert/strict";
import { test } from "node:test";
import { fileSnapshots } from "../src/view/workbench/tool/files/content/file-viewer/impl/execute/file-snapshots.ts";

const dll = "C:\\Program Files\\Example\\module.dll";
const connection = {} as WebTransport;
const size = 1 << 20;
const miss = async () => undefined;
const original = new Blob([new Uint8Array(size).fill(42)]);
const changed = new Blob([new Uint8Array(size).fill(37)]);

function fixture(capacity?: number) {
  const controller = new AbortController();
  let probes = 0,
    downloads = 0,
    denied = false;
  let info: { size: number; readRevision?: string } | undefined = {
    size,
    readRevision: "first",
  };
  const cache = fileSnapshots(
    controller.signal,
    async () => {
      ++probes;
      if (denied) throw Error("denied");
      return info;
    },
    capacity,
  );
  const read = (path = dll, transport = connection) =>
    cache.read(transport, path, async () => {
      ++downloads;
      return info?.readRevision === "first" ? original : changed;
    });
  const observe = (path = dll) => cache.observe(connection, path, info);
  return {
    cache,
    controller,
    observe,
    read,
    setInfo(next: typeof info) {
      info = next;
    },
    deny() {
      denied = true;
    },
    counts: () => [probes, downloads],
  };
}

test("whole DLL and range reads check access and version and return transferable copies", async () => {
  const f = fixture();
  f.observe();
  assert.equal(await f.read(), original);
  assert.equal(await f.read(dll.toLowerCase()), original);
  const chunk = await f.cache.range(connection, dll, 32, 16, miss);
  assert.ok(chunk);
  assert.deepEqual(new Uint8Array(chunk), new Uint8Array(16).fill(42));
  structuredClone(chunk, { transfer: [chunk] });
  assert.equal(chunk.byteLength, 0);
  const next = await f.cache.range(connection, dll, size - 2, 10, miss);
  assert.ok(next);
  assert.deepEqual([...new Uint8Array(next)], [42, 42]);
  assert.deepEqual(f.counts(), [4, 1]);
  f.deny();
  await assert.rejects(f.read(), /denied/);
  await assert.rejects(f.cache.range(connection, dll, 0, 1, miss), /denied/);
});

test("a changed, missing or legacy revision never serves old bytes", async () => {
  for (const info of [
    { size, readRevision: "other" },
    { size: size - 2, readRevision: "first" },
    { size },
    undefined,
  ]) {
    const f = fixture();
    f.observe();
    await f.read();
    f.setInfo(info);
    assert.equal(await f.cache.range(connection, dll, 0, 10, miss), undefined);
    await f.read();
    assert.deepEqual(f.counts(), [2, 2]);
  }
  const legacy = fixture();
  legacy.setInfo({ size });
  legacy.observe();
  await legacy.read();
  await legacy.read();
  assert.deepEqual(legacy.counts(), [0, 2]);
});

test("a write, a connection change or eviction releases a DLL snapshot", async () => {
  const f = fixture(size);
  f.observe();
  await f.read();
  f.cache.forget(dll.toLowerCase());
  assert.equal(await f.cache.range(connection, dll, 0, 1, miss), undefined);
  f.observe();
  await f.read();
  await f.read(dll, {} as WebTransport);
  assert.equal(await f.cache.range(connection, dll, 0, 1, miss), undefined);
  f.observe();
  await f.read();
  const other = dll + "2.dll";
  f.observe(other);
  await f.read(other);
  assert.equal(await f.cache.range(connection, dll, 0, 1, miss), undefined);
  assert.equal(
    (await f.cache.range(connection, other, 0, 1, miss))?.byteLength,
    1,
  );
  f.controller.abort();
  assert.equal(await f.cache.range(connection, other, 0, 1, miss), undefined);
});

test("a download cannot repopulate the cache after cancellation or a mid-read change", async () => {
  const f = fixture();
  f.observe();
  await f.cache.read(connection, dll, async () => {
    f.setInfo({ size, readRevision: "after" });
    return original;
  });
  assert.equal(await f.cache.range(connection, dll, 0, 1, miss), undefined);
  f.observe();
  const pending = f.read();
  f.controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("sequential range reads can supply a later whole file even after transfers", async () => {
  const f = fixture();
  f.setInfo({ size: 2 * size + 1, readRevision: "first" });
  f.observe();
  for (const [offset, length, value] of [
    [0, size, 1],
    [size, size, 2],
    [size * 2, 1, 3],
  ] as const) {
    const bytes = await f.cache.range(
      connection,
      dll,
      offset,
      length,
      async () => new Uint8Array(length).fill(value).buffer,
    );
    assert.ok(bytes);
    structuredClone(bytes, { transfer: [bytes] });
  }
  const file = await f.read();
  assert.equal(file.size, 2 * size + 1);
  const edge = await f.cache.range(connection, dll, size - 1, 2, miss);
  assert.ok(edge);
  assert.deepEqual([...new Uint8Array(edge)], [1, 2]);
  assert.equal((await file.slice(-1).arrayBuffer()).byteLength, 1);
  assert.equal(new Uint8Array(await file.slice(-1).arrayBuffer())[0], 3);
  assert.deepEqual(f.counts(), [3, 0]);
});

test("a gap, a changed revision or a write during a range cannot fill a snapshot", async () => {
  for (const reason of ["gap", "revision", "write"]) {
    const f = fixture();
    f.setInfo({ size: size * 2, readRevision: "first" });
    f.observe();
    await f.cache.range(connection, dll, 0, size, () => original.arrayBuffer());
    assert.equal(await f.cache.range(connection, dll, 0, 1, miss), undefined);
    if (reason === "revision")
      f.setInfo({ size: size * 2, readRevision: "next" });
    const offset = reason === "gap" ? size + 1 : size;
    await f.cache.range(
      connection,
      dll,
      offset,
      2 * size - offset,
      async () => {
        if (reason === "write") f.cache.forget(dll.toLowerCase());
        return changed.slice(0, 2 * size - offset).arrayBuffer();
      },
    );
    assert.equal(await f.cache.range(connection, dll, 0, 1, miss), undefined);
    await f.read();
    assert.equal(f.counts()[1], 1);
  }
  const f = fixture();
  f.observe();
  const pending = f.cache.range(connection, dll, 0, size, () =>
    original.arrayBuffer(),
  );
  f.controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});
