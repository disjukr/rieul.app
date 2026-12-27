import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createBunjaStore, createReadScopeFn } from "bunja";
import { createRoot, flush } from "solid-js";
import { MachineIdScope } from "../src/state/machine-scopes.ts";
import {
  terminalSessionsToClose,
  workbenchStorageKey as storageKey,
  workbenchBunja,
  workbenchPaneBunja,
  workbenchTabBunja,
  WorkbenchPaneIdScope,
  WorkbenchTabIdScope,
} from "../src/state/workbench.ts";
import { layoutBunja } from "../src/view/state.tsx";

const initialWorkbench = {
  layout: {
    rootId: "n1",
    nodes: { n1: { type: "leaf", id: "n1", paneId: "p1" } },
  },
  activePaneId: "p1",
  panes: [
    {
      id: "p1",
      activeTabId: "t1",
      tabs: [{ id: "t1", machineId: "A", title: "Files", tool: "files" }],
    },
  ],
};

function fixture(t: TestContext) {
  const values = new Map<string, string>([
    [storageKey, JSON.stringify(initialWorkbench)],
  ]);
  const writes: string[] = [];
  const storage: Storage = {
    get length() {
      return values.size;
    },
    getItem: (key) => values.get(key) ?? null,
    setItem(key, value) {
      writes.push(key);
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
  };
  const listeners = new Map<string, Set<EventListener>>();
  const bodyStyle = { cursor: "default", userSelect: "text" };
  const globals = {
    localStorage: storage,
    innerWidth: 1280,
    document: { body: { style: bodyStyle } },
    addEventListener(name: string, callback: EventListener) {
      const callbacks = listeners.get(name) ?? new Set<EventListener>();
      callbacks.add(callback);
      listeners.set(name, callbacks);
    },
    removeEventListener(name: string, callback: EventListener) {
      listeners.get(name)?.delete(callback);
    },
  };
  const previous = Object.entries(globals).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    return { name, descriptor };
  });
  const store = createBunjaStore({ wrapInstance: (init) => createRoot(init) });
  t.after(() => {
    store.dispose();
    flush();
    for (const { name, descriptor } of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  function read(machineId: string, paneId = "p1", tabId = "t1") {
    return createReadScopeFn(
      [
        [MachineIdScope, machineId],
        [WorkbenchPaneIdScope, paneId],
        [WorkbenchTabIdScope, tabId],
      ],
      () => {
        throw new Error("Unexpected scope");
      },
    );
  }
  function emitStorage(key: string, storageArea: Storage = storage) {
    const event = {
      key,
      storageArea,
      newValue: storageArea.getItem(key),
    } as StorageEvent;
    for (const callback of listeners.get("storage") ?? []) callback(event);
  }
  return {
    store,
    read,
    values,
    writes,
    storage,
    listeners,
    emitStorage,
    bodyStyle,
  };
}

test("Execute tabs keep ordered package roots when restored and omit them for legacy launches", (t) => {
  const f = fixture(t);
  const entry = f.store.get(workbenchBunja, f.read("A"));
  entry.mount();
  const searchPaths = [
    String.raw`C:\Program Files\WindowsApps\App.1`,
    String.raw`C:\Program Files\WindowsApps\Framework.2`,
  ];
  const exe = searchPaths[0] + "\\app.exe";
  entry.value.openTab("A", {
    tool: "execute",
    title: "Packaged",
    launch: {
      exe,
      args: [],
      packageContext: { packageFullName: "App.1", searchPaths },
    },
  });
  entry.value.openTab("B", {
    tool: "execute",
    title: "Legacy",
    launch: { exe, args: [] },
  });
  const restore = createBunjaStore({
    wrapInstance: (init) => createRoot(init),
  });
  try {
    const restored = restore.get(workbenchBunja, f.read("A"));
    restored.mount();
    const [packaged, legacy] = restored.value
      .panes()[0]
      .tabs.filter((tab) => tab.tool === "execute");
    assert.equal(packaged.machineId, "A");
    assert.equal(legacy.machineId, "B");
    assert.equal(packaged.executePackageFullName, "App.1");
    assert.equal(legacy.executePackageFullName, undefined);
    assert.deepEqual(packaged.executePackageSearchPaths, searchPaths);
    assert.equal(legacy.executePackageSearchPaths, undefined);
  } finally {
    restore.dispose();
  }
});

test("workbench commands compose queued writes and return results before the Solid UI commits", (t) => {
  const f = fixture(t);
  const entry = f.store.get(workbenchBunja, f.read("A"));
  entry.mount();
  const workbench = entry.value;
  const addedId = workbench.openTab("B", { tool: "daemon" });
  const duplicatedId = workbench.duplicateTab("p1", addedId);
  assert.ok(
    duplicatedId,
    "duplicate must find the tab queued by the preceding command",
  );
  const added = f.store.get(workbenchTabBunja, f.read("B", "p1", addedId));
  const duplicate = f.store.get(
    workbenchTabBunja,
    f.read("B", "p1", duplicatedId),
  );
  added.mount();
  duplicate.mount();
  duplicate.value.setDirty(true);
  added.value.setDaemonClientsPageOpen(true);
  added.value.setDaemonClientDetailId("client-fixture");

  assert.equal(
    workbench.panes()[0].tabs.length,
    1,
    "native accessors retain committed values until flush",
  );
  const persisted = JSON.parse(f.values.get(storageKey)!) as {
    panes: {
      tabs: {
        id: string;
        dirty?: boolean;
        daemonClientsPageOpen?: boolean;
        daemonClientDetailId?: string;
      }[];
    }[];
  };
  assert.equal(persisted.panes[0].tabs.length, 3);
  assert.equal(
    persisted.panes[0].tabs.find((tab) => tab.id === duplicatedId)?.dirty,
    true,
  );
  assert.equal(
    persisted.panes[0].tabs.find((tab) => tab.id === addedId)
      ?.daemonClientsPageOpen,
    true,
  );
  assert.equal(
    persisted.panes[0].tabs.find((tab) => tab.id === addedId)
      ?.daemonClientDetailId,
    "client-fixture",
  );

  const newPaneId = workbench.splitPane("p1", "horizontal");
  assert.equal(
    workbench.moveTab("p1", duplicatedId, newPaneId, undefined, "end"),
    false,
  );
  flush();
  assert.equal(workbench.panes().length, 2);
  assert.equal(duplicate.value.paneId(), newPaneId);
  assert.equal(duplicate.value.tab()?.machineId, "B");
  assert.ok(
    workbench
      .panes()
      .find((pane) => pane.id === newPaneId)
      ?.tabs.some((tab) => tab.id === duplicatedId),
  );
  assert.equal(
    Object.values(workbench.layout().nodes).filter(
      (node) => node.type === "leaf",
    ).length,
    2,
  );

  const pane = f.store.get(workbenchPaneBunja, f.read("A"));
  const tab = f.store.get(workbenchTabBunja, f.read("A"));
  pane.mount();
  tab.mount();
  assert.equal(pane.value.paneCount(), 2);
  assert.equal(tab.value.active(), false);
  tab.value.selectTab();
  tab.value.setDirty(true);
  flush();
  assert.equal(tab.value.active(), true);
  assert.equal(tab.value.focused(), true);
  assert.equal(tab.value.dirty(), true);
});

test("workbench shares storage observation across all machines and releases only the final owner", (t) => {
  const f = fixture(t);
  const a = f.store.get(workbenchBunja, f.read("A"));
  const secondA = f.store.get(workbenchBunja, f.read("A"));
  const b = f.store.get(workbenchBunja, f.read("B"));
  assert.equal(a.value, secondA.value);
  assert.equal(a.value, b.value);
  const stopA = a.mount(),
    stopSecondA = secondA.mount(),
    stopB = b.mount();
  assert.equal(f.listeners.get("storage")?.size, 1);
  const external = {
    ...initialWorkbench,
    panes: [
      {
        ...initialWorkbench.panes[0],
        tabs: [{ ...initialWorkbench.panes[0].tabs[0], title: "External A" }],
      },
    ],
  };
  f.values.set(storageKey, JSON.stringify(external));
  const before = f.writes.length;
  f.emitStorage(storageKey, { ...f.storage });
  flush();
  assert.equal(
    a.value.panes()[0].tabs[0].title,
    "Files",
    "another storage area must be ignored",
  );
  f.emitStorage(storageKey);
  flush();
  assert.equal(a.value.panes()[0].tabs[0].title, "External A");
  assert.equal(b.value.panes()[0].tabs[0].title, "External A");
  assert.equal(
    f.writes.length,
    before,
    "external storage changes must not echo writes",
  );
  stopA();
  assert.equal(f.listeners.get("storage")?.size, 1);
  stopSecondA();
  assert.equal(f.listeners.get("storage")?.size, 1);
  stopB();
  assert.equal(f.listeners.get("storage")?.size, 0);
  external.panes[0].tabs[0].title = "Changed while unmounted";
  f.values.set(storageKey, JSON.stringify(external));
  f.emitStorage(storageKey);
  const remounted = f.store.get(workbenchBunja, f.read("A"));
  assert.notEqual(remounted.value, a.value);
  const stopRemounted = remounted.mount();
  assert.equal(
    remounted.value.panes()[0].tabs[0].title,
    "Changed while unmounted",
  );
  stopRemounted();
  assert.equal(f.listeners.get("storage")?.size, 0);
});

test("panel signal commands persist queued values and release storage, resize and transition resources", (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const entry = f.store.get(layoutBunja, f.read("A"));
  const stop = entry.mount();
  const panel = entry.value;
  panel.setMachinePanelWidth((width) => width + 16);
  panel.setMachinePanelWidth((width) => width + 16);
  panel.toggleMachinePanel();
  panel.toggleMachinePanel();
  assert.equal(panel.machinePanelWidth(), 204);
  assert.equal(f.values.get("rieul.app-rail-width.v1"), "236");
  assert.equal(f.values.get("rieul.machine-panel-collapsed.v1"), "false");
  flush();
  assert.equal(panel.machinePanelWidth(), 236);
  assert.equal(panel.machinePanelCollapsed(), false);
  assert.equal(panel.machinePanelTransitioning(), true);
  panel.setMachinePanelWidth(250);
  panel.startMachinePanelResize({
    clientX: 10,
    preventDefault() {},
  } as PointerEvent);
  for (const callback of f.listeners.get("pointermove") ?? [])
    callback({ clientX: 20 } as PointerEvent);
  flush();
  assert.equal(
    panel.machinePanelWidth(),
    260,
    "resize starts at the queued width, not the previous rendered width",
  );
  f.values.set("rieul.machine-panel-collapsed.v1", "true");
  const before = f.writes.length;
  f.emitStorage("rieul.machine-panel-collapsed.v1");
  flush();
  assert.equal(panel.machinePanelCollapsed(), true);
  assert.equal(f.writes.length, before);
  stop();
  flush();
  for (const callbacks of f.listeners.values()) assert.equal(callbacks.size, 0);
  assert.deepEqual(f.bodyStyle, { cursor: "default", userSelect: "text" });
  assert.equal(panel.machinePanelTransitioning(), false);
  t.mock.timers.tick(1000);
  flush();
  assert.equal(panel.machinePanelTransitioning(), false);
  assert.equal(f.writes.length, before);
});

test("legacy agent tabs retain saved metadata without exposing agent commands", (t) => {
  const f = fixture(t);
  const legacy = {
    ...initialWorkbench,
    panes: [
      {
        id: "p1",
        activeTabId: "legacy",
        tabs: [
          {
            id: "legacy",
            machineId: "A",
            title: "Saved session",
            tool: "agent",
            agentSessionId: "keep-session",
          },
        ],
      },
    ],
  };
  const saved = JSON.stringify(legacy);
  f.values.set(storageKey, saved);
  const entry = f.store.get(workbenchBunja, f.read("A"));
  const release = entry.mount();
  assert.equal(entry.value.activeTab()?.tool, "agent");
  assert.equal(f.values.get(storageKey), saved);
  assert.equal(f.writes.length, 0);
  entry.value.openTab("A", { tool: "daemon" });
  flush();
  const persisted = JSON.parse(f.values.get(storageKey)!);
  assert.deepEqual(persisted.panes[0].tabs[0], legacy.panes[0].tabs[0]);
  assert.equal(entry.value.activeTab()?.tool, "daemon");
  entry.value.closeTab("legacy");
  flush();
  assert.equal(entry.value.panes()[0].tabs.length, 1);
  assert.equal(entry.value.panes()[0].tabs[0].tool, "daemon");
  release();
});

test("new Files tabs start at Home while explicit Root and Trash remain selectable", (t) => {
  const f = fixture(t);
  f.values.delete(storageKey);
  f.values.set("rieul.workbench.A.v1", JSON.stringify(initialWorkbench));
  const entry = f.store.get(workbenchBunja, f.read("new-machine"));
  entry.mount();
  const workbench = entry.value;
  assert.equal(workbench.panes()[0].tabs.length, 0);
  workbench.openTab("A", { tool: "files" });
  flush();
  assert.equal(workbench.panes()[0].tabs.at(-1)?.filesView, "home");
  workbench.openTab("A", { tool: "files", filesView: "roots" });
  workbench.openTab("A", { tool: "files", filesView: "trash" });
  flush();
  assert.deepEqual(
    workbench
      .panes()[0]
      .tabs.slice(-2)
      .map((tab) => tab.filesView),
    ["roots", "trash"],
  );
});

test("Screen launches on different hosts keep independent displays and catalog tabs", (t) => {
  const f = fixture(t);
  const entry = f.store.get(workbenchBunja, f.read("A"));
  entry.mount();
  const wb = entry.value;
  const first = wb.openTab("A", { tool: "desktop", displayId: "second" });
  const second = wb.openTab("B", { tool: "desktop", displayId: "second" });
  const split = wb.splitPane("p1", "vertical");
  const catalog = wb.openTab("A", { tool: "desktop" });
  flush();
  assert.notEqual(first, second);
  assert.equal(wb.locations().get(first)?.tab.machineId, "A");
  assert.equal(wb.locations().get(second)?.tab.machineId, "B");
  assert.equal(wb.locations().get(catalog)?.pane.id, split);
  const copy = wb.panes()[1].tabs[0];
  assert.equal(copy.machineId, "B");
  assert.equal(copy.desktopDisplayId, "second");
  const tab = f.store.get(workbenchTabBunja, f.read("B", split, copy.id));
  tab.mount();
  tab.value.setDesktopDisplayId(undefined);
  flush();
  assert.equal(tab.value.tab()?.title, "Screen");
  assert.equal(wb.locations().get(second)?.tab.desktopDisplayId, "second");
});

test("moving the same Screen tab retains monitor/catalog state across panes and reload", (t) => {
  const f = fixture(t);
  const entry = f.store.get(workbenchBunja, f.read("A"));
  entry.mount();
  const wb = entry.value;
  const secondPaneId = wb.splitPane("p1", "horizontal");
  flush();
  wb.focusPane("p1");
  wb.openTab("B", { tool: "desktop", displayId: "second" });
  flush();
  const screen = wb.panes()[0].tabs.find((tab) => tab.tool === "desktop")!;
  wb.moveTab("p1", screen.id, secondPaneId, undefined, "end");
  flush();
  const moved = wb
    .panes()
    .find((pane) => pane.id === secondPaneId)!
    .tabs.find((tab) => tab.id === screen.id)!;
  assert.equal(moved.desktopDisplayId, "second");
  assert.equal(moved.id, screen.id);
  assert.equal(moved.machineId, "B");
  assert.equal(
    wb.panes()[0].tabs.some((tab) => tab.id === screen.id),
    false,
  );
  const routed = f.store.get(
    workbenchTabBunja,
    f.read("A", secondPaneId, screen.id),
  );
  routed.mount();
  assert.equal(routed.value.tab()!.desktopDisplayId, "second");
  routed.value.setDesktopDisplayId(undefined);
  flush();
  wb.moveTab(secondPaneId, screen.id, "p1", undefined, "end");
  flush();
  const catalog = wb.panes()[0].tabs.find((tab) => tab.id === screen.id)!;
  assert.equal(catalog.desktopDisplayId, undefined);
  assert.equal(catalog.title, "Screen");
  const persisted = JSON.parse(f.values.get(storageKey)!);
  assert.equal(
    persisted.panes[0].tabs.find((tab: { id: string }) => tab.id === screen.id)
      .desktopDisplayId,
    undefined,
  );
  const stored = f.values.get(storageKey)!;
  f.values.set(storageKey, stored);
  f.emitStorage(storageKey);
  flush();
  assert.deepEqual(wb.panes(), persisted.panes);
});

test("related actions inherit the moved source, ignore focus and drop stale callbacks", (t) => {
  const f = fixture(t);
  const entry = f.store.get(workbenchBunja, f.read("A"));
  entry.mount();
  const wb = entry.value;
  const daemon = wb.openTab("B", { tool: "daemon" });
  const source = f.store.get(workbenchTabBunja, f.read("B", "p1", daemon));
  source.mount();
  const other = wb.splitPane("p1", "horizontal");
  wb.moveTab("p1", daemon, other, undefined, "end");
  wb.focusPane("p1");
  const child = source.value.openRelatedTab({
    tool: "processes",
    processDetailPid: 34,
  });
  flush();
  assert.ok(child);
  const location = wb.locations().get(child);
  assert.equal(location?.pane.id, other);
  assert.equal(location?.tab.machineId, "B");
  assert.equal(location?.tab.processDetailPid, 34);
  assert.equal(location?.tab.daemonManagementPage, "processes");
  wb.closeTab(daemon);
  const before = f.writes.length;
  assert.equal(source.value.openRelatedTab({ tool: "terminal" }), undefined);
  source.value.setDirty(true);
  flush();
  assert.equal(source.value.tab(), undefined);
  assert.equal(f.writes.length, before);
});

test("resume and close identify terminal sessions by both machine and session ID", (t) => {
  const f = fixture(t);
  const entry = f.store.get(workbenchBunja, f.read("A"));
  entry.mount();
  const wb = entry.value;
  const launch = { command: "/bin/bash", args: ["-l"] };
  const request = {
    tool: "terminal",
    terminalSessionId: "42",
    cwd: "/src",
    launch,
  } as const;
  const a = wb.openRelatedTab("t1", request)!;
  const daemon = wb.openTab("B", { tool: "daemon" });
  const other = wb.splitPane("p1", "horizontal");
  const b = wb.openRelatedTab(daemon, request)!;
  assert.notEqual(a, b);
  wb.moveTab("p1", b, other, undefined, "end");
  assert.equal(wb.openRelatedTab(daemon, request), b);
  flush();
  assert.equal(wb.activePaneId(), other);
  assert.equal(wb.activeTab()?.machineId, "B");
  const duplicate = wb.duplicateTab("p1", a)!;
  const a2 = wb.openTab("A", request);
  flush();
  const copied = wb.locations().get(duplicate)!.tab;
  assert.equal(copied.machineId, "A");
  assert.deepEqual(copied.terminalLaunch, launch);
  assert.equal(copied.terminalLastKnownCwd, "/src");
  assert.equal(copied.terminalSessionId, undefined);
  const closing = (...ids: string[]) =>
    terminalSessionsToClose(
      wb.panes(),
      ids.map((id) => wb.locations().get(id)!.tab),
    );
  assert.deepEqual(closing(a), []);
  assert.deepEqual(closing(a, b), [{ tabId: b, terminalSessionId: "42" }]);
  assert.equal(closing(a, a2).length, 1);
  assert.equal(closing(a, a2, b, duplicate).length, 2);
});

test("removing a machine prunes its panes atomically and preserves the remaining layout after reload", (t) => {
  const f = fixture(t);
  const entry = f.store.get(workbenchBunja, f.read("A"));
  entry.mount();
  const wb = entry.value;
  const b = wb.openTab("B", { tool: "daemon" });
  const split = wb.splitPane("p1", "horizontal");
  const terminal = wb.openTab("C", { tool: "terminal" });
  wb.moveTabToNewPane(split, terminal, "p1", "bottom");
  wb.removeMachineTabs("B");
  flush();
  assert.equal(wb.locations().has(b), false);
  assert.equal(wb.panes().length, 2);
  assert.equal(wb.activeTab()?.id, terminal);
  assert.equal(wb.locations().get("t1")?.tab.machineId, "A");
  const saved = JSON.parse(f.values.get(storageKey)!);
  f.emitStorage(storageKey);
  flush();
  assert.deepEqual(wb.layout(), saved.layout);
  assert.deepEqual(wb.panes(), saved.panes);
  wb.removeMachineTabs("C");
  wb.removeMachineTabs("A");
  flush();
  assert.equal(wb.panes().length, 1);
  assert.equal(wb.activeTab(), undefined);
  assert.equal(Object.keys(wb.layout().nodes).length, 1);
});

test("restore never guesses the owner of an unscoped tab, ambiguous ID or cyclic layout", (t) => {
  const f = fixture(t);
  const entry = f.store.get(workbenchBunja, f.read("A"));
  entry.mount();
  for (const edit of ["missing-machine", "duplicate-id", "cycle"]) {
    const invalid = JSON.parse(JSON.stringify(initialWorkbench));
    const [tab] = invalid.panes[0].tabs;
    if (edit === "missing-machine") delete tab.machineId;
    if (edit === "duplicate-id")
      invalid.panes[0].tabs.push({ ...tab, machineId: "B" });
    if (edit === "cycle")
      invalid.layout.nodes.n1 = {
        id: "n1",
        type: "branch",
        children: ["n1"],
        ratios: [1],
      };
    f.values.set(storageKey, JSON.stringify(invalid));
    f.emitStorage(storageKey);
    flush();
    assert.equal(entry.value.panes()[0].tabs.length, 0);
  }
});

test("a live tab cannot change machine during a storage event or late write", (t) => {
  const f = fixture(t);
  const entry = f.store.get(workbenchBunja, f.read("A"));
  entry.mount();
  const external = structuredClone(initialWorkbench);
  external.panes[0].tabs[0].machineId = "B";
  f.values.set(storageKey, JSON.stringify(external));
  f.emitStorage(storageKey);
  flush();
  assert.equal(entry.value.activeTab()?.machineId, "A");
  entry.value.updateTab("t1", (tab) => ({ ...tab, machineId: "B" }));
  flush();
  assert.equal(entry.value.activeTab()?.machineId, "A");
  assert.equal(f.writes.length, 0);
});

test("v2 multi-way splits retain weights and page ownership through DockLayout", (t) => {
  const f = fixture(t);
  const panes = ["p1", "p2", "p3"].map((id, index) => ({
    id,
    activeTabId: "t" + index,
    tabs: [
      {
        id: "t" + index,
        machineId: "m" + index,
        title: "Terminal",
        tool: "terminal",
        terminalSessionId: "session" + index,
      },
    ],
  }));
  f.values.set(
    storageKey,
    JSON.stringify({
      panes,
      activePaneId: "p2",
      layout: {
        rootId: "split",
        nodes: {
          split: {
            type: "branch",
            id: "split",
            direction: "horizontal",
            children: panes.map((p) => p.id),
            ratios: [0.2, 0.3, 0.5],
          },
          ...Object.fromEntries(
            panes.map((p) => [p.id, { type: "leaf", id: p.id, paneId: p.id }]),
          ),
        },
      },
    }),
  );
  const entry = f.store.get(workbenchBunja, f.read("m1"));
  entry.mount();
  const wb = entry.value;
  const dock = wb.dock();
  assert.ok("first" in dock.root && "first" in dock.root.second);
  assert.equal(dock.root.ratio, 20);
  assert.equal(dock.root.second.ratio, 37.5);
  assert.equal(dock.focused, "p2");
  wb.applyDock(dock);
  flush();
  assert.deepEqual(wb.dock(), dock);
  assert.equal(wb.activeTab()?.terminalSessionId, "session1");
  const late = wb.dock();
  wb.closeTab("t1");
  flush();
  wb.applyDock(late);
  flush();
  assert.equal(wb.locations().has("t1"), false);
  assert.equal(wb.locations().get("t2")?.tab.machineId, "m2");
});
