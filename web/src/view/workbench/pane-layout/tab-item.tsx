import { focusRing, glass } from "iu";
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
      active() && glass,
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
            <button
              data-tab-drag
              type="button"
              role="tab"
              {...styles.workbenchTabButton({ className: focusRing })}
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
            </button>
            <button
              type="button"
              {...styles.workbenchTabClose({
                className: "tab-close " + focusRing,
              })}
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
                <X size={11} />
              )}
            </button>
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
    "@media (prefers-reduced-motion: no-preference)": {
      transition:
        "background-color 140ms, box-shadow 140ms, border-color 140ms",
    },
    selectors: {
      "&.active": {
        boxShadow: "0 2px 7px rgba(18,25,38,.09)",
        borderColor: "rgb(255 255 255 / 0.74)",
        backgroundColor: "rgba(255, 255, 255, 0.78)",
      },
      "&::before": {
        pointerEvents: "none",
        position: "absolute",
        bottom: "4px",
        left: "0",
        top: "4px",
        zIndex: 2,
        width: "2px",
        borderRadius: "9999px",
        backgroundColor: "transparent",
        content: "''",
      },
      "&::after": {
        pointerEvents: "none",
        position: "absolute",
        bottom: "4px",
        right: "0",
        top: "4px",
        zIndex: 2,
        width: "2px",
        borderRadius: "9999px",
        backgroundColor: "transparent",
        content: "''",
      },
      "&:not(.active):hover": {
        borderColor: "rgb(255 255 255 / 0.42)",
        backgroundColor: "rgb(255 255 255 / 0.24)",
      },
      "&.drop-after::after": {
        backgroundColor: theme.accent,
      },
      "&.drop-before::before": {
        backgroundColor: theme.accent,
      },
      "&:not(.active)": {
        color: theme.textTertiary,
      },
      "&.active>button": {
        color: theme.textPrimary,
      },
      "&.dragging": {
        opacity: 0.48,
      },
    },
    position: "relative",
    boxSizing: "border-box",
    height: "var(--iu-row-height)",
    maxWidth: "206px",
    minWidth: "136px",
    display: "flex",
    flex: "0 0 auto",
    alignItems: "center",
    borderWidth: "1px",
    borderColor: "transparent",
    borderRadius: "999px",
    backgroundColor: "transparent",
    lineHeight: 1,
    "@media (max-width: 680px)": {
      maxWidth: "min(100%,148px)",
      minWidth: "min(100%,72px)",
    },
  });
  export const workbenchTabButton = style({
    WebkitTouchCallout: "none",
    WebkitUserSelect: "none",
    fontFamily: "inherit",
    touchAction: "manipulation",
    height: "100%",
    minHeight: "0",
    minWidth: "0",
    display: "inline-flex",
    flex: "1 1 auto",
    cursor: "grab",
    selectors: {
      "&:active": {
        cursor: "grabbing",
      },
      "&:hover": {
        backgroundColor: "transparent",
      },
    },
    userSelect: "none",
    WebkitAppearance: "none",
    appearance: "none",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: "8px",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    borderWidth: "0px",
    borderRadius: "999px",
    outlineOffset: "-2px",
    backgroundColor: "transparent",
    paddingLeft: "11px",
    paddingRight: "8px",
    color: theme.textSecondary,
    fontWeight: 640,
    lineHeight: 1,
    "@media (max-width: 680px)": {
      gap: "5px",
      paddingLeft: "8px",
      paddingRight: "4px",
    },
  });
  export const workbenchTabClose = style({
    marginLeft: "auto",
    marginRight: "6px",
    height: "18px",
    minHeight: "18px",
    minWidth: "18px",
    width: "18px",
    display: "inline-flex",
    flex: "0 0 auto",
    WebkitAppearance: "none",
    appearance: "none",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: "0px",
    borderRadius: "9999px",
    backgroundColor: "transparent",
    selectors: {
      "&:hover": {
        backgroundColor: "rgba(58, 74, 96, 0.12)",
        color: theme.textPrimary,
      },
      ".group.active &": {
        opacity: 0.78,
      },
      ".group:hover &": {
        opacity: 1,
      },
    },
    padding: "0",
    color: theme.textSecondary,
    opacity: 0.48,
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
