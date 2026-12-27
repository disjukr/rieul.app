import { style, theme } from "../../../zyzz.config.ts";
import type { WorkbenchTab } from "../../../state/workbench.ts";
import type { TabSplitDropSide, WorkbenchTabDropTarget } from "./tab-drag.ts";
import { ModalDialog } from "../../ui/dialog.tsx";
import {
  onCleanup,
  untrack,
  createSignal,
  createMemo,
  createEffect,
  createUniqueId,
  For,
} from "solid-js";
import { WorkbenchTabIdContext } from "../../../state/workbench-context.ts";

import { useBunja } from "bunja/solid";
import type { JSX } from "@solidjs/web";
import { MachineProvider } from "../../../state/machine.tsx";
import { NewTabMenu } from "./new-tab-menu.tsx";
import {
  ArrowUpRight,
  Columns2,
  Copy,
  GripVertical,
  Loader2,
  MoreHorizontal,
  Plus,
  Rows2,
  Unlink,
  X,
} from "../../../solid/icons.tsx";
import { closeTerminalSession } from "../../../protocol/generated/client.ts";
import { MachineIcon } from "../../machine-icon.tsx";
import { machineStoreBunja } from "../../../state/machine-store.ts";
import { recoveryOf } from "../../../state/types.ts";
import { rpcSessionBunja } from "../../../state/rpc-session.ts";
import {
  workbenchBunja,
  workbenchPaneBunja,
  workbenchTabBunja,
} from "../../../state/workbench.ts";
import { WorkbenchToolContent } from "../tool/index.tsx";
import { PaneTargetLabel, WorkbenchTabItem } from "./tab-item.tsx";
import { className } from "../../class-name.ts";
import { Button } from "../../ui/button.tsx";
import {
  clampFloatingMenuPosition,
  FloatingMenu,
  FloatingMenuItem,
  useFloatingMenuDismiss,
} from "../../ui/floating-menu.tsx";
interface WorkbenchPaneViewProps {
  canSplit: boolean;
  pageForTab: (id: string) => JSX.Element;
  closeTerminalSessions: (tabs: WorkbenchTab[]) => void;
  draggingTabId?: string;
  nodeId: string;
  tabDropTarget?: WorkbenchTabDropTarget;
  tabSplitDropSide?: TabSplitDropSide;
  topRight: boolean;
}
type PendingCloseRequest =
  | {
      dirtyCount: number;
      kind: "pane";
    }
  | {
      dirtyCount: number;
      kind: "tab";
      tabId: string;
    };
type SplitDirection = "horizontal" | "vertical";
interface TabContextMenuState {
  tab: WorkbenchTab;
  x: number;
  y: number;
}

const tabContextMenuWidth = 212;

export function WorkbenchPaneView(props: WorkbenchPaneViewProps) {
  const workbench = useBunja(workbenchBunja);
  const machines = useBunja(machineStoreBunja);
  const paneState = useBunja(workbenchPaneBunja);
  const pane = () => paneState().pane();
  const paneCount = () => paneState().paneCount();
  const active = () => paneState().active();
  const [paneCreateMenuOpen, setPaneCreateMenuOpen] = createSignal(false);
  const [paneOverflowMenuOpen, setPaneOverflowMenuOpen] = createSignal(false);
  const [pendingCloseRequest, setPendingCloseRequest] = createSignal<
    PendingCloseRequest | undefined
  >();
  const [tabContextMenu, setTabContextMenu] =
    createSignal<TabContextMenuState>();
  const [preferredSplitDirection, setPreferredSplitDirection] =
    createSignal<SplitDirection>("horizontal");
  const paneRef = {
    current: null as HTMLElement | null,
  };
  const paneOverflowMenuRef = {
    current: null as HTMLDivElement | null,
  };
  const paneCreateMenuRef = {
    current: null as HTMLDivElement | null,
  };
  const tabsRef = {
    current: null as HTMLDivElement | null,
  };
  const tabContextMenuRef = {
    current: null as HTMLDivElement | null,
  };
  const canClosePane = createMemo(() => paneCount() > 1);
  useFloatingMenuDismiss(paneCreateMenuOpen, paneCreateMenuRef, () =>
    setPaneCreateMenuOpen(false),
  );
  useFloatingMenuDismiss(paneOverflowMenuOpen, paneOverflowMenuRef, () =>
    setPaneOverflowMenuOpen(false),
  );
  useFloatingMenuDismiss(
    () => tabContextMenu() !== undefined,
    tabContextMenuRef,
    () => setTabContextMenu(undefined),
  );
  function revealActiveTab(behavior: ScrollBehavior) {
    const strip = tabsRef.current;
    const tab = strip?.querySelector<HTMLElement>(".workbench-tab.active");
    if (!strip || !tab || !strip.clientWidth) return;
    const left = tab.offsetLeft;
    const right = left + tab.offsetWidth;
    if (left < strip.scrollLeft || tab.offsetWidth >= strip.clientWidth) {
      strip.scrollTo({ left, behavior });
    } else if (right > strip.scrollLeft + strip.clientWidth) {
      strip.scrollTo({
        left: Math.min(left, right - strip.clientWidth + 4),
        behavior,
      });
    }
  }
  createEffect(
    createMemo(() => [pane()?.activeTabId, pane()?.tabs.length] as const, {
      equals: (a, b) => a[0] === b[0] && a[1] === b[1],
    }),
    () => revealActiveTab("smooth"),
  );
  createEffect(
    createMemo(() => [] as const, {
      equals: (a, b) =>
        a.length === b.length &&
        a.every((value, index) => Object.is(value, b[index])),
    }),
    () => {
      const element = paneRef.current;
      if (!element) return;
      function updateSplitDirection(width: number, height: number) {
        if (width <= 0 || height <= 0) return;
        const next = width >= height ? "horizontal" : "vertical";
        setPreferredSplitDirection((current) =>
          current === next ? current : next,
        );
      }
      const rect = element.getBoundingClientRect();
      updateSplitDirection(rect.width, rect.height);
      const resizeObserver = new ResizeObserver((entries) => {
        for (const { target, contentRect } of entries) {
          if (target === element)
            updateSplitDirection(contentRect.width, contentRect.height);
          else revealActiveTab("instant");
        }
      });
      resizeObserver.observe(element);
      if (tabsRef.current) resizeObserver.observe(tabsRef.current);
      return () => resizeObserver.disconnect();
    },
  );
  function splitPane(direction: SplitDirection) {
    if (!props.canSplit) return;
    setPaneCreateMenuOpen(false);
    setPaneOverflowMenuOpen(false);
    paneState().splitPane(direction);
  }
  createEffect(
    createMemo(() => [pendingCloseRequest()] as const, {
      equals: (a, b) =>
        a.length === b.length &&
        a.every((value, index) => Object.is(value, b[index])),
    }),
    ([snapshotPendingCloseRequest]) => {
      if (!snapshotPendingCloseRequest) return;
      function closeOnEscape(event: KeyboardEvent) {
        if (event.key === "Escape") setPendingCloseRequest(undefined);
      }
      globalThis.addEventListener("keydown", closeOnEscape);
      return () => globalThis.removeEventListener("keydown", closeOnEscape);
    },
  );
  function requestClosePane() {
    if (!canClosePane()) return;
    const dirtyCount = pane() ? dirtyTabCount(pane()!.tabs) : 0;
    if (dirtyCount > 0) {
      setPendingCloseRequest({
        dirtyCount,
        kind: "pane",
      });
      return;
    }
    performClosePane();
  }
  function performClosePane() {
    if (!canClosePane()) return;
    setPaneOverflowMenuOpen(false);
    if (pane()) props.closeTerminalSessions(pane()!.tabs);
    paneState().removePane();
  }
  function requestCloseWorkbenchTab(tabId: string) {
    setTabContextMenu(undefined);
    setPaneOverflowMenuOpen(false);
    if (!pane()) return;
    const closingTab = pane()!.tabs.find((tab) => tab.id === tabId);
    const dirtyCount = closingTab?.dirty ? 1 : 0;
    if (dirtyCount > 0) {
      setPendingCloseRequest({
        dirtyCount,
        kind: "tab",
        tabId,
      });
      return;
    }
    performCloseWorkbenchTab(tabId);
  }
  function performCloseWorkbenchTab(tabId: string) {
    if (!pane()) return;
    const closingTab = pane()!.tabs.find((tab) => tab.id === tabId);
    if (!closingTab) return;
    props.closeTerminalSessions([closingTab]);
    paneState().closeTab(tabId);
  }
  function detachTerminalTab(tabId: string) {
    setTabContextMenu(undefined);
    setPaneOverflowMenuOpen(false);
    paneState().closeTab(tabId);
  }
  function duplicateWorkbenchTab(tabId: string) {
    setTabContextMenu(undefined);
    setPaneOverflowMenuOpen(false);
    paneState().duplicateTab(tabId);
  }
  function openTabContextMenu(tab: WorkbenchTab, event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    workbench().selectTab(tab.id);
    const position = tabContextMenuPosition(
      event.clientX,
      event.clientY,
      tab.tool === "terminal",
    );
    setPaneCreateMenuOpen(false);
    setPaneOverflowMenuOpen(false);
    setTabContextMenu({
      tab,
      ...position,
    });
  }
  function confirmPendingCloseRequest() {
    const request = pendingCloseRequest();
    if (!request) return;
    setPendingCloseRequest(undefined);
    if (request.kind === "tab") {
      performCloseWorkbenchTab(request.tabId);
      return;
    }
    performClosePane();
  }
  // Focusing the opener synchronously after a move or split would activate
  // its old pane via focusin, overriding the destination of the command.
  function restorePaneFocus(previous: HTMLElement) {
    const root = paneRef.current?.closest(".workbench-pane-root");
    queueMicrotask(() => {
      if (document.activeElement !== document.body) return;
      const activePane = root?.querySelector(".workbench-pane.active");
      if (activePane?.contains(previous))
        previous.focus({ preventScroll: true });
      else
        activePane
          ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
          ?.focus({ preventScroll: true });
    });
  }
  function moveTab(tabId: string, destination?: string) {
    setTabContextMenu(undefined);
    setPaneOverflowMenuOpen(false);
    const id = paneState().paneId;
    if (destination)
      workbench().moveTab(id, tabId, destination, undefined, "end");
    else workbench().moveTabToNewPane(id, tabId, id, "right");
  }
  function machineName(id: string) {
    return (
      machines()
        .machines()
        .find((machine) => machine.id === id)?.name ?? id
    );
  }
  function TabActions(action: { tab: WorkbenchTab; context?: boolean }) {
    const owner = () =>
      machines()
        .machines()
        .find((machine) => machine.id === action.tab.machineId);
    return (
      <>
        <div {...styles.target()}>
          <MachineIcon machine={owner()} size={14} />
          <span {...styles.targetName()}>
            {owner()?.name ?? "Machine unavailable"}
          </span>
        </div>
        <FloatingMenuItem onClick={() => duplicateWorkbenchTab(action.tab.id)}>
          <Copy size={14} />
          Duplicate
        </FloatingMenuItem>
        <For
          each={workbench()
            .panes()
            .map((p) => p.id)}
        >
          {(id, index) => {
            const descriptionId = createUniqueId();
            return (
              <>
                {id !== paneState().paneId ? (
                  <FloatingMenuItem
                    className={styles.destination().class}
                    onClick={() => moveTab(action.tab.id, id)}
                    aria-label={"Move to pane " + (index() + 1)}
                    aria-describedby={descriptionId}
                  >
                    <ArrowUpRight size={14} />
                    <span {...styles.targetName()}>
                      Move to pane {index() + 1}
                      <small id={descriptionId} {...styles.destinationDetail()}>
                        <PaneTargetLabel paneId={id} />
                      </small>
                    </span>
                  </FloatingMenuItem>
                ) : null}
              </>
            );
          }}
        </For>
        {(pane()?.tabs.length ?? 0) > 1 ? (
          <FloatingMenuItem onClick={() => moveTab(action.tab.id)}>
            <Columns2 size={14} />
            Move to new pane
          </FloatingMenuItem>
        ) : null}
        {action.tab.tool === "terminal" ? (
          <FloatingMenuItem
            onClick={() => detachTerminalTab(action.tab.id)}
            title="Keep this session running on the machine"
          >
            <Unlink size={14} />
            Detach
          </FloatingMenuItem>
        ) : null}
        <FloatingMenuItem
          tone={action.tab.dirty ? "danger" : "neutral"}
          onClick={() => requestCloseWorkbenchTab(action.tab.id)}
        >
          <X size={14} />
          {action.context ? "Close" : "Close tab"}
        </FloatingMenuItem>
      </>
    );
  }
  const dirtyMachines = createMemo(() => {
    const request = pendingCloseRequest();
    if (!request) return [];
    const dirty = pane()?.tabs.filter(
      (tab) =>
        tab.dirty && (request.kind === "pane" || request.tabId === tab.id),
    );
    return [...new Set(dirty?.map((tab) => machineName(tab.machineId)))];
  });
  const hasPane = createMemo(() => !!pane());
  return (
    <>
      {(() => {
        if (!hasPane()) return null;
        const paneBodyClassName = createMemo(() =>
          className(
            styles.workbenchPaneBody({ className: "workbench-pane-body" })
              .class,
            props.tabSplitDropSide === "left" && "tab-split-left",
            props.tabSplitDropSide === "right" && "tab-split-right",
            props.tabSplitDropSide === "top" && "tab-split-top",
            props.tabSplitDropSide === "bottom" && "tab-split-bottom",
          ),
        );
        const activeTab = createMemo(() =>
          pane()?.tabs.find((tab) => tab.id === pane()!.activeTabId),
        );
        const splitButtonLabel = createMemo(() =>
          splitDirectionLabel(preferredSplitDirection()),
        );
        return (
          <section
            ref={(element) => (paneRef.current = element)}
            class={className(
              styles.workbenchPaneOuter({ className: "workbench-pane" }).class,
              active() && "active",
            )}
            data-node-id={props.nodeId}
            data-pane-id={paneState().paneId}
            onPointerDown={() => paneState().focusPane()}
            onFocusIn={() => paneState().focusPane()}
          >
            <div
              {...styles.workbenchPaneSurface({
                className: "workbench-pane-surface",
              })}
              style={{
                visibility:
                  pane()?.tabs.length === 0 && !canClosePane()
                    ? "hidden"
                    : undefined,
              }}
            >
              <header
                {...styles.workbenchPaneHead({
                  className: "workbench-pane-head",
                })}
              >
                <button
                  type="button"
                  data-pane-drag
                  aria-label="Move pane"
                  {...styles.paneHandle()}
                >
                  <GripVertical size={13} strokeWidth={1.8} />
                </button>
                <div
                  {...styles.workbenchTabStrip()}
                  data-tab-strip
                  data-pane-id={paneState().paneId}
                >
                  <div
                    {...styles.workbenchTabs({ className: "workbench-tabs" })}
                    ref={(element) => {
                      tabsRef.current = element;
                    }}
                    role="tablist"
                  >
                    <For each={pane()?.tabs.map((tab) => tab.id)}>
                      {(tabId, index) => (
                        <WorkbenchTabIdContext value={() => tabId}>
                          <MachineProvider
                            id={
                              workbench().locations().get(tabId)?.tab.machineId
                            }
                          >
                            <WorkbenchTabItem
                              dragging={props.draggingTabId === tabId}
                              dropPosition={
                                props.tabDropTarget?.tabId === tabId
                                  ? props.tabDropTarget.position
                                  : props.tabDropTarget?.position === "end" &&
                                      index() === pane()!.tabs.length - 1
                                    ? "after"
                                    : undefined
                              }
                              nodeId={props.nodeId}
                              paneActive={active()}
                              onClose={() => requestCloseWorkbenchTab(tabId)}
                              onContextMenu={openTabContextMenu}
                            />
                          </MachineProvider>
                        </WorkbenchTabIdContext>
                      )}
                    </For>
                  </div>
                  <div
                    {...styles.paneAddTabButtonWrap()}
                    ref={(element) => (paneCreateMenuRef.current = element)}
                    role="presentation"
                  >
                    <Button
                      size="icon"
                      variant="ghost"
                      className={className(
                        styles.compactIconButton().class,
                        styles.newTabButton().class,
                      )}
                      onClick={() => {
                        setPaneOverflowMenuOpen(false);
                        setPaneCreateMenuOpen((open) => !open);
                      }}
                      title="New tab"
                      aria-label="New tab"
                      aria-haspopup="menu"
                      aria-expanded={paneCreateMenuOpen() ? "true" : "false"}
                    >
                      <Plus size={13} />
                    </Button>
                    {paneCreateMenuOpen() ? (
                      <NewTabMenu
                        anchorRef={paneCreateMenuRef}
                        initialMachineId={activeTab()?.machineId}
                        paneId={paneState().paneId}
                        onClose={() => setPaneCreateMenuOpen(false)}
                      />
                    ) : null}
                  </div>
                </div>
                <div
                  {...styles.paneActions({
                    className: "workbench-pane-actions",
                  })}
                >
                  <div {...styles.paneActionButtonGroup()}>
                    {props.topRight && props.canSplit ? (
                      <Button
                        size="icon"
                        variant="ghost"
                        className={className(
                          styles.compactIconButton().class,
                          "",
                        )}
                        onClick={() => splitPane(preferredSplitDirection())}
                        title={splitButtonLabel()}
                        aria-label={splitButtonLabel()}
                      >
                        {preferredSplitDirection() === "horizontal" ? (
                          <Columns2 size={12} />
                        ) : (
                          <Rows2 size={12} />
                        )}
                      </Button>
                    ) : null}
                    <div
                      {...styles.paneOverflowMenuWrap()}
                      ref={(element) => (paneOverflowMenuRef.current = element)}
                    >
                      <Button
                        size="icon"
                        variant="ghost"
                        className={className(
                          styles.compactIconButton().class,
                          props.topRight ? "" : styles.standaloneButton().class,
                        )}
                        onClick={() => {
                          setPaneCreateMenuOpen(false);
                          setPaneOverflowMenuOpen((open) => !open);
                        }}
                        title="Pane actions"
                        aria-label="Pane actions"
                        aria-haspopup="menu"
                        aria-expanded={
                          paneOverflowMenuOpen() ? "true" : "false"
                        }
                      >
                        <MoreHorizontal size={13} />
                      </Button>
                      {paneOverflowMenuOpen() ? (
                        <FloatingMenu
                          align="end"
                          anchorRef={paneOverflowMenuRef}
                          onRestoreFocus={restorePaneFocus}
                          className={styles.paneOverflowMenu().class}
                          strategy="absolute"
                        >
                          {activeTab() ? (
                            <>
                              <TabActions tab={activeTab()!} />
                              <div
                                {...styles.menuDivider()}
                                aria-hidden="true"
                              />
                            </>
                          ) : null}
                          {props.canSplit ? (
                            <>
                              <FloatingMenuItem
                                className={""}
                                onClick={() => splitPane("horizontal")}
                              >
                                <Columns2 size={14} />
                                Split right
                              </FloatingMenuItem>
                              <FloatingMenuItem
                                className={""}
                                onClick={() => splitPane("vertical")}
                              >
                                <Rows2 size={14} />
                                Split down
                              </FloatingMenuItem>
                            </>
                          ) : null}
                          <FloatingMenuItem
                            className={""}
                            onClick={requestClosePane}
                            disabled={!canClosePane()}
                          >
                            <X size={14} />
                            Close pane
                          </FloatingMenuItem>
                        </FloatingMenu>
                      ) : null}
                    </div>
                  </div>
                </div>
              </header>
              <div class={paneBodyClassName()}>
                <For each={pane()?.tabs.map((tab) => tab.id)}>
                  {(tabId) => <>{props.pageForTab(tabId)}</>}
                </For>
              </div>
            </div>
            {tabContextMenu() ? (
              <FloatingMenu
                className={styles.floatingMenu().class}
                menuRef={tabContextMenuRef}
                onRestoreFocus={restorePaneFocus}
                position={{
                  left: tabContextMenu()!.x,
                  top: tabContextMenu()!.y,
                }}
              >
                <TabActions tab={tabContextMenu()!.tab} context />
              </FloatingMenu>
            ) : null}
            {pendingCloseRequest() ? (
              <UnsavedCloseConfirmModal
                machineNames={dirtyMachines()}
                dirtyCount={pendingCloseRequest()!.dirtyCount}
                kind={pendingCloseRequest()!.kind}
                onCancel={() => setPendingCloseRequest(undefined)}
                onConfirm={confirmPendingCloseRequest}
              />
            ) : null}
          </section>
        );
      })()}
    </>
  );
}
export type TerminalClosers = Map<string, (sessionId: string) => Promise<void>>;

function TerminalCloseBinding(props: { closers: TerminalClosers }) {
  const tab = useBunja(workbenchTabBunja);
  const rpc = useBunja(rpcSessionBunja);
  const id = untrack(tab).tabId;
  props.closers.set(id, async (terminalSessionId) => {
    const transport = await rpc().webTransport();
    await closeTerminalSession(transport, { terminalSessionId });
  });
  onCleanup(() => props.closers.delete(id));
  return null;
}

function RecoveryNotice() {
  const rpc = useBunja(rpcSessionBunja);
  const tab = useBunja(workbenchTabBunja);
  const since = createMemo(() => {
    const current = tab().tab();
    if (!tab().active() || !current) return;
    // The daemon overview and terminal already expose their own live status.
    if (
      current.tool === "terminal" ||
      (current.tool === "desktop" && !current.desktopDisplayId) ||
      (current.tool === "daemon" &&
        current.daemonManagementPage !== "processes" &&
        current.daemonManagementPage !== "windows")
    )
      return;
    return recoveryOf(rpc().connection())?.since;
  });
  const [visible, setVisible] = createSignal(false);
  createEffect(since, (lost) => {
    setVisible(false);
    if (lost === undefined) return;
    const timer = setTimeout(
      () => setVisible(true),
      Math.max(0, lost + 1500 - Date.now()),
    );
    return () => clearTimeout(timer);
  });
  return (
    <>
      {visible() && since() !== undefined ? (
        <div role="status" {...styles.recoveryNotice()}>
          <Loader2 size={14} aria-hidden="true" />
          Reconnecting…
        </div>
      ) : null}
    </>
  );
}

export function WorkbenchTabPage(props: {
  tabId: string;
  machineId: string;
  terminalClosers: TerminalClosers;
}) {
  const machines = useBunja(machineStoreBunja);
  const workbench = useBunja(workbenchBunja);
  const location = () => workbench().locations().get(props.tabId);
  const available = createMemo(() =>
    machines()
      .machines()
      .some((machine) => machine.id === props.machineId),
  );
  // Keep the native page as the keyed root. Context providers are lazy and
  // can drop their children while the last tab leaves a disappearing pane.
  return (
    <section
      {...styles.workbenchTabPage()}
      data-workbench-tool={location()?.tab.tool}
      data-page-id={props.tabId}
      hidden={location()?.pane.activeTabId !== props.tabId}
    >
      {available() ? (
        <WorkbenchTabIdContext value={props.tabId}>
          <MachineProvider id={props.machineId}>
            {location()?.tab.tool === "terminal" ? (
              <TerminalCloseBinding closers={props.terminalClosers} />
            ) : null}
            <WorkbenchToolContent />
            <RecoveryNotice />
          </MachineProvider>
        </WorkbenchTabIdContext>
      ) : (
        <div role="status">
          Machine unavailable. Close this tab or restore access to the machine.
        </div>
      )}
    </section>
  );
}

function tabContextMenuPosition(
  x: number,
  y: number,
  terminal: boolean,
): {
  x: number;
  y: number;
} {
  const position = clampFloatingMenuPosition(x, y, {
    itemCount: terminal ? 6 : 5,
    width: tabContextMenuWidth,
  });
  return {
    x: position.left,
    y: position.top,
  };
}
function splitDirectionLabel(direction: SplitDirection): string {
  return direction === "horizontal" ? "Split right" : "Split down";
}
function dirtyTabCount(tabs: WorkbenchTab[]): number {
  return tabs.filter((tab) => tab.dirty).length;
}
interface UnsavedCloseConfirmModalProps {
  machineNames: string[];
  dirtyCount: number;
  kind: PendingCloseRequest["kind"];
  onCancel: () => void;
  onConfirm: () => void;
}
function UnsavedCloseConfirmModal(props: UnsavedCloseConfirmModalProps) {
  return (
    <ModalDialog
      title={props.kind === "pane" ? "Close pane?" : "Close tab?"}
      titleId="unsaved-close-title"
      eyebrow="Unsaved changes"
      onClose={props.onCancel}
      size="sm"
      bodyClassName={styles.dialogBody().class}
    >
      <p>
        <strong>{props.machineNames.join(", ")}</strong>
        <br />
        {props.dirtyCount === 1
          ? "One tab has unsaved changes."
          : `${props.dirtyCount} tabs have unsaved changes.`}{" "}
        Closing will discard them.
      </p>
      <div {...styles.div()}>
        <Button onClick={props.onCancel}>Cancel</Button>
        <Button tone="danger" variant="solid" onClick={props.onConfirm}>
          Discard and close
        </Button>
      </div>
    </ModalDialog>
  );
}

namespace styles {
  export const dialogBody = style({
    padding: "1rem",
  });

  export const workbenchPaneOuter = style({
    position: "relative",
    height: "100%",
    minHeight: "0",
    minWidth: "0",
    width: "100%",
    overflow: "visible",
    selectors: {
      "&.active .workbench-pane-surface::after": {
        borderWidth: "2px",
        borderColor: theme.focus,
      },
      "&:not(.active) .file-row.selected": {
        backgroundColor: "rgba(62, 84, 116, 0.09)",
        boxShadow: "0 0 rgb(0 0 0 / 0), 0 0 rgb(0 0 0 / 0), 0 0 rgb(0 0 0 / 0)",
      },
      "&:not(.active) .file-row.selected .file-cell": {
        color: theme.textSecondary,
      },
      "&:not(.active) .workbench-pane-actions": {
        opacity: 0.54,
      },
      "&:not(.active) .workbench-tab.active": {
        opacity: 0.72,
      },
      "&:not(.active)": {
        opacity: 0.86,
      },
    },
    borderRadius: "14px",
    transitionProperty: "filter,opacity,transform",
    transitionTimingFunction: "cubic-bezier(0, 0, 0.2, 1)",
    transitionDuration: "150ms",
    "@media (max-width: 680px)": {
      selectors: {
        ".workbench-pane-root > & .workbench-pane-surface::after": {
          display: "none",
        },
        "& .workbench-pane-surface::after": { borderRadius: "0" },
      },
      borderRadius: "0",
    },
  });
  export const workbenchPaneSurface = style({
    container: "workbench-pane / inline-size",
    gridTemplateColumns: "minmax(0,1fr)",
    gridTemplateRows: "auto minmax(0,1fr)",
    selectors: {
      "&::after": {
        pointerEvents: "none",
        position: "absolute",
        inset: "0",
        zIndex: 8,
        boxSizing: "border-box",
        borderWidth: "1px",
        borderColor: "rgba(108, 126, 151, 0.38)",
        borderRadius: "14px",
        transitionProperty: "border-color,border-width",
        transitionTimingFunction: "cubic-bezier(0, 0, 0.2, 1)",
        transitionDuration: "150ms",
        content: "''",
      },
    },
    position: "relative",
    display: "grid",
    height: "100%",
    minHeight: "0",
    minWidth: "0",
    width: "100%",
    overflow: "hidden",
    borderRadius: "14px",
    backgroundColor: "var(--workspace-pane, rgba(248, 248, 249, 0.72))",
    "@media (max-width: 680px)": {
      borderBottomWidth: "1px",
      borderBottomColor: "transparent",
      borderRadius: "0",
    },
  });
  export const workbenchPaneHead = style({
    gridTemplateColumns: "1em minmax(0,1fr) auto",
    display: "grid",
    boxSizing: "border-box",
    height: "36px",
    minHeight: "36px",
    alignItems: "center",
    overflow: "visible",
    borderTopLeftRadius: "14px",
    borderTopRightRadius: "14px",
    backgroundColor: "transparent",
    paddingLeft: "6px",
    paddingRight: "6px",
    paddingTop: "0",
    lineHeight: 1,
    "@media (max-width: 680px)": {
      height: "34px",
      minHeight: "34px",
      borderRadius: "0",
      paddingLeft: "calc(4px + var(--mobile-back-width,0px))",
      paddingRight: "4px",
    },
    // Give the selected tab its own row when the controls would cover it.
    "@container workbench-pane (max-width: 216px)": {
      gridTemplateColumns: "minmax(0,1fr) auto auto",
      gridTemplateRows: "30px 32px",
      height: "62px",
    },
  });
  export const paneHandle = style({
    display: "flex",
    cursor: "grab",
    alignItems: "center",
    alignSelf: "stretch",
    justifyContent: "center",
    color: theme.textDisabled,
    "@container workbench-pane (max-width: 216px)": {
      justifySelf: "start",
      width: "min(100%,24px)",
    },
  });
  export const workbenchTabStrip = style({
    display: "flex",
    alignItems: "center",
    gap: "4px",
    minWidth: "0",
    height: "100%",
    "@container workbench-pane (max-width: 216px)": {
      display: "contents",
    },
  });
  export const workbenchTabs = style({
    scrollbarWidth: "none",
    selectors: {
      "&::-webkit-scrollbar": {
        display: "none",
      },
    },
    height: "100%",
    minWidth: "0",
    display: "flex",
    position: "relative",
    flex: "0 1 auto",
    alignItems: "center",
    gap: "4px",
    overflowX: "auto",
    overflowY: "visible",
    "@container workbench-pane (max-width: 216px)": {
      gridRow: "2",
      gridColumn: "1 / -1",
    },
  });
  export const paneAddTabButtonWrap = style({
    position: "relative",
    height: "28px",
    display: "flex",
    flex: "0 0 auto",
  });
  export const newTabButton = style({
    selectors: {
      '&:hover, &:focus-visible, &[aria-expanded="true"]': {
        backgroundColor: "rgb(255 255 255 / 0.43) !important",
      },
    },
  });
  export const paneActions = style({
    display: "flex",
    alignItems: "center",
  });
  export const paneActionButtonGroup = style({
    boxSizing: "border-box",
    height: "28px",
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    padding: "0",
    "@container workbench-pane (max-width: 120px)": {
      gap: "0",
    },
  });
  export const paneOverflowMenuWrap = style({
    position: "relative",
    height: "100%",
    display: "flex",
  });
  export const compactIconButton = style({
    boxSizing: "border-box !important",
    height: "100% !important",
    minHeight: "0 !important",
    minWidth: "28px !important",
    width: "28px !important",
    // Share the row with the grip even in a nested, quarter-width column.
    "@container workbench-pane (max-width: 120px)": {
      minWidth: "0 !important",
      width: "calc(25cqi - 2px) !important",
    },
    borderColor: "transparent !important",
    selectors: {
      "&:hover": {
        borderColor: "transparent !important",
        backgroundColor: "rgb(255 255 255 / 0.24) !important",
        color: "var(--rieul-text-primary) !important",
      },
    },
    borderRadius: "var(--rieul-radius-sm) !important",
    backgroundColor: "transparent !important",
    padding: "0 !important",
    color: "var(--rieul-text-tertiary) !important",
  });
  export const standaloneButton = style({
    borderRadius: "4px !important",
  });
  export const paneOverflowMenu = style({
    width: "212px",
    maxHeight: "min(440px,90dvh)",
    overflowY: "auto",
  });
  export const menuDivider = style({
    height: "1px",
    backgroundColor: theme.borderLight,
    margin: "2px 6px",
  });
  export const target = style({
    display: "flex",
    alignItems: "center",
    minWidth: "0",
    gap: "7px",
    fontSize: "12px",
    fontWeight: 700,
    padding: "7px 8px",
    color: theme.textSecondary,
  });
  export const targetName = style({
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    minWidth: "0",
  });
  export const destination = style({
    height: "44px !important",
    minWidth: "0",
  });
  export const destinationDetail = style({
    display: "block",
    overflow: "hidden",
    textOverflow: "ellipsis",
    fontSize: "11px",
    color: theme.textSecondary,
  });
  export const workbenchPaneBody = style({
    selectors: {
      "&::before": {
        pointerEvents: "none",
        position: "absolute",
        zIndex: 4,
        borderWidth: "2px",
        borderColor: theme.accent,
        backgroundColor: theme.accentOverlay,
        opacity: 0,
        content: "''",
      },
      "&.tab-split-bottom::before": {
        bottom: "0",
        left: "0",
        right: "0",
        height: "50%",
        opacity: 1,
      },
      "&.tab-split-left::before": {
        bottom: "0",
        left: "0",
        top: "0",
        width: "50%",
        opacity: 1,
      },
      "&.tab-split-right::before": {
        bottom: "0",
        right: "0",
        top: "0",
        width: "50%",
        opacity: 1,
      },
      "&.tab-split-top::before": {
        left: "0",
        right: "0",
        top: "0",
        height: "50%",
        opacity: 1,
      },
    },
    position: "relative",
    height: "100%",
    minHeight: "0",
    minWidth: "0",
    width: "100%",
    overflow: "hidden",
    borderWidth: "1px",
    borderTopWidth: "0",
    borderColor: "rgb(255 255 255 / 0.58)",
    borderRadius: "0 0 12px 12px",
    backgroundColor: "transparent",
    "@media (max-width: 680px)": {
      borderLeftWidth: "0px",
      borderRightWidth: "0px",
      borderBottomWidth: "0px",
      borderRadius: "0",
    },
  });
  export const recoveryNotice = style({
    position: "absolute",
    bottom: "10px",
    left: "50%",
    transform: "translateX(-50%)",
    zIndex: 12,
    pointerEvents: "none",
    borderRadius: "999px",
    display: "flex",
    alignItems: "center",
    gap: "6px",
    color: theme.warning,
    backgroundColor: theme.warningSoft,
    boxShadow: "0 2px 12px rgb(0 0 0 / .12)",
    padding: "6px 11px",
    fontSize: "12px",
    fontWeight: 650,
    maxWidth: "calc(100% - 12px)",
    overflow: "hidden",
    "@media (prefers-reduced-motion: no-preference)": {
      selectors: { "& svg": { animation: "spin 1.4s linear infinite" } },
    },
  });
  export const workbenchTabPage = style({
    position: "relative",
    container: "workbench-tab-page / inline-size",
    display: "block",
    selectors: {
      "&[hidden]": {
        display: "none",
      },
    },
    height: "100%",
    minHeight: "0",
    minWidth: "0",
    width: "100%",
    overflow: "hidden",
  });
  export const floatingMenu = style({
    zIndex: 30,
    width: "212px",
    maxHeight: "min(440px,90dvh)",
    overflowY: "auto",
  });
  export const div = style({
    display: "flex",
    justifyContent: "flex-end",
    gap: "0.5rem",
  });
}
