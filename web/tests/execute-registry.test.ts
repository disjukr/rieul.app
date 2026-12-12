import assert from "node:assert/strict";
import { test } from "node:test";
import { daemonRegistry } from "../src/view/workbench/tool/files/content/file-viewer/impl/execute/daemon-registry.ts";

const key = {
  hive: "HKEY_CURRENT_USER",
  path: "volatile ENVIRONMENT",
  view: 64,
} as const;
const transport = {} as WebTransport;
const signal = new AbortController().signal;

test("the guest profile is a lazy, viewer-local UTF-16LE value without user registry access", async () => {
  let requests = 0;
  const registry = daemonRegistry(transport, signal, async () => {
    requests++;
    return "d:/Users/테스트😀/";
  });
  assert.equal(
    await registry.hasKey({ ...key, path: "Software" }, signal),
    false,
  );
  assert.equal(await registry.readValue(key, "USERNAME", signal), undefined);
  assert.equal(requests, 0);
  assert.equal(await registry.hasKey(key, signal), true);
  const value = await registry.readValue(
    { ...key, view: 32 },
    "userProfile",
    signal,
  );
  assert.equal(value?.type, 1);
  assert.deepEqual(
    value?.bytes,
    new Uint8Array(Buffer.from("D:\\Users\\테스트😀\u0000", "utf16le")),
  );
  assert.equal(requests, 1);
});

test("missing or non-Windows home never becomes a guest path", async () => {
  for (const home of [
    undefined,
    async () => "",
    async () => "/home/guest",
    async () => "C:/Users/../guest",
    async () => {
      throw new Error("unavailable");
    },
  ]) {
    const registry = daemonRegistry(transport, signal, home, false);
    assert.equal(await registry.hasKey(key, signal), false);
    assert.equal(
      await registry.readValue(key, "USERPROFILE", signal),
      undefined,
    );
    assert.equal(
      await registry.hasKey(
        { ...key, hive: "HKEY_LOCAL_MACHINE", path: "Software" },
        signal,
      ),
      false,
    );
  }
});

test("closing the viewer cancels a pending profile lookup", async () => {
  const controller = new AbortController();
  const registry = daemonRegistry(transport, controller.signal, async () => {
    controller.abort();
    return "C:/Users/guest";
  });
  await assert.rejects(async () => registry.hasKey(key, signal), {
    name: "AbortError",
  });
});
