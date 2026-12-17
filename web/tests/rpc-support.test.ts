import { test } from "node:test";
import assert from "node:assert/strict";
import { procs, ProcId } from "../src/protocol/generated/rpc.ts";
import {
  rpcCategoryById,
  summarizeRpcSupport,
} from "../src/protocol/rpc-support.ts";

test("every current schema RPC belongs to exactly one stable category", () => {
  const result = summarizeRpcSupport([]);
  const ids = result.categories
    .flatMap((category) => category.entries.map((entry) => entry.id))
    .sort((a, b) => a - b);
  assert.deepEqual(
    ids,
    Object.values(procs)
      .map((proc) => proc.id)
      .sort((a, b) => a - b),
  );
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(
    result.categories.map((c) => [c.id, c.total]),
    [
      ["screen", 17],
      ["files", 15],
      ["windowsRegistry", 5],
      ["apps", 5],
      ["sockets", 3],
      ["terminal", 7],
      ["processes", 9],
      ["commands", 7],
      ["schedules", 5],
      ["agents", 19],
      ["updates", 3],
      ["daemon", 39],
    ],
  );
  assert.equal(rpcCategoryById[ProcId.GetDaemonEnvironment], "daemon");
  assert.equal(rpcCategoryById[ProcId.SubscribeTrashItems], "files");
  assert.equal(rpcCategoryById[ProcId.QueryWindowsFileInfo], "files");
  assert.equal(rpcCategoryById[ProcId.CreateWindowsDirectory], "files");
  assert.equal(rpcCategoryById[ProcId.MutateWindowsFile], "files");
  assert.equal(rpcCategoryById[ProcId.ListApps], "apps");
  assert.equal(rpcCategoryById[ProcId.ResolveAppLaunch], "apps");
  assert.equal(rpcCategoryById[ProcId.SocketProxy], "sockets");
  assert.equal(rpcCategoryById[ProcId.AssociateUdpSocket], "sockets");
  assert.equal(rpcCategoryById[ProcId.ResolveHost], "sockets");
  assert.equal(rpcCategoryById[ProcId.WriteDesktopInput], "screen");
  assert.equal(rpcCategoryById[ProcId.SelectExistingDesktop], "screen");
});
test("counts, percentages and complete details share deduplicated advertised support", () => {
  const result = summarizeRpcSupport([
    66,
    66,
    67,
    68,
    7,
    7,
    64,
    64,
    999,
    999,
    NaN,
    -1,
  ]);
  const screen = result.categories.find((c) => c.id === "screen")!;
  assert.equal(screen.supported, 3);
  assert.equal(screen.unsupported, 14);
  assert.equal(screen.percent, 18);
  assert.equal(screen.entries.length, 17);
  for (const category of result.categories) {
    assert.equal(
      category.supported,
      category.entries.filter((e) => e.supported).length,
    );
    assert.equal(
      category.unsupported,
      category.entries.filter((e) => !e.supported).length,
    );
    assert.equal(category.total, category.supported! + category.unsupported!);
  }
  assert.deepEqual(result.unknownIds, [64, 999]);
  assert.equal(
    summarizeRpcSupport(Object.values(procs).map((p) => p.id)).categories.every(
      (c) => c.percent === 100,
    ),
    true,
  );
});
test("unavailable information is unknown while an explicit empty list is zero", () => {
  for (const category of summarizeRpcSupport().categories) {
    assert.equal(category.percent, undefined);
    assert.equal(category.supported, undefined);
    assert.ok(category.entries.every((entry) => entry.supported === undefined));
  }
  assert.ok(summarizeRpcSupport([]).categories.every((c) => c.percent === 0));
});
