import { Button, glass } from "iu";
import { style, theme } from "../../../zyzz.config.ts";
import type { Accessor } from "solid-js";
import type {
  TabDropPosition,
  WorkbenchTab,
} from "../../../state/workbench.ts";
import { createMemo, Show } from "solid-js";

import { useBunja } from "bunja/solid";
import { recoveryOf } from "../../../state/types.ts";
import { KeyRound, Loader2, WifiOff, X } from "../../../solid/icons.tsx";
import { MachineIcon } from "../../machine-icon.tsx";
import { rpcSessionBunja } from "../../../state/rpc-session.ts";
import { machineBunja } from "../../../state/machine-store.ts";
import { MachineProvider } from "../../../state/machine.tsx";
import { WorkbenchTabIdContext } from "../../../state/workbench-context.ts";
import {
  displayName,
  explorerNavigationBunja,
  pathCrumbs,
} from "../../../state/explorer.ts";
import { workbenchBunja, workbenchTabBunja } from "../../../state/workbench.ts";
import { className } from "../../class-name.ts";
interface WorkbenchTabItemProps {
  dragging: boolean;
  dropPosition?: TabDropPosition;
  nodeId: string;
  paneActive: boolean;
  onClose: () => void;
  onContextMenu: (tab: WorkbenchTab, event: MouseEvent) => void;
}

export function WorkbenchTabItem(props: WorkbenchTabItemProps) {
  const tabState = useBunja(workbenchTabBunja);
  const tab = () => tabState().tab();
  const active = () => tabState().active();
  const dirty = () => tabState().dirty();
  const label = useWorkbenchTabLabel(tab);
  const machine = useBunja(machineBunja);
  const session = useBunja(rpcSessionBunja);
  const issue = createMemo(() => {
    if (!machine().machine()) return "offline";
    const info = session().daemonInfo();
    if (info.phase === "error" && info.needsPairing) return "pairing";
    const connection = session().connection();
    if (recoveryOf(connection)) return "recovering";
    return connection.phase === "offline" ? "offline" : undefined;
  });
  const issueLabel = () => {
    switch (issue()) {
      case "recovering":
        return "Reconnecting…";
      case "pairing":
        return "Pairing required";
      case "offline":
        return "Offline";
    }
  };
  const machineName = () => machine().machine()?.name ?? tab()?.machineId;
  const tabClassName = createMemo(() =>
    className(
      styles.workbenchTab({ className: "workbench-tab group" }).class,
      active() && "active",
      active() && props.paneActive && styles.activePaneTab().class,
      props.dragging && "dragging",
      props.dropPosition === "before" && "drop-before",
      props.dropPosition === "after" && "drop-after",
    ),
  );
  const currentTabId = createMemo(() => tabState().tabId);
  return (
    <>
      {(() => {
        if (!tab()) return null;
        function handleContextMenu(event: MouseEvent) {
          if (!tab()) return;
          if (isCoarsePointer()) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          props.onContextMenu(tab()!, event);
        }
        return (
          <div
            class={tabClassName()}
            data-pane-id={tabState().paneId()}
            data-tab-machine={tab()?.machineId}
            data-tab-id={currentTabId()}
            onContextMenu={handleContextMenu}
          >
            <span
              aria-hidden="true"
              class={[styles.tabSurface().class, active() && glass]}
            />
            <Button
              padding="custom"
              variant="ghost"
              data-tab-drag
              type="button"
              role="tab"
              class={styles.workbenchTabButton().class}
              aria-selected={active() ? "true" : "false"}
              onClick={() => tabState().selectTab()}
              title={machineName() + " · " + label()}
              aria-description={
                issue() ? machineName() + " · " + issueLabel() : machineName()
              }
            >
              <MachineIcon machine={machine().machine()} size={14} />
              <span {...styles.workbenchTabTitle()}>{label()}</span>
              {issue() ? (
                <span
                  {...styles.offline()}
                  aria-hidden="true"
                  title={issueLabel()}
                >
                  {issue() === "recovering" ? (
                    <Loader2 size={12} className={styles.retrying().class} />
                  ) : issue() === "pairing" ? (
                    <KeyRound size={11} />
                  ) : (
                    <WifiOff size={11} />
                  )}
                </span>
              ) : null}
            </Button>
            <Button
              padding="custom"
              variant="ghost"
              class={styles.workbenchTabClose({ className: "tab-close" }).class}
              draggable={false}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={() => props.onClose()}
              title={
                dirty()
                  ? "Unsaved changes"
                  : tab()?.tool === "terminal"
                    ? "Close terminal on " + machineName()
                    : "Close tab"
              }
              aria-description={machineName()}
              aria-label={
                dirty()
                  ? `Close ${label()} with unsaved changes`
                  : `Close ${label()}`
              }
            >
              {dirty() ? (
                <span {...styles.span()} aria-hidden="true" />
              ) : (
                <X size={13} />
              )}
            </Button>
          </div>
        );
      })()}
    </>
  );
}
// The move menu identifies the destination by its active tab, including a
// Files tab's current directory or document.
export function PaneTargetLabel(props: { paneId: string }) {
  const workbench = useBunja(workbenchBunja);
  const tabId = createMemo(
    () =>
      workbench()
        .panes()
        .find((pane) => pane.id === props.paneId)?.activeTabId,
  );
  return (
    <Show when={tabId()} keyed>
      {(id) => (
        <WorkbenchTabIdContext value={id}>
          <MachineProvider id={workbench().locations().get(id)?.tab.machineId}>
            <TabDescription />
          </MachineProvider>
        </WorkbenchTabIdContext>
      )}
    </Show>
  );
}

function TabDescription() {
  const machine = useBunja(machineBunja);
  const tab = useBunja(workbenchTabBunja);
  const label = useWorkbenchTabLabel(() => tab().tab());
  return (
    <>
      {machine().machine()?.name ?? "Machine unavailable"} · {label()}
    </>
  );
}

function useWorkbenchTabLabel(
  tab: Accessor<WorkbenchTab | undefined>,
): Accessor<string> {
  const navigation = useBunja(explorerNavigationBunja);
  const currentPath = () => navigation().currentPath();
  const openedFile = () => navigation().openedFile();
  const specialLocation = () => navigation().specialLocation();
  return createMemo(() => {
    if (!tab()) return "Files";
    if (tab()!.tool === "files") {
      if (specialLocation() === "trash") return "Trash";
      return openedFile()
        ? displayName(openedFile()!)
        : folderNameFromPath(currentPath());
    }
    if (tab()!.tool === "processes") {
      return tab()!.processDetailPid === undefined ? "Processes" : tab()!.title;
    }
    if (tab()!.tool === "windows") {
      return tab()!.windowDetailId === undefined ? "Windows" : tab()!.title;
    }
    return tab()!.title;
  });
}
function folderNameFromPath(path?: string): string {
  const crumbs = pathCrumbs(path);
  return crumbs[crumbs.length - 1]?.label ?? "Files";
}
function isCoarsePointer(): boolean {
  return (
    typeof globalThis.matchMedia === "function" &&
    globalThis.matchMedia("(pointer: coarse)").matches
  );
}

namespace styles {
  export const workbenchTab = style({
    position: "relative",
    isolation: "isolate",
    display: "flex",
    flex: "0 0 auto",
    alignItems: "center",
    height: "var(--iu-row-height)",
    maxWidth: "min(15em,100%)",
    borderRadius: "999px",
    color: theme.textSecondary,
    selectors: {
      "&.active": { color: theme.textPrimary },
      "&.dragging": { opacity: 0.5 },
      "&.drop-before::before, &.drop-after::before": {
        content: "''",
        position: "absolute",
        top: "2px",
        bottom: "2px",
        left: "0",
        width: "2px",
        backgroundColor: theme.accent,
        pointerEvents: "none",
      },
      "&.drop-after::before": { left: "auto", right: "0" },
    },
  });
  export const tabSurface = style({
    position: "absolute",
    inset: "2px 0",
    borderRadius: "inherit",
    pointerEvents: "none",
    zIndex: -1,
    selectors: {
      ".group.active &": {
        boxShadow: "0 1px 3px rgba(18,25,38,.12)",
        border: "none",
      },
      ".group:not(.active):hover &": { backgroundColor: "rgba(38,54,74,.08)" },
    },
    "@media (prefers-reduced-motion: no-preference)": {
      transition: "background-color 140ms,box-shadow 140ms",
    },
  });
  export const workbenchTabButton = style({
    flex: "1 1 auto",
    height: "100%",
    gap: ".475em",
    padding: "0 .375em 0 .875em",
    color: "inherit",
    fontSize: "12.5px",
    fontWeight: 525,
    lineHeight: 1.35,
    borderRadius: "inherit",
    border: "none",
    outlineOffset: "-2px",
    overflow: "hidden",
    cursor: "grab",
    touchAction: "pan-x",
    WebkitTouchCallout: "none",
    userSelect: "none",
    selectors: {
      "&:hover": { backgroundColor: "transparent" },
      "&:active": { cursor: "grabbing" },
      "& > :not(span), & > :first-child": { flexShrink: 0 },
    },
    "@media (max-width:680px)": { paddingLeft: "8px", gap: "4px" },
  });
  export const workbenchTabClose = style({
    flex: "none",
    width: "22px",
    height: "22px",
    marginRight: ".2em",
    padding: "0",
    borderRadius: "inherit",
    border: "none",
    color: "inherit",
    opacity: 0.64,
    outlineOffset: "-2px",
    selectors: { "&:hover, &:focus-visible": { opacity: 1 } },
    "@media (pointer: coarse)": { width: "32px", height: "100%" },
  });
  export const retrying = style({
    color: theme.warning,
    "@media (prefers-reduced-motion: no-preference)": {
      animation: "spin 1.4s linear infinite",
    },
  });
  export const offline = style({
    display: "inline-flex",
    flex: "0 0 auto",
    color: theme.danger,
  });
  export const workbenchTabTitle = style({
    minWidth: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  });
  export const activePaneTab = style({
    zIndex: 8,
  });
  export const span = style({
    display: "block",
    width: "6px",
    height: "6px",
    borderRadius: "9999px",
    backgroundColor: theme.textTertiary,
  });
}
