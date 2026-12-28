import type { DockBounds, DockState } from "iu";
import { fromDock, toDock, validBounds } from "./workbench-dock.ts";
import { bunja } from "bunja";
import { createMemo, createSignal } from "solid-js";
import { createLayout, layoutReducer, type LayoutState } from "./layout.ts";
import type { TerminalLaunchSpec } from "../protocol/generated/rpc.ts";
import type { RpcCategoryId } from "../protocol/rpc-support.ts";
import { copyExplorerNavigationState } from "./explorer.ts";
import { copyFileViewerState } from "./file-viewer.ts";
import {
  WorkbenchPaneIdScope,
  WorkbenchTabIdScope,
} from "./workbench-scopes.ts";

export { WorkbenchPaneIdScope, WorkbenchTabIdScope };

export type WorkbenchTool =
  | "apps"
  | "desktop"
  | "daemon"
  | "execute"
  | "files"
  | "processes"
  | "terminal"
  | "windows";
export type WorkbenchFilesView = "roots" | "home" | "trash";
export type WorkbenchProcessPage =
  | "detail"
  | "children"
  | "heldResources"
  | "heldSockets"
  | "modules";

export type DaemonManagementPage =
  | "windows"
  | "processes"
  | "updates"
  | "rpcSupport"
  | `rpcSupport:${RpcCategoryId}`;

export interface WorkbenchTab {
  readonly machineId: string;
  // Retain saved metadata for unavailable legacy tabs; never start a session.
  agentSessionId?: string;
  daemonClientDetailId?: string;
  daemonClientsPageOpen?: boolean;
  daemonManagementPage?: DaemonManagementPage;
  dirty?: boolean;
  desktopDisplayId?: string;
  executePath?: string;
  executeArgs?: string[];
  executeCwd?: string;
  executePackageFullName?: string;
  executePackageSearchPaths?: string[];
  filesView?: WorkbenchFilesView;
  readonly id: string;
  previousActiveTabId?: string;
  processDetailPid?: number;
  processOriginWindowId?: string;
  processPage?: WorkbenchProcessPage;
  title: string;
  tool: WorkbenchTool | "agent";
  terminalLaunch?: TerminalLaunchSpec;
  terminalLastKnownCwd?: string;
  terminalLastKnownTitle?: string;
  terminalSessionId?: string;
  windowDetailId?: string;
}

export interface WorkbenchTerminalTabConfig {
  cwd?: string;
  launch?: TerminalLaunchSpec;
  terminalSessionId?: string;
  terminalTitle?: string;
  title?: string;
}

export interface WorkbenchFilesTabConfig {
  filesView?: WorkbenchFilesView;
}

export interface WorkbenchProcessesTabConfig {
  processDetailPid?: number;
  processPage?: WorkbenchProcessPage;
  title?: string;
}

export interface WorkbenchWindowsTabConfig {
  title?: string;
  windowDetailId?: string;
}

export type NewTab =
  | { tool: "apps" | "daemon" }
  | { tool: "desktop"; displayId?: string }
  | ({ tool: "files" } & WorkbenchFilesTabConfig)
  | ({ tool: "terminal" } & WorkbenchTerminalTabConfig)
  | ({ tool: "processes" } & WorkbenchProcessesTabConfig)
  | ({ tool: "windows" } & WorkbenchWindowsTabConfig)
  | {
      tool: "execute";
      title: string;
      launch: {
        exe: string;
        args: readonly string[];
        cwd?: string;
        packageContext?: {
          packageFullName?: string;
          searchPaths: readonly string[];
        };
      };
    };

export interface WorkbenchTerminalSessionSnapshot {
  lastKnownCwd?: string;
  lastKnownTitle?: string;
  launch?: TerminalLaunchSpec;
}

export interface WorkbenchPane {
  bounds?: DockBounds;
  id: string;
  tabs: WorkbenchTab[];
  activeTabId: string;
}

interface WorkbenchState {
  layout: LayoutState;
  activePaneId?: string;
  panes: WorkbenchPane[];
}

export type TabDropPosition = "before" | "after" | "end";

export const workbenchStorageKey = "rieul.workbench.v2";

function emptyWorkbench(): WorkbenchState {
  const id = `pane-${crypto.randomUUID()}`;
  return {
    layout: createLayout((builder) => builder.leaf(id)),
    activePaneId: id,
    panes: [{ id, tabs: [], activeTabId: "" }],
  };
}

function readStoredState(): WorkbenchState {
  try {
    const stored = globalThis.localStorage?.getItem(workbenchStorageKey);
    if (stored) {
      const state: WorkbenchState = JSON.parse(stored);
      if (validWorkbench(state)) return state;
    }
  } catch {
    // Storage may be unavailable or contain an interrupted write.
  }
  return emptyWorkbench();
}

// Tab IDs are unique across the workspace. Never guess an owner for a
// restored tab, especially a terminal session or executable.
function validWorkbench(state: WorkbenchState): boolean {
  const { layout, panes } = state;
  if (
    !Array.isArray(panes) ||
    !panes.length ||
    !layout?.rootId ||
    !layout.nodes
  )
    return false;
  const ids = new Set<string>();
  const tabs = new Set<string>();
  for (const pane of panes) {
    if (
      typeof pane.id !== "string" ||
      !pane.id ||
      ids.has(pane.id) ||
      (pane.bounds !== undefined &&
        (!pane.bounds || !validBounds(pane.bounds))) ||
      !Array.isArray(pane.tabs)
    )
      return false;
    ids.add(pane.id);
    for (const tab of pane.tabs) {
      if (
        typeof tab.id !== "string" ||
        !tab.id ||
        tabs.has(tab.id) ||
        typeof tab.machineId !== "string" ||
        !tab.machineId
      )
        return false;
      tabs.add(tab.id);
    }
    if (
      pane.tabs.length &&
      !pane.tabs.some((tab) => tab.id === pane.activeTabId)
    )
      return false;
  }
  if (!state.activePaneId || !ids.has(state.activePaneId)) return false;
  const visited = new Set<string>();
  function visit(id: string): boolean {
    if (visited.has(id)) return false;
    visited.add(id);
    const node = layout.nodes[id];
    if (!node || node.id !== id) return false;
    if (node.type === "leaf") return ids.delete(node.paneId);
    return (
      node.type === "branch" &&
      (node.direction === "horizontal" || node.direction === "vertical") &&
      Array.isArray(node.children) &&
      node.children.length > 0 &&
      Array.isArray(node.ratios) &&
      node.ratios.every((ratio) => Number.isFinite(ratio) && ratio > 0) &&
      node.children.length === node.ratios.length &&
      node.children.every(visit)
    );
  }
  return (
    visit(layout.rootId) &&
    !ids.size &&
    visited.size === Object.keys(layout.nodes).length
  );
}

// Closing a pane may end sessions on multiple machines. A session ID is
// unique only within its machine, and duplicate views share the same session.
export function terminalSessionsToClose(
  panes: readonly WorkbenchPane[],
  closing: readonly WorkbenchTab[],
) {
  const closingIds = new Set(closing.map((tab) => tab.id));
  const sessions = new Map<
    string,
    { tabId: string; terminalSessionId: string }
  >();
  for (const tab of closing) {
    if (tab.tool !== "terminal" || !tab.terminalSessionId) continue;
    sessions.set(JSON.stringify([tab.machineId, tab.terminalSessionId]), {
      tabId: tab.id,
      terminalSessionId: tab.terminalSessionId,
    });
  }
  for (const pane of panes) {
    for (const tab of pane.tabs) {
      if (
        tab.tool === "terminal" &&
        tab.terminalSessionId &&
        !closingIds.has(tab.id)
      )
        sessions.delete(JSON.stringify([tab.machineId, tab.terminalSessionId]));
    }
  }
  return [...sessions.values()];
}

export const workbenchBunja = bunja(() => {
  const [state, setState] = createSignal<WorkbenchState>(readStoredState());
  const layout = createMemo(() => {
    const current = state();
    return pruneStaleLayoutLeaves(current.layout, current.panes);
  });
  const activePaneId = createMemo(() => activePaneFromState(state())?.id);
  const activeTab = createMemo(() =>
    activeTabFromPane(activePaneFromState(state())),
  );
  const panes = createMemo(() => state().panes);

  bunja.effect(() => {
    if (typeof globalThis.addEventListener !== "function") return;
    function onStorage(event: StorageEvent) {
      if (
        event.storageArea !== globalThis.localStorage ||
        event.key !== workbenchStorageKey
      )
        return;
      const restored = readStoredState();
      // A running page and all its workers belong to the original machine.
      // Another browser window may move or close it, never rebind its ID.
      setState((current) => {
        const owners = new Map(
          current.panes.flatMap((p) =>
            p.tabs.map((t) => [t.id, t.machineId] as const),
          ),
        );
        return restored.panes.some((pane) =>
          pane.tabs.some(
            (tab) => owners.has(tab.id) && owners.get(tab.id) !== tab.machineId,
          ),
        )
          ? current
          : restored;
      });
    }
    globalThis.addEventListener("storage", onStorage);
    return () => globalThis.removeEventListener("storage", onStorage);
  });

  function updateState(update: (current: WorkbenchState) => WorkbenchState) {
    // The native updater receives queued writes even before the UI commits.
    let changed = false;
    const next = setState((current) => {
      const result = update(current);
      changed = current !== result;
      return result;
    });
    if (changed)
      globalThis.localStorage?.setItem(
        workbenchStorageKey,
        JSON.stringify(next),
      );
  }

  const dock = createMemo(() => toDock(layout(), panes(), activePaneId()!));
  function applyDock(next: DockState) {
    updateState((current) => {
      const { layout, panes } = fromDock(next);
      const tabs = new Map(
        current.panes.flatMap((p) => p.tabs.map((t) => [t.id, t] as const)),
      );
      const incoming = panes.flatMap((p) => p.tabs);
      // Closing requires the owner's confirmation. Ignore stale changes from an earlier render.
      if (incoming.length !== tabs.size || incoming.some((id) => !tabs.has(id)))
        return current;
      return {
        layout,
        activePaneId: next.focused,
        panes: panes.map((p) => {
          const previous = current.panes.find((old) => old.id === p.id);
          return activatePaneTab(
            {
              id: p.id,
              bounds: "bounds" in p ? p.bounds : undefined,
              activeTabId: previous?.activeTabId ?? "",
              tabs: p.tabs.map((id) => tabs.get(id)!),
            },
            p.active ?? "",
          );
        }),
      };
    });
  }
  function setLayout(layout: LayoutState) {
    updateState((current) => ({
      ...current,
      layout: pruneStaleLayoutLeaves(layout, current.panes),
    }));
  }

  function openTab(machineId: string, request: NewTab, paneId?: string) {
    const tab = createTab(machineId, request);
    updateState((current) => {
      const target = paneId ?? activePaneFromState(current)?.id;
      return target ? openTabInPane(current, target, tab) : current;
    });
    return tab.id;
  }

  // Resolve both the machine and destination from the source tab at commit
  // time. A delayed launch must not follow focus or resurrect a closed tab.
  function openRelatedTab(sourceId: string, request: NewTab) {
    let result: string | undefined;
    updateState((current) => {
      const source = findTab(current.panes, sourceId);
      if (!source) return current;
      const machineId = source.tab.machineId;
      if (request.tool === "terminal" && request.terminalSessionId) {
        for (const pane of current.panes) {
          const existing = pane.tabs.find(
            (tab) =>
              tab.machineId === machineId &&
              tab.tool === "terminal" &&
              tab.terminalSessionId === request.terminalSessionId,
          );
          if (existing) {
            result = existing.id;
            return withActiveTab(current, pane.id, existing.id);
          }
        }
      }
      const tab = createTab(machineId, request);
      result = tab.id;
      return openTabInPane(current, source.pane.id, tab);
    });
    return result;
  }

  function updateTab(
    tabId: string,
    update: (tab: WorkbenchTab) => WorkbenchTab,
  ) {
    updateState((current) => {
      const found = findTab(current.panes, tabId);
      if (!found) return current;
      const next = update(found.tab);
      if (
        next === found.tab ||
        next.id !== found.tab.id ||
        next.machineId !== found.tab.machineId
      )
        return current;
      return {
        ...current,
        panes: current.panes.map((pane) =>
          pane === found.pane
            ? {
                ...pane,
                tabs: pane.tabs.map((tab) => (tab === found.tab ? next : tab)),
              }
            : pane,
        ),
      };
    });
  }

  function focusPane(paneId: string) {
    updateState((current) => {
      if (current.activePaneId === paneId) return current;
      if (!current.panes.some((pane) => pane.id === paneId)) return current;
      return { ...current, activePaneId: paneId };
    });
  }

  function splitPane(
    sourcePaneId: string,
    direction: "horizontal" | "vertical",
    sourceTabId?: string,
  ) {
    const paneId = `pane-${crypto.randomUUID()}`;
    let copied: { source: WorkbenchTab; target: WorkbenchTab } | undefined;
    updateState((current) => {
      const sourcePane = current.panes.find((p) => p.id === sourcePaneId);
      const source = sourceTabId
        ? sourcePane?.tabs.find((t) => t.id === sourceTabId)
        : activeTabFromPane(sourcePane);
      const node = Object.values(current.layout.nodes).find(
        (node) => node.type === "leaf" && node.paneId === sourcePaneId,
      );
      if (!node || !source) return current;
      const tab = cloneWorkbenchTab(source);
      copied = { source, target: tab };
      return {
        layout: layoutReducer(current.layout, {
          type: "SPLIT",
          nodeId: node.id,
          direction,
          paneId,
          position: "after",
        }),
        activePaneId: paneId,
        panes: [
          ...current.panes,
          { id: paneId, tabs: [tab], activeTabId: tab.id },
        ],
      };
    });
    if (copied) copyTabState(copied.source, copied.target);
    return paneId;
  }

  function removePane(paneId: string) {
    updateState((current) => {
      if (current.panes.length <= 1) return current;
      const panes = current.panes.filter((pane) => pane.id !== paneId);
      return {
        ...current,
        layout: pruneStaleLayoutLeaves(current.layout, panes),
        panes,
        activePaneId:
          current.activePaneId === paneId ? panes[0]?.id : current.activePaneId,
      };
    });
  }

  function removeMachineTabs(machineId: string) {
    updateState((current) =>
      withoutTabs(current, (tab) => tab.machineId === machineId),
    );
  }

  function duplicateTab(paneId: string, tabId: string): string | undefined {
    let copied: { source: WorkbenchTab; target: WorkbenchTab } | undefined;
    updateState((current) => {
      const sourcePane = current.panes.find((pane) => pane.id === paneId);
      const sourceTab = sourcePane?.tabs.find((tab) => tab.id === tabId);
      if (!sourcePane || !sourceTab) return current;
      const tab = cloneWorkbenchTab(sourceTab);
      copied = { source: sourceTab, target: tab };
      return {
        ...current,
        activePaneId: paneId,
        panes: current.panes.map((pane) =>
          pane.id === paneId
            ? activatePaneTab(
                { ...pane, tabs: insertTab(pane.tabs, tab, tabId, "after") },
                tab.id,
              )
            : pane,
        ),
      };
    });
    if (!copied) return undefined;
    copyTabState(copied.source, copied.target);
    return copied.target.id;
  }

  function selectTab(tabId: string) {
    updateState((current) => {
      const source = findTab(current.panes, tabId);
      return source ? withActiveTab(current, source.pane.id, tabId) : current;
    });
  }

  function closeTab(tabId: string) {
    updateState((current) => withoutTabs(current, (tab) => tab.id === tabId));
  }

  function moveTab(
    sourcePaneId: string,
    tabId: string,
    targetPaneId: string,
    targetTabId: string | undefined,
    position: TabDropPosition,
  ): boolean {
    let removeSourcePane = false;

    updateState((current) => {
      const sourcePane = current.panes.find((pane) => pane.id === sourcePaneId);
      const targetPane = current.panes.find((pane) => pane.id === targetPaneId);
      const movingTab = sourcePane?.tabs.find((tab) => tab.id === tabId);
      if (!sourcePane || !targetPane || !movingTab) return current;
      removeSourcePane =
        sourcePaneId !== targetPaneId && sourcePane.tabs.length <= 1;

      const panes = current.panes.flatMap((pane) => {
        if (sourcePaneId === targetPaneId && pane.id === sourcePaneId) {
          return [moveTabWithinPane(pane, tabId, targetTabId, position)];
        }

        if (pane.id === sourcePaneId) {
          const tabs = pane.tabs.filter((tab) => tab.id !== tabId);
          if (tabs.length === 0) return [];
          const closingTab = pane.tabs.find((tab) => tab.id === tabId);
          const activeTabId =
            pane.activeTabId === tabId
              ? fallbackActiveTabId(closingTab, tabs)
              : pane.activeTabId;
          return [normalizePaneTabHistory({ ...pane, tabs, activeTabId })];
        }

        if (pane.id === targetPaneId) {
          const tabs = insertTab(pane.tabs, movingTab, targetTabId, position);
          return [activatePaneTab({ ...pane, tabs }, movingTab.id)];
        }

        return [pane];
      });

      return {
        ...current,
        layout: pruneStaleLayoutLeaves(current.layout, panes),
        panes,
        activePaneId: targetPaneId,
      };
    });
    return removeSourcePane;
  }

  function moveTabToNewPane(
    sourcePaneId: string,
    tabId: string,
    targetPaneId: string,
    side: "left" | "right" | "top" | "bottom",
  ) {
    updateState((current) => {
      const source = findTab(current.panes, tabId);
      if (
        !source ||
        source.pane.id !== sourcePaneId ||
        (sourcePaneId === targetPaneId && source.pane.tabs.length === 1)
      )
        return current;
      const next = withoutTabs(current, (tab) => tab.id === tabId);
      const target = Object.values(next.layout.nodes).find(
        (node) => node.type === "leaf" && node.paneId === targetPaneId,
      );
      if (!target) return current;
      const paneId = `pane-${crypto.randomUUID()}`;
      return {
        activePaneId: paneId,
        panes: [
          ...next.panes,
          {
            id: paneId,
            tabs: [{ ...source.tab, previousActiveTabId: undefined }],
            activeTabId: tabId,
          },
        ],
        layout: layoutReducer(next.layout, {
          type: "SPLIT",
          nodeId: target.id,
          paneId,
          direction:
            side === "left" || side === "right" ? "horizontal" : "vertical",
          position: side === "left" || side === "top" ? "before" : "after",
        }),
      };
    });
  }

  const locations = createMemo(() => {
    const result = new Map<
      string,
      { pane: WorkbenchPane; tab: WorkbenchTab }
    >();
    for (const pane of panes())
      for (const tab of pane.tabs) result.set(tab.id, { pane, tab });
    return result;
  });

  return {
    layout,
    activeTab,
    activePaneId,
    panes,
    locations,
    dock,
    applyDock,
    setLayout,
    focusPane,
    openTab,
    openRelatedTab,
    updateTab,
    splitPane,
    removePane,
    removeMachineTabs,
    duplicateTab,
    selectTab,
    closeTab,
    moveTab,
    moveTabToNewPane,
  };
});

export const workbenchPaneBunja = bunja(() => {
  const paneId = requireScopeValue(
    bunja.use(WorkbenchPaneIdScope),
    "Workbench pane id",
  );
  const workbench = bunja.use(workbenchBunja);

  const pane = createMemo(() =>
    workbench.panes().find((pane) => pane.id === paneId),
  );
  const paneCount = createMemo(() => workbench.panes().length);
  const active = createMemo(() => workbench.activePaneId() === paneId);

  return {
    paneId,
    pane,
    paneCount,
    active,
    splitPane: (direction: "horizontal" | "vertical") =>
      workbench.splitPane(paneId, direction),
    removePane: () => workbench.removePane(paneId),
    focusPane: () => workbench.focusPane(paneId),
    closeTab: workbench.closeTab,
    duplicateTab: (id: string) => workbench.duplicateTab(paneId, id),
  };
});

// Pane membership is mutable, tab identity is not. Keeping this model alive
// during a move preserves in-flight callbacks and per-tab resources.
export const workbenchTabBunja = bunja(() => {
  const tabId = requireScopeValue(
    bunja.use(WorkbenchTabIdScope),
    "Workbench tab id",
  );
  const workbench = bunja.use(workbenchBunja);
  const location = () => workbench.locations().get(tabId);
  const tab = createMemo(() => location()?.tab);
  const active = createMemo(() => location()?.pane.activeTabId === tabId);
  const focused = createMemo(
    () => active() && workbench.activePaneId() === location()?.pane.id,
  );
  const dirty = createMemo(() => Boolean(tab()?.dirty));

  function update(fn: (tab: WorkbenchTab) => WorkbenchTab) {
    workbench.updateTab(tabId, fn);
  }
  function setTerminalSessionId(terminalSessionId: string | undefined) {
    update((tab) =>
      tab.tool === "terminal" && tab.terminalSessionId !== terminalSessionId
        ? { ...tab, terminalSessionId }
        : tab,
    );
  }
  function setTerminalSessionSnapshot(
    snapshot: WorkbenchTerminalSessionSnapshot,
  ) {
    update((tab) => {
      if (
        tab.tool !== "terminal" ||
        (terminalLaunchEquals(tab.terminalLaunch, snapshot.launch) &&
          tab.terminalLastKnownCwd === snapshot.lastKnownCwd &&
          tab.terminalLastKnownTitle === snapshot.lastKnownTitle)
      )
        return tab;
      return {
        ...tab,
        terminalLastKnownCwd: snapshot.lastKnownCwd,
        terminalLastKnownTitle: snapshot.lastKnownTitle,
        terminalLaunch: snapshot.launch,
      };
    });
  }
  function setDaemonClientDetailId(daemonClientDetailId: string | undefined) {
    update((tab) =>
      tab.tool === "daemon" ? { ...tab, daemonClientDetailId } : tab,
    );
  }
  function setDaemonClientsPageOpen(daemonClientsPageOpen: boolean) {
    update((tab) =>
      tab.tool === "daemon" ? { ...tab, daemonClientsPageOpen } : tab,
    );
  }
  function setDaemonManagementPage(
    ...[page, detail]:
      | [page: DaemonManagementPage | undefined]
      | [page: "processes", pid: number]
      | [page: "windows", windowId: string]
  ) {
    update((tab) =>
      tab.tool === "daemon"
        ? {
            ...tab,
            daemonManagementPage: page,
            daemonClientDetailId: undefined,
            daemonClientsPageOpen: false,
            processDetailPid: page === "processes" ? detail : undefined,
            processOriginWindowId:
              page === "processes" &&
              detail !== undefined &&
              tab.daemonManagementPage === "windows"
                ? tab.windowDetailId
                : undefined,
            processPage:
              page === "processes" && detail !== undefined
                ? "detail"
                : undefined,
            windowDetailId: page === "windows" ? detail : undefined,
          }
        : tab,
    );
  }
  function setProcessDetailPid(processDetailPid: number | undefined) {
    update((tab) =>
      tab.tool === "processes" || tab.daemonManagementPage === "processes"
        ? {
            ...tab,
            processDetailPid,
            processOriginWindowId: undefined,
            processPage: processDetailPid === undefined ? undefined : "detail",
          }
        : tab,
    );
  }
  function setProcessPage(processPage: WorkbenchProcessPage) {
    update((tab) =>
      (tab.tool === "processes" || tab.daemonManagementPage === "processes") &&
      tab.processDetailPid !== undefined
        ? { ...tab, processPage }
        : tab,
    );
  }
  function setWindowDetailId(windowDetailId: string | undefined) {
    update((tab) =>
      tab.tool === "windows" || tab.daemonManagementPage === "windows"
        ? { ...tab, windowDetailId }
        : tab,
    );
  }
  function setDesktopDisplayId(displayId: string | undefined) {
    update((tab) =>
      tab.tool === "desktop"
        ? {
            ...tab,
            desktopDisplayId: displayId,
            title: displayTitle(displayId),
          }
        : tab,
    );
  }
  function setDirty(dirty: boolean) {
    update((tab) =>
      Boolean(tab.dirty) === dirty
        ? tab
        : { ...tab, dirty: dirty || undefined },
    );
  }
  return {
    tabId,
    tab,
    active,
    focused,
    dirty,
    paneId: () => location()?.pane.id,
    selectTab: () => workbench.selectTab(tabId),
    openRelatedTab: (request: NewTab) =>
      workbench.openRelatedTab(tabId, request),
    setDaemonClientDetailId,
    setDaemonClientsPageOpen,
    setDaemonManagementPage,
    setProcessDetailPid,
    setProcessPage,
    setWindowDetailId,
    setDirty,
    setDesktopDisplayId,
    setTerminalSessionSnapshot,
    setTerminalSessionId,
  };
});

function findTab(panes: WorkbenchPane[], id: string) {
  for (const pane of panes) {
    const tab = pane.tabs.find((tab) => tab.id === id);
    if (tab) return { pane, tab };
  }
}

function withActiveTab(
  state: WorkbenchState,
  paneId: string,
  tabId: string,
): WorkbenchState {
  return {
    ...state,
    activePaneId: paneId,
    panes: state.panes.map((pane) =>
      pane.id === paneId ? activatePaneTab(pane, tabId) : pane,
    ),
  };
}

function withoutTabs(
  state: WorkbenchState,
  remove: (tab: WorkbenchTab) => boolean,
): WorkbenchState {
  let changed = false;
  const panes = state.panes.flatMap((pane) => {
    const tabs = pane.tabs.filter((tab) => !remove(tab));
    if (tabs.length === pane.tabs.length) return [pane];
    changed = true;
    if (!tabs.length) return [];
    const activeTabId = tabs.some((t) => t.id === pane.activeTabId)
      ? pane.activeTabId
      : fallbackActiveTabId(activeTabFromPane(pane), tabs);
    return [normalizePaneTabHistory({ ...pane, tabs, activeTabId })];
  });
  if (!changed) return state;
  if (!panes.length) {
    const id = activePaneFromState(state)!.id;
    panes.push({ id, tabs: [], activeTabId: "" });
  }
  return {
    layout: pruneStaleLayoutLeaves(state.layout, panes),
    activePaneId: panes.some((pane) => pane.id === state.activePaneId)
      ? state.activePaneId
      : panes[0].id,
    panes,
  };
}

function requireScopeValue(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is not provided.`);
  return value;
}

function moveTabWithinPane(
  pane: WorkbenchPane,
  tabId: string,
  targetTabId: string | undefined,
  position: TabDropPosition,
): WorkbenchPane {
  if (targetTabId === tabId) return pane;

  const movingTab = pane.tabs.find((tab) => tab.id === tabId);
  if (!movingTab) return pane;

  const remainingTabs = pane.tabs.filter((tab) => tab.id !== tabId);
  const tabs = insertTab(remainingTabs, movingTab, targetTabId, position);
  return activatePaneTab({ ...pane, tabs }, tabId);
}

function activatePaneTab(pane: WorkbenchPane, tabId: string): WorkbenchPane {
  if (!pane.tabs.some((tab) => tab.id === tabId)) {
    return normalizePaneTabHistory(pane);
  }
  if (pane.activeTabId === tabId) {
    return normalizePaneTabHistory(pane);
  }
  const previousActiveTabId = pane.tabs.some(
    (tab) => tab.id === pane.activeTabId,
  )
    ? pane.activeTabId
    : undefined;
  return normalizePaneTabHistory({
    ...pane,
    activeTabId: tabId,
    tabs: pane.tabs.map((tab) =>
      tab.id === tabId ? { ...tab, previousActiveTabId } : tab,
    ),
  });
}

function fallbackActiveTabId(
  closingTab: WorkbenchTab | undefined,
  tabs: WorkbenchTab[],
): string {
  const previousActiveTabId = closingTab?.previousActiveTabId;
  if (
    previousActiveTabId &&
    tabs.some((tab) => tab.id === previousActiveTabId)
  ) {
    return previousActiveTabId;
  }
  return tabs[0]?.id ?? "";
}

function normalizePaneTabHistory(pane: WorkbenchPane): WorkbenchPane {
  const tabIds = new Set(pane.tabs.map((tab) => tab.id));
  const activeTabId = tabIds.has(pane.activeTabId)
    ? pane.activeTabId
    : (pane.tabs[0]?.id ?? "");
  const tabs = pane.tabs.map((tab) => {
    if (
      tab.previousActiveTabId &&
      tab.previousActiveTabId !== tab.id &&
      tabIds.has(tab.previousActiveTabId)
    ) {
      return tab;
    }
    if (tab.previousActiveTabId === undefined) return tab;
    return { ...tab, previousActiveTabId: undefined };
  });
  return { ...pane, activeTabId, tabs };
}

function pruneStaleLayoutLeaves(
  layout: LayoutState,
  panes: WorkbenchPane[],
): LayoutState {
  if (panes.length === 0) return layout;

  const paneIds = new Set(panes.map((pane) => pane.id));
  let nextLayout = layout;
  let changed = false;

  while (true) {
    const staleNode = Object.values(nextLayout.nodes).find(
      (node) => node.type === "leaf" && !paneIds.has(node.paneId),
    );
    if (!staleNode) break;
    nextLayout = layoutReducer(nextLayout, {
      nodeId: staleNode.id,
      type: "REMOVE_PANE",
    });
    changed = true;
  }

  if (nextLayout.rootId === null) {
    return createLayout((builder) => builder.leaf(panes[0].id));
  }
  return changed ? nextLayout : layout;
}

function insertTab(
  tabs: WorkbenchTab[],
  tab: WorkbenchTab,
  targetTabId: string | undefined,
  position: TabDropPosition,
): WorkbenchTab[] {
  if (position === "end" || !targetTabId) return [...tabs, tab];

  const targetIndex = tabs.findIndex((item) => item.id === targetTabId);
  if (targetIndex < 0) return [...tabs, tab];

  const insertIndex = position === "before" ? targetIndex : targetIndex + 1;
  return [...tabs.slice(0, insertIndex), tab, ...tabs.slice(insertIndex)];
}

function displayTitle(id?: string) {
  return id === undefined ? "Screen" : `Display ${id}`;
}

function createTab(machineId: string, request: NewTab): WorkbenchTab {
  const base = { machineId, id: `${request.tool}-${crypto.randomUUID()}` };
  switch (request.tool) {
    case "files": {
      const filesView = request.filesView ?? "home";
      return {
        ...base,
        tool: "files",
        filesView,
        title: titleForFilesView(filesView),
      };
    }
    case "apps":
      return { ...base, tool: "apps", title: "Apps" };
    case "daemon":
      return { ...base, tool: "daemon", title: "Daemon" };
    case "desktop":
      return {
        ...base,
        tool: "desktop",
        desktopDisplayId: request.displayId,
        title: displayTitle(request.displayId),
      };
    case "processes":
      return {
        ...base,
        tool: "daemon",
        title: request.title ?? "Processes",
        daemonManagementPage: "processes",
        processDetailPid: request.processDetailPid,
        processPage:
          request.processDetailPid === undefined
            ? undefined
            : (request.processPage ?? "detail"),
      };
    case "windows":
      return {
        ...base,
        tool: "daemon",
        title: request.title ?? "Windows",
        daemonManagementPage: "windows",
        windowDetailId: request.windowDetailId,
      };
    case "terminal":
      return {
        ...base,
        tool: "terminal",
        title: request.title ?? "Terminal",
        terminalLastKnownCwd: request.cwd,
        terminalLastKnownTitle: request.terminalTitle ?? request.title,
        terminalLaunch: cloneTerminalLaunch(request.launch),
        terminalSessionId: request.terminalSessionId,
      };
    case "execute": {
      const { launch, title } = request;
      return {
        ...base,
        tool: "execute",
        title,
        executePath: launch.exe,
        executeArgs: [...launch.args],
        executeCwd: launch.cwd,
        executePackageFullName: launch.packageContext?.packageFullName,
        executePackageSearchPaths: launch.packageContext
          ? [...launch.packageContext.searchPaths]
          : undefined,
      };
    }
  }
}

function titleForFilesView(filesView: WorkbenchFilesView): string {
  switch (filesView) {
    case "roots":
      return "Root";
    case "home":
      return "Home";
    case "trash":
      return "Trash";
  }
}

function openTabInPane(
  state: WorkbenchState,
  paneId: string,
  tab: WorkbenchTab,
): WorkbenchState {
  if (!state.panes.some((pane) => pane.id === paneId)) return state;
  return {
    ...state,
    activePaneId: paneId,
    panes: state.panes.map((pane) =>
      pane.id === paneId
        ? activatePaneTab({ ...pane, tabs: [...pane.tabs, tab] }, tab.id)
        : pane,
    ),
  };
}

function activePaneFromState(state: WorkbenchState): WorkbenchPane | undefined {
  return (
    state.panes.find((pane) => pane.id === state.activePaneId) ?? state.panes[0]
  );
}

function activeTabFromPane(
  pane: WorkbenchPane | undefined,
): WorkbenchTab | undefined {
  if (!pane) return undefined;
  return pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane.tabs[0];
}

function cloneWorkbenchTab(tab: WorkbenchTab): WorkbenchTab {
  if (tab.tool === "terminal") {
    return createTab(tab.machineId, {
      tool: "terminal",
      cwd: tab.terminalLastKnownCwd,
      launch: tab.terminalLaunch,
      terminalTitle: tab.terminalLastKnownTitle,
      title: tab.title,
    });
  }
  return {
    ...tab,
    dirty: undefined,
    id: `${tab.tool}-${crypto.randomUUID()}`,
    previousActiveTabId: undefined,
  };
}

function copyTabState(sourceTab: WorkbenchTab, targetTab: WorkbenchTab) {
  if (sourceTab.tool === "files" && targetTab.tool === "files") {
    copyExplorerNavigationState(
      sourceTab.machineId,
      sourceTab.id,
      targetTab.id,
    );
    copyFileViewerState(sourceTab.machineId, sourceTab.id, targetTab.id);
  }
}

function cloneTerminalLaunch(
  launch: TerminalLaunchSpec | undefined,
): TerminalLaunchSpec | undefined {
  if (!launch) return undefined;
  return {
    command: launch.command,
    args: [...launch.args],
  };
}

function terminalLaunchEquals(
  left: TerminalLaunchSpec | undefined,
  right: TerminalLaunchSpec | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.command !== right.command) return false;
  if (left.args.length !== right.args.length) return false;
  return left.args.every((arg, index) => arg === right.args[index]);
}
