import {
  Alert,
  Button,
  Code,
  CopyButton,
  DataList,
  EmptyState,
  Heading,
  Separator,
  Spinner,
  Table,
  Toolbar,
} from "iu";
import {
  SystemTool,
  rowAction,
  styles as layout,
} from "../daemon/system-layout.tsx";
import { DaemonTrail, type DaemonPage } from "../daemon/trail.tsx";
import { style, theme } from "../../../../zyzz.config.ts";
import type {
  FsEntry,
  ProcessDetail,
  ProcessDetailEvent,
  ProcessModulesTableEvent,
  ProcessResourcesInUseTableEvent,
  ProcessSocketsInUseTableEvent,
  ProcessStatus,
  SocketEndpoint,
} from "../../../../protocol/generated/rpc.ts";
import type { WorkbenchProcessPage } from "../../../../state/workbench.ts";
import { createSignal, createMemo, createEffect } from "solid-js";

import { useBunja } from "bunja/solid";
import { nowBunja } from "../../../../state/now.ts";
import {
  Activity,
  CircleStop,
  CircuitBoard,
  Folder,
  Network,
  Router,
  HardDrive,
  KeyRound,
  X,
} from "../../../../solid/icons.tsx";
import {
  subscribeRpc,
  type SubscriptionSession,
} from "../../../../state/rpc-recovery.ts";
import { killProcess } from "../../../../protocol/generated/client.ts";
import {
  FsEntryKind,
  type ProcessInfo,
  type ProcessModuleInfo,
  ProcessModuleKind,
  type ProcessResourceInUseInfo,
  ProcessResourceInUseKind,
  type ProcessSocketInUseInfo,
  ProcId,
  subscribeProcessDetailProc,
  subscribeProcessModulesProc,
  subscribeProcessResourcesInUseProc,
  subscribeProcessSocketsInUseProc,
} from "../../../../protocol/generated/rpc.ts";
import { processesBunja } from "../../../../state/processes.ts";
import { machineModalBunja } from "../../../../state/machine-modal.ts";
import { machineBunja } from "../../../../state/machine-store.ts";
import { rpcSessionBunja } from "../../../../state/rpc-session.ts";
import {
  parentPath,
  writeExplorerDirectoryNavigationState,
  writeExplorerFileNavigationState,
} from "../../../../state/explorer.ts";
import { workbenchTabBunja } from "../../../../state/workbench.ts";
import { ProcessIcon, useProcessIcons } from "../process-icons.tsx";
interface ProcessesRpcSession extends SubscriptionSession {
  webTransport: () => Promise<WebTransport>;
}
interface ProcessDetailState {
  detail?: ProcessDetail;
  message?: string;
  phase: "idle" | "loading" | "ready" | "exited" | "error" | "unsupported";
}
interface ProcessResourcesInUseState {
  message?: string;
  phase: "idle" | "loading" | "ready" | "exited" | "error" | "unsupported";
  rows: ProcessResourceInUseInfo[];
}
interface ProcessSocketsInUseState {
  message?: string;
  phase: "idle" | "loading" | "ready" | "exited" | "error" | "unsupported";
  rows: ProcessSocketInUseInfo[];
}
interface ProcessModulesState {
  message?: string;
  phase: "idle" | "loading" | "ready" | "exited" | "error" | "unsupported";
  rows: ProcessModuleInfo[];
}
interface ProcessTreeNode {
  depth: number;
  process: ProcessInfo;
}

const pageLabels = {
  children: "Process tree",
  heldResources: "Resources in use",
  heldSockets: "Sockets in use",
  modules: "Modules",
} as const;

export function ProcessesTool(props: { onOpenDaemon?: () => void } = {}) {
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
  const selectedPid = createMemo(() => tab()?.processDetailPid);
  const selectedPage = createMemo(() =>
    selectedPid() === undefined ? undefined : (tab()?.processPage ?? "detail"),
  );
  function openProcess(process: ProcessInfo) {
    if (props.onOpenDaemon) tabState().setProcessDetailPid(process.pid);
    else
      tabState().openRelatedTab({
        tool: "processes",
        processDetailPid: process.pid,
        title: process.name || `PID ${process.pid}`,
      });
  }
  function openPage(processPage: Exclude<WorkbenchProcessPage, "detail">) {
    const pid = selectedPid();
    if (pid === undefined) return;
    tabState().openRelatedTab({
      tool: "processes",
      processDetailPid: pid,
      processPage,
      title: `${pageLabels[processPage]} · PID ${pid}`,
    });
  }
  const processDetailSupported = createMemo(
    () =>
      daemonInfo().phase === "ready" &&
      readyDaemonInfo()!.supportedProcIds.includes(
        ProcId.SubscribeProcessDetail,
      ),
  );
  const killProcessSupported = createMemo(
    () =>
      daemonInfo().phase === "ready" &&
      readyDaemonInfo()!.supportedProcIds.includes(ProcId.KillProcess),
  );
  const processResourcesInUseSupported = createMemo(
    () =>
      daemonInfo().phase === "ready" &&
      readyDaemonInfo()!.supportedProcIds.includes(
        ProcId.SubscribeProcessResourcesInUse,
      ),
  );
  const processSocketsInUseSupported = createMemo(
    () =>
      daemonInfo().phase === "ready" &&
      readyDaemonInfo()!.supportedProcIds.includes(
        ProcId.SubscribeProcessSocketsInUse,
      ),
  );
  const processModulesSupported = createMemo(
    () =>
      daemonInfo().phase === "ready" &&
      readyDaemonInfo()!.supportedProcIds.includes(
        ProcId.SubscribeProcessModules,
      ),
  );
  const backToWindow = createMemo(() => {
    const windowId = tab()?.processOriginWindowId;
    if (windowId === undefined || selectedPage() !== "detail") return undefined;
    return {
      label: "Back to window details",
      onClick: () => tabState().setDaemonManagementPage("windows", windowId),
    };
  });
  const breadcrumb = () => (
    <ProcessesBreadcrumb
      back={backToWindow()}
      selectedPid={selectedPid()}
      selectedPage={selectedPage()}
      onOpenProcess={() => tabState().setProcessPage("detail")}
      onOpenDaemon={props.onOpenDaemon}
      onOpenRoot={() => tabState().setProcessDetailPid(undefined)}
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
            {selectedPid() === undefined ? (
              <ProcessListView onOpenProcess={openProcess} />
            ) : selectedPage() === "heldResources" ? (
              <ProcessResourcesInUseView
                daemonInfoPhase={daemonInfo().phase}
                machineId={machine()!.id}
                onOpenPathResource={(resource) => {
                  const tabId = tabState().openRelatedTab({
                    tool: "files",
                    filesView: "roots",
                  });
                  if (!tabId) return;
                  writeProcessResourceFilesNavigationState(
                    machine()!.id,
                    tabId,
                    resource,
                  );
                }}
                pid={selectedPid()!}
                rpcSession={rpcSession()}
                supported={processResourcesInUseSupported()}
              />
            ) : selectedPage() === "heldSockets" ? (
              <ProcessSocketsInUseView
                daemonInfoPhase={daemonInfo().phase}
                machineId={machine()!.id}
                pid={selectedPid()!}
                rpcSession={rpcSession()}
                supported={processSocketsInUseSupported()}
              />
            ) : selectedPage() === "modules" ? (
              <ProcessModulesView
                daemonInfoPhase={daemonInfo().phase}
                machineId={machine()!.id}
                onOpenModulePath={(module) => {
                  const tabId = tabState().openRelatedTab({
                    tool: "files",
                    filesView: "roots",
                  });
                  if (!tabId) return;
                  writeProcessModuleFilesNavigationState(
                    machine()!.id,
                    tabId,
                    module,
                  );
                }}
                pid={selectedPid()!}
                rpcSession={rpcSession()}
                supported={processModulesSupported()}
              />
            ) : selectedPage() === "children" ? (
              <ProcessChildrenView
                onOpenProcess={openProcess}
                pid={selectedPid()!}
              />
            ) : (
              <ProcessDetailView
                daemonInfoPhase={daemonInfo().phase}
                machineId={machine()!.id}
                onShowChildren={() => openPage("children")}
                onShowResourcesInUse={() => openPage("heldResources")}
                onShowSocketsInUse={() => openPage("heldSockets")}
                onShowModules={() => openPage("modules")}
                pid={selectedPid()!}
                rpcSession={rpcSession()}
                modulesSupported={processModulesSupported()}
                killSupported={killProcessSupported()}
                resourcesSupported={processResourcesInUseSupported()}
                socketsSupported={processSocketsInUseSupported()}
                supported={processDetailSupported()}
              />
            )}
          </SystemTool>
        );
      })()}
    </>
  );
}
interface ProcessesBreadcrumbProps {
  back?: Required<DaemonPage>;
  selectedPage?: WorkbenchProcessPage;
  selectedPid?: number;
  onOpenDaemon?: () => void;
  onOpenProcess: () => void;
  onOpenRoot: () => void;
}
function ProcessesBreadcrumb(props: ProcessesBreadcrumbProps) {
  return (
    <>
      {(() => {
        const items: DaemonPage[] = [];
        if (props.onOpenDaemon)
          items.push({ label: "Daemon", onClick: props.onOpenDaemon });
        items.push({
          label: "Processes",
          onClick:
            props.selectedPid === undefined ? undefined : props.onOpenRoot,
        });
        if (props.selectedPid === undefined) {
          if (!props.onOpenDaemon) items.push({ label: "Overview" });
        } else {
          items.push({
            label: `PID ${props.selectedPid}`,
            onClick:
              props.selectedPage === "children" ||
              props.selectedPage === "heldResources" ||
              props.selectedPage === "heldSockets" ||
              props.selectedPage === "modules"
                ? props.onOpenProcess
                : undefined,
          });
          if (props.selectedPage && props.selectedPage !== "detail") {
            items.push({ label: pageLabels[props.selectedPage] });
          }
        }
        return (
          <Toolbar label="Daemon">
            <DaemonTrail
              label="Process location"
              items={items}
              back={props.back}
            />
          </Toolbar>
        );
      })()}
    </>
  );
}
function ProcessTableHead() {
  return (
    <thead>
      <tr>
        <th scope="col">Name</th>
        <th scope="col" style={{ width: "64px" }}>
          PID
        </th>
        <th scope="col" style={{ width: "64px" }}>
          PPID
        </th>
        <th scope="col" style={{ width: "85px" }}>
          Status
        </th>
      </tr>
    </thead>
  );
}
interface ProcessListViewProps {
  onOpenProcess: (process: ProcessInfo) => void;
}
function ProcessListView(props: ProcessListViewProps) {
  const icons = useProcessIcons();
  const _model = useBunja(processesBunja);
  const state = () => _model().state();
  // Subscription patches must not replace the table's scroll container.
  const view = createMemo(() => {
    const phase = state().phase;
    return phase === "stale" ? "ready" : phase;
  });
  return (
    <>
      {(() => {
        if (view() === "loading") {
          return (
            <EmptyState
              class={layout.loading().class}
              icon={<Spinner />}
              title="Loading processes"
            />
          );
        }
        if (view() === "unsupported" || view() === "error") {
          return (
            <EmptyState
              class={layout.empty().class}
              icon={<Activity size={28} />}
              title={
                view() === "unsupported"
                  ? "Processes unavailable"
                  : "Failed to load processes"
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
              aria-label="Processes"
              style={{ "min-width": "360px" }}
            >
              <ProcessTableHead />
              <tbody>
                {state().rows.length === 0 ? (
                  <tr>
                    <td colspan={4}>
                      <div {...layout.emptyRow()}>No processes</div>
                    </td>
                  </tr>
                ) : (
                  state().rows.map((process) => (
                    <tr
                      {...rowAction(
                        () =>
                          state().phase === "ready" &&
                          props.onOpenProcess(process),
                      )}
                    >
                      <td title={process.name}>
                        <span {...layout.name()}>
                          <ProcessIcon icons={icons} pid={process.pid} />
                          {process.name || "(unnamed)"}
                        </span>
                      </td>
                      <td>{process.pid}</td>
                      <td>{process.ppid ?? ""}</td>
                      <td>{processStatusLabel(process.status)}</td>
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
              {state().rows.length === 1 ? "process" : "processes"}
            </footer>
          </div>
        );
      })()}
    </>
  );
}
interface ProcessChildrenViewProps {
  onOpenProcess: (process: ProcessInfo) => void;
  pid: number;
}
function ProcessChildrenView(props: ProcessChildrenViewProps) {
  const icons = useProcessIcons();
  const _model2 = useBunja(processesBunja);
  const state = () => _model2().state();
  const tree = createMemo(() => buildProcessTreeNodes(state().rows, props.pid));
  // Subscription patches must not replace the table's scroll container.
  const view = createMemo(() => {
    const phase = state().phase;
    return phase === "stale" ? "ready" : phase;
  });
  return (
    <>
      {(() => {
        if (view() === "loading") {
          return (
            <EmptyState
              class={layout.loading().class}
              icon={<Spinner />}
              title="Loading child processes"
            />
          );
        }
        if (view() === "unsupported" || view() === "error") {
          return (
            <EmptyState
              class={layout.empty().class}
              icon={<Activity size={28} />}
              title={
                view() === "unsupported"
                  ? "Process tree unavailable"
                  : "Failed to load process tree"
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
              aria-label="Child process tree"
              style={{ "min-width": "360px" }}
            >
              <ProcessTableHead />
              <tbody>
                {tree().length === 0 ? (
                  <tr>
                    <td colspan={4}>
                      <div {...layout.emptyRow()}>No child processes</div>
                    </td>
                  </tr>
                ) : (
                  tree().map(({ depth, process }) => (
                    <tr
                      {...rowAction(
                        () =>
                          state().phase === "ready" &&
                          props.onOpenProcess(process),
                      )}
                    >
                      <td
                        title={process.name}
                        style={{
                          "padding-left": `calc(1rem + ${depth * 1.25}rem)`,
                        }}
                      >
                        <span {...layout.name()}>
                          <ProcessIcon icons={icons} pid={process.pid} />
                          {process.name || "(unnamed)"}
                        </span>
                      </td>
                      <td>{process.pid}</td>
                      <td>{process.ppid ?? ""}</td>
                      <td>{processStatusLabel(process.status)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </Table>
            <footer {...layout.footer()}>
              {tree().length} {tree().length === 1 ? "process" : "processes"}
            </footer>
          </div>
        );
      })()}
    </>
  );
}
interface ProcessDetailViewProps {
  daemonInfoPhase: string;
  killSupported: boolean;
  machineId: string;
  onShowChildren: () => void;
  onShowModules: () => void;
  onShowResourcesInUse: () => void;
  onShowSocketsInUse: () => void;
  pid: number;
  rpcSession: ProcessesRpcSession;
  modulesSupported: boolean;
  resourcesSupported: boolean;
  socketsSupported: boolean;
  supported: boolean;
}
function ProcessDetailView(props: ProcessDetailViewProps) {
  const owner = useBunja(machineBunja);
  const [state, setState] = createSignal<ProcessDetailState>({
    phase: "idle",
  });
  const [killPhase, setKillPhase] = createSignal<
    "idle" | "confirming" | "killing" | "error"
  >("idle");
  const [killError, setKillError] = createSignal<string>();
  // Keep the scroll container mounted across snapshots and incremental updates.
  const view = createMemo(() => {
    if (props.daemonInfoPhase !== "ready") return "loading";
    return state().detail ? "detail" : state().phase;
  });
  const showActions = createMemo(() => view() === "detail");
  async function killSelectedProcess() {
    setKillPhase("killing");
    setKillError(undefined);
    try {
      await killProcess(await props.rpcSession.webTransport(), {
        pid: props.pid,
      });
    } catch (err) {
      setKillError(err instanceof Error ? err.message : String(err));
      setKillPhase("error");
    }
  }
  createEffect(
    createMemo(
      () =>
        [
          props.daemonInfoPhase,
          props.machineId,
          props.pid,
          props.rpcSession,
          props.supported,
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
      snapshotPid,
      snapshotRpcSession,
      snapshotSupported,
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
          message: "This daemon does not support process detail subscriptions.",
          phase: "unsupported",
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
            subscribeProcessDetailProc,
            { pid: snapshotPid },
            controller.signal,
          )) {
            if (controller.signal.aborted) return;
            if (event.type === "exited") {
              setState((current) => ({
                ...current,
                phase: "exited",
              }));
              setKillPhase("idle");
              return;
            }
            setState((current) => applyProcessDetailEvent(current, event));
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          setState({
            message: err instanceof Error ? err.message : String(err),
            phase: "error",
          });
        }
      })();
      return () => {
        controller.abort();
      };
    },
  );
  createEffect(
    createMemo(() => [props.machineId, props.pid] as const, {
      equals: (a, b) =>
        a.length === b.length &&
        a.every((value, index) => Object.is(value, b[index])),
    }),
    () => {
      setKillPhase("idle");
      setKillError(undefined);
    },
  );
  return (
    <>
      {showActions() ? (
        <Toolbar label="Process actions" class={styles.actions().class}>
          <Button
            aria-label={pageLabels.children}
            variant="ghost"
            onClick={props.onShowChildren}
            title="Process tree (opens in a new tab)"
          >
            <Network size={16} />
            <span>{pageLabels.children}</span>
          </Button>
          <Button
            aria-label={pageLabels.heldResources}
            variant="ghost"
            disabled={!props.resourcesSupported}
            onClick={props.onShowResourcesInUse}
            title={
              props.resourcesSupported
                ? "Resources in use (opens in a new tab)"
                : "This daemon does not support resource usage subscriptions"
            }
          >
            <Folder size={15} />
            <span>{pageLabels.heldResources}</span>
          </Button>
          <Button
            aria-label={pageLabels.heldSockets}
            variant="ghost"
            disabled={!props.socketsSupported}
            onClick={props.onShowSocketsInUse}
            title={
              props.socketsSupported
                ? "Sockets in use (opens in a new tab)"
                : "This daemon does not support socket usage subscriptions"
            }
          >
            <Router size={15} />
            <span>{pageLabels.heldSockets}</span>
          </Button>
          <Button
            aria-label={pageLabels.modules}
            variant="ghost"
            disabled={!props.modulesSupported}
            onClick={props.onShowModules}
            title={
              props.modulesSupported
                ? "Modules (opens in a new tab)"
                : "This daemon does not support module subscriptions"
            }
          >
            <CircuitBoard size={15} />
            <span>{pageLabels.modules}</span>
          </Button>
          <Button
            disabled={
              !props.killSupported ||
              state().phase === "exited" ||
              killPhase() === "killing" ||
              killPhase() === "confirming"
            }
            onClick={() => setKillPhase("confirming")}
            title={
              props.killSupported
                ? "Forcefully terminate this process"
                : "This daemon does not support process termination"
            }
            variant="danger"
            padding="fit"
            aria-label="Kill process"
          >
            <CircleStop size={15} />
            <span>Kill process</span>
          </Button>
        </Toolbar>
      ) : null}
      {showActions() &&
      (killPhase() === "confirming" || killPhase() === "killing") ? (
        <div {...styles.processKillConfirm()}>
          <span {...styles.processKillMessage()}>
            Forcefully terminate PID {props.pid} on {owner().machine()?.name}?
          </span>
          <Button
            disabled={killPhase() === "killing"}
            onClick={() => setKillPhase("idle")}
            variant="ghost"
          >
            Cancel
          </Button>
          <Button
            disabled={killPhase() === "killing"}
            onClick={killSelectedProcess}
            variant="danger"
          >
            <CircleStop size={14} />
            {killPhase() === "killing" ? "Killing" : "Kill process"}
          </Button>
        </div>
      ) : killPhase() === "error" ? (
        <Alert urgent>{killError()}</Alert>
      ) : null}
      {(() => {
        if (view() === "loading") {
          return (
            <EmptyState
              class={layout.loading().class}
              icon={<Spinner />}
              title="Loading process"
            />
          );
        }
        if (view() === "unsupported" || view() === "error") {
          return (
            <EmptyState
              class={layout.empty().class}
              icon={<Activity size={28} />}
              title={
                view() === "unsupported"
                  ? "Process detail unavailable"
                  : "Failed to load process"
              }
            >
              {state().message ? <p>{state().message}</p> : null}
            </EmptyState>
          );
        }
        if (view() !== "detail") {
          return (
            <EmptyState
              class={layout.empty().class}
              icon={<Activity size={28} />}
              title="No process detail"
            />
          );
        }
        return (
          <div {...layout.content()}>
            <ProcessDetailSummary detail={state().detail!} />
            <footer {...layout.footer()}>
              {state().phase === "exited"
                ? "Process exited"
                : `PID ${state().detail!.info.pid}`}
            </footer>
          </div>
        );
      })()}
    </>
  );
}
function CopyableValue(props: { label: string; text?: string }) {
  return (
    <div {...styles.copyable()}>
      <Code>{props.text || "Unknown"}</Code>
      {props.text && (
        <CopyButton
          variant="ghost"
          padding="fit"
          aria-label={props.label}
          text={props.text}
        />
      )}
    </div>
  );
}

function ProcessDetailSummary(props: { detail: ProcessDetail }) {
  const now = useBunja(nowBunja);
  const nowMs = () => now().nowEverySecond();
  const _value = createMemo(() => props.detail);
  return (
    <>
      {(() => {
        return (
          <div {...layout.scroll()}>
            <div {...layout.body()}>
              <section>
                <Heading as="h3" size="sm" spacing="none">
                  Process information
                </Heading>
                <DataList
                  items={[
                    {
                      label: "Name",
                      get value() {
                        return <Code>{_value().info.name || "(unnamed)"}</Code>;
                      },
                    },
                    {
                      label: "PID",
                      get value() {
                        return <Code>{String(_value().info.pid)}</Code>;
                      },
                    },
                    {
                      label: "PPID",
                      get value() {
                        return (
                          <Code>
                            {_value().info.ppid === undefined
                              ? "None"
                              : String(_value().info.ppid)}
                          </Code>
                        );
                      },
                    },
                    {
                      label: "Status",
                      get value() {
                        return (
                          <Code>
                            {processStatusLabel(_value().info.status)}
                          </Code>
                        );
                      },
                    },
                    {
                      label: "Started",
                      get value() {
                        return (
                          <>
                            <Code>
                              {formatUnixTimestamp(
                                _value().metadata.startTimeUnix,
                              )}
                            </Code>
                            <span
                              {...styles.note()}
                            >{`Uptime ${formatProcessUptime(_value().metadata.startTimeUnix, nowMs())}`}</span>
                          </>
                        );
                      },
                    },
                    {
                      label: "Command",
                      get value() {
                        return (
                          <CopyableValue
                            label="Copy command"
                            text={_value().metadata.command.join(" ")}
                          />
                        );
                      },
                    },
                    {
                      label: "Executable",
                      get value() {
                        return (
                          <CopyableValue
                            label="Copy executable path"
                            text={_value().metadata.executablePath}
                          />
                        );
                      },
                    },
                    {
                      label: "CWD",
                      get value() {
                        return (
                          <CopyableValue
                            label="Copy CWD"
                            text={_value().metadata.cwd}
                          />
                        );
                      },
                    },
                  ]}
                />
              </section>
              <Separator />
              <section>
                <Heading as="h3" size="sm" spacing="none">
                  Resource usage
                </Heading>
                <ProcessResourceUsageTable usage={_value().usage} />
              </section>
            </div>
          </div>
        );
      })()}
    </>
  );
}
interface ProcessResourcesInUseViewProps {
  daemonInfoPhase: string;
  machineId: string;
  onOpenPathResource: (resource: ProcessResourceInUseInfo) => void;
  pid: number;
  rpcSession: ProcessesRpcSession;
  supported: boolean;
}
function ProcessResourcesInUseView(props: ProcessResourcesInUseViewProps) {
  const rowsRef = {
    current: [] as ProcessResourceInUseInfo[],
  };
  const [state, setState] = createSignal<ProcessResourcesInUseState>({
    phase: "idle",
    rows: [],
  });
  const [selectedResourceId, setSelectedResourceId] = createSignal<string>();
  const selectedResource = createMemo(() =>
    selectedResourceId() === undefined
      ? undefined
      : state().rows.find(
          (resource) => resource.resourceId === selectedResourceId(),
        ),
  );
  createEffect(
    createMemo(
      () =>
        [
          props.daemonInfoPhase,
          props.machineId,
          props.pid,
          props.rpcSession,
          props.supported,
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
      snapshotPid,
      snapshotRpcSession,
      snapshotSupported,
    ]) => {
      if (snapshotDaemonInfoPhase === "error") {
        rowsRef.current = [];
        setState({
          message: "Daemon info unavailable",
          phase: "error",
          rows: [],
        });
        return;
      }
      if (snapshotDaemonInfoPhase !== "ready") {
        rowsRef.current = [];
        setState({
          phase: "loading",
          rows: [],
        });
        return;
      }
      if (!snapshotSupported) {
        rowsRef.current = [];
        setState({
          message:
            "This daemon does not support process resource usage subscriptions.",
          phase: "unsupported",
          rows: [],
        });
        return;
      }
      const controller = new AbortController();
      setState((current) => ({
        ...current,
        phase: "loading",
      }));
      void (async () => {
        try {
          for await (const event of subscribeRpc(
            snapshotRpcSession,
            subscribeProcessResourcesInUseProc,
            { pid: snapshotPid },
            controller.signal,
          )) {
            if (controller.signal.aborted) return;
            if (event.type === "exited") {
              setState((current) => ({
                ...current,
                phase: "exited",
              }));
              return;
            }
            const rows = applyProcessResourcesInUseEvent(
              rowsRef.current,
              event,
            );
            rowsRef.current = rows;
            setState({
              phase: "ready",
              rows,
            });
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          rowsRef.current = [];
          setState({
            message: err instanceof Error ? err.message : String(err),
            phase: "error",
            rows: [],
          });
        }
      })();
      return () => {
        controller.abort();
      };
    },
  );
  createEffect(
    createMemo(() => [selectedResourceId(), state().rows] as const, {
      equals: (a, b) =>
        a.length === b.length &&
        a.every((value, index) => Object.is(value, b[index])),
    }),
    ([snapshotSelectedResourceId, snapshotStateRows]) => {
      if (snapshotSelectedResourceId === undefined) return;
      if (
        snapshotStateRows.some(
          (resource) => resource.resourceId === snapshotSelectedResourceId,
        )
      ) {
        return;
      }
      setSelectedResourceId(undefined);
    },
  );
  return (
    <>
      {(() => {
        if (state().phase === "loading" || props.daemonInfoPhase !== "ready") {
          return (
            <EmptyState
              class={layout.loading().class}
              icon={<Spinner />}
              title="Loading resources in use"
            />
          );
        }
        if (state().phase === "unsupported" || state().phase === "error") {
          return (
            <EmptyState
              class={layout.empty().class}
              icon={<Activity size={28} />}
              title={
                state().phase === "unsupported"
                  ? "Resources in use unavailable"
                  : "Failed to load resources in use"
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
              aria-label="Process resources in use"
              style={{ "min-width": "530px" }}
            >
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col" style={{ width: "115px" }}>
                    Kind
                  </th>
                  <th scope="col" style={{ width: "105px" }}>
                    Access
                  </th>
                  <th scope="col" style={{ width: "130px" }}>
                    ID
                  </th>
                </tr>
              </thead>
              <tbody>
                {state().rows.length === 0 ? (
                  <tr>
                    <td colspan={4}>
                      <div {...layout.emptyRow()}>No resources in use</div>
                    </td>
                  </tr>
                ) : (
                  state().rows.map((resource) => {
                    const canOpen = isPathProcessResource(resource);
                    const selected =
                      resource.resourceId === selectedResourceId();
                    return (
                      <tr
                        data-selected={selected ? "" : undefined}
                        aria-selected={selected ? "true" : "false"}
                        title={resource.name ?? resource.resourceId}
                        {...rowAction(
                          canOpen
                            ? () => props.onOpenPathResource(resource)
                            : undefined,
                          () =>
                            setSelectedResourceId((current) =>
                              current === resource.resourceId
                                ? undefined
                                : resource.resourceId,
                            ),
                        )}
                      >
                        <td>
                          <span {...layout.name()}>
                            {resource.name ?? resource.resourceId}
                          </span>
                        </td>
                        <td>{processResourceInUseKindLabel(resource.kind)}</td>
                        <td>{processResourceInUseAccessLabel(resource)}</td>
                        <td>{resource.resourceId}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </Table>
            {selectedResource() ? (
              <ProcessResourceInUseDetail
                resource={selectedResource()!}
                onClose={() => setSelectedResourceId(undefined)}
              />
            ) : null}
            <footer {...layout.footer()}>
              {state().phase === "exited"
                ? "Process exited"
                : `${state().rows.length} ${state().rows.length === 1 ? "resource" : "resources"}`}
            </footer>
          </div>
        );
      })()}
    </>
  );
}
interface ProcessSocketsInUseViewProps {
  daemonInfoPhase: string;
  machineId: string;
  pid: number;
  rpcSession: ProcessesRpcSession;
  supported: boolean;
}
function ProcessSocketsInUseView(props: ProcessSocketsInUseViewProps) {
  const rowsRef = {
    current: [] as ProcessSocketInUseInfo[],
  };
  const [state, setState] = createSignal<ProcessSocketsInUseState>({
    phase: "idle",
    rows: [],
  });
  createEffect(
    createMemo(
      () =>
        [
          props.daemonInfoPhase,
          props.machineId,
          props.pid,
          props.rpcSession,
          props.supported,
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
      snapshotPid,
      snapshotRpcSession,
      snapshotSupported,
    ]) => {
      if (snapshotDaemonInfoPhase === "error") {
        rowsRef.current = [];
        setState({
          message: "Daemon info unavailable",
          phase: "error",
          rows: [],
        });
        return;
      }
      if (snapshotDaemonInfoPhase !== "ready") {
        rowsRef.current = [];
        setState({
          phase: "loading",
          rows: [],
        });
        return;
      }
      if (!snapshotSupported) {
        rowsRef.current = [];
        setState({
          message:
            "This daemon does not support process socket usage subscriptions.",
          phase: "unsupported",
          rows: [],
        });
        return;
      }
      const controller = new AbortController();
      setState((current) => ({
        ...current,
        phase: "loading",
      }));
      void (async () => {
        try {
          for await (const event of subscribeRpc(
            snapshotRpcSession,
            subscribeProcessSocketsInUseProc,
            { pid: snapshotPid },
            controller.signal,
          )) {
            if (controller.signal.aborted) return;
            if (event.type === "exited") {
              setState((current) => ({
                ...current,
                phase: "exited",
              }));
              return;
            }
            const rows = applyProcessSocketsInUseEvent(rowsRef.current, event);
            rowsRef.current = rows;
            setState({
              phase: "ready",
              rows,
            });
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          rowsRef.current = [];
          setState({
            message: err instanceof Error ? err.message : String(err),
            phase: "error",
            rows: [],
          });
        }
      })();
      return () => {
        controller.abort();
      };
    },
  );
  return (
    <>
      {(() => {
        if (state().phase === "loading" || props.daemonInfoPhase !== "ready") {
          return (
            <EmptyState
              class={layout.loading().class}
              icon={<Spinner />}
              title="Loading sockets in use"
            />
          );
        }
        if (state().phase === "unsupported" || state().phase === "error") {
          return (
            <EmptyState
              class={layout.empty().class}
              icon={<Activity size={28} />}
              title={
                state().phase === "unsupported"
                  ? "Sockets in use unavailable"
                  : "Failed to load sockets in use"
              }
            >
              {state().message ? <p>{state().message}</p> : null}
            </EmptyState>
          );
        }
        return (
          <div {...layout.content()}>
            <Table
              role="grid"
              aria-label="Process sockets in use"
              style={{ "min-width": "540px" }}
            >
              <thead>
                <tr>
                  <th scope="col" style={{ width: "108px" }}>
                    Kind
                  </th>
                  <th scope="col">Local</th>
                  <th scope="col">Remote</th>
                  <th scope="col" style={{ width: "90px" }}>
                    Listening
                  </th>
                </tr>
              </thead>
              <tbody>
                {state().rows.length === 0 ? (
                  <tr>
                    <td colspan={4}>
                      <div {...layout.emptyRow()}>
                        <span>No sockets in use by PID {props.pid}</span>
                        <span>
                          Multi-process apps may keep sockets in a separate
                          network service process.
                        </span>
                      </div>
                    </td>
                  </tr>
                ) : (
                  state().rows.map((socket) => (
                    <tr title={socket.socketId}>
                      <td>{processSocketInUseKindLabel(socket.kind)}</td>
                      <td>
                        <span {...layout.name()}>
                          {socketEndpointLabel(socket.localEndpoint)}
                        </span>
                      </td>
                      <td>
                        <span {...layout.name()}>
                          {socketEndpointLabel(socket.remoteEndpoint)}
                        </span>
                      </td>
                      <td>{socketListeningLabel(socket.listening)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </Table>
            <footer {...layout.footer()}>
              {state().phase === "exited"
                ? "Process exited"
                : `${state().rows.length} ${state().rows.length === 1 ? "socket" : "sockets"}`}
            </footer>
          </div>
        );
      })()}
    </>
  );
}
interface ProcessModulesViewProps {
  daemonInfoPhase: string;
  machineId: string;
  onOpenModulePath: (module: ProcessModuleInfo) => void;
  pid: number;
  rpcSession: ProcessesRpcSession;
  supported: boolean;
}
function ProcessModulesView(props: ProcessModulesViewProps) {
  const rowsRef = {
    current: [] as ProcessModuleInfo[],
  };
  const [state, setState] = createSignal<ProcessModulesState>({
    phase: "idle",
    rows: [],
  });
  createEffect(
    createMemo(
      () =>
        [
          props.daemonInfoPhase,
          props.machineId,
          props.pid,
          props.rpcSession,
          props.supported,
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
      snapshotPid,
      snapshotRpcSession,
      snapshotSupported,
    ]) => {
      if (snapshotDaemonInfoPhase === "error") {
        rowsRef.current = [];
        setState({
          message: "Daemon info unavailable",
          phase: "error",
          rows: [],
        });
        return;
      }
      if (snapshotDaemonInfoPhase !== "ready") {
        rowsRef.current = [];
        setState({
          phase: "loading",
          rows: [],
        });
        return;
      }
      if (!snapshotSupported) {
        rowsRef.current = [];
        setState({
          message: "This daemon does not support process module subscriptions.",
          phase: "unsupported",
          rows: [],
        });
        return;
      }
      const controller = new AbortController();
      setState((current) => ({
        ...current,
        phase: "loading",
      }));
      void (async () => {
        try {
          for await (const event of subscribeRpc(
            snapshotRpcSession,
            subscribeProcessModulesProc,
            { pid: snapshotPid },
            controller.signal,
          )) {
            if (controller.signal.aborted) return;
            if (event.type === "exited") {
              setState((current) => ({
                ...current,
                phase: "exited",
              }));
              return;
            }
            const rows = applyProcessModulesEvent(rowsRef.current, event);
            rowsRef.current = rows;
            setState({
              phase: "ready",
              rows,
            });
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          rowsRef.current = [];
          setState({
            message: err instanceof Error ? err.message : String(err),
            phase: "error",
            rows: [],
          });
        }
      })();
      return () => {
        controller.abort();
      };
    },
  );
  return (
    <>
      {(() => {
        if (state().phase === "loading" || props.daemonInfoPhase !== "ready") {
          return (
            <EmptyState
              class={layout.loading().class}
              icon={<Spinner />}
              title="Loading modules"
            />
          );
        }
        if (state().phase === "unsupported" || state().phase === "error") {
          return (
            <EmptyState
              class={layout.empty().class}
              icon={<Activity size={28} />}
              title={
                state().phase === "unsupported"
                  ? "Modules unavailable"
                  : "Failed to load modules"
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
              aria-label="Process modules"
              style={{ "min-width": "700px" }}
            >
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col" style={{ width: "122px" }}>
                    Kind
                  </th>
                  <th scope="col" style={{ width: "145px" }}>
                    Base address
                  </th>
                  <th scope="col" style={{ width: "90px" }}>
                    Size
                  </th>
                  <th scope="col">Path</th>
                </tr>
              </thead>
              <tbody>
                {state().rows.length === 0 ? (
                  <tr>
                    <td colspan={5}>
                      <div {...layout.emptyRow()}>No modules</div>
                    </td>
                  </tr>
                ) : (
                  state().rows.map((module) => {
                    const canOpen =
                      module.path !== undefined && module.path.length > 0;
                    return (
                      <tr
                        title={module.path ?? module.name}
                        {...rowAction(
                          canOpen
                            ? () => props.onOpenModulePath(module)
                            : undefined,
                        )}
                      >
                        <td>
                          <span {...layout.name()}>{module.name}</span>
                        </td>
                        <td>{processModuleKindLabel(module.kind)}</td>
                        <td>{module.baseAddress ?? ""}</td>
                        <td>
                          {module.sizeBytes === undefined
                            ? ""
                            : formatBytes(module.sizeBytes)}
                        </td>
                        <td>
                          <span {...layout.name()}>{module.path ?? ""}</span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </Table>
            <footer {...layout.footer()}>
              {state().phase === "exited"
                ? "Process exited"
                : `${state().rows.length} ${state().rows.length === 1 ? "module" : "modules"}`}
            </footer>
          </div>
        );
      })()}
    </>
  );
}
interface ProcessResourceInUseDetailProps {
  onClose: () => void;
  resource: ProcessResourceInUseInfo;
}
function ProcessResourceInUseDetail(props: ProcessResourceInUseDetailProps) {
  return (
    <>
      {(() => {
        return (
          <div {...styles.resourcePanel()}>
            <Button
              variant="ghost"
              aria-label="Close resource detail"
              class={styles.close().class}
              onClick={props.onClose}
              title="Close resource detail"
            >
              <X size={14} />
            </Button>
            <DataList
              items={[
                {
                  label: "Name",
                  get value() {
                    return props.resource.name ?? "Unknown";
                  },
                },
                {
                  label: "Kind",
                  get value() {
                    return processResourceInUseKindLabel(props.resource.kind);
                  },
                },
                {
                  label: "Access",
                  get value() {
                    return (
                      processResourceInUseAccessLabel(props.resource) ||
                      "Unknown"
                    );
                  },
                },
                {
                  label: "State",
                  get value() {
                    return props.resource.deleted ? "Deleted" : "Active";
                  },
                },
                {
                  label: "Resource ID",
                  get value() {
                    return props.resource.resourceId;
                  },
                },
              ]}
            />
          </div>
        );
      })()}
    </>
  );
}
interface ProcessResourceUsageTableProps {
  usage: ProcessDetail["usage"];
}
function ProcessResourceUsageTable(props: ProcessResourceUsageTableProps) {
  return (
    <>
      {(() => {
        return (
          <DataList
            items={[
              {
                label: "CPU",
                get value() {
                  return (
                    <>
                      <Code>
                        {formatCpuUsagePercent(props.usage.cpuUsagePercent)}
                      </Code>
                      <span
                        {...styles.note()}
                      >{`Accumulated CPU time ${formatDurationMs(props.usage.accumulatedCpuTimeMs)}`}</span>
                    </>
                  );
                },
              },
              {
                label: "Memory",
                get value() {
                  return (
                    <>
                      <Code>{formatBytes(props.usage.memoryBytes)}</Code>
                      <span
                        {...styles.note()}
                      >{`Virtual ${formatBytes(props.usage.virtualMemoryBytes)}`}</span>
                    </>
                  );
                },
              },
              {
                label: "IO read",
                get value() {
                  return (
                    <>
                      <Code>{`${formatBytes(props.usage.ioUsage.readBytes)}/s`}</Code>
                      <span
                        {...styles.note()}
                      >{`Total ${formatBytes(props.usage.ioUsage.totalReadBytes)}`}</span>
                    </>
                  );
                },
              },
              {
                label: "IO written",
                get value() {
                  return (
                    <>
                      <Code>{`${formatBytes(props.usage.ioUsage.writtenBytes)}/s`}</Code>
                      <span
                        {...styles.note()}
                      >{`Total ${formatBytes(props.usage.ioUsage.totalWrittenBytes)}`}</span>
                    </>
                  );
                },
              },
            ]}
          />
        );
      })()}
    </>
  );
}
function applyProcessDetailEvent(
  current: ProcessDetailState,
  event: ProcessDetailEvent,
): ProcessDetailState {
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
            phase: current.phase === "exited" ? "exited" : "ready",
          }
        : current;
    case "metadataChanged":
      return current.detail
        ? {
            detail: {
              ...current.detail,
              metadata: event.metadata,
            },
            phase: current.phase === "exited" ? "exited" : "ready",
          }
        : current;
    case "usageChanged":
      return current.detail
        ? {
            detail: {
              ...current.detail,
              usage: event.usage,
            },
            phase: current.phase === "exited" ? "exited" : "ready",
          }
        : current;
    case "exited":
      return {
        ...current,
        phase: "exited",
      };
  }
}
function applyProcessResourcesInUseEvent(
  currentRows: ProcessResourceInUseInfo[],
  event: ProcessResourcesInUseTableEvent,
): ProcessResourceInUseInfo[] {
  if (event.type === "snapshot") {
    return sortedProcessResourcesInUse(event.rows);
  }
  if (event.type === "exited") {
    return currentRows;
  }
  const rowsById = new Map(currentRows.map((row) => [row.resourceId, row]));
  for (const resourceId of event.removes) {
    rowsById.delete(resourceId);
  }
  for (const row of event.upserts) {
    rowsById.set(row.resourceId, row);
  }
  return sortedProcessResourcesInUse([...rowsById.values()]);
}
function applyProcessSocketsInUseEvent(
  currentRows: ProcessSocketInUseInfo[],
  event: ProcessSocketsInUseTableEvent,
): ProcessSocketInUseInfo[] {
  if (event.type === "snapshot") {
    return sortedProcessSocketsInUse(event.rows);
  }
  if (event.type === "exited") {
    return currentRows;
  }
  const rowsById = new Map(currentRows.map((row) => [row.socketId, row]));
  for (const socketId of event.removes) {
    rowsById.delete(socketId);
  }
  for (const row of event.upserts) {
    rowsById.set(row.socketId, row);
  }
  return sortedProcessSocketsInUse([...rowsById.values()]);
}
function applyProcessModulesEvent(
  currentRows: ProcessModuleInfo[],
  event: ProcessModulesTableEvent,
): ProcessModuleInfo[] {
  if (event.type === "snapshot") {
    return sortedProcessModules(event.rows);
  }
  if (event.type === "exited") {
    return currentRows;
  }
  const rowsById = new Map(currentRows.map((row) => [row.moduleId, row]));
  for (const moduleId of event.removes) {
    rowsById.delete(moduleId);
  }
  for (const row of event.upserts) {
    rowsById.set(row.moduleId, row);
  }
  return sortedProcessModules([...rowsById.values()]);
}
function buildProcessTreeNodes(
  rows: ProcessInfo[],
  rootPid: number,
): ProcessTreeNode[] {
  const childrenByParent = new Map<number, ProcessInfo[]>();
  for (const row of rows) {
    if (row.ppid === undefined) continue;
    const children = childrenByParent.get(row.ppid);
    if (children === undefined) {
      childrenByParent.set(row.ppid, [row]);
    } else {
      children.push(row);
    }
  }
  for (const children of childrenByParent.values()) {
    children.sort(
      (a, b) => (a.name || "").localeCompare(b.name || "") || a.pid - b.pid,
    );
  }
  const tree: ProcessTreeNode[] = [];
  const visited = new Set<number>();
  const appendChildren = (parentPid: number, depth: number) => {
    const children = childrenByParent.get(parentPid) ?? [];
    for (const process of children) {
      if (visited.has(process.pid)) continue;
      visited.add(process.pid);
      tree.push({
        depth,
        process,
      });
      appendChildren(process.pid, depth + 1);
    }
  };
  appendChildren(rootPid, 0);
  return tree;
}
function sortedProcessResourcesInUse(
  rows: ProcessResourceInUseInfo[],
): ProcessResourceInUseInfo[] {
  return [...rows].sort(
    (a, b) =>
      processResourceInUseKindLabel(a.kind).localeCompare(
        processResourceInUseKindLabel(b.kind),
      ) ||
      (a.name ?? "").localeCompare(b.name ?? "") ||
      a.resourceId.localeCompare(b.resourceId),
  );
}
function sortedProcessSocketsInUse(
  rows: ProcessSocketInUseInfo[],
): ProcessSocketInUseInfo[] {
  return [...rows].sort(
    (a, b) =>
      processSocketInUseKindLabel(a.kind).localeCompare(
        processSocketInUseKindLabel(b.kind),
      ) ||
      socketEndpointLabel(a.localEndpoint).localeCompare(
        socketEndpointLabel(b.localEndpoint),
      ) ||
      socketEndpointLabel(a.remoteEndpoint).localeCompare(
        socketEndpointLabel(b.remoteEndpoint),
      ) ||
      a.socketId.localeCompare(b.socketId),
  );
}
function sortedProcessModules(rows: ProcessModuleInfo[]): ProcessModuleInfo[] {
  return [...rows].sort(
    (a, b) =>
      processModuleKindSortKey(a.kind) - processModuleKindSortKey(b.kind) ||
      a.name.localeCompare(b.name) ||
      (a.path ?? "").localeCompare(b.path ?? "") ||
      a.moduleId.localeCompare(b.moduleId),
  );
}
function isPathProcessResource(resource: ProcessResourceInUseInfo): boolean {
  if (!resource.name || resource.deleted) return false;
  return (
    resource.kind === ProcessResourceInUseKind.File ||
    resource.kind === ProcessResourceInUseKind.Directory
  );
}
function writeProcessResourceFilesNavigationState(
  machineId: string | undefined,
  tabId: string,
  resource: ProcessResourceInUseInfo,
) {
  if (!resource.name) return;
  if (resource.kind === ProcessResourceInUseKind.Directory) {
    writeExplorerDirectoryNavigationState(machineId, tabId, resource.name);
    return;
  }
  if (resource.kind !== ProcessResourceInUseKind.File) return;
  writeExplorerFileNavigationState(
    machineId,
    tabId,
    parentPath(resource.name),
    processPathFileEntry(resource.name),
  );
}
function writeProcessModuleFilesNavigationState(
  machineId: string | undefined,
  tabId: string,
  module: ProcessModuleInfo,
) {
  if (!module.path) return;
  writeExplorerFileNavigationState(
    machineId,
    tabId,
    parentPath(module.path),
    processPathFileEntry(module.path),
  );
}
function processPathFileEntry(path: string): FsEntry {
  return {
    kind: FsEntryKind.File,
    name: pathBaseName(path),
    path,
    readonly: false,
  };
}
function pathBaseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/g, "");
  return (
    trimmed
      .split(/[\\/]+/)
      .filter(Boolean)
      .pop() ?? path
  );
}
function processStatusLabel(status: ProcessStatus): string {
  switch (status.type) {
    case "idle":
      return "Idle";
    case "run":
      return "Run";
    case "sleep":
      return "Sleep";
    case "stop":
      return "Stop";
    case "zombie":
      return "Zombie";
    case "tracing":
      return "Tracing";
    case "dead":
      return "Dead";
    case "wakekill":
      return "Wakekill";
    case "waking":
      return "Waking";
    case "parked":
      return "Parked";
    case "lockBlocked":
      return "Lock blocked";
    case "uninterruptibleDiskSleep":
      return "Disk sleep";
    case "suspended":
      return "Suspended";
    case "unknown":
      return `Unknown (${status.code})`;
  }
}
function processResourceInUseKindLabel(kind: ProcessResourceInUseKind): string {
  switch (kind) {
    case ProcessResourceInUseKind.File:
      return "File";
    case ProcessResourceInUseKind.Directory:
      return "Directory";
    case ProcessResourceInUseKind.Device:
      return "Device";
    case ProcessResourceInUseKind.NamedPipe:
      return "Named pipe";
    case ProcessResourceInUseKind.AnonymousPipe:
      return "Anonymous pipe";
    case ProcessResourceInUseKind.Other:
      return "Other";
  }
}
function processSocketInUseKindLabel(
  kind: ProcessSocketInUseInfo["kind"],
): string {
  switch (kind.type) {
    case "tcp":
      return "TCP";
    case "udp":
      return "UDP";
    case "unix":
      return "Unix";
    case "raw":
      return "Raw";
    case "unknown":
      return "Unknown";
  }
}
function socketEndpointLabel(endpoint: SocketEndpoint | undefined): string {
  if (!endpoint) return "";
  switch (endpoint.type) {
    case "ip":
      return endpoint.port === undefined
        ? endpoint.address
        : `${endpoint.address}:${endpoint.port}`;
    case "unix":
      return endpoint.path ?? endpoint.name ?? "";
  }
}
function socketListeningLabel(listening: boolean | undefined): string {
  if (listening === undefined) return "Unknown";
  return listening ? "Yes" : "No";
}
function processModuleKindLabel(kind: ProcessModuleKind): string {
  switch (kind) {
    case ProcessModuleKind.Executable:
      return "Executable";
    case ProcessModuleKind.DynamicLibrary:
      return "Dynamic library";
    case ProcessModuleKind.Unknown:
      return "Unknown";
  }
}
function processModuleKindSortKey(kind: ProcessModuleKind): number {
  switch (kind) {
    case ProcessModuleKind.Executable:
      return 0;
    case ProcessModuleKind.DynamicLibrary:
      return 1;
    case ProcessModuleKind.Unknown:
      return 2;
  }
}
function processResourceInUseAccessLabel(
  resource: ProcessResourceInUseInfo,
): string {
  const access = resource.access;
  if (!access) return "";
  const parts = [
    access.read ? "read" : undefined,
    access.write ? "write" : undefined,
    access.execute ? "execute" : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.join(", ");
}
function formatCpuUsagePercent(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "Unknown";
  return `${value.toFixed(2)}%`;
}
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "Unknown";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const digits = unitIndex === 0 || value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}
function formatUnixTimestamp(timeUnix: number): string {
  return new Date(timeUnix * 1000).toLocaleString();
}
function formatProcessUptime(startTimeUnix: number, nowMs: number): string {
  const elapsedSeconds = Math.max(0, Math.floor(nowMs / 1000) - startTimeUnix);
  return formatDurationSeconds(elapsedSeconds);
}
function formatDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "Unknown";
  if (durationMs < 1000) return `${durationMs} ms`;
  const milliseconds = Math.floor(durationMs % 1000)
    .toString()
    .padStart(3, "0");
  const totalSeconds = Math.floor(durationMs / 1000);
  const seconds = (totalSeconds % 60).toString().padStart(2, "0");
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  if (hours > 0) {
    return `${hours}h ${minutes.toString().padStart(2, "0")}m ${seconds}.${milliseconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}.${milliseconds}s`;
  }
  return `${totalSeconds}.${milliseconds}s`;
}
function formatDurationSeconds(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return "Unknown";
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || parts.length > 0) parts.push(`${hours}h`);
  if (minutes > 0 || parts.length > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(" ");
}

namespace styles {
  export const copyable = style({
    display: "flex",
    alignItems: "center",
    gap: "6px",
    selectors: {
      "& > code": {
        minWidth: 0,
        whiteSpace: "pre-wrap",
        lineHeight: 1.4,
        marginBlock: "4px",
      },
      "& > button": { flexShrink: 0 },
    },
  });
  export const note = style({
    display: "block",
    fontSize: "12px",
    fontWeight: 400,
    color: theme.textSecondary,
  });
  export const actions = style({
    selectors: { "& > button:last-child": { marginInlineStart: "auto" } },
    "@container workbench-tab-page (max-width: 700px)": {
      selectors: {
        "& > button > span": { display: "none" },
        "& > button": { width: "var(--iu-row-height)", paddingInline: 0 },
      },
    },
  });
  export const processKillConfirm = style({
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px",
    padding: "8px 1rem",
  });
  export const processKillMessage = style({
    marginRight: "auto",
    color: theme.danger,
  });
  export const resourcePanel = style({
    position: "relative",
    maxHeight: "40%",
    minHeight: "9rem",
    overflow: "auto",
    borderTop: `1px solid ${theme.borderLight}`,
    padding: "1rem 3rem 1rem 1rem",
    userSelect: "text",
  });
  export const close = style({
    position: "absolute",
    right: "8px",
    top: "8px",
  });
}
