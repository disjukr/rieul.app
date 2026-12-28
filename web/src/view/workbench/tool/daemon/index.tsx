import { machineModalBunja } from "../../../../state/machine-modal.ts";
import { useClusterClientRows } from "./cluster-client-rows.ts";
import { hex } from "../../../../cluster/trust.ts";
import { ClusterSection } from "./cluster.tsx";
import type { Machine } from "../../../../state/machines.ts";
import { style, theme } from "../../../../zyzz.config.ts";
import { DaemonUpdatePage, DaemonVersionRow } from "./updates.tsx";
import { DaemonAppearance } from "./appearance.tsx";
import {
  subscribeClientsProc,
  subscribeTerminalSessionsProc,
} from "../../../../protocol/generated/rpc.ts";
import { subscribeRpc } from "../../../../state/rpc-recovery.ts";
import type {
  ClientsTableEvent,
  DaemonInfo,
  TerminalSessionInfo,
  TerminalSessionsTableEvent,
} from "../../../../protocol/generated/rpc.ts";
import {
  recoveryOf,
  connectionStageLabel,
  type ConnectionState,
} from "../../../../state/types.ts";
import { createSignal, createMemo, createEffect, For } from "solid-js";
import { DaemonTrail } from "./trail.tsx";
import { DaemonManagementLinks } from "./management-links.tsx";

import { useBunja } from "bunja/solid";
import { nowBunja } from "../../../../state/now.ts";
import {
  AlertTriangle,
  ChevronRight,
  Info,
  Loader2,
  SquareTerminal,
  Trash2,
} from "../../../../solid/icons.tsx";
import {
  closeTerminalSession,
  removeClient,
  renewClientCredential,
} from "../../../../protocol/generated/client.ts";
import { RpcSupportOverview, RpcSupportSection } from "./rpc-support.tsx";
import {
  rpcCategories,
  type RpcCategoryId,
} from "../../../../protocol/rpc-support.ts";
import {
  DaemonOverviewEntry,
  daemonOverview,
  daemonOverviewHeading,
} from "./overview-layout.tsx";
import type { ClientInfo } from "../../../../protocol/generated/rpc.ts";
import {
  machineBunja,
  machineStoreBunja,
} from "../../../../state/machine-store.ts";
import { rpcSessionBunja } from "../../../../state/rpc-session.ts";
import { workbenchTabBunja } from "../../../../state/workbench.ts";
import { Alert, Badge, Button, CopyButton, root, StatusDot, Toolbar } from "iu";

interface ClientsState {
  clients: ClientInfo[];
  message?: string;
  phase: "idle" | "loading" | "ready" | "error";
}
interface TerminalSessionsState {
  message?: string;
  phase: "idle" | "loading" | "ready" | "error";
  sessions: TerminalSessionInfo[];
}
export function DaemonTool() {
  const machines = useBunja(machineStoreBunja);
  const modal = useBunja(machineModalBunja);
  const owner = useBunja(machineBunja);
  const rpcSession = useBunja(rpcSessionBunja);
  const tabState = useBunja(workbenchTabBunja);
  const daemonInfo = () => rpcSession().daemonInfo();
  const machine = () => owner().machine();
  const isPaired = () => owner().isPaired();
  const reconnecting = createMemo(
    () => !!recoveryOf(rpcSession().connection()),
  );
  // Retain display data only for the same authenticated machine and session.
  const source = createMemo(
    () => ({
      rpc: rpcSession(),
      id: machine()?.id,
      url: machine()?.baseUrl,
      clientId: machine()?.clientId,
      secret: machine()?.clientSecret,
      paired: isPaired(),
    }),
    {
      equals: (a, b) =>
        a.rpc === b.rpc &&
        a.id === b.id &&
        a.url === b.url &&
        a.clientId === b.clientId &&
        a.secret === b.secret &&
        a.paired === b.paired,
    },
  );
  const snapshot = createMemo(
    (
      previous:
        | { source: ReturnType<typeof source>; info: DaemonInfo }
        | undefined,
    ) => {
      const value = daemonInfo();
      if (value.phase === "ready")
        return { source: source(), info: value.daemonInfo };
      if (
        (value.phase === "loading" ||
          (value.phase === "idle" && reconnecting())) &&
        isPaired() &&
        previous?.source === source()
      )
        return previous;
      return undefined;
    },
  );
  const readyDaemonInfo = () => snapshot()?.info;
  const hasInfo = createMemo(() => !!readyDaemonInfo());
  const recovering = createMemo(
    () => reconnecting() || (hasInfo() && daemonInfo().phase === "loading"),
  );
  // The clock belongs to this snapshot. Freeze it during recovery instead
  // of counting through an outage or implying that the daemon is still up.
  const daemonServerTimeMs = createMemo((previous: number | undefined) =>
    recovering() ? previous : rpcSession().daemonServerTimeMs(),
  );
  const daemonUptimeSeconds = createMemo((previous: number | undefined) =>
    recovering() ? previous : rpcSession().daemonUptimeSeconds(),
  );
  const connection = () => rpcSession().connection();
  // A name or icon edit doesn't change which client owns this connection.
  const currentClientId = createMemo(() => localClientSubject(machine()));
  function pairAgain() {
    const current = machine();
    if (!current) return;
    machines().clearMachineCredentials(current.id);
    rpcSession().resetController();
    modal().openPairMachineModal(current.id);
  }
  const tab = () => tabState().tab();
  const connectionLabel = createMemo(() =>
    formatDaemonConnectionLabel(connection()),
  );
  const [clientsState, setClientsState] = createSignal<ClientsState>({
    clients: [],
    phase: "idle",
  });
  const [terminalSessionsState, setTerminalSessionsState] =
    createSignal<TerminalSessionsState>({
      phase: "idle",
      sessions: [],
    });
  const clientsRef = {
    current: [] as ClientInfo[],
  };
  const rpcSupportCategory = createMemo(() => {
    const page = tab()?.daemonManagementPage;
    return rpcCategories.find(({ id }) => page === `rpcSupport:${id}`);
  });
  const rpcSupportPageOpen = createMemo(
    () =>
      tab()?.daemonManagementPage === "rpcSupport" ||
      rpcSupportCategory() !== undefined,
  );
  const updatesOpen = () => tab()?.daemonManagementPage === "updates";
  let content: HTMLDivElement | undefined;
  createEffect(
    () => tab()?.daemonManagementPage,
    () => {
      if (content) content.scrollTop = 0;
    },
  );
  const requestedClientId = () => tab()?.daemonClientDetailId;
  const clientsPageOpen = createMemo(
    () =>
      tab()?.daemonClientsPageOpen === true ||
      requestedClientId() !== undefined,
  );
  const cluster = useClusterClientRows();
  const clientDetail = createMemo<ClientDetail | undefined>(() => {
    const id = requestedClientId();
    if (!id) return undefined;
    if (id.startsWith("cluster:")) {
      const row = cluster.detail(id);
      return row && { ...row, id, scope: "cluster" };
    }
    const client = clientsState().clients.find(
      (client) => client.clientId === id,
    );
    return (
      client && {
        id,
        scope: "direct",
        label: client.label || "Unnamed client",
        current: id === currentClientId(),
        createdAtUnix: client.createdAtUnix,
        expiresAtUnix: client.expiresAtUnix,
      }
    );
  });
  // A local table event cannot invalidate a cluster selection. Resolve each
  // route against its own authoritative snapshot and show the list if absent.
  const clientDetailId = createMemo(() => {
    const id = requestedClientId();
    if (!id || clientDetail()) return id;
    const ready = id.startsWith("cluster:")
      ? cluster.detailsReady()
      : clientsState().phase === "ready";
    return ready ? undefined : id;
  });
  const subscriptionKey = createMemo(
    () => ({
      phase: daemonInfo().phase,
      retaining: recovering() && hasInfo(),
      source: source(),
      instance: readyDaemonInfo()?.instanceId,
      tab: tabState(),
    }),
    {
      equals: (a, b) =>
        a.phase === b.phase &&
        a.retaining === b.retaining &&
        a.source === b.source &&
        a.instance === b.instance &&
        a.tab === b.tab,
    },
  );
  createEffect(
    subscriptionKey,
    ({ phase, retaining, source, instance, tab }, previous) => {
      const sameDaemon =
        previous?.source === source && previous.instance === instance;
      if (!source.id) {
        clientsRef.current = [];
        setClientsState({
          clients: [],
          phase: "idle",
        });
        tab.setDaemonClientDetailId(undefined);
        tab.setDaemonClientsPageOpen(false);
        return;
      }
      if (!source.paired) {
        clientsRef.current = [];
        setClientsState({
          clients: [],
          message: "Pairing required to view clients",
          phase: "error",
        });
        tab.setDaemonClientDetailId(undefined);
        tab.setDaemonClientsPageOpen(false);
        return;
      }
      if (phase !== "ready") {
        if (retaining) return;
        clientsRef.current = [];
        setClientsState({
          clients: [],
          phase: "idle",
        });
        return;
      }
      const controller = new AbortController();
      if (!sameDaemon) clientsRef.current = [];
      setClientsState((current) =>
        sameDaemon && current.phase === "ready"
          ? current
          : { clients: [], phase: "loading" },
      );
      void (async () => {
        try {
          for await (const event of subscribeRpc(
            source.rpc,
            subscribeClientsProc,
            undefined,
            controller.signal,
          )) {
            if (controller.signal.aborted) return;
            const clients = applyClientsEvent(clientsRef.current, event);
            clientsRef.current = clients;
            setClientsState({
              clients,
              phase: "ready",
            });
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          clientsRef.current = [];
          setClientsState({
            clients: [],
            message: errorMessage(err),
            phase: "error",
          });
        }
      })();
      return () => controller.abort();
    },
  );
  createEffect(
    subscriptionKey,
    ({ phase, retaining, source, instance }, previous) => {
      const sameDaemon =
        previous?.source === source && previous.instance === instance;
      if (!source.id || phase !== "ready") {
        if (source.id && source.paired && retaining) return;
        setTerminalSessionsState({
          phase: "idle",
          sessions: [],
        });
        return;
      }
      if (!source.paired) {
        setTerminalSessionsState({
          phase: "idle",
          sessions: [],
        });
        return;
      }
      const controller = new AbortController();
      setTerminalSessionsState((current) =>
        sameDaemon && current.phase === "ready"
          ? current
          : { sessions: [], phase: "loading" },
      );
      void (async () => {
        try {
          for await (const event of subscribeRpc(
            source.rpc,
            subscribeTerminalSessionsProc,
            undefined,
            controller.signal,
          )) {
            if (controller.signal.aborted) return;
            setTerminalSessionsState((current) => ({
              phase: "ready",
              sessions: applyTerminalSessionsEvent(current.sessions, event),
            }));
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          setTerminalSessionsState({
            message: errorMessage(err),
            phase: "error",
            sessions: [],
          });
        }
      })();
      return () => controller.abort();
    },
  );
  function openRootPage() {
    if (rpcSupportPageOpen() || updatesOpen()) {
      tabState().setDaemonManagementPage(undefined);
      return;
    }
    tabState().setDaemonClientDetailId(undefined);
    tabState().setDaemonClientsPageOpen(false);
  }
  function openRpcSupportPage() {
    tabState().setDaemonManagementPage("rpcSupport");
  }
  function openRpcSupportCategory(categoryId: RpcCategoryId) {
    tabState().setDaemonManagementPage(`rpcSupport:${categoryId}`);
  }
  function openClientsPage() {
    tabState().setDaemonClientDetailId(undefined);
    tabState().setDaemonClientsPageOpen(true);
  }
  function openClientDetail(clientId: string) {
    tabState().setDaemonClientsPageOpen(true);
    tabState().setDaemonClientDetailId(clientId);
  }
  async function renewSelectedClientCredential() {
    const target = machine();
    if (!target) return;
    const renewal = await renewClientCredential(
      await rpcSession().webTransport(),
    );
    if (
      target.clientId &&
      machine()?.clientId === target.clientId &&
      machine()?.baseUrl === target.baseUrl
    ) {
      machines().setMachineCredentialExpiry(
        target.id,
        renewal.clientCredentialExpiresAtUnix,
      );
    }
  }
  async function closeSelectedTerminalSession(terminalSessionId: string) {
    if (!machine()) return;
    await closeTerminalSession(await rpcSession().webTransport(), {
      terminalSessionId,
    });
  }
  async function removeSelectedClient(clientId: string) {
    const target = machine();
    if (!target) return;
    await removeClient(await rpcSession().webTransport(), {
      clientId,
    });
    if (
      machine()?.clientId === clientId &&
      machine()?.baseUrl === target.baseUrl
    ) {
      machines().clearMachineCredentials(target.id);
    }
  }
  function openTerminalSession(session: TerminalSessionInfo) {
    tabState().openRelatedTab({
      tool: "terminal",
      cwd: session.lastKnownCwd,
      launch: session.launch,
      terminalSessionId: session.terminalSessionId,
      terminalTitle: session.lastKnownTitle,
      title: terminalSessionTabTitle(session),
    });
  }
  return (
    <>
      {(() => {
        return (
          <section {...styles.daemonTool({ className: root })}>
            <Toolbar label="Daemon">
              <DaemonBreadcrumb
                clientsPageOpen={clientsPageOpen()}
                updatesOpen={updatesOpen()}
                rpcSupportPageOpen={rpcSupportPageOpen()}
                rpcSupportCategoryLabel={rpcSupportCategory()?.label}
                onOpenRpcSupport={openRpcSupportPage}
                clientDetailOpen={clientDetailId() !== undefined}
                clientDetailLabel={clientDetail()?.label}
                onOpenClients={openClientsPage}
                onOpenRoot={openRootPage}
              />
              {!recovering() &&
              (clientsPageOpen() ||
                rpcSupportPageOpen() ||
                updatesOpen()) ? null : (
                <span
                  role={recovering() ? "status" : undefined}
                  {...styles.connection()}
                >
                  <StatusDot
                    showLabel
                    label={connectionLabel()}
                    pulse={recovering()}
                    tone={
                      recovering()
                        ? "warning"
                        : connection().phase === "reachable"
                          ? "success"
                          : connection().phase === "offline"
                            ? "danger"
                            : "neutral"
                    }
                  />
                </span>
              )}
            </Toolbar>
            <div
              {...styles.daemonContent()}
              data-scroll-space={
                hasInfo() || rpcSupportPageOpen() ? "" : undefined
              }
              inert={recovering()}
              ref={(node) => {
                content = node;
              }}
            >
              {rpcSupportPageOpen() ? (
                <RpcSupportSection
                  supportedProcIds={readyDaemonInfo()?.supportedProcIds}
                  categoryId={rpcSupportCategory()?.id}
                  onOpenCategory={openRpcSupportCategory}
                />
              ) : updatesOpen() && hasInfo() ? (
                <DaemonUpdatePage
                  version={readyDaemonInfo()!.version}
                  recovering={recovering()}
                />
              ) : hasInfo() ? (
                <DaemonInfoView
                  recovering={recovering()}
                  endpoint={machine()?.baseUrl}
                  daemonName={readyDaemonInfo()!.daemonName}
                  active={tabState().active()}
                  instanceId={readyDaemonInfo()!.instanceId}
                  os={readyDaemonInfo()!.os}
                  serverTimeMs={daemonServerTimeMs()}
                  startedAtMs={readyDaemonInfo()!.startedAtMs}
                  supportedProcIds={readyDaemonInfo()!.supportedProcIds}
                  uptimeSeconds={daemonUptimeSeconds()}
                  version={readyDaemonInfo()!.version}
                  clientsPageOpen={clientsPageOpen()}
                  clientsState={clientsState()}
                  clientDetailId={clientDetailId()}
                  clientDetail={clientDetail()}
                  cluster={cluster}
                  currentClientId={currentClientId()}
                  terminalSessionsState={terminalSessionsState()}
                  onOpenClient={openClientDetail}
                  onOpenClients={openClientsPage}
                  onOpenUpdates={() =>
                    tabState().setDaemonManagementPage("updates")
                  }
                  onOpenRpcSupport={openRpcSupportPage}
                  onCloseTerminalSession={closeSelectedTerminalSession}
                  onOpenTerminalSession={openTerminalSession}
                  onRemoveClient={removeSelectedClient}
                  onRenewCurrentClientCredential={renewSelectedClientCredential}
                />
              ) : (
                <DaemonInfoStateView
                  hasMachine={machine() !== undefined}
                  phase={
                    daemonInfo().phase === "ready"
                      ? "idle"
                      : (daemonInfo().phase as "idle" | "error" | "loading")
                  }
                  message={(() => {
                    const value = daemonInfo();
                    return value.phase === "error" ? value.message : undefined;
                  })()}
                  onPairAgain={(() => {
                    const value = daemonInfo();
                    return value.phase === "error" && value.needsPairing
                      ? pairAgain
                      : undefined;
                  })()}
                />
              )}
            </div>
          </section>
        );
      })()}
    </>
  );
}
function formatDaemonConnectionLabel(connection: ConnectionState): string {
  if (connection.phase === "reachable") {
    if (connection.rttMs === undefined) return "Connected";
    return `Connected - latency ${connection.rttMs} ms`;
  }
  if (connection.phase === "idle")
    return connectionStageLabel(connection.stage);
  return connection.recovery ? "Reconnecting…" : "Disconnected";
}
interface DaemonBreadcrumbProps {
  clientsPageOpen: boolean;
  updatesOpen: boolean;
  rpcSupportPageOpen: boolean;
  rpcSupportCategoryLabel?: string;
  onOpenRpcSupport: () => void;
  clientDetailOpen: boolean;
  clientDetailLabel?: string;
  onOpenClients: () => void;
  onOpenRoot: () => void;
}
function DaemonBreadcrumb(props: DaemonBreadcrumbProps) {
  function page(label: string, onClick?: () => void) {
    return { label, onClick };
  }
  const items = createMemo(() => {
    const overview =
      !props.updatesOpen &&
      !props.rpcSupportPageOpen &&
      !props.clientsPageOpen &&
      !props.clientDetailOpen;
    const path = [page("Daemon", overview ? undefined : props.onOpenRoot)];
    if (props.updatesOpen) {
      path.push(page("Software update"));
    } else if (props.rpcSupportPageOpen) {
      const category = props.rpcSupportCategoryLabel;
      path.push(
        page("RPC support", category ? props.onOpenRpcSupport : undefined),
      );
      if (category) path.push(page(category));
    } else if (props.clientDetailOpen) {
      path.push(
        page("Clients", props.onOpenClients),
        page(props.clientDetailLabel || "Client detail"),
      );
    } else {
      path.push(page(props.clientsPageOpen ? "Clients" : "Overview"));
    }
    return path;
  });
  return <DaemonTrail label="Daemon location" items={items()} />;
}
function applyTerminalSessionsEvent(
  current: TerminalSessionInfo[],
  event: TerminalSessionsTableEvent,
): TerminalSessionInfo[] {
  if (event.type === "snapshot") return event.rows;
  const removed = new Set(event.removes.map((row) => row.terminalSessionId));
  const next = current.filter(
    (session) => !removed.has(session.terminalSessionId),
  );
  for (const session of event.upserts) {
    const index = next.findIndex(
      (currentSession) =>
        currentSession.terminalSessionId === session.terminalSessionId,
    );
    if (index >= 0) next[index] = session;
    else next.push(session);
  }
  return next;
}
function applyClientsEvent(
  current: ClientInfo[],
  event: ClientsTableEvent,
): ClientInfo[] {
  if (event.type === "snapshot") return event.rows;
  const removed = new Set(event.removes.map((row) => row.clientId));
  const next = current.filter((client) => !removed.has(client.clientId));
  for (const client of event.upserts) {
    const index = next.findIndex(
      (currentClient) => currentClient.clientId === client.clientId,
    );
    if (index >= 0) next[index] = client;
    else next.push(client);
  }
  return next;
}
type ClusterClientRows = ReturnType<typeof useClusterClientRows>;
type ClientDetail =
  | {
      id: string;
      scope: "direct";
      label: string;
      current: boolean;
      createdAtUnix: number;
      expiresAtUnix: number;
    }
  | (NonNullable<ReturnType<ClusterClientRows["row"]>> & {
      id: string;
      scope: "cluster";
    });

interface DaemonInfoViewProps {
  recovering: boolean;
  clientsPageOpen: boolean;
  clientDetailId?: string;
  clientDetail?: ClientDetail;
  cluster: ClusterClientRows;
  clientsState: ClientsState;
  currentClientId?: string;
  endpoint?: string;
  daemonName?: string;
  active: boolean;
  instanceId: string;
  onCloseTerminalSession: (terminalSessionId: string) => Promise<void>;
  onOpenClient: (clientId: string) => void;
  onOpenTerminalSession: (session: TerminalSessionInfo) => void;
  onRemoveClient: (clientId: string) => Promise<void>;
  os: string;
  onRenewCurrentClientCredential: () => Promise<void>;
  serverTimeMs?: number;
  startedAtMs: number;
  supportedProcIds: number[];
  terminalSessionsState: TerminalSessionsState;
  onOpenClients: () => void;
  onOpenUpdates: () => void;
  onOpenRpcSupport: () => void;
  uptimeSeconds?: number;
  version: string;
}
function DaemonInfoView(props: DaemonInfoViewProps) {
  const clientDetail = () => props.clientDetail;
  return (
    <>
      {(() => {
        if (clientDetail()) {
          return (
            <ClientDetailPage
              client={clientDetail()!}
              onRenewCurrentClientCredential={
                props.onRenewCurrentClientCredential
              }
              onCloseTerminalSession={props.onCloseTerminalSession}
              onOpenTerminalSession={props.onOpenTerminalSession}
              onRemoveClient={(client) =>
                client.scope === "cluster"
                  ? props.cluster.revoke(client.id)
                  : props.onRemoveClient(client.id)
              }
              sessions={props.terminalSessionsState.sessions.filter(
                (session) => session.creatorClientId === clientDetail()!.id,
              )}
              state={props.terminalSessionsState}
            />
          );
        }
        if (props.clientDetailId) {
          return (
            <ClientDetailPendingPage
              message={
                props.clientDetailId.startsWith("cluster:")
                  ? "Waiting for verified cluster client information"
                  : clientDetailPendingMessage(props.clientsState)
              }
            />
          );
        }
        if (props.clientsPageOpen) {
          return (
            <ClientsPage
              cluster={props.cluster}
              clientsState={props.clientsState}
              currentClientId={props.currentClientId}
              onOpenClient={props.onOpenClient}
              onRemoveClient={props.onRemoveClient}
            />
          );
        }
        return (
          <div {...daemonOverview()} aria-label="Daemon overview">
            <DaemonOverviewEntry fullWidth>
              <DaemonAppearance
                active={props.active}
                name={props.daemonName}
                endpoint={props.endpoint}
              />
            </DaemonOverviewEntry>
            <DaemonOverviewEntry>
              <section
                {...styles.overviewSection()}
                aria-label="Daemon information"
              >
                <h2 {...daemonOverviewHeading()}>Daemon information</h2>
                <dl {...styles.facts()}>
                  <DaemonVersionRow
                    onOpen={props.onOpenUpdates}
                    version={props.version}
                    recovering={props.recovering}
                  />
                  <div>
                    <dt>System</dt>
                    <dd>{props.os}</dd>
                  </div>
                  <div>
                    <dt>Instance</dt>
                    <dd>
                      <div {...styles.instance()}>
                        <code>{props.instanceId}</code>
                        <CopyButton
                          variant="ghost"
                          padding="fit"
                          aria-label="Copy instance ID"
                          text={props.instanceId}
                        />
                      </div>
                    </dd>
                  </div>
                  <div>
                    <dt>Daemon time</dt>
                    <dd>{formatDaemonTimestamp(props.serverTimeMs)}</dd>
                  </div>
                  <div>
                    <dt>Started</dt>
                    <dd>{formatDaemonTimestamp(props.startedAtMs)}</dd>
                  </div>
                  <div>
                    <dt>Uptime</dt>
                    <dd>{formatDaemonUptime(props.uptimeSeconds)}</dd>
                  </div>
                </dl>
              </section>
            </DaemonOverviewEntry>

            <DaemonOverviewEntry>
              <ClusterSection />
            </DaemonOverviewEntry>

            <DaemonOverviewEntry>
              <ClientsOverviewSection
                cluster={props.cluster}
                clientsState={props.clientsState}
                currentClientId={props.currentClientId}
                onOpenClient={props.onOpenClient}
                onOpenClients={props.onOpenClients}
              />
            </DaemonOverviewEntry>

            <DaemonOverviewEntry>
              <DaemonManagementLinks
                supportedProcIds={props.supportedProcIds}
              />
            </DaemonOverviewEntry>
            <DaemonOverviewEntry>
              <RpcSupportOverview
                supportedProcIds={props.supportedProcIds}
                onOpenDetails={props.onOpenRpcSupport}
              />
            </DaemonOverviewEntry>
          </div>
        );
      })()}
    </>
  );
}
interface ClientsOverviewSectionProps {
  cluster: ClusterClientRows;
  clientsState: ClientsState;
  currentClientId?: string;
  onOpenClient: (clientId: string) => void;
  onOpenClients: () => void;
}
function ClientsOverviewSection(props: ClientsOverviewSectionProps) {
  return (
    <>
      {(() => {
        return (
          <section {...styles.overviewSection()} aria-label="Clients">
            <h2 {...daemonOverviewHeading()}>Clients</h2>
            <div {...styles.clientOverviewCard()}>
              <ClientsOverviewContent
                cluster={props.cluster}
                clientsState={props.clientsState}
                currentClientId={props.currentClientId}
                onOpenClient={props.onOpenClient}
                onOpenClients={props.onOpenClients}
              />
            </div>
          </section>
        );
      })()}
    </>
  );
}
interface ClientsOverviewContentProps {
  cluster: ClusterClientRows;
  clientsState: ClientsState;
  currentClientId?: string;
  onOpenClient: (clientId: string) => void;
  onOpenClients: () => void;
}
const inlineClientLimit = 5;

function ClientsOverviewContent(props: ClientsOverviewContentProps) {
  const directClients = createMemo(() => props.clientsState.clients);
  const count = createMemo(
    () => directClients().length + (props.cluster.grants()?.size ?? 0),
  );
  const rows = createMemo(() => {
    if (count() > inlineClientLimit) return [];
    const clients = directClients().map((client) => ({
      id: client.clientId,
      label: client.label || "Unnamed client",
      meta: "Direct pairing",
      current: client.clientId === props.currentClientId,
    }));
    for (const grantId of props.cluster.grants()?.keys() ?? []) {
      const row = props.cluster.row(grantId);
      if (!row) continue;
      clients.push({
        id: row.subject,
        label: row.label,
        meta: "Cluster access",
        current: row.current,
      });
    }
    return clients.sort((a, b) => Number(b.current) - Number(a.current));
  });
  return (
    <>
      {(() => {
        if (!count()) {
          return <span>{clientsOverviewEmptyLabel(props.clientsState)}</span>;
        }
        if (count() > inlineClientLimit) {
          return (
            <Button onClick={props.onOpenClients}>
              View all {count()} clients
              <ChevronRight size={13} />
            </Button>
          );
        }
        return (
          <ul {...styles.clientOverviewList()}>
            <For each={rows().map((row) => row.id)}>
              {(id) => {
                const row = () => rows().find((row) => row.id === id);
                return (
                  <li>
                    <Button
                      variant="ghost"
                      class={styles.clientRow().class}
                      onClick={() => props.onOpenClient(id)}
                    >
                      <div {...styles.clientNameRow()}>
                        <strong>{row()?.label}</strong>
                        {row()?.current ? (
                          <Badge tone="success">This client</Badge>
                        ) : null}
                      </div>
                      <span>{row()?.meta}</span>
                    </Button>
                  </li>
                );
              }}
            </For>
          </ul>
        );
      })()}
    </>
  );
}
interface ClientsPageProps {
  cluster: ClusterClientRows;
  clientsState: ClientsState;
  currentClientId?: string;
  onOpenClient: (clientId: string) => void;
  onRemoveClient: (clientId: string) => Promise<void>;
}
function ClientsPage(props: ClientsPageProps) {
  return (
    <>
      {(() => {
        return (
          <section {...styles.clientDetailPage()}>
            <ClientsSection
              cluster={props.cluster}
              clientsState={props.clientsState}
              currentClientId={props.currentClientId}
              onOpenClient={props.onOpenClient}
              onRemoveClient={props.onRemoveClient}
            />
          </section>
        );
      })()}
    </>
  );
}
interface ClientDetailPendingPageProps {
  message: string;
}
function ClientDetailPendingPage(props: ClientDetailPendingPageProps) {
  return (
    <>
      {(() => {
        return (
          <section {...styles.clientDetailPage()}>
            <InlineState message={props.message} />
          </section>
        );
      })()}
    </>
  );
}
interface ClientsSectionProps {
  cluster: ClusterClientRows;
  clientsState: ClientsState;
  currentClientId?: string;
  onOpenClient: (clientId: string) => void;
  onRemoveClient: (clientId: string) => Promise<void>;
}
export function ClientsSection(props: ClientsSectionProps) {
  const cluster = props.cluster;
  const grantIds = createMemo(() => Array.from(cluster.grants()?.keys() ?? []));
  const localClients = () => props.clientsState.clients;
  return (
    <>
      {(() => {
        return (
          <section {...styles.procSection()} aria-label="Clients">
            <div {...styles.procSectionTitle()}>Clients</div>
            {props.clientsState.phase === "error" ? (
              <InlineState
                message={props.clientsState.message ?? "Client list failed"}
              />
            ) : props.clientsState.phase === "loading" ? (
              <InlineState message="Loading clients" />
            ) : localClients().length === 0 && grantIds().length === 0 ? (
              <InlineState message="No paired clients" />
            ) : null}
            {localClients().length || grantIds().length ? (
              <div {...styles.clientList()}>
                <For each={localClients()}>
                  {(client) => (
                    <ClientAccessRow
                      label={client.label || "Unnamed client"}
                      id={client.clientId}
                      scope="This daemon"
                      current={client.clientId === props.currentClientId}
                      onOpen={() => props.onOpenClient(client.clientId)}
                      onRemove={() => props.onRemoveClient(client.clientId)}
                    />
                  )}
                </For>
                <For each={grantIds()}>
                  {(id) => {
                    const grant = () => cluster.row(id);
                    return (
                      <ClientAccessRow
                        label={grant()?.label ?? id}
                        id={id}
                        scope="Cluster"
                        current={grant()?.current ?? false}
                        onOpen={() => {
                          const row = grant();
                          if (row) props.onOpenClient(row.subject);
                        }}
                        detail={
                          grant()
                            ? `Approved by ${grant()!.issuer} · Expires ${formatUnixTimestamp(grant()!.expiresAtUnix)}`
                            : undefined
                        }
                        onRemove={() => {
                          const row = grant();
                          if (!row)
                            throw new Error(
                              "The cluster approval is no longer current",
                            );
                          return cluster.revoke(row.subject);
                        }}
                      />
                    );
                  }}
                </For>
              </div>
            ) : null}
            <For each={cluster.issues()}>
              {(issue) => (
                <Alert urgent class={styles.clientScopeIssue().class}>
                  Unresolved cancellation for approval {hex(issue.grantId)}.{" "}
                  {issue.requiresActiveMember
                    ? "An active member must revoke it; the removed issuer cannot finish cancellation automatically."
                    : "Primary cancellation is pending."}
                </Alert>
              )}
            </For>
          </section>
        );
      })()}
    </>
  );
}
interface ClientAccessRowProps {
  label: string;
  id: string;
  scope: "This daemon" | "Cluster";
  current: boolean;
  detail?: string;
  onOpen: () => void;
  onRemove: () => Promise<void>;
}
function clientRemovalWarning(cluster: boolean, name?: string) {
  return cluster
    ? "Remove this client’s cluster access from every member. Offline members apply the change when they synchronize. Separate direct pairings are not removed."
    : "Remove this client’s direct pairing from " +
        (name ?? "this daemon") +
        " only. Cluster access is not changed.";
}
function ClientAccessRow(props: ClientAccessRowProps) {
  const owner = useBunja(machineBunja);
  const [removePhase, setRemovePhase] = createSignal<
    "idle" | "confirming" | "removing" | "error"
  >("idle");
  const [removeError, setRemoveError] = createSignal<string>();
  async function removeNow() {
    setRemovePhase("removing");
    setRemoveError(undefined);
    try {
      await props.onRemove();
      setRemovePhase("idle");
    } catch (err) {
      setRemoveError(errorMessage(err));
      setRemovePhase("error");
    }
  }
  const rowContent = () => (
    <>
      <div {...styles.clientNameRow()}>
        <strong>{props.label}</strong>
        {props.current ? <Badge tone="success">This client</Badge> : null}
      </div>
      <div {...styles.clientAccessMetadata()} title={props.detail ?? props.id}>
        <span {...styles.clientAccessScope()}>
          {props.scope === "Cluster" ? "Cluster access" : "Direct pairing"}
        </span>
        <span aria-hidden="true">·</span>
        <span>{props.detail ?? props.id}</span>
      </div>
    </>
  );
  return (
    <>
      {(() => {
        return (
          <article {...styles.clientListItem()} aria-label={props.label}>
            <Button
              variant="ghost"
              class={styles.clientRow().class}
              onClick={props.onOpen}
            >
              {rowContent()}
            </Button>
            <Button
              aria-label={`Remove ${props.label}`}
              class={styles.clientListRemoveButton().class}
              disabled={removePhase() === "removing"}
              onClick={() => setRemovePhase("confirming")}
              title="Remove client"
              variant="danger"
            >
              <Trash2 size={15} />
            </Button>
            {removePhase() === "confirming" || removePhase() === "removing" ? (
              <div {...styles.clientListConfirmation()}>
                <span {...styles.clientListConfirmationMessage()}>
                  {clientRemovalWarning(
                    props.scope === "Cluster",
                    owner().machine()?.name,
                  )}
                </span>
                <Button
                  disabled={removePhase() === "removing"}
                  onClick={() => setRemovePhase("idle")}
                  variant="ghost"
                >
                  Cancel
                </Button>
                <Button
                  disabled={removePhase() === "removing"}
                  onClick={removeNow}
                  variant="danger"
                >
                  {removePhase() === "removing" ? "Removing" : "Remove"}
                </Button>
              </div>
            ) : removePhase() === "error" ? (
              <div {...styles.clientListConfirmation()}>
                <Alert urgent>{removeError() ?? "Client removal failed"}</Alert>
                <Button
                  onClick={() => setRemovePhase("confirming")}
                  variant="danger"
                >
                  Retry
                </Button>
              </div>
            ) : null}
          </article>
        );
      })()}
    </>
  );
}
interface ClientDetailPageProps {
  client: ClientDetail;
  onCloseTerminalSession: (terminalSessionId: string) => Promise<void>;
  onOpenTerminalSession: (session: TerminalSessionInfo) => void;
  onRemoveClient: (client: ClientDetail) => Promise<void>;
  onRenewCurrentClientCredential: () => Promise<void>;
  sessions: TerminalSessionInfo[];
  state: TerminalSessionsState;
}
function ClientDetailPage(props: ClientDetailPageProps) {
  return (
    <>
      {(() => {
        return (
          <section {...styles.clientDetailPage()}>
            <ClientInformationSection
              client={props.client}
              onRemoveClient={props.onRemoveClient}
              onRenewCurrentClientCredential={
                props.onRenewCurrentClientCredential
              }
            />
            <ClientTerminalSessions
              onCloseTerminalSession={props.onCloseTerminalSession}
              onOpenTerminalSession={props.onOpenTerminalSession}
              sessions={props.sessions}
              state={props.state}
            />
          </section>
        );
      })()}
    </>
  );
}
interface ClientInformationSectionProps {
  client: ClientDetail;
  onRemoveClient: (client: ClientDetail) => Promise<void>;
  onRenewCurrentClientCredential: () => Promise<void>;
}
function ClientInformationSection(props: ClientInformationSectionProps) {
  const now = useBunja(nowBunja);
  const nowMs = () => now().nowEverySecond();
  const isCurrent = () => props.client.current;
  const cluster = () =>
    props.client.scope === "cluster" ? props.client : undefined;
  const direct = () =>
    props.client.scope === "direct" ? props.client : undefined;
  const removeLabel = () =>
    cluster() ? "Revoke cluster access" : "Remove client";
  const [renewPhase, setRenewPhase] = createSignal<
    "idle" | "renewing" | "renewed" | "error"
  >("idle");
  const [renewError, setRenewError] = createSignal<string>();
  const owner = useBunja(machineBunja);
  const [removePhase, setRemovePhase] = createSignal<
    "idle" | "confirming" | "removing" | "error"
  >("idle");
  const [removeError, setRemoveError] = createSignal<string>();
  async function renewNow() {
    setRenewPhase("renewing");
    setRenewError(undefined);
    try {
      await props.onRenewCurrentClientCredential();
      setRenewPhase("renewed");
    } catch (err) {
      setRenewError(errorMessage(err));
      setRenewPhase("error");
    }
  }
  async function removeNow() {
    setRemovePhase("removing");
    setRemoveError(undefined);
    try {
      await props.onRemoveClient(props.client);
      setRemovePhase("idle");
    } catch (err) {
      setRemoveError(errorMessage(err));
      setRemovePhase("error");
    }
  }
  return (
    <>
      {(() => {
        return (
          <section {...styles.clientDetailSection()}>
            <header {...styles.clientDetailSectionHeader()}>
              <h2>Client information</h2>
            </header>
            <dl {...styles.facts()}>
              <div>
                <dt>Label</dt>
                <dd>
                  <code>{props.client.label}</code>
                </dd>
              </div>
              <div>
                <dt>Access</dt>
                <dd>
                  <span>{cluster() ? "Cluster access" : "Direct pairing"}</span>
                </dd>
              </div>
              <div>
                <dt>{cluster() ? "Approval ID" : "Client ID"}</dt>
                <dd>
                  <div {...styles.clientIdValue()}>
                    <code>{cluster()?.grantId ?? props.client.id}</code>
                    {isCurrent() ? (
                      <Badge tone="success">This client</Badge>
                    ) : null}
                  </div>
                </dd>
              </div>
              {cluster() ? (
                <div>
                  <dt>Approved by</dt>
                  <dd>
                    <span>{cluster()?.issuer}</span>
                  </dd>
                </div>
              ) : (
                <div>
                  <dt>Credential created</dt>
                  <dd>
                    <code>{formatUnixTimestamp(direct()?.createdAtUnix)}</code>
                    <span {...styles.credentialExpiryRemaining()}>
                      {formatCredentialCreatedAge(
                        direct()?.createdAtUnix,
                        nowMs(),
                      )}
                    </span>
                  </dd>
                </div>
              )}
              <div>
                <dt>{cluster() ? "Access expires" : "Credential expires"}</dt>
                <dd>
                  <code>{formatUnixTimestamp(props.client.expiresAtUnix)}</code>
                  <span {...styles.credentialExpiryRemaining()}>
                    {formatCredentialExpiryRemaining(
                      props.client.expiresAtUnix,
                      nowMs(),
                    )}
                  </span>
                  {isCurrent() && direct() ? (
                    <>
                      <Button
                        disabled={renewPhase() === "renewing"}
                        onClick={renewNow}
                      >
                        {renewPhase() === "renewing" ? "Renewing" : "Renew now"}
                      </Button>
                      {renewPhase() === "renewed" ? (
                        <span {...styles.credentialExpiryRemaining()}>
                          Renewal requested
                        </span>
                      ) : null}
                      {renewPhase() === "error" ? (
                        <Alert urgent>{renewError() ?? "Renewal failed"}</Alert>
                      ) : null}
                    </>
                  ) : null}
                </dd>
              </div>
            </dl>
            <div {...styles.clientDangerZone()}>
              {removePhase() === "confirming" ||
              removePhase() === "removing" ? (
                <>
                  <span {...styles.clientListConfirmationMessage()}>
                    {clientRemovalWarning(
                      props.client.scope === "cluster",
                      owner().machine()?.name,
                    )}
                  </span>
                  <Button
                    disabled={removePhase() === "removing"}
                    onClick={() => setRemovePhase("idle")}
                    variant="ghost"
                  >
                    Cancel
                  </Button>
                  <Button
                    disabled={removePhase() === "removing"}
                    onClick={removeNow}
                    variant="danger"
                  >
                    <Trash2 size={14} />
                    {removePhase() === "removing" ? "Removing" : removeLabel()}
                  </Button>
                </>
              ) : (
                <>
                  {removePhase() === "error" ? (
                    <Alert urgent>
                      {removeError() ?? "Client removal failed"}
                    </Alert>
                  ) : (
                    <span {...styles.clientListConfirmationMessage()} />
                  )}
                  <Button
                    onClick={() => setRemovePhase("confirming")}
                    variant="danger"
                  >
                    <Trash2 size={14} />
                    {removeLabel()}
                  </Button>
                </>
              )}
            </div>
          </section>
        );
      })()}
    </>
  );
}
interface ClientTerminalSessionsProps {
  onCloseTerminalSession: (terminalSessionId: string) => Promise<void>;
  onOpenTerminalSession: (session: TerminalSessionInfo) => void;
  sessions: TerminalSessionInfo[];
  state: TerminalSessionsState;
}
function ClientTerminalSessions(props: ClientTerminalSessionsProps) {
  const [closingSessionIds, setClosingSessionIds] = createSignal<Set<string>>(
    new Set<string>(),
  );
  const [closeError, setCloseError] = createSignal<string>();
  async function closeSession(terminalSessionId: string) {
    setCloseError(undefined);
    setClosingSessionIds((current) => new Set(current).add(terminalSessionId));
    try {
      await props.onCloseTerminalSession(terminalSessionId);
    } catch (err) {
      setCloseError(errorMessage(err));
    } finally {
      setClosingSessionIds((current) => {
        const next = new Set(current);
        next.delete(terminalSessionId);
        return next;
      });
    }
  }
  return (
    <>
      {(() => {
        return (
          <section {...styles.clientDetailSection()}>
            <header {...styles.clientDetailSectionHeader()}>
              <h2>Terminal sessions</h2>
            </header>
            {closeError() ? (
              <ClientDetailState message={closeError()!} />
            ) : null}
            {props.state.phase === "error" ? (
              <ClientDetailState
                message={props.state.message ?? "Terminal session list failed"}
              />
            ) : props.state.phase === "loading" ? (
              <ClientDetailState message="Loading terminal sessions" />
            ) : props.sessions.length === 0 ? (
              <ClientDetailState message="No terminal sessions for this client" />
            ) : (
              <div {...styles.terminalSessionList()}>
                {props.sessions.map((session) => (
                  <article>
                    <strong>{commandName(session.launch.command)}</strong>
                    <span>
                      {session.cols} x {session.rows}
                    </span>
                    <div {...styles.terminalSessionActions()}>
                      <Button
                        onClick={() => props.onOpenTerminalSession(session)}
                      >
                        <SquareTerminal size={13} />
                        Open
                      </Button>
                      <Button
                        disabled={closingSessionIds().has(
                          session.terminalSessionId,
                        )}
                        onClick={() => closeSession(session.terminalSessionId)}
                      >
                        {closingSessionIds().has(session.terminalSessionId)
                          ? "Closing"
                          : "Close"}
                      </Button>
                    </div>
                    <small>
                      {terminalSessionStatus(session)}
                      {" - "}
                      {session.lastKnownCwd ?? "cwd unknown"}
                    </small>
                  </article>
                ))}
              </div>
            )}
          </section>
        );
      })()}
    </>
  );
}
interface ClientDetailStateProps {
  message: string;
}
function ClientDetailState(props: ClientDetailStateProps) {
  return (
    <>
      {(() => {
        return <div {...styles.clientDetailState()}>{props.message}</div>;
      })()}
    </>
  );
}
function terminalSessionStatus(session: TerminalSessionInfo): string {
  if (session.exit?.code !== undefined) {
    return `Exited with code ${session.exit.code}`;
  }
  if (session.exit?.signal) return `Exited after ${session.exit.signal}`;
  if (session.exit) return "Exited";
  return "Running";
}
function terminalSessionTabTitle(session: TerminalSessionInfo): string {
  return session.lastKnownTitle ?? commandName(session.launch.command);
}
interface InlineStateProps {
  message: string;
}
function InlineState(props: InlineStateProps) {
  return (
    <>
      {(() => {
        return <div {...styles.div()}>{props.message}</div>;
      })()}
    </>
  );
}
function formatDaemonTimestamp(timeMs?: number): string {
  if (timeMs === undefined || timeMs === 0) return "Unknown";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(new Date(timeMs));
}
function formatDaemonUptime(uptimeSeconds?: number): string {
  if (uptimeSeconds === undefined) return "Unknown";
  const days = Math.floor(uptimeSeconds / 86400);
  const hours = Math.floor((uptimeSeconds % 86400) / 3600);
  const minutes = Math.floor((uptimeSeconds % 3600) / 60);
  const seconds = uptimeSeconds % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m ${seconds}s`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}
function formatUnixTimestamp(timeUnix?: number): string {
  if (timeUnix === undefined || timeUnix === 0) return "Unknown";
  return formatDaemonTimestamp(timeUnix * 1000);
}
function formatCredentialExpiryRemaining(
  expiresAtUnix: number | undefined,
  nowMs: number,
): string {
  if (expiresAtUnix === undefined || expiresAtUnix === 0) {
    return "Expiry unknown";
  }
  const remainingSeconds = Math.floor(expiresAtUnix - nowMs / 1000);
  if (remainingSeconds > 0) {
    return `${formatDurationSeconds(remainingSeconds)} remaining`;
  }
  if (remainingSeconds === 0) return "Expires now";
  return `Expired ${formatDurationSeconds(-remainingSeconds)} ago`;
}
function formatCredentialCreatedAge(
  createdAtUnix: number | undefined,
  nowMs: number,
): string {
  if (createdAtUnix === undefined || createdAtUnix === 0) {
    return "Creation time unknown";
  }
  const elapsedSeconds = Math.floor(nowMs / 1000 - createdAtUnix);
  if (elapsedSeconds > 0) {
    return `${formatDurationSeconds(elapsedSeconds)} ago`;
  }
  if (elapsedSeconds === 0) return "Now";
  return `In ${formatDurationSeconds(-elapsedSeconds)}`;
}
function formatDurationSeconds(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const restSeconds = seconds % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m ${restSeconds}s`;
  if (hours > 0) return `${hours}h ${minutes}m ${restSeconds}s`;
  if (minutes > 0) return `${minutes}m ${restSeconds}s`;
  return `${restSeconds}s`;
}
function commandName(command: string): string {
  const normalized = command.replaceAll("\\", "/");
  return normalized.split("/").filter(Boolean).pop() ?? command;
}
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
function localClientSubject(machine?: Machine): string | undefined {
  if (machine?.clientId && machine.clientSecret) return machine.clientId;
  const binding = machine?.detached;
  return (
    binding &&
    `detached:${binding.id}:${binding.admissionId}:${binding.grantId}`
  );
}
function clientDetailPendingMessage(clientsState: ClientsState): string {
  if (clientsState.phase === "error") {
    return clientsState.message ?? "Client detail failed";
  }
  return "Loading client detail";
}
function clientsOverviewEmptyLabel(clientsState: ClientsState): string {
  if (clientsState.phase === "error") {
    return clientsState.message ?? "Client list failed";
  }
  if (clientsState.phase === "loading" || clientsState.phase === "idle")
    return "Loading clients";
  return "No paired clients";
}
interface DaemonInfoStateViewProps {
  hasMachine: boolean;
  message?: string;
  phase: "idle" | "loading" | "error";
  onPairAgain?: () => void;
}
function DaemonInfoStateView(props: DaemonInfoStateViewProps) {
  const title = createMemo(() =>
    props.phase === "error"
      ? "Daemon info unavailable"
      : props.phase === "loading"
        ? "Loading daemon info"
        : props.hasMachine
          ? "Daemon info unavailable"
          : "Machine unavailable",
  );
  return (
    <>
      {(() => {
        return (
          <div {...styles.messageState()}>
            <div>
              {props.phase === "error" ? (
                <AlertTriangle size={24} />
              ) : props.phase === "loading" ? (
                <Loader2 size={24} />
              ) : (
                <Info size={24} />
              )}
              <strong>{title()}</strong>
              {props.message ? <p>{props.message}</p> : null}
              {props.onPairAgain ? (
                <Button onClick={props.onPairAgain}>Pair again</Button>
              ) : null}
            </div>
          </div>
        );
      })()}
    </>
  );
}

namespace styles {
  export const daemonTool = style({
    containerType: "size",
    gridTemplateColumns: "minmax(0, 1fr)",
    selectors: {
      '& > [role="toolbar"]': { inlineSize: "100%" },
    },
    gridTemplateRows: "auto minmax(0,1fr)",
    display: "grid",
    height: "100%",
    minHeight: "0",
    width: "100%",
    overflow: "hidden",
    backgroundColor: "transparent",
  });
  export const daemonContent = style({
    minHeight: "0",
    overflow: "auto",
    padding: "1rem",
    selectors: { "&[data-scroll-space]": { paddingBlockEnd: "30cqh" } },
  });
  export const facts = style({
    backgroundColor: "var(--workspace-card, transparent)",
    fontSize: "13px",
    overflowWrap: "anywhere",
    selectors: {
      "& > div": {
        display: "grid",
        gridTemplateColumns: "minmax(min(100px, 36%), 28%) minmax(0, 1fr)",
        alignItems: "center",
        minHeight: "var(--iu-row-height)",
        padding: "3px 7px",
        gap: "8px",
      },
      "& > div + div": { borderTop: `1px solid ${theme.borderLight}` },
      "& dt": { color: theme.textSecondary },
      "& dd": {
        display: "grid",
        justifyItems: "start",
        gap: "3px",
        minWidth: 0,
        fontWeight: 500,
        userSelect: "text",
      },
      "& code": { fontSize: "12px" },
    },
  });
  export const instance = style({
    maxWidth: "100%",
    minWidth: 0,
    display: "flex",
    alignItems: "center",
    gap: "6px",
    selectors: { "& button": { flexShrink: 0 } },
  });
  export const overviewSection = style({
    display: "grid",
    gap: "8px",
    minWidth: 0,
  });
  export const connection = style({
    flexShrink: 0,
    fontSize: "12px",
    color: theme.textSecondary,
  });
  export const procSection = style({
    marginTop: "18px",
    minWidth: "0",
  });
  export const procSectionTitle = style({
    marginBottom: "8px",
    fontSize: "1rem",
    color: "rgb(102 112 133 / 1)",
    fontWeight: 800,
  });

  export const clientOverviewCard = style({
    minWidth: 0,
    color: theme.textSecondary,
    fontSize: "13px",
  });
  export const clientOverviewList = style({
    display: "grid",
    gap: "2px",
    margin: "0",
    padding: "0",
    listStyle: "none",
    minWidth: "0",
    selectors: { "& li": { minWidth: "0" } },
  });
  export const clientRow = style({
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    justifyItems: "start",
    textAlign: "left",
    width: "100%",
    minWidth: 0,
    gap: "3px",
    paddingBlock: "6px",
    selectors: {
      "& span:not([data-tone]), & strong": {
        maxWidth: "100%",
        minWidth: 0,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      },
      "& span:not([data-tone])": {
        fontSize: "12px",
        color: theme.textSecondary,
      },
      "& strong": { fontSize: "14px", fontWeight: 600 },
    },
  });
  export const clientList = style({
    display: "grid",
    minWidth: "0",
    alignContent: "flex-start",
    gap: "0.5rem",
    borderWidth: "1px",
    borderColor: "rgb(216 221 231 / 1)",
    borderRadius: "8px",
    backgroundColor: "var(--workspace-card, var(--rieul-bg-subtle))",
    padding: "0.5rem",
  });
  export const clientListItem = style({
    display: "grid",
    gridTemplateColumns: "minmax(0,1fr) auto",
    minWidth: "0",
    alignItems: "center",
    borderWidth: "1px",
    borderColor: "transparent",
    borderRadius: "0.5rem",
    backgroundColor: "rgb(255 255 255 / 1)",
  });
  export const clientListRemoveButton = style({
    marginRight: "0.5rem",
  });
  export const clientListConfirmation = style({
    gridColumn: "span 2/span 2",
    minWidth: "0",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "0.5rem",
    borderTopWidth: "1px",
    borderTopColor: "rgb(237 240 245 / 1)",
    paddingLeft: "1rem",
    paddingRight: "1rem",
    paddingTop: "0.5rem",
    paddingBottom: "0.5rem",
  });
  export const clientListConfirmationMessage = style({
    marginRight: "auto",
    fontSize: "1rem",
    color: "rgb(102 112 133 / 1)",
  });
  export const clientNameRow = style({
    minWidth: "0",
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "0.125rem 0.5rem",
  });
  export const clientAccessMetadata = style({
    display: "flex",
    alignItems: "baseline",
    gap: "6px",
    minWidth: "0",
  });
  export const clientAccessScope = style({
    flex: "0 0 auto",
    fontWeight: 600,
  });
  export const clientScopeIssue = style({ overflowWrap: "anywhere" });
  export const clientDetailPage = style({
    display: "grid",
    minWidth: "0",
    gap: "14px",
  });
  export const clientDetailSection = style({
    minWidth: "0",
    overflow: "hidden",
    borderWidth: "1px",
    borderColor: "rgb(216 221 231 / 1)",
    borderRadius: "8px",
    backgroundColor: "var(--workspace-card, var(--rieul-bg-subtle))",
  });
  export const clientDetailSectionHeader = style({
    selectors: {
      "& h2": {
        margin: "0",
        minWidth: "0",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        fontSize: "1rem",
        color: "rgb(102 112 133 / 1)",
        fontWeight: 800,
      },
      "& span": {
        flex: "0 0 auto",
        fontSize: "1rem",
        color: "rgb(102 112 133 / 1)",
        fontWeight: 650,
      },
    },
    minWidth: "0",
    minHeight: "48px",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "1rem",
    borderBottomWidth: "1px",
    borderBottomColor: "rgb(216 221 231 / 1)",
    backgroundColor: "rgb(251 252 254 / 1)",
    paddingLeft: "1rem",
    paddingRight: "1rem",
    paddingTop: "9px",
    paddingBottom: "9px",
  });
  export const clientIdValue = style({
    minWidth: "0",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "7px",
  });
  export const credentialExpiryRemaining = style({
    fontSize: "1rem",
    color: "rgb(102 112 133 / 1)",
  });

  export const clientDangerZone = style({
    minWidth: "0",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "0.5rem",
    borderTopWidth: "1px",
    borderTopColor: "rgb(237 240 245 / 1)",
    paddingLeft: "1rem",
    paddingRight: "1rem",
    paddingTop: "0.75rem",
    paddingBottom: "0.75rem",
  });

  export const terminalSessionList = style({
    selectors: {
      "& small": {
        overflowWrap: "anywhere",
        gridColumn: "span 3/span 3",
        minWidth: "0",
        fontSize: "1rem",
        color: "rgb(102 112 133 / 1)",
      },
      "& article": {
        display: "grid",
        gridTemplateColumns: "minmax(0,1fr) auto auto",
        minWidth: "0",
        alignItems: "center",
        columnGap: "1rem",
        rowGap: "4px",
        borderBottomWidth: "1px",
        borderBottomColor: "rgb(237 240 245 / 1)",
        paddingLeft: "1rem",
        paddingRight: "1rem",
        paddingTop: "1rem",
        paddingBottom: "1rem",
      },
      "& strong": {
        minWidth: "0",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        fontWeight: 750,
      },
      "& article:last-child": {
        borderBottomWidth: "0px",
      },
      "& span": {
        color: "rgb(102 112 133 / 1)",
      },
    },
    display: "grid",
    minWidth: "0",
  });
  export const terminalSessionActions = style({
    minWidth: "0",
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: "0.5rem",
  });
  export const clientDetailState = style({
    padding: "1rem",
    color: "rgb(102 112 133 / 1)",
  });
  export const messageState = style({
    selectors: {
      "& div": {
        display: "grid",
        justifyItems: "center",
        gap: "8px",
      },
      "& p": {
        margin: "0",
        maxWidth: "420px",
        fontSize: "14px",
        color: "rgb(102 112 133 / 1)",
      },
      "& strong": {
        fontSize: "15px",
        color: "rgb(32 36 45 / 1)",
      },
      "& svg": {
        color: "rgb(152 162 179 / 1)",
      },
    },
    display: "grid",
    height: "100%",
    minHeight: "220px",
    placeItems: "center",
    textAlign: "center",
  });
  export const div = style({
    minWidth: "0",
    borderWidth: "1px",
    borderColor: "rgb(216 221 231 / 1)",
    borderRadius: "8px",
    backgroundColor: "var(--workspace-card, var(--rieul-bg-subtle))",
    paddingLeft: "1rem",
    paddingRight: "1rem",
    paddingTop: "1rem",
    paddingBottom: "1rem",
    fontSize: "14px",
    color: "rgb(102 112 133 / 1)",
  });
}
