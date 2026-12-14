import { bunja } from "bunja";
import { createMemo, createSignal } from "solid-js";
import { createLayout, layoutReducer, type LayoutState } from "./layout.ts";
import type { TerminalLaunchSpec } from "../protocol/generated/rpc.ts";
import type { RpcCategoryId } from "../protocol/rpc-support.ts";
import { copyExplorerNavigationState } from "./explorer.ts";
import { copyFileViewerState } from "./file-viewer.ts";
import { MachineIdScope } from "./machine-scopes.ts";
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
  | "rpcSupport"
  | `rpcSupport:${RpcCategoryId}`;

export interface WorkbenchTab {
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
  id: string;
  previousActiveTabId?: string;
  processDetailPid?: number;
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

export interface WorkbenchTerminalSessionSnapshot {
  lastKnownCwd?: string;
  lastKnownTitle?: string;
  launch?: TerminalLaunchSpec;
}

export interface WorkbenchPane {
  id: string;
  tabs: WorkbenchTab[];
  activeTabId: string;
}

export interface MoveTabToNewPaneResult {
  newPaneId: string;
  sourcePaneRemoved: boolean;
}

interface WorkbenchState {
  layout: LayoutState;
  activePaneId?: string;
  panes: WorkbenchPane[];
}

export type TabDropPosition = "before" | "after" | "end";

export const workbenchBunja = bunja(() => {
  const machineId = bunja.use(MachineIdScope);
  const initialPaneId = `pane-${crypto.randomUUID()}`;
  const initialTab = createFilesTab();
  const initialLayout = createLayout((builder) => builder.leaf(initialPaneId));
  const initialState: WorkbenchState = {
    layout: initialLayout,
    activePaneId: initialPaneId,
    panes: [
      {
        id: initialPaneId,
        tabs: [initialTab],
        activeTabId: initialTab.id,
      },
    ],
  };
  const storageKey = workbenchStorageKey(machineId);
  function readStoredState(): WorkbenchState {
    try {
      const stored = globalThis.localStorage?.getItem(storageKey);
      return stored === null || stored === undefined
        ? initialState
        : JSON.parse(stored);
    } catch {
      return initialState;
    }
  }
  const [state, setState] = createSignal<WorkbenchState>(readStoredState());
  const layout = createMemo(() => {
    const current = state();
    return pruneStaleLayoutLeaves(current.layout, current.panes);
  });
  const activePaneId = createMemo(() => activePaneFromState(state())?.id);
  const activeTool = createMemo(() => {
    const tool = activeTabFromPane(activePaneFromState(state()))?.tool;
    return tool === "agent" ? undefined : tool;
  });
  const panes = createMemo(() => state().panes);

  bunja.effect(() => {
    if (typeof globalThis.addEventListener !== "function") return;
    function onStorage(event: StorageEvent) {
      if (
        event.storageArea !== globalThis.localStorage ||
        event.key !== storageKey
      )
        return;
      setState(readStoredState());
    }
    globalThis.addEventListener("storage", onStorage);
    return () => globalThis.removeEventListener("storage", onStorage);
  });

  function updateState(update: (current: WorkbenchState) => WorkbenchState) {
    // The native updater receives queued writes even before the UI commits.
    const next = setState(update);
    globalThis.localStorage?.setItem(storageKey, JSON.stringify(next));
  }

  function setLayout(layout: LayoutState) {
    updateState((current) => ({
      ...current,
      layout: pruneStaleLayoutLeaves(layout, current.panes),
    }));
  }

  function selectTool(tool: WorkbenchTool) {
    updateState((current) => openToolTabInActivePane(current, tool));
  }

  function openNewToolTab(tool: WorkbenchTool) {
    const tab = createWorkbenchTab(tool);
    updateState((current) => openTabInActivePane(current, tab));
  }

  function openDesktopDisplay(
    displayId: string,
    options: { newTab?: boolean } = {},
  ) {
    const tab = {
      ...createWorkbenchTab("desktop"),
      desktopDisplayId: displayId,
      title: `Display ${displayId}`,
    };
    updateState((current) => {
      const pane = activePaneFromState(current);
      if (!pane) return current;
      const existing =
        !options.newTab &&
        pane.tabs.find(
          (tab) => tab.tool === "desktop" && tab.desktopDisplayId === displayId,
        );
      if (existing)
        return {
          ...current,
          panes: current.panes.map((item) =>
            item.id === pane.id ? activatePaneTab(item, existing.id) : item,
          ),
        };
      return openTabInPane(current, pane.id, tab);
    });
  }

  function setDesktopDisplayId(
    paneId: string,
    tabId: string,
    displayId: string | undefined,
  ) {
    updatePanes((panes) =>
      panes.map((pane) =>
        pane.id !== paneId
          ? pane
          : {
              ...pane,
              tabs: pane.tabs.map((tab) =>
                tab.id !== tabId || tab.tool !== "desktop"
                  ? tab
                  : {
                      ...tab,
                      desktopDisplayId: displayId,
                      title:
                        displayId === undefined
                          ? "Screen"
                          : `Display ${displayId}`,
                    },
              ),
            },
      ),
    );
  }

  function focusPane(paneId: string) {
    updateState((current) => {
      if (current.activePaneId === paneId) return current;
      if (!current.panes.some((pane) => pane.id === paneId)) return current;
      return { ...current, activePaneId: paneId };
    });
  }

  function addPane(sourcePaneId?: string): string {
    const paneId = `pane-${crypto.randomUUID()}`;
    let copied: { source: WorkbenchTab; target: WorkbenchTab } | undefined;
    updateState((current) => {
      const sourcePane = current.panes.find((pane) => pane.id === sourcePaneId);
      const sourceTab =
        sourcePane?.tabs.find((tab) => tab.id === sourcePane.activeTabId) ??
        sourcePane?.tabs[0];
      const tab =
        sourceTab === undefined
          ? createFilesTab()
          : cloneWorkbenchTab(sourceTab);
      if (sourceTab) copied = { source: sourceTab, target: tab };
      return {
        ...current,
        activePaneId: paneId,
        panes: [
          ...current.panes,
          { id: paneId, tabs: [tab], activeTabId: tab.id },
        ],
      };
    });
    if (copied) copyTabState(machineId, copied.source, copied.target);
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

  function updatePanes(update: (panes: WorkbenchPane[]) => WorkbenchPane[]) {
    updateState((current) => {
      const panes = update(current.panes);
      return {
        ...current,
        layout: pruneStaleLayoutLeaves(current.layout, panes),
        panes,
      };
    });
  }

  function addFilesTab(
    paneId: string,
    config: WorkbenchFilesTabConfig = {},
  ): string {
    const tab = createFilesTab(config);
    updateState((current) => openTabInPane(current, paneId, tab));
    return tab.id;
  }

  function addDaemonTab(paneId: string): string {
    return addToolTab(paneId, "daemon");
  }

  function addProcessesTab(
    paneId: string,
    config: WorkbenchProcessesTabConfig = {},
  ): string {
    const tab = createProcessesTab(config);
    updateState((current) => openTabInPane(current, paneId, tab));
    return tab.id;
  }

  function addWindowsTab(
    paneId: string,
    config: WorkbenchWindowsTabConfig = {},
  ): string {
    const tab = createWindowsTab(config);
    updateState((current) => openTabInPane(current, paneId, tab));
    return tab.id;
  }

  function addTerminalTab(
    paneId: string,
    config: WorkbenchTerminalTabConfig = {},
  ) {
    const tab = createTerminalTab(config);
    updateState((current) => openTabInPane(current, paneId, tab));
  }

  function openTerminalTab(config: WorkbenchTerminalTabConfig = {}) {
    const tab = createTerminalTab(config);
    updateState((current) => openTabInActivePane(current, tab));
  }

  function addExecuteTab(
    paneId: string,
    title: string,
    launch: {
      exe: string;
      args: string[];
      cwd?: string;
      packageContext?: {
        packageFullName?: string;
        searchPaths: readonly string[];
      };
    },
  ) {
    const tab = {
      ...createWorkbenchTab("execute"),
      title,
      executePath: launch.exe,
      executeArgs: [...launch.args],
      executeCwd: launch.cwd,
      executePackageFullName: launch.packageContext?.packageFullName,
      executePackageSearchPaths: launch.packageContext
        ? [...launch.packageContext.searchPaths]
        : undefined,
    };
    updateState((current) => openTabInPane(current, paneId, tab));
  }

  function openFilesTab(config: WorkbenchFilesTabConfig = {}) {
    const tab = createFilesTab(config);
    updateState((current) => openTabInActivePane(current, tab));
  }

  function openDaemonTab() {
    updateState((current) => openToolTabInActivePane(current, "daemon"));
  }

  function openProcessesTab(config: WorkbenchProcessesTabConfig = {}) {
    const tab = createProcessesTab(config);
    updateState((current) => openTabInActivePane(current, tab));
  }

  function openWindowsTab(config: WorkbenchWindowsTabConfig = {}) {
    const tab = createWindowsTab(config);
    updateState((current) => openTabInActivePane(current, tab));
  }

  function setTerminalSessionId(
    paneId: string,
    tabId: string,
    terminalSessionId: string | undefined,
  ) {
    updateState((current) => ({
      ...current,
      panes: current.panes.map((pane) =>
        pane.id === paneId
          ? {
              ...pane,
              tabs: pane.tabs.map((tab) =>
                tab.id === tabId && tab.tool === "terminal"
                  ? { ...tab, terminalSessionId }
                  : tab,
              ),
            }
          : pane,
      ),
    }));
  }

  function setTerminalSessionSnapshot(
    paneId: string,
    tabId: string,
    snapshot: WorkbenchTerminalSessionSnapshot,
  ) {
    updateState((current) => {
      let changed = false;
      const panes = current.panes.map((pane) => {
        if (pane.id !== paneId) return pane;
        let paneChanged = false;
        const tabs = pane.tabs.map((tab) => {
          if (tab.id !== tabId || tab.tool !== "terminal") return tab;
          if (
            terminalLaunchEquals(tab.terminalLaunch, snapshot.launch) &&
            tab.terminalLastKnownCwd === snapshot.lastKnownCwd &&
            tab.terminalLastKnownTitle === snapshot.lastKnownTitle
          ) {
            return tab;
          }
          changed = true;
          paneChanged = true;
          return {
            ...tab,
            terminalLastKnownCwd: snapshot.lastKnownCwd,
            terminalLastKnownTitle: snapshot.lastKnownTitle,
            terminalLaunch: snapshot.launch,
          };
        });
        return paneChanged ? { ...pane, tabs } : pane;
      });
      return changed ? { ...current, panes } : current;
    });
  }

  function setTabDirty(paneId: string, tabId: string, dirty: boolean) {
    updateState((current) => {
      let changed = false;
      const panes = current.panes.map((pane) => {
        if (pane.id !== paneId) return pane;
        let paneChanged = false;
        const tabs = pane.tabs.map((tab) => {
          if (tab.id !== tabId) return tab;
          if (Boolean(tab.dirty) === dirty) return tab;
          changed = true;
          paneChanged = true;
          return { ...tab, dirty: dirty ? true : undefined };
        });
        return paneChanged ? { ...pane, tabs } : pane;
      });
      return changed ? { ...current, panes } : current;
    });
  }

  function setDaemonClientDetailId(
    paneId: string,
    tabId: string,
    daemonClientDetailId: string | undefined,
  ) {
    updateState((current) => ({
      ...current,
      panes: current.panes.map((pane) =>
        pane.id === paneId
          ? {
              ...pane,
              tabs: pane.tabs.map((tab) =>
                tab.id === tabId && tab.tool === "daemon"
                  ? { ...tab, daemonClientDetailId }
                  : tab,
              ),
            }
          : pane,
      ),
    }));
  }

  function setDaemonClientsPageOpen(
    paneId: string,
    tabId: string,
    daemonClientsPageOpen: boolean,
  ) {
    updateState((current) => ({
      ...current,
      panes: current.panes.map((pane) =>
        pane.id === paneId
          ? {
              ...pane,
              tabs: pane.tabs.map((tab) =>
                tab.id === tabId && tab.tool === "daemon"
                  ? { ...tab, daemonClientsPageOpen }
                  : tab,
              ),
            }
          : pane,
      ),
    }));
  }

  function setDaemonManagementPage(
    paneId: string,
    tabId: string,
    page: DaemonManagementPage | undefined,
    pid?: number,
  ) {
    updateState((current) => ({
      ...current,
      panes: current.panes.map((pane) =>
        pane.id === paneId
          ? {
              ...pane,
              tabs: pane.tabs.map((tab) =>
                tab.id === tabId && tab.tool === "daemon"
                  ? {
                      ...tab,
                      daemonManagementPage: page,
                      daemonClientDetailId: undefined,
                      daemonClientsPageOpen: false,
                      processDetailPid: page === "processes" ? pid : undefined,
                      processPage:
                        page === "processes" && pid !== undefined
                          ? "detail"
                          : undefined,
                      windowDetailId: undefined,
                    }
                  : tab,
              ),
            }
          : pane,
      ),
    }));
  }

  function setProcessDetailPid(
    paneId: string,
    tabId: string,
    processDetailPid: number | undefined,
  ) {
    updateState((current) => ({
      ...current,
      panes: current.panes.map((pane) =>
        pane.id === paneId
          ? {
              ...pane,
              tabs: pane.tabs.map((tab) =>
                tab.id === tabId &&
                (tab.tool === "processes" ||
                  tab.daemonManagementPage === "processes")
                  ? {
                      ...tab,
                      processDetailPid,
                      processPage:
                        processDetailPid === undefined ? undefined : "detail",
                    }
                  : tab,
              ),
            }
          : pane,
      ),
    }));
  }

  function setProcessPage(
    paneId: string,
    tabId: string,
    processPage: WorkbenchProcessPage,
  ) {
    updateState((current) => ({
      ...current,
      panes: current.panes.map((pane) =>
        pane.id === paneId
          ? {
              ...pane,
              tabs: pane.tabs.map((tab) =>
                tab.id === tabId &&
                (tab.tool === "processes" ||
                  tab.daemonManagementPage === "processes") &&
                tab.processDetailPid !== undefined
                  ? { ...tab, processPage }
                  : tab,
              ),
            }
          : pane,
      ),
    }));
  }

  function setWindowDetailId(
    paneId: string,
    tabId: string,
    windowDetailId: string | undefined,
  ) {
    updateState((current) => ({
      ...current,
      panes: current.panes.map((pane) =>
        pane.id === paneId
          ? {
              ...pane,
              tabs: pane.tabs.map((tab) =>
                tab.id === tabId &&
                (tab.tool === "windows" ||
                  tab.daemonManagementPage === "windows")
                  ? { ...tab, windowDetailId }
                  : tab,
              ),
            }
          : pane,
      ),
    }));
  }

  function addToolTab(paneId: string, tool: WorkbenchTool): string {
    const tab = createWorkbenchTab(tool);
    updateState((current) => openTabInPane(current, paneId, tab));
    return tab.id;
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
    copyTabState(machineId, copied.source, copied.target);
    return copied.target.id;
  }

  function selectTab(paneId: string, tabId: string) {
    updateState((current) => ({
      ...current,
      activePaneId: paneId,
      panes: current.panes.map((pane) =>
        pane.id === paneId ? activatePaneTab(pane, tabId) : pane,
      ),
    }));
  }

  function closeTab(paneId: string, tabId: string) {
    updatePanes((current) =>
      current.map((pane) => {
        if (pane.id !== paneId) return pane;
        const closingTab = pane.tabs.find((tab) => tab.id === tabId);
        if (!closingTab) return pane;
        const tabs = pane.tabs.filter((tab) => tab.id !== tabId);
        const activeTabId =
          pane.activeTabId === tabId
            ? fallbackActiveTabId(closingTab, tabs)
            : pane.activeTabId;
        return normalizePaneTabHistory({ ...pane, tabs, activeTabId });
      }),
    );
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
  ): MoveTabToNewPaneResult | undefined {
    const newPaneId = `pane-${crypto.randomUUID()}`;
    let result: MoveTabToNewPaneResult | undefined;
    updateState((current) => {
      const sourcePane = current.panes.find((pane) => pane.id === sourcePaneId);
      const movingTab = sourcePane?.tabs.find((tab) => tab.id === tabId);
      if (!sourcePane || !movingTab) return current;
      if (sourcePaneId === targetPaneId && sourcePane.tabs.length <= 1)
        return current;
      result = { newPaneId, sourcePaneRemoved: sourcePane.tabs.length <= 1 };

      const newPane: WorkbenchPane = {
        id: newPaneId,
        tabs: [{ ...movingTab, previousActiveTabId: undefined }],
        activeTabId: movingTab.id,
      };
      const panes = current.panes.flatMap((pane) => {
        if (pane.id !== sourcePaneId) return [pane];

        const tabs = pane.tabs.filter((tab) => tab.id !== tabId);
        if (tabs.length === 0) return [];

        const closingTab = pane.tabs.find((tab) => tab.id === tabId);
        const activeTabId =
          pane.activeTabId === tabId
            ? fallbackActiveTabId(closingTab, tabs)
            : pane.activeTabId;
        return [normalizePaneTabHistory({ ...pane, tabs, activeTabId })];
      });

      return {
        ...current,
        activePaneId: newPaneId,
        layout: pruneStaleLayoutLeaves(current.layout, panes),
        panes: [...panes, newPane],
      };
    });

    return result;
  }

  return {
    layout,
    activeTool,

    activePaneId,
    panes,
    setLayout,
    selectTool,
    openNewToolTab,
    openDesktopDisplay,
    focusPane,
    addPane,
    removePane,
    addDaemonTab,

    addExecuteTab,
    addFilesTab,
    addProcessesTab,
    addWindowsTab,
    addTerminalTab,
    openDaemonTab,

    openFilesTab,
    openProcessesTab,
    openTerminalTab,
    openWindowsTab,
    duplicateTab,
    selectTab,
    closeTab,
    moveTab,
    moveTabToNewPane,

    setDaemonClientDetailId,
    setDaemonClientsPageOpen,
    setDaemonManagementPage,
    setProcessDetailPid,
    setProcessPage,
    setWindowDetailId,
    setTabDirty,
    setDesktopDisplayId,
    setTerminalSessionSnapshot,
    setTerminalSessionId,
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

  function addPane(): string {
    return workbench.addPane(paneId);
  }

  function addFilesTab(config: WorkbenchFilesTabConfig = {}): string {
    return workbench.addFilesTab(paneId, config);
  }

  function addDaemonTab(): string {
    return workbench.addDaemonTab(paneId);
  }

  function addProcessesTab(config: WorkbenchProcessesTabConfig = {}): string {
    return workbench.addProcessesTab(paneId, config);
  }

  function addWindowsTab(config: WorkbenchWindowsTabConfig = {}): string {
    return workbench.addWindowsTab(paneId, config);
  }

  function addTerminalTab(config: WorkbenchTerminalTabConfig = {}) {
    workbench.addTerminalTab(paneId, config);
  }

  function removePane() {
    workbench.removePane(paneId);
  }

  function focusPane() {
    workbench.focusPane(paneId);
  }

  function selectTab(tabId: string) {
    workbench.selectTab(paneId, tabId);
  }

  function closeTab(tabId: string) {
    workbench.closeTab(paneId, tabId);
  }

  function duplicateTab(tabId: string): string | undefined {
    return workbench.duplicateTab(paneId, tabId);
  }

  function moveTab(
    sourcePaneId: string,
    tabId: string,
    targetTabId: string | undefined,
    position: TabDropPosition,
  ): boolean {
    return workbench.moveTab(
      sourcePaneId,
      tabId,
      paneId,
      targetTabId,
      position,
    );
  }

  function moveTabToNewPane(
    sourcePaneId: string,
    tabId: string,
  ): MoveTabToNewPaneResult | undefined {
    return workbench.moveTabToNewPane(sourcePaneId, tabId, paneId);
  }

  function setTerminalSessionId(
    tabId: string,
    terminalSessionId: string | undefined,
  ) {
    workbench.setTerminalSessionId(paneId, tabId, terminalSessionId);
  }

  function setTerminalSessionSnapshot(
    tabId: string,
    snapshot: WorkbenchTerminalSessionSnapshot,
  ) {
    workbench.setTerminalSessionSnapshot(paneId, tabId, snapshot);
  }

  function setDaemonClientDetailId(
    tabId: string,
    daemonClientDetailId: string | undefined,
  ) {
    workbench.setDaemonClientDetailId(paneId, tabId, daemonClientDetailId);
  }

  function setDaemonClientsPageOpen(
    tabId: string,
    daemonClientsPageOpen: boolean,
  ) {
    workbench.setDaemonClientsPageOpen(paneId, tabId, daemonClientsPageOpen);
  }

  function setDaemonManagementPage(
    tabId: string,
    page: DaemonManagementPage | undefined,
    pid?: number,
  ) {
    workbench.setDaemonManagementPage(paneId, tabId, page, pid);
  }

  function setProcessDetailPid(
    tabId: string,
    processDetailPid: number | undefined,
  ) {
    workbench.setProcessDetailPid(paneId, tabId, processDetailPid);
  }

  function setProcessPage(tabId: string, processPage: WorkbenchProcessPage) {
    workbench.setProcessPage(paneId, tabId, processPage);
  }

  function setWindowDetailId(
    tabId: string,
    windowDetailId: string | undefined,
  ) {
    workbench.setWindowDetailId(paneId, tabId, windowDetailId);
  }

  function setDesktopDisplayId(tabId: string, displayId: string | undefined) {
    workbench.setDesktopDisplayId(paneId, tabId, displayId);
  }

  function setTabDirty(tabId: string, dirty: boolean) {
    workbench.setTabDirty(paneId, tabId, dirty);
  }

  return {
    paneId,
    pane,
    paneCount,
    active,
    addPane,
    addDaemonTab,

    addFilesTab,
    addProcessesTab,
    addWindowsTab,
    addTerminalTab,
    removePane,
    focusPane,
    selectTab,
    closeTab,
    duplicateTab,
    moveTab,
    moveTabToNewPane,

    setDaemonClientDetailId,
    setDaemonClientsPageOpen,
    setDaemonManagementPage,
    setProcessDetailPid,
    setProcessPage,
    setWindowDetailId,
    setTabDirty,
    setDesktopDisplayId,
    setTerminalSessionSnapshot,
    setTerminalSessionId,
  };
});

export const workbenchTabBunja = bunja(() => {
  const tabId = requireScopeValue(
    bunja.use(WorkbenchTabIdScope),
    "Workbench tab id",
  );
  const pane = bunja.use(workbenchPaneBunja);

  const tab = createMemo(() =>
    pane.pane()?.tabs.find((tab) => tab.id === tabId),
  );
  const active = createMemo(() => pane.pane()?.activeTabId === tabId);
  const focused = createMemo(
    () => pane.active() && pane.pane()?.activeTabId === tabId,
  );
  const dirty = createMemo(() => Boolean(tab()?.dirty));

  function selectTab() {
    pane.selectTab(tabId);
  }

  function setTerminalSessionId(terminalSessionId: string | undefined) {
    pane.setTerminalSessionId(tabId, terminalSessionId);
  }

  function setTerminalSessionSnapshot(
    snapshot: WorkbenchTerminalSessionSnapshot,
  ) {
    pane.setTerminalSessionSnapshot(tabId, snapshot);
  }

  function setDaemonClientDetailId(daemonClientDetailId: string | undefined) {
    pane.setDaemonClientDetailId(tabId, daemonClientDetailId);
  }

  function setDaemonClientsPageOpen(daemonClientsPageOpen: boolean) {
    pane.setDaemonClientsPageOpen(tabId, daemonClientsPageOpen);
  }

  function setDaemonManagementPage(
    page: DaemonManagementPage | undefined,
    pid?: number,
  ) {
    pane.setDaemonManagementPage(tabId, page, pid);
  }

  function setProcessDetailPid(processDetailPid: number | undefined) {
    pane.setProcessDetailPid(tabId, processDetailPid);
  }

  function setProcessPage(processPage: WorkbenchProcessPage) {
    pane.setProcessPage(tabId, processPage);
  }

  function setWindowDetailId(windowDetailId: string | undefined) {
    pane.setWindowDetailId(tabId, windowDetailId);
  }

  function setDesktopDisplayId(displayId: string | undefined) {
    pane.setDesktopDisplayId(tabId, displayId);
  }

  function setDirty(dirty: boolean) {
    pane.setTabDirty(tabId, dirty);
  }

  return {
    paneId: pane.paneId,
    tabId,
    tab,
    active,
    dirty,
    focused,
    selectTab,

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

function workbenchStorageKey(machineId: string | undefined): string {
  return `rieul.workbench.${machineId ?? "none"}.v1`;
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

function createFilesTab(config: WorkbenchFilesTabConfig = {}): WorkbenchTab {
  const filesView = config.filesView ?? "home";
  return {
    ...createWorkbenchTab("files"),
    filesView,
    title: titleForFilesView(filesView),
  };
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

function createProcessesTab(
  config: WorkbenchProcessesTabConfig = {},
): WorkbenchTab {
  return {
    id: `processes-${crypto.randomUUID()}`,
    processDetailPid: config.processDetailPid,
    processPage:
      config.processDetailPid === undefined
        ? undefined
        : (config.processPage ?? "detail"),
    title: config.title ?? "Processes",
    tool: "daemon",
    daemonManagementPage: "processes",
  };
}

function createWindowsTab(
  config: WorkbenchWindowsTabConfig = {},
): WorkbenchTab {
  return {
    id: `windows-${crypto.randomUUID()}`,
    title: config.title ?? "Windows",
    tool: "daemon",
    daemonManagementPage: "windows",
    windowDetailId: config.windowDetailId,
  };
}

function createTerminalTab(config: WorkbenchTerminalTabConfig): WorkbenchTab {
  return {
    id: `terminal-${crypto.randomUUID()}`,
    title: config.title ?? "Terminal",
    tool: "terminal",
    terminalLastKnownCwd: config.cwd,
    terminalLastKnownTitle: config.terminalTitle ?? config.title,
    terminalLaunch: config.launch,
    terminalSessionId: config.terminalSessionId,
  };
}

function createWorkbenchTab(tool: WorkbenchTool): WorkbenchTab {
  return {
    id: `${tool}-${crypto.randomUUID()}`,
    title: titleForTool(tool),
    tool,
    ...(tool === "files" ? { filesView: "home" as const } : {}),
  };
}

function titleForTool(tool: WorkbenchTool): string {
  switch (tool) {
    case "apps":
      return "Apps";
    case "desktop":
      return "Screen";
    case "daemon":
      return "Daemon";
    case "execute":
      return "Execute";
    case "files":
      return "Files";
    case "processes":
      return "Processes";
    case "terminal":
      return "Terminal";
    case "windows":
      return "Windows";
  }
}

function openToolTabInActivePane(
  state: WorkbenchState,
  tool: WorkbenchTool,
): WorkbenchState {
  const activePaneId = activePaneFromState(state)?.id;
  if (!activePaneId) return state;

  let opened = false;
  const panes = state.panes.map((pane) => {
    if (pane.id !== activePaneId) return pane;

    const existingTab = pane.tabs.find(
      (tab) =>
        tab.tool === tool &&
        (tool !== "desktop" || tab.desktopDisplayId === undefined),
    );
    if (existingTab) {
      opened = true;
      return activatePaneTab(pane, existingTab.id);
    }

    const tab = createWorkbenchTab(tool);
    opened = true;
    return activatePaneTab({ ...pane, tabs: [...pane.tabs, tab] }, tab.id);
  });

  if (!opened) return state;
  return {
    ...state,
    activePaneId,
    panes,
  };
}

function openTabInActivePane(
  state: WorkbenchState,
  tab: WorkbenchTab,
): WorkbenchState {
  const activePaneId = activePaneFromState(state)?.id;
  if (!activePaneId) return state;
  return openTabInPane(state, activePaneId, tab);
}

function openTabInPane(
  state: WorkbenchState,
  paneId: string,
  tab: WorkbenchTab,
): WorkbenchState {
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
    return createTerminalTab({
      cwd: tab.terminalLastKnownCwd,
      launch: cloneTerminalLaunch(tab.terminalLaunch),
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

function copyTabState(
  machineId: string | undefined,
  sourceTab: WorkbenchTab,
  targetTab: WorkbenchTab,
) {
  if (sourceTab.tool === "files" && targetTab.tool === "files") {
    copyExplorerNavigationState(machineId, sourceTab.id, targetTab.id);
    copyFileViewerState(machineId, sourceTab.id, targetTab.id);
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
