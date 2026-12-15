import assert from "node:assert/strict";
import { test } from "node:test";
import { RpcError } from "../src/protocol/client.ts";
import { hostRegistry } from "../src/view/workbench/tool/files/content/file-viewer/impl/execute/registry-access.ts";

const key = {
  hive: "HKEY_CURRENT_USER",
  path: "Software\\Fixture",
  view: 32,
} as const;
const transport = {} as WebTransport;
const signal = new AbortController().signal;
const value = { type: 3, bytes: new Uint8Array([4, 0, 255]) };
const full = { write: true, mutate: true };
type Rpc = NonNullable<Parameters<typeof hostRegistry>[3]>;
const time = { timeHigh: 0x80000000, timeLow: 7 };
const rpc: Rpc = {
  async queryWindowsRegistryKey(_, { query }) {
    if (query.type === "info")
      return {
        type: "info",
        className: "",
        subkeyCount: 1,
        maxSubkeyNameLength: 1,
        maxSubkeyClassLength: 0,
        valueCount: 1,
        maxValueNameLength: 0,
        maxValueDataLength: 3,
        ...time,
      };
    if (query.index) return { type: "end" };
    if (query.type === "subkey")
      return { type: "subkey", name: "값", className: "", ...time };
    return { type: "value", name: "", value };
  },
  async readWindowsRegistryValue() {
    return value;
  },
  async writeWindowsRegistryValue() {
    return undefined;
  },
  async mutateWindowsRegistryKey(_, { mutation }) {
    return mutation.type === "createKey"
      ? { type: "created" }
      : { type: "deleted" };
  },
};

test("Execute preserves host hives, views, raw default values and FILETIME", async () => {
  const calls: unknown[] = [];
  const r = hostRegistry(transport, signal, full, {
    ...rpc,
    async readWindowsRegistryValue(_, target) {
      calls.push(target);
      return value;
    },
  });
  assert.equal(r.readValueChecksKey, true);
  const hives = [
    "HKEY_CLASSES_ROOT",
    "HKEY_CURRENT_USER",
    "HKEY_LOCAL_MACHINE",
    "HKEY_USERS",
    "HKEY_CURRENT_CONFIG",
  ] as const;
  for (const [i, hive] of hives.entries())
    for (const view of [32, 64] as const) {
      assert.deepEqual(
        await r.readValue({ ...key, hive, view }, "", signal),
        value,
      );
      assert.deepEqual(calls.pop(), {
        hive: i + 1,
        key: key.path,
        view,
        name: "",
      });
    }
  assert.equal(
    (await r.queryKeyInfo!(key, signal))?.lastWriteTime,
    0x8000000000000007n,
  );
  assert.deepEqual(await r.enumerateKey!(key, 0, signal), {
    name: "값",
    className: "",
    lastWriteTime: 0x8000000000000007n,
  });
  assert.deepEqual(await r.enumerateValue!(key, 0, signal), {
    name: "",
    ...value,
  });
  assert.equal(await r.enumerateValue!(key, 1, signal), undefined);
  assert.equal(await r.enumerateKey!(key, 1, signal), undefined);
});

test("Execute accepts contiguous registry pages and legacy one-entry replies", async () => {
  const r = hostRegistry(transport, signal, full, {
    ...rpc,
    async queryWindowsRegistryKey(_, req) {
      assert.equal(req.view, 32);
      assert.equal(req.hive, 2);
      assert.equal(req.key, key.path);
      assert.equal(req.count, 64);
      if (req.query.type === "info") throw Error("Unexpected info query");
      if (req.query.index === 3) return { type: "end" };
      assert.equal(req.query.index, 1);
      if (req.query.type === "value")
        return {
          type: "values",
          items: [
            { name: "한글😀", value },
            { name: "", value },
          ],
        };
      return {
        type: "subkeys",
        items: [
          { name: "한글", className: "one", ...time },
          { name: "two", className: "", timeLow: 7, timeHigh: 0 },
        ],
      };
    },
  });
  assert.deepEqual(await r.enumerateKeys!(key, 1, 64, signal), [
    { name: "한글", className: "one", lastWriteTime: 0x8000000000000007n },
    { name: "two", className: "", lastWriteTime: 7n },
  ]);
  assert.deepEqual(await r.enumerateValues!(key, 1, 64, signal), [
    { name: "한글😀", ...value },
    { name: "", ...value },
  ]);
  assert.deepEqual(await r.enumerateValues!(key, 3, 64, signal), []);
  const old = hostRegistry(transport, signal, full, rpc);
  assert.deepEqual(await old.enumerateValues!(key, 0, 64, signal), [
    { name: "", ...value },
  ]);
  assert.deepEqual(await old.enumerateKeys!(key, 0, 64, signal), [
    { name: "값", className: "", lastWriteTime: 0x8000000000000007n },
  ]);
  const malformed = hostRegistry(transport, signal, full, {
    ...rpc,
    async queryWindowsRegistryKey() {
      return {
        type: "values",
        items: [
          { name: "a", value },
          { name: "b", value },
        ],
      };
    },
  });
  await assert.rejects(
    async () => malformed.enumerateValues!(key, 0, 1, signal),
    /Unexpected/,
  );
  await assert.rejects(
    async () => malformed.enumerateKeys!(key, 0, 64, signal),
    /Unexpected/,
  );
});

test("Execute passes mutations to the matching capability and preserves deletion outcomes", async () => {
  const readonly = hostRegistry(
    transport,
    signal,
    { write: false, mutate: false },
    rpc,
  );
  assert.equal(readonly.createKey, undefined);
  assert.equal(readonly.writeValue, undefined);
  assert.equal(readonly.deleteKey, undefined);
  assert.equal(readonly.deleteValue, undefined);
  const r = hostRegistry(transport, signal, full, {
    ...rpc,
    async writeWindowsRegistryValue(_, req) {
      assert.deepEqual(req, {
        target: { hive: 2, view: 32, key: key.path, name: "" },
        value,
      });
      return undefined;
    },
    async mutateWindowsRegistryKey(_, req) {
      assert.equal(req.key, key.path);
      if (req.mutation.type === "deleteValue")
        assert.equal(req.mutation.name, "");
      return rpc.mutateWindowsRegistryKey(transport, req);
    },
  });
  assert.equal(await r.createKey!(key, signal), true);
  await r.writeValue!(key, "", value, signal);
  assert.equal(await r.deleteValue!(key, "", signal), true);
  assert.equal(await r.deleteKey!(key, signal), "deleted");
  const existing = hostRegistry(transport, signal, full, {
    ...rpc,
    async mutateWindowsRegistryKey(_, { mutation }) {
      return mutation.type === "createKey"
        ? { type: "opened" }
        : { type: "hasSubkeys" };
    },
  });
  assert.equal(await existing.createKey!(key, signal), false);
  assert.equal(await existing.deleteKey!(key, signal), "hasSubkeys");
});

test("Missing keys are distinct from denied, failed writes and cancellation", async () => {
  const missing = async (): Promise<never> => {
    throw new RpcError("missingKey", "missing");
  };
  const r = hostRegistry(transport, signal, full, {
    ...rpc,
    queryWindowsRegistryKey: missing,
    mutateWindowsRegistryKey: missing,
    writeWindowsRegistryValue: missing,
    async readWindowsRegistryValue() {
      throw new RpcError("accessDenied", "denied");
    },
  });
  assert.equal(await r.hasKey(key, signal), false);
  assert.equal(await r.deleteKey!(key, signal), "missing");
  assert.equal(await r.deleteValue!(key, "", signal), false);
  await assert.rejects(async () => r.createKey!(key, signal), /missing/);
  await assert.rejects(
    async () => r.writeValue!(key, "", value, signal),
    /missing/,
  );
  await assert.rejects(async () => r.readValue(key, "", signal), /denied/);
  await assert.rejects(async () => r.deleteKey!(key, AbortSignal.abort()), {
    name: "AbortError",
  });
});
