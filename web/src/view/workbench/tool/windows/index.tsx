import { Button, DataList, EmptyState, Spinner, Table, Toolbar } from "iu";
import {
  SystemTool,
  rowAction,
  styles as layout,
} from "../daemon/system-layout.tsx";
import { DaemonTrail, type DaemonPage } from "../daemon/trail.tsx";
import { style } from "../../../../zyzz.config.ts";
import type {
  WindowDetail,
  WindowDetailEvent,
  WindowsTableEvent,
} from "../../../../protocol/generated/rpc.ts";
import { createSignal, createMemo, createEffect } from "solid-js";

import { useBunja } from "bunja/solid";
import { AppWindow, HardDrive, KeyRound } from "../../../../solid/icons.tsx";
import { recoveryOf, type ConnectionState } from "../../../../state/types.ts";
import {
  subscribeRpc,
  type SubscriptionSession,
} from "../../../../state/rpc-recovery.ts";
import { RpcError } from "../../../../protocol/client.ts";
import {
  ProcId,
  subscribeWindowDetailProc,
  subscribeWindowsProc,
  type WindowInfo,
} from "../../../../protocol/generated/rpc.ts";
import { machineModalBunja } from "../../../../state/machine-modal.ts";
import { machineBunja } from "../../../../state/machine-store.ts";
import { rpcSessionBunja } from "../../../../state/rpc-session.ts";
import { workbenchTabBunja } from "../../../../state/workbench.ts";
import { ProcessIcon, useProcessIcons } from "../process-icons.tsx";
interface WindowsState {
  message?: string;
  phase: "idle" | "loading" | "stale" | "ready" | "error" | "unavailable";
  rows: WindowInfo[];
}
interface WindowsRpcSession extends SubscriptionSession {
  connection: () => ConnectionState;
}
interface WindowDetailState {
  detail?: WindowDetail;
  message?: string;
  phase: "idle" | "loading" | "ready" | "error" | "unavailable";
}

export function WindowsTool(props: { onOpenDaemon?: () => void } = {}) {
  const machineModal = useBunja(machineModalBunja);
  const machineState = useBunja(machineBunja);
  const rpcSession = useBunja(rpcSessionBunja);
  const tabState = useBunja(workbenchTabBunja);
  const machine = () => machineState().machine();
  const hasMachine = createMemo(() => !!machine());
  const isPaired = createMemo(() => machineState().isPaired());
  const daemonInfo = () => rpcSession().daemonInfo();
  const readyDaemonInfo = createMemo(() => {
    const value = daemonInfo();
    return value.phase === "ready" ? value.daemonInfo : undefined;
  });
  const tab = () => tabState().tab();
  const selectedWindowId = createMemo(() => tab()?.windowDetailId);
  const windowListSupported = createMemo(
    () =>
      daemonInfo().phase === "ready" &&
      readyDaemonInfo()!.supportedProcIds.includes(ProcId.SubscribeWindows),
  );
  const windowDetailSupported = createMemo(
    () =>
      daemonInfo().phase === "ready" &&
      readyDaemonInfo()!.supportedProcIds.includes(
        ProcId.SubscribeWindowDetail,
      ),
  );
  const breadcrumb = () => (
    <WindowsBreadcrumb
      selectedWindowId={selectedWindowId()}
      onOpenDaemon={props.onOpenDaemon}
      onOpenRoot={() => tabState().setWindowDetailId(undefined)}
    />
  );
  return (
    <>
      {(() => {
        if (!hasMachine()) {
          return (
            <SystemTool>
              {props.onOpenDaemon ? breadcrumb() : null}
              <EmptyState
                class={layout.empty().class}
                icon={<HardDrive size={28} />}
                title="Machine unavailable"
              />
            </SystemTool>
          );
        }
        if (!isPaired()) {
          return (
            <SystemTool>
              {props.onOpenDaemon ? breadcrumb() : null}
              <EmptyState
                class={layout.empty().class}
                icon={<KeyRound size={28} />}
                title="Pairing required"
                actions={
                  <Button
                    onClick={() =>
                      machineModal().openPairMachineModal(machine()!.id)
                    }
                  >
                    <KeyRound size={16} />
                    Pair
                  </Button>
                }
              />
            </SystemTool>
          );
        }
        return (
          <SystemTool>
            {breadcrumb()}
            {selectedWindowId() === undefined ? (
              <WindowListView
                instanceId={readyDaemonInfo()?.instanceId}
                daemonInfoPhase={daemonInfo().phase}
                machineId={machine()!.id}
                rpcSession={rpcSession()}
                supported={windowListSupported()}
                onOpenWindow={(window) => {
                  if (props.onOpenDaemon)
                    tabState().setWindowDetailId(window.windowId);
                  else
                    tabState().openRelatedTab({
                      tool: "windows",
                      title: windowTitle(window),
                      windowDetailId: window.windowId,
                    });
                }}
              />
            ) : (
              <WindowDetailView
                daemonInfoPhase={daemonInfo().phase}
                machineId={machine()!.id}
                onOpenProcess={(pid) => {
                  if (props.onOpenDaemon)
                    tabState().setDaemonManagementPage("processes", pid);
                  else
                    tabState().openRelatedTab({
                      tool: "processes",
                      processDetailPid: pid,
                      title: `PID ${pid}`,
                    });
                }}
                rpcSession={rpcSession()}
                supported={windowDetailSupported()}
                windowId={selectedWindowId()!}
              />
            )}
          </SystemTool>
        );
      })()}
    </>
  );
}
interface WindowsBreadcrumbProps {
  selectedWindowId?: string;
  onOpenDaemon?: () => void;
  onOpenRoot: () => void;
}
function WindowsBreadcrumb(props: WindowsBreadcrumbProps) {
  return (
    <>
      {(() => {
        const items: DaemonPage[] = [];
        if (props.onOpenDaemon)
          items.push({ label: "Daemon", onClick: props.onOpenDaemon });
        items.push({
          label: "Windows",
          onClick:
            props.selectedWindowId === undefined ? undefined : props.onOpenRoot,
        });
        if (props.selectedWindowId !== undefined)
          items.push({ label: "Details" });
        else if (!props.onOpenDaemon) items.push({ label: "Overview" });
        return (
          <Toolbar label="Daemon">
            <DaemonTrail label="Window location" items={items} />
          </Toolbar>
        );
      })()}
    </>
  );
}
interface WindowListViewProps {
  instanceId?: string;
  daemonInfoPhase: string;
  machineId: string;
  rpcSession: WindowsRpcSession;
  supported: boolean;
  onOpenWindow: (window: WindowInfo) => void;
}
function WindowListView(props: WindowListViewProps) {
  const icons = useProcessIcons();
  let lastInstance: string | undefined;
  const [state, setState] = createSignal<WindowsState>({
    phase: "idle",
    rows: [],
  });
  createEffect(
    createMemo(
      () =>
        [
          props.daemonInfoPhase,
          props.machineId,
          props.instanceId,
          props.rpcSession,
          props.supported,
          !!recoveryOf(props.rpcSession.connection()),
        ] as const,
      {
        equals: (a, b) =>
          a.length === b.length &&
          a.every((value, index) => Object.is(value, b[index])),
      },
    ),
    (
      [
        snapshotDaemonInfoPhase,
        machineId,
        instanceId,
        snapshotRpcSession,
        snapshotSupported,
        recovering,
      ],
      previous,
    ) => {
      const sameSource =
        previous?.[1] === machineId && previous[3] === snapshotRpcSession;

      if (snapshotDaemonInfoPhase === "error") {
        setState({
          message: "Daemon info unavailable",
          phase: "error",
          rows: [],
        });
        return;
      }
      if (snapshotDaemonInfoPhase !== "ready") {
        setState((current) =>
          sameSource &&
          (recovering || snapshotDaemonInfoPhase === "loading") &&
          (current.phase === "ready" || current.phase === "stale")
            ? { phase: "stale", rows: current.rows }
            : { phase: "loading", rows: [] },
        );
        return;
      }
      if (!snapshotSupported) {
        setState({
          message: "This daemon does not support window subscriptions.",
          phase: "unavailable",
          rows: [],
        });
        return;
      }
      const controller = new AbortController();
      setState((current) =>
        sameSource &&
        instanceId === lastInstance &&
        (current.phase === "stale" || current.phase === "ready")
          ? { phase: "stale", rows: current.rows }
          : { phase: "loading", rows: [] },
      );
      lastInstance = instanceId;
      void (async () => {
        try {
          for await (const event of subscribeRpc(
            snapshotRpcSession,
            subscribeWindowsProc,
            undefined,
            controller.signal,
            () =>
              setState((current) =>
                current.phase === "ready"
                  ? { ...current, phase: "stale" }
                  : current,
              ),
          )) {
            if (controller.signal.aborted) return;
            setState((current) => ({
              phase: "ready",
              rows: applyWindowsEvent(current.rows, event),
            }));
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          setState({
            message: err instanceof Error ? err.message : String(err),
            phase: "error",
            rows: [],
          });
        }
      })();
      return () => controller.abort();
    },
  );
  // Subscription patches must not replace the table's scroll container.
  const view = createMemo(() => {
    const phase = state().phase;
    return phase === "stale" ? "ready" : phase;
  });
  return (
    <>
      {(() => {
        if (view() === "loading" || view() === "idle") {
          return (
            <EmptyState
              class={layout.loading().class}
              icon={<Spinner />}
              title="Loading windows"
            />
          );
        }
        if (view() === "unavailable" || view() === "error") {
          return (
            <EmptyState
              class={layout.empty().class}
              icon={<AppWindow size={28} />}
              title={
                view() === "unavailable"
                  ? "Windows unavailable"
                  : "Failed to load windows"
              }
            >
              {state().message ? <p>{state().message}</p> : null}
            </EmptyState>
          );
        }
        return (
          <div {...layout.content()}>
            <Table
              interactive
              role="grid"
              aria-label="Windows"
              style={{ "min-width": "340px" }}
            >
              <thead>
                <tr>
                  <th scope="col">Title</th>
                  <th scope="col" style={{ width: "78px" }}>
                    PID
                  </th>
                  <th scope="col" style={{ width: "86px" }}>
                    State
                  </th>
                </tr>
              </thead>
              <tbody>
                {state().rows.length === 0 ? (
                  <tr>
                    <td colspan={3}>
                      <div {...layout.emptyRow()}>No windows</div>
                    </td>
                  </tr>
                ) : (
                  state().rows.map((window) => (
                    <tr
                      {...rowAction(
                        () =>
                          state().phase === "ready" &&
                          props.onOpenWindow(window),
                      )}
                    >
                      <td title={windowTitle(window)}>
                        <span {...layout.name()}>
                          <ProcessIcon icons={icons} pid={window.processId} />
                          {windowTitle(window)}
                        </span>
                      </td>
                      <td>{window.processId ?? ""}</td>
                      <td>{window.focused ? "Focused" : ""}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </Table>
            <footer {...layout.footer()}>
              {state().phase === "stale"
                ? "Reconnecting · Last snapshot · "
                : ""}
              {state().rows.length}{" "}
              {state().rows.length === 1 ? "window" : "windows"}
            </footer>
          </div>
        );
      })()}
    </>
  );
}
interface WindowDetailViewProps {
  daemonInfoPhase: string;
  machineId: string;
  onOpenProcess: (pid: number) => void;
  rpcSession: WindowsRpcSession;
  supported: boolean;
  windowId: string;
}
function WindowDetailView(props: WindowDetailViewProps) {
  const [state, setState] = createSignal<WindowDetailState>({
    phase: "idle",
  });
  createEffect(
    createMemo(
      () =>
        [
          props.daemonInfoPhase,
          props.machineId,
          props.rpcSession,
          props.supported,
          props.windowId,
        ] as const,
      {
        equals: (a, b) =>
          a.length === b.length &&
          a.every((value, index) => Object.is(value, b[index])),
      },
    ),
    ([
      snapshotDaemonInfoPhase,
      ,
      snapshotRpcSession,
      snapshotSupported,
      snapshotWindowId,
    ]) => {
      if (snapshotDaemonInfoPhase === "error") {
        setState({
          message: "Daemon info unavailable",
          phase: "error",
        });
        return;
      }
      if (snapshotDaemonInfoPhase !== "ready") {
        setState({
          phase: "loading",
        });
        return;
      }
      if (!snapshotSupported) {
        setState({
          message: "This daemon does not support window detail subscriptions.",
          phase: "unavailable",
        });
        return;
      }
      const controller = new AbortController();
      setState({
        phase: "loading",
      });
      void (async () => {
        try {
          for await (const event of subscribeRpc(
            snapshotRpcSession,
            subscribeWindowDetailProc,
            { windowId: snapshotWindowId },
            controller.signal,
            () =>
              setState({
                phase: "unavailable",
                message: "Reconnecting to window details…",
              }),
          )) {
            if (controller.signal.aborted) return;
            setState((current) => applyWindowDetailEvent(current, event));
            if (event.type === "closed") return;
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          setState(
            err instanceof RpcError && err.code === "notFound"
              ? windowNoLongerAvailable()
              : {
                  message: err instanceof Error ? err.message : String(err),
                  phase: "error",
                },
          );
        }
      })();
      return () => controller.abort();
    },
  );
  return (
    <>
      {(() => {
        if (state().phase === "loading" || state().phase === "idle") {
          return (
            <EmptyState
              class={layout.loading().class}
              icon={<Spinner />}
              title="Loading window"
            />
          );
        }
        if (state().phase === "unavailable" || state().phase === "error") {
          return (
            <EmptyState
              class={layout.empty().class}
              icon={<AppWindow size={28} />}
              title={
                state().phase === "unavailable"
                  ? "Window detail unavailable"
                  : "Failed to load window"
              }
            >
              {state().message ? <p>{state().message}</p> : null}
            </EmptyState>
          );
        }
        if (!state().detail) {
          return (
            <EmptyState
              class={layout.empty().class}
              icon={<AppWindow size={28} />}
              title="No window detail"
            />
          );
        }
        return (
          <div {...layout.content()}>
            <WindowDetailSummary
              detail={state().detail!}
              onOpenProcess={props.onOpenProcess}
            />
            <footer {...layout.footer()}>
              {state().detail!.info.windowId}
            </footer>
          </div>
        );
      })()}
    </>
  );
}
interface WindowDetailSummaryProps {
  detail: WindowDetail;
  onOpenProcess: (pid: number) => void;
}
function WindowDetailSummary(props: WindowDetailSummaryProps) {
  const _value = createMemo(() => props.detail);
  return (
    <>
      {(() => {
        return (
          <div {...layout.scroll()}>
            <div {...layout.body()}>
              <DataList
                items={[
                  {
                    label: "Title",
                    get value() {
                      return _value().info.title?.trim() || "Unknown";
                    },
                  },
                  {
                    label: "Window ID",
                    get value() {
                      return _value().info.windowId;
                    },
                  },
                  {
                    label: "PID",
                    get value() {
                      const pid = _value().info.processId;
                      return pid === undefined ? (
                        "Unknown"
                      ) : (
                        <span {...styles.inlineAction()}>
                          {pid}
                          <Button
                            onClick={() => props.onOpenProcess(pid)}
                            title={`Open process ${pid}`}
                          >
                            Open
                          </Button>
                        </span>
                      );
                    },
                  },
                  {
                    label: "Focused",
                    get value() {
                      return booleanLabel(_value().info.focused);
                    },
                  },
                ]}
              />
              <DataList
                items={[
                  {
                    label: "Visible",
                    get value() {
                      return booleanLabel(_value().state.visible);
                    },
                  },
                  {
                    label: "Minimized",
                    get value() {
                      return booleanLabel(_value().state.minimized);
                    },
                  },
                  {
                    label: "Maximized",
                    get value() {
                      return booleanLabel(_value().state.maximized);
                    },
                  },
                ]}
              />
              <DataList
                items={[
                  {
                    label: "X",
                    get value() {
                      return formatBoundsNumber(_value().bounds?.x);
                    },
                  },
                  {
                    label: "Y",
                    get value() {
                      return formatBoundsNumber(_value().bounds?.y);
                    },
                  },
                  {
                    label: "Width",
                    get value() {
                      return formatBoundsNumber(_value().bounds?.width);
                    },
                  },
                  {
                    label: "Height",
                    get value() {
                      return formatBoundsNumber(_value().bounds?.height);
                    },
                  },
                ]}
              />
            </div>
          </div>
        );
      })()}
    </>
  );
}
function applyWindowDetailEvent(
  current: WindowDetailState,
  event: WindowDetailEvent,
): WindowDetailState {
  switch (event.type) {
    case "snapshot":
      return {
        detail: event.detail,
        phase: "ready",
      };
    case "infoChanged":
      return current.detail
        ? {
            detail: {
              ...current.detail,
              info: event.info,
            },
            phase: "ready",
          }
        : current;
    case "stateChanged":
      return current.detail
        ? {
            detail: {
              ...current.detail,
              state: event.state,
            },
            phase: "ready",
          }
        : current;
    case "boundsChanged":
      return current.detail
        ? {
            detail: {
              ...current.detail,
              bounds: event.bounds,
            },
            phase: "ready",
          }
        : current;
    case "closed":
      return windowNoLongerAvailable();
  }
}
function windowNoLongerAvailable(): WindowDetailState {
  return {
    message: "Return to Windows to refresh the list.",
    phase: "unavailable",
  };
}
function applyWindowsEvent(
  currentRows: WindowInfo[],
  event: WindowsTableEvent,
): WindowInfo[] {
  if (event.type === "snapshot") {
    return sortedWindows(event.rows);
  }
  const rowsById = new Map(currentRows.map((row) => [row.windowId, row]));
  for (const windowId of event.removes) {
    rowsById.delete(windowId);
  }
  for (const row of event.upserts) {
    rowsById.set(row.windowId, row);
  }
  return sortedWindows([...rowsById.values()]);
}
function sortedWindows(rows: WindowInfo[]): WindowInfo[] {
  return [...rows].sort((a, b) => {
    const pidCompare = compareOptionalNumber(a.processId, b.processId);
    if (pidCompare !== 0) return pidCompare;
    const titleCompare = windowTitle(a).localeCompare(windowTitle(b));
    if (titleCompare !== 0) return titleCompare;
    return a.windowId.localeCompare(b.windowId);
  });
}
function compareOptionalNumber(
  left: number | undefined,
  right: number | undefined,
): number {
  if (left === right) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return left - right;
}
function windowTitle(window: WindowInfo): string {
  return (
    window.title?.trim() ||
    (window.processId === undefined
      ? "Untitled window"
      : `Untitled window (PID ${window.processId})`)
  );
}
function booleanLabel(value: boolean | undefined): string {
  if (value === undefined) return "Unknown";
  return value ? "Yes" : "No";
}
function formatBoundsNumber(value: number | undefined): string {
  return value === undefined ? "Unknown" : String(value);
}

namespace styles {
  export const inlineAction = style({
    display: "inline-flex",
    alignItems: "center",
    gap: "8px",
  });
}
