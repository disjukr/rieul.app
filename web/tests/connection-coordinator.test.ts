import assert from "node:assert/strict";
import test from "node:test";
import { ConnectionCoordinator } from "../src/state/connection-coordinator.ts";

const panes = [
  {
    activeTabId: "1",
    tabs: [
      { id: "1", machineId: "a" },
      { id: "3", machineId: "c" },
    ],
  },
  {
    activeTabId: "2",
    tabs: [
      { id: "2", machineId: "b" },
      { id: "4", machineId: "a" },
    ],
  },
];
test("resume staggers independent starts by hint, restart and all visible panes", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  t.mock.method(Math, "random", () => 0);
  const c = new ConnectionCoordinator();
  c.layout(panes, "1");
  c.restart("updating", true);
  const order: string[] = [];
  const ids = ["unused", "c", "a", "b", "updating", "hint"];
  const waits = ids.map(
    (id) => c.schedule(id, 10, () => order.push(id)).retryAt - Date.now(),
  );
  assert.deepEqual(waits, [90000, 30000, 15000, 15000, 15000, 90000]);
  for (const id of ids) c.expedite(id);
  c.expedite("hint", true);
  await Promise.resolve();
  assert.deepEqual(order, ["hint"]);
  for (let i = 0; i < 5; i++) t.mock.timers.tick(150);
  assert.deepEqual(order, ["hint", "updating", "a", "b", "c", "unused"]);
  assert.equal(c.expedite("a", true), false);
  t.mock.timers.tick(90001);
  assert.equal(c.restarting("updating"), false);
});
test("selecting a tab only advances a pending retry and disposal cancels queued launches", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const c = new ConnectionCoordinator();
  const order: string[] = [];
  c.layout(panes, "1");
  c.schedule("c", 5, () => order.push("c"));
  const b = c.schedule("b", 5, () => order.push("b"));
  c.layout([{ ...panes[0]!, activeTabId: "3" }], "3");
  c.expedite("b");
  b.cancel();
  await Promise.resolve();
  assert.deepEqual(order, ["c"]);
  t.mock.timers.tick(200000);
  await Promise.resolve();
  assert.deepEqual(order, ["c"]);
});
