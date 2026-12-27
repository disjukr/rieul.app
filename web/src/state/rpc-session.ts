import {
  connectionCoordinatorBunja,
  type ConnectionCoordinator,
} from "./connection-coordinator.ts";
import {
  ClusterAccessError,
  authenticateCluster,
  authenticateDetached,
  synchronizeCluster,
  type ClusterStatus,
} from "../cluster/connection.ts";
import { storeHistory, type ClusterRecord } from "../cluster/storage.ts";
import {
  ClusterIdentityError,
  endpoint,
  hex,
  verifyHistory,
} from "../cluster/trust.ts";
import {
  createSignal,
  createMemo,
  createEffect,
  createRoot,
  getOwner,
  runWithOwner,
  untrack,
  type Accessor,
} from "solid-js";
import { bunja } from "bunja";
import { retryAfter, untilAborted } from "./rpc-recovery.ts";
import { nowBunja } from "./now.ts";
import {
  authenticateWebTransport,
  closeWebTransport as closeProtocolWebTransport,
  openWebTransport,
  isInvalidCredentialsError,
  RpcError,
} from "../protocol/client.ts";
import {
  associateUdpSocket,
  completePairing,
  finalizeClusterClientPromotion,
  getDaemonInfo,
  renewClientCredential,
  renewClusterClientGrant,
  setClusterClientLabel,
  startPairing,
  subscribeClients,
} from "../protocol/generated/client.ts";
import type {
  DaemonInfo,
  UdpAddressFamily,
} from "../protocol/generated/rpc.ts";
import { ProcId } from "../protocol/generated/rpc.ts";
import {
  createUdpAssociations,
  type UdpAssociation,
} from "../protocol/udp-associations.ts";
import {
  DatagramMessageKind,
  decodeDatagramMessage,
  encodeDatagramMessage,
} from "../protocol/wire.ts";
import { MachineBaseUrlScope } from "./machine-scopes.ts";
import { machineBunja, machineStoreBunja } from "./machine-store.ts";
import type { Machine } from "./machines.ts";
import { browserClientLabel, clusterDisplayLabel } from "./client-label.ts";
import type { ConnectionStage, ConnectionState } from "./types.ts";
// The first client-table event is an authenticated snapshot. Read the exact
// direct ID before retiring it; never match cluster and local rows by label.
async function readOwnPairingLabel(transport: WebTransport, clientId: string) {
  const stream = subscribeClients(transport);
  let cancelTimer: (() => void) | undefined;
  try {
    const event = await Promise.race([
      stream.next(),
      new Promise<undefined>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        cancelTimer = () => clearTimeout(timer);
      }),
    ]);
    return event && !event.done && event.value.type === "snapshot"
      ? event.value.rows.find((row) => row.clientId === clientId)?.label
      : undefined;
  } catch {
    return undefined;
  } finally {
    cancelTimer?.();
    void stream.return(undefined).catch(() => {});
  }
}

const CLIENT_CREDENTIAL_RENEWAL_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RPC_SETUP_TIMEOUT_MS = 10_000;
const RECOVERY_TRANSPORT_TIMEOUT_MS = 120_000;
const DATAGRAM_PING_INTERVAL_MS = 5000;
const DATAGRAM_PING_TIMEOUT_MS = 5000;
interface DatagramRuntime {
  closed: boolean;
  udp: ReturnType<typeof createUdpAssociations>;
  nextPingId: number;
  onRtt: (rttMs: number) => void;
  onFailure: (error: Error) => void;
  pendingPing?: DatagramPing;
  pingInterval: ReturnType<typeof setInterval>;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
}
interface DatagramPing {
  pingId: number;
  startedAt: number;
  timeout: ReturnType<typeof setTimeout>;
}
export interface RpcConnection {
  readonly transport: WebTransport;
  readonly generation: number;
  readonly signal: AbortSignal;
}
interface ManagedRpcSession extends RpcConnection {
  closed: boolean;
  localPairing?: boolean;
  authenticatedClientId?: string;
  detached?: boolean;
  promotionInFlight?: boolean;
  clusterLifecycleInFlight?: boolean;
  clusterRenewRetryAt?: number;
  clusterLabelRetryAt?: number;
  datagrams: DatagramRuntime;
  credentialRenewalStarted: boolean;
  renewalTimer?: ReturnType<typeof setInterval>;
  clusterTimer?: ReturnType<typeof setTimeout>;
  clusterSyncing?: boolean;
  newPairing?: boolean;
}
interface IdleDaemonInfoState {
  phase: "idle";
}
interface LoadingDaemonInfoState {
  phase: "loading";
}
interface ReadyDaemonInfoState {
  daemonInfo: DaemonInfo;
  phase: "ready";
  receivedAtMs: number;
}
interface ErrorDaemonInfoState {
  message: string;
  phase: "error";
  needsPairing?: boolean;
}
export type DaemonInfoState =
  | IdleDaemonInfoState
  | LoadingDaemonInfoState
  | ReadyDaemonInfoState
  | ErrorDaemonInfoState;
interface RpcSessionState {
  connection: ConnectionState;
  daemonInfo: DaemonInfoState;
  cluster: ClusterStatus;
}
interface RpcSessionController {
  retryNewClusterRoute: (detached?: boolean) => void;
  refreshCluster: () => Promise<void>;
  refreshDaemonInfo: () => Promise<void>;
  close: () => void;
  closeRpcSession: () => void;
  completePairingSession: (code: string) => ReturnType<typeof completePairing>;
  reconnect: () => void;
  startPairingSession: (
    confirmationCode: string,
    clientLabel: string,
  ) => ReturnType<typeof startPairing>;
  state: Accessor<RpcSessionState>;
  openUdpAssociation: (
    family: UdpAddressFamily,
    signal?: AbortSignal,
  ) => Promise<UdpAssociation>;
  webTransport: () => Promise<WebTransport>;
  waitForConnection: (signal: AbortSignal) => Promise<RpcConnection>;
}
interface RpcSessionControllerEnv {
  coordinator: ConnectionCoordinator;
  applyCluster: (
    record: ClusterRecord,
    sourceId?: string,
    sourceAdmission?: string,
  ) => Promise<void>;
  getMachine: () => Machine | undefined;
  finishPromotion: (
    machineId: string,
    clientId: string,
    secret: string,
  ) => void;
  markDetached: (
    machineId: string,
    binding: NonNullable<Machine["detached"]>,
  ) => void;
  machineId: string;
  setReportedDaemonName: (machineId: string, name: string | undefined) => void;
  setMachineCredentialExpiry: (
    machineId: string,
    clientCredentialExpiresAtUnix: number,
  ) => void;
}
function initialRpcSessionState(): RpcSessionState {
  return {
    connection: { phase: "idle" },
    daemonInfo: { phase: "idle" },
    cluster: { supported: false, message: "Connect to read cluster status." },
  };
}
export const rpcSessionBunja = bunja(() => {
  bunja.use(MachineBaseUrlScope);
  const machineState = bunja.use(machineBunja);
  const machines = bunja.use(machineStoreBunja);
  const now = bunja.use(nowBunja);
  const coordinator = bunja.use(connectionCoordinatorBunja);
  const owner = getOwner();
  let activeController: RpcSessionController | undefined;
  let disposed = false;
  const idleRpcSessionState = initialRpcSessionState();
  const [activeControllerValue, writeActiveController] = createSignal<
    RpcSessionController | undefined
  >(undefined);
  const rpcSession = createMemo<RpcSessionState>(() => {
    const controller = activeControllerValue();
    if (!controller) return idleRpcSessionState;
    return controller.state();
  });
  const connection = createMemo(() => rpcSession().connection);
  const daemonInfo = createMemo(() => rpcSession().daemonInfo);
  const daemonInstanceId = createMemo(() => {
    const info = daemonInfo();
    return info.phase === "ready" ? info.daemonInfo.instanceId : undefined;
  });
  const daemonServerTimeMs = createMemo(() => {
    const info = daemonInfo();
    if (info.phase !== "ready") return undefined;
    const { serverTimeMs } = info.daemonInfo;
    if (serverTimeMs <= 0) return undefined;
    const elapsedMs = Math.max(0, now.nowEverySecond() - info.receivedAtMs);
    return serverTimeMs + elapsedMs;
  });
  const daemonUptimeSeconds = createMemo(() => {
    const info = daemonInfo();
    if (info.phase !== "ready") return undefined;
    const { startedAtMs } = info.daemonInfo;
    if (startedAtMs <= 0) return undefined;
    const serverTime = daemonServerTimeMs();
    if (serverTime === undefined) return undefined;
    const uptimeSeconds = Math.floor((serverTime - startedAtMs) / 1000);
    return Math.max(0, uptimeSeconds);
  });
  bunja.effect(() => {
    disposed = false;
    if (!activeController) setActiveController(instantiateController());
    return () => {
      disposed = true;
      disposeController();
    };
  });
  function controller(): RpcSessionController {
    if (disposed) throw new Error("RPC session is disconnected");
    const current = activeController;
    if (current) return current;
    const controller = instantiateController();
    if (!controller) {
      throw new Error("missing machine");
    }
    setActiveController(controller);
    return controller;
  }
  function replaceController() {
    if (disposed) return;
    disposeController();
    setActiveController(instantiateController());
  }
  function disposeController() {
    activeController?.close();
    setActiveController(undefined);
  }
  function setActiveController(controller: RpcSessionController | undefined) {
    activeController = controller;
    writeActiveController(controller);
  }
  function instantiateController(): RpcSessionController | undefined {
    const machineId = machineState.machineId;
    const machine = untrack(machineState.machine);
    if (!machineId || !machine) {
      return undefined;
    }
    const created = runWithOwner(owner, () =>
      createRoot((dispose) => {
        const controller = createRpcSessionController(
          controllerEnv(machineId, machine.baseUrl),
        );
        const rpcController: RpcSessionController = {
          ...controller,
          close() {
            controller.close();
            dispose();
          },
        };
        createEffect(
          () => {
            const machine = machineState.machine();
            return machine?.cluster ?? machine?.detached;
          },
          (binding, previous) => {
            if (binding && binding !== previous)
              queueMicrotask(() => {
                const machine = untrack(machineState.machine);
                if ((machine?.cluster ?? machine?.detached) === binding)
                  controller.retryNewClusterRoute(
                    machine?.detached === binding,
                  );
              });
          },
        );
        return rpcController;
      }),
    );
    created.reconnect();
    return created;
  }
  function controllerEnv(
    machineId: string,
    baseUrl: string,
  ): RpcSessionControllerEnv {
    return {
      coordinator,
      applyCluster: machines.applyCluster,
      finishPromotion: machines.finishPromotion,
      markDetached: machines.markDetached,
      getMachine: () => {
        const machine = machines.findMachine(machineId);
        return machine?.baseUrl === baseUrl ? machine : undefined;
      },
      machineId,
      setMachineCredentialExpiry: machines.setMachineCredentialExpiry,
      setReportedDaemonName: machines.setReportedDaemonName,
    };
  }
  function closeRpcSession() {
    activeController?.closeRpcSession();
  }
  function reconnect() {
    activeController?.reconnect();
  }
  function resetController() {
    replaceController();
  }
  function startPairingSession(confirmationCode: string, clientLabel: string) {
    return controller().startPairingSession(confirmationCode, clientLabel);
  }
  function completePairingSession(code: string) {
    return controller().completePairingSession(code);
  }
  async function webTransport(): Promise<WebTransport> {
    return controller().webTransport();
  }
  async function waitForConnection(
    signal: AbortSignal,
  ): Promise<RpcConnection> {
    for (;;) {
      signal.throwIfAborted();
      const current = controller();
      try {
        return await current.waitForConnection(signal);
      } catch (error) {
        // A local re-pair may replace a controller inside this scope. Keep
        // reads on this machine only; disposing the scope always ends them.
        if (disposed || current === activeController || !activeController)
          throw error;
      }
    }
  }
  return {
    cluster: () => rpcSession().cluster,
    refreshCluster: () => controller().refreshCluster(),
    refreshDaemonInfo: () => controller().refreshDaemonInfo(),
    closeRpcSession,
    connection,
    daemonInfo,
    daemonInstanceId,
    daemonServerTimeMs,
    daemonUptimeSeconds,
    completePairingSession,
    reconnect,
    resetController,
    startPairingSession,
    openUdpAssociation: (family: UdpAddressFamily, signal?: AbortSignal) =>
      controller().openUdpAssociation(family, signal),
    webTransport,
    waitForConnection,
  };
});
function createRpcSessionController(
  env: RpcSessionControllerEnv,
): RpcSessionController {
  let closed = false;
  let sessionGeneration = 0;
  let pairingStarted = false;
  let paused = false;
  let retryCount = 0;
  let lostAt: number | undefined;
  let ready: ManagedRpcSession | undefined;
  const waiters = new Set<() => void>();
  let cancelScheduled: (() => void) | undefined;
  let attempt: AbortController | undefined;
  let managed: ManagedRpcSession | undefined;
  let lastResume = -Infinity;
  const browserWindow = typeof window === "undefined" ? undefined : window;
  const browserDocument =
    typeof document === "undefined" ? undefined : document;
  browserWindow?.addEventListener("online", resume);
  browserWindow?.addEventListener("pageshow", resume);
  browserDocument?.addEventListener("visibilitychange", resume);
  function resume(event: Event) {
    // Normal navigation also fires pageshow. It must not bypass the very
    // first backoff if a machine failed before the document finished loading.
    if (event.type === "pageshow" && !(event as PageTransitionEvent).persisted)
      return;
    if (closed || paused || browserDocument?.visibilityState === "hidden")
      return;
    // pageshow/online/visibilitychange commonly arrive together on mobile.
    if (Date.now() - lastResume < 250) return;
    lastResume = Date.now();
    if (
      managed &&
      !managed.closed &&
      state().connection.phase === "reachable"
    ) {
      // Give a suspended tab a fresh probe deadline, not a stale timer failure.
      clearPendingDatagramPing(managed.datagrams);
      sendDatagramPing(managed.datagrams);
    } else if (!rpcSession) {
      // A normal navigation emits pageshow while startup is still connecting.
      // Keep that bounded attempt, and any calls already waiting on it.
      env.coordinator.expedite(env.machineId);
    }
  }
  function cancelRetry() {
    cancelScheduled?.();
    cancelScheduled = undefined;
  }
  function scheduleRetry(error: unknown) {
    if (closed || paused || cancelScheduled !== undefined) return;
    const { cancel, retryAt } = env.coordinator.schedule(
      env.machineId,
      ++retryCount,
      () => {
        cancelScheduled = undefined;
        void openInitialSession();
      },
    );
    cancelScheduled = cancel;
    const since = (lostAt ??= Date.now());
    const recovery = {
      since,
      attempt: retryCount,
      error: error instanceof Error ? error.message : "Connection lost",
      retryAt,
      restarting: env.coordinator.restarting(env.machineId),
    };
    setState((state) => ({
      ...state,
      connection: { phase: "offline", recovery },
    }));
  }
  function opening(stage: ConnectionStage) {
    setState((state) => {
      const recovery =
        state.connection.phase === "offline" && state.connection.recovery;
      return {
        ...state,
        connection: recovery
          ? {
              phase: "offline",
              recovery: { ...recovery, retryAt: undefined, stage },
            }
          : { phase: "idle", stage },
        daemonInfo:
          stage === "initializing" ? { phase: "loading" } : state.daemonInfo,
      };
    });
  }
  function loseSession(generation: number, error?: unknown) {
    if (closed || generation !== sessionGeneration) return;
    const needsPairing =
      isInvalidCredentialsError(error) || error instanceof ClusterAccessError;
    if (needsPairing) paused = true;
    invalidateSession(
      needsPairing
        ? {
            phase: "error",
            message: "Pairing expired or was revoked.",
            needsPairing: true,
          }
        : undefined,
    );
    scheduleRetry(error);
  }
  let rpcSession: Promise<ManagedRpcSession> | undefined;
  const [state, setState] = createSignal<RpcSessionState>(
    initialRpcSessionState(),
  );
  const rpcController: RpcSessionController = {
    retryNewClusterRoute(detached) {
      const current = state();
      if (
        (detached &&
          managed?.authenticatedClientId?.startsWith("cluster:") &&
          !managed.detached) ||
        (paused &&
          current.daemonInfo.phase === "error" &&
          current.daemonInfo.needsPairing) ||
        (!paused &&
          managed &&
          !managed.authenticatedClientId &&
          !pairingStarted &&
          current.connection.phase === "reachable")
      )
        reconnect();
    },
    refreshCluster,
    refreshDaemonInfo,
    waitForConnection,
    close,
    closeRpcSession,
    completePairingSession,
    reconnect,
    startPairingSession,
    state,
    openUdpAssociation,
    webTransport: authenticatedWebTransport,
  };
  function close() {
    if (closed) return;
    closed = true;
    env.coordinator.restart(env.machineId, false);
    browserWindow?.removeEventListener("online", resume);
    browserWindow?.removeEventListener("pageshow", resume);
    browserDocument?.removeEventListener("visibilitychange", resume);
    closeRpcSession();
  }
  function reconnect() {
    if (closed) return;
    // Repeated clicks while a bounded recovery attempt is already opening
    // must not reset the backoff or replace the last snapshot.
    if (lostAt !== undefined && !paused && rpcSession && !ready) return;
    if (cancelScheduled !== undefined) {
      // Online/pageshow and manual retry can shorten the wait without
      // clearing the outage or discarding a tool's last snapshot.
      cancelRetry();
      void openInitialSession();
      return;
    }
    invalidateSession();
    paused = false;
    retryCount = 0;
    lostAt = undefined;
    void openInitialSession();
  }
  async function openInitialSession(): Promise<void> {
    const generation = sessionGeneration;
    try {
      await getRpcSession();
    } catch {
      if (!closed && generation === sessionGeneration) setConnectionOffline();
    }
  }
  function authenticatedRpcSession(): Promise<ManagedRpcSession> {
    const machine = currentMachine();
    if (
      !machine ||
      (!machine.cluster &&
        !machine.detached &&
        (!machine.clientId || !machine.clientSecret))
    ) {
      throw new Error("missing paired client credentials");
    }
    // Commands may join the current attempt, but they never start one,
    // bypass backoff, or get queued for replay on the next transport.
    if (!rpcSession || (lostAt !== undefined && !ready))
      throw new Error("RPC session is disconnected");
    return getAuthenticatedRpcSession(rpcSession, machine);
  }
  // Only read-only subscriptions use this gate. Cancelling a waiter must
  // not cancel the machine's shared opening attempt or another tab's wait.
  async function waitForConnection(
    signal: AbortSignal,
  ): Promise<RpcConnection> {
    for (;;) {
      signal.throwIfAborted();
      if (closed) throw new Error("RPC session is disconnected");
      const current = ready;
      if (!current) {
        // A pause holds subscribers without timers. Only the scheduler or an
        // explicit user action may open a connection and release them.
        await new Promise<void>((resolve, reject) => {
          const finish = () => {
            waiters.delete(finish);
            signal.removeEventListener("abort", finish);
            if (signal.aborted) reject(signal.reason);
            else resolve();
          };
          waiters.add(finish);
          signal.addEventListener("abort", finish, { once: true });
        });
        continue;
      }
      const live = AbortSignal.any([signal, current.signal]);
      try {
        const session = await untilAborted(authenticatedRpcSession(), live);
        live.throwIfAborted();
        return session;
      } catch (error) {
        signal.throwIfAborted();
        // A connection can disappear between a wake-up and authentication.
        if (current.signal.aborted) continue;
        throw error;
      }
    }
  }
  function notifyWaiters() {
    for (const finish of waiters) finish();
  }
  async function openUdpAssociation(
    family: UdpAddressFamily,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const pending = authenticatedRpcSession();
    const session = await (signal ? untilAborted(pending, signal) : pending);
    return session.datagrams.udp.open(
      family,
      () => associateUdpSocket(session.transport, { type: "open", family }),
      signal,
    );
  }
  async function authenticatedWebTransport(): Promise<WebTransport> {
    return (await authenticatedRpcSession()).transport;
  }
  function getRpcSession(localPairing = false): Promise<ManagedRpcSession> {
    if (closed || paused)
      return Promise.reject(new Error("RPC session is disconnected"));
    if (rpcSession) return rpcSession;
    cancelRetry();
    opening("connecting");
    const machine = currentMachine();
    if (!machine) throw new Error("missing machine");
    const generation = sessionGeneration;
    const controller = new AbortController();
    attempt = controller;
    // A browser can queue WebTransport handshakes for longer than our setup
    // timeout. Canceling a queued retry puts this machine back at the end.
    const recovering = lostAt !== undefined && !localPairing;
    const startDeadline = () =>
      setTimeout(
        () => controller.abort(new Error("RPC connection timed out")),
        RPC_SETUP_TIMEOUT_MS,
      );
    let deadline = recovering ? undefined : startDeadline();
    const openingTransport = openWebTransport(
      machine,
      undefined,
      controller.signal,
      recovering ? RECOVERY_TRANSPORT_TIMEOUT_MS : undefined,
    ).then((transport) => {
      if (controller.signal.aborted) {
        closeProtocolWebTransport(transport);
        controller.signal.throwIfAborted();
      }
      // Authentication, renewal and the first snapshot still have a short
      // deadline, even if pongs keep arriving.
      if (recovering) deadline = startDeadline();
      return initializeRpcSession(
        transport,
        machine,
        generation,
        controller.signal,
        localPairing,
      );
    });
    const session = untilAborted(openingTransport, controller.signal).finally(
      () => clearTimeout(deadline),
    );
    rpcSession = session;
    session.catch((error) => {
      if (rpcSession === session) loseSession(generation, error);
    });
    return session;
  }
  async function getAuthenticatedRpcSession(
    pending: Promise<ManagedRpcSession>,
    machine: Machine,
  ): Promise<ManagedRpcSession> {
    const session = await pending;
    session.signal.throwIfAborted();
    if (session.localPairing && ready !== session)
      throw new Error("Local pairing is in progress");
    await authenticateManagedSession(session, machine);
    session.signal.throwIfAborted();
    return session;
  }
  async function initializeRpcSession(
    transport: WebTransport,
    machine: Machine,
    generation: number,
    signal: AbortSignal,
    localPairing: boolean,
  ): Promise<ManagedRpcSession> {
    const session = manageRpcSession(
      transport,
      generation,
      signal,
      (rttMs) => {
        if (!closed && generation === sessionGeneration) setDatagramRtt(rttMs);
      },
      (error) => loseSession(generation, error),
    );
    session.localPairing = localPairing;
    if (closed || generation !== sessionGeneration) {
      closeManagedRpcSession(session);
      throw new Error("RPC session was closed");
    }
    managed = session;
    const current = currentMachine();
    if (!current || current.baseUrl !== machine.baseUrl) {
      closeManagedRpcSession(session);
      throw new Error("Machine endpoint changed");
    }
    machine = current;
    if (
      !localPairing &&
      (machine.cluster ||
        machine.detached ||
        (machine.clientId && machine.clientSecret))
    ) {
      opening("authenticating");
      try {
        await authenticateManagedSession(session, machine);
      } catch (err) {
        closeManagedRpcSession(session);
        throw err;
      }
      if (closed || generation !== sessionGeneration) {
        closeManagedRpcSession(session);
        throw new Error("RPC session was closed");
      }
      await renewCredential(session);
      if (closed || generation !== sessionGeneration) {
        closeManagedRpcSession(session);
        throw new Error("RPC session was closed");
      }
    }
    // Re-pairing uses a fresh connection without cluster credentials. The
    // daemon can require a pairing code before it will disclose its info.
    if (localPairing) {
      opening("authenticating");
      return session;
    }
    opening("initializing");
    const info = await readDaemonInfo(session);
    signal.throwIfAborted();
    publishDaemonInfo(session, info);
    return session;
  }
  async function renewCredential(session: ManagedRpcSession): Promise<void> {
    const machine = currentMachine();
    if (
      closed ||
      session.generation !== sessionGeneration ||
      !machine ||
      (!session.detached &&
        (!machine.clientId ||
          !machine.clientSecret ||
          session.authenticatedClientId !== machine.clientId))
    )
      return;
    try {
      const renewal = await renewClientCredential(session.transport);
      if (closed || session.generation !== sessionGeneration) return;
      if (
        !session.detached &&
        currentMachine()?.clientId === session.authenticatedClientId &&
        currentMachine()?.clientSecret === machine.clientSecret
      ) {
        env.setMachineCredentialExpiry(
          machine.id,
          renewal.clientCredentialExpiresAtUnix,
        );
      }
    } catch {
      // A valid session can still be useful even if credential renewal fails.
      // The next renewal tick or authenticated session will retry.
    }
  }
  function startCredentialRenewalLoop(session: ManagedRpcSession): void {
    if (session.credentialRenewalStarted) return;
    session.credentialRenewalStarted = true;
    const timer = setInterval(
      () => void renewCredential(session),
      CLIENT_CREDENTIAL_RENEWAL_INTERVAL_MS,
    );
    session.renewalTimer = timer;
  }
  function closeRpcSession() {
    paused = true;
    invalidateSession();
  }
  function invalidateSession(daemonInfo?: ErrorDaemonInfoState) {
    cancelRetry();
    sessionGeneration++;
    ready = undefined;
    attempt?.abort(new Error("RPC session was closed"));
    attempt = undefined;
    if (managed) closeManagedRpcSession(managed);
    managed = undefined;
    pairingStarted = false;
    const session = rpcSession;
    rpcSession = undefined;
    session?.then(closeManagedRpcSession).catch(() => {});
    if (!closed) setConnectionOffline(daemonInfo);
    if (closed) notifyWaiters();
  }
  async function startPairingSession(
    confirmationCode: string,
    clientLabel: string,
  ) {
    const machine = currentMachine();
    if (!machine) throw new Error("missing machine");
    // Explicit local re-pairing is a separate authentication path, including
    // when the saved cluster route is unavailable or already authenticated.
    const localPairing = Boolean(
      (machine.cluster || machine.detached) && !machine.clientSecret,
    );
    if (localPairing) {
      invalidateSession();
      paused = false;
    }
    pairingStarted = false;
    return await withControllerRpcSession(
      getRpcSession(localPairing),
      async (session) => {
        const response = await startPairing(session.transport, {
          confirmationCode,
          clientLabel,
          clientId: machine.clientId,
        });
        session.signal.throwIfAborted();
        pairingStarted = true;
        return response;
      },
    );
  }
  async function completePairingSession(code: string) {
    if (!pairingStarted || !rpcSession) {
      throw new Error("Pairing was not started on this connection");
    }
    return withControllerRpcSession(rpcSession, async (session) => {
      const credentials = await completePairing(session.transport, { code });
      session.signal.throwIfAborted();
      session.newPairing = true;
      await authenticateManagedSessionWithCredential(
        session,
        credentials.clientId,
        credentials.clientSecret,
      );
      if (session.localPairing) {
        opening("initializing");
        void refreshDaemonInfo();
      }
      return credentials;
    });
  }
  async function withControllerRpcSession<T>(
    session: Promise<ManagedRpcSession>,
    run: (session: ManagedRpcSession) => Promise<T>,
  ): Promise<T> {
    const managedSession = await session;
    if (!isControllerRpcSession(session)) {
      closeManagedRpcSession(managedSession);
      throw new Error("Pairing was not started on this connection");
    }
    return untilAborted(run(managedSession), managedSession.signal);
  }
  function isControllerRpcSession(
    session: Promise<ManagedRpcSession>,
  ): boolean {
    return !closed && rpcSession === session;
  }
  function currentMachine(): Machine | undefined {
    return env.getMachine();
  }
  async function authenticateManagedSession(
    session: ManagedRpcSession,
    machine: Machine,
  ): Promise<void> {
    if (session.detached) return;
    if (
      machine.cluster &&
      session.authenticatedClientId === clusterIdentity(machine.cluster)
    )
      return;
    if (machine.clientId && machine.clientSecret) {
      try {
        await authenticateManagedSessionWithCredential(
          session,
          machine.clientId,
          machine.clientSecret,
        );
        return;
      } catch (error) {
        const current = currentMachine();
        if (
          !isInvalidCredentialsError(error) ||
          current?.baseUrl !== machine.baseUrl ||
          (!current.cluster && !current.detached)
        )
          throw error;
        try {
          await authenticateManagedSessionWithKey(session, current);
          return;
        } catch (fallbackError) {
          // A network or storage failure says nothing about the grant.
          // Keep both credentials and retry the route that actually failed.
          if (fallbackError instanceof ClusterIdentityError) throw error;
          throw fallbackError;
        }
      }
    }
    if (!machine.cluster && !machine.detached)
      throw new Error("missing paired client credentials");
    await authenticateManagedSessionWithKey(session, machine);
  }
  function clusterIdentity(binding: NonNullable<Machine["cluster"]>) {
    return `cluster:${binding.id}:${binding.admissionId}`;
  }
  async function authenticateManagedSessionWithKey(
    session: ManagedRpcSession,
    machine: Machine,
  ) {
    if (closed || session.closed || session.generation !== sessionGeneration)
      throw new Error("RPC session was closed");
    if (machine.cluster) {
      try {
        const record = await authenticateCluster(session.transport, machine);
        if (
          closed ||
          session.closed ||
          session.generation !== sessionGeneration
        )
          throw new Error("RPC session was closed");
        session.authenticatedClientId = clusterIdentity(machine.cluster);
        await env.applyCluster(record);
        return;
      } catch (error) {
        if (
          closed ||
          session.closed ||
          session.generation !== sessionGeneration ||
          session.authenticatedClientId
        )
          throw error;
        try {
          await openDetached();
          return;
        } catch (detachedError) {
          // A definitive rejection on one route must not mask a transient
          // failure on the other. Never treat a generic RPC failure as expiry.
          if (!accessDenied(error)) throw error;
          if (!accessDenied(detachedError)) throw detachedError;
          throw new ClusterAccessError("Cluster access was rejected");
        }
      }
    }
    try {
      await openDetached();
    } catch (error) {
      if (accessDenied(error))
        throw new ClusterAccessError("Detached access was rejected");
      throw error;
    }
    async function openDetached() {
      const { record, binding } = await authenticateDetached(
        session.transport,
        machine,
      );
      if (closed || session.closed || session.generation !== sessionGeneration)
        throw new Error("RPC session was closed");
      session.authenticatedClientId = `detached:${binding.id}:${binding.admissionId}:${binding.grantId}`;
      session.detached = true;
      startCredentialRenewalLoop(session);
      env.markDetached(machine.id, binding);
      await env.applyCluster(record);
    }
  }
  async function authenticateManagedSessionWithCredential(
    session: ManagedRpcSession,
    clientId: string,
    clientSecret: string,
  ): Promise<void> {
    if (closed || session.closed || session.generation !== sessionGeneration)
      throw new Error("RPC session was closed");
    if (session.authenticatedClientId === clientId) return;
    await authenticateWebTransport(session.transport, clientId, clientSecret);
    if (closed || session.closed || session.generation !== sessionGeneration)
      throw new Error("RPC session was closed");
    session.authenticatedClientId = clientId;
    startCredentialRenewalLoop(session);
    void refreshCluster();
  }
  async function readDaemonInfo(
    session: ManagedRpcSession,
  ): Promise<DaemonInfo> {
    try {
      return await getDaemonInfo(session.transport);
    } catch (error) {
      if (isInvalidCredentialsError(error)) throw error;
      // A single lost RPC need not tear down a healthy QUIC connection.
      await retryAfter(500, session.signal);
      session.signal.throwIfAborted();
      return getDaemonInfo(session.transport);
    }
  }
  function publishDaemonInfo(
    session: ManagedRpcSession,
    daemonInfo: DaemonInfo,
  ) {
    ready = session;
    env.coordinator.restart(env.machineId, false);
    retryCount = 0;
    lostAt = undefined;
    notifyWaiters();
    if (
      session.authenticatedClientId &&
      daemonInfo.supportedProcIds.includes(ProcId.SetDaemonName)
    )
      env.setReportedDaemonName(env.machineId, daemonInfo.daemonName);
    setState((state) => ({
      ...state,
      connection:
        state.connection.phase === "reachable"
          ? state.connection
          : { phase: "reachable", generation: session.generation },
      daemonInfo: { phase: "ready", daemonInfo, receivedAtMs: Date.now() },
    }));
    void refreshCluster(daemonInfo);
  }
  let infoRevision = 0;
  async function refreshDaemonInfo(): Promise<void> {
    const session = managed;
    if (!session || (!ready && !session.authenticatedClientId)) return;
    const revision = ++infoRevision;
    const timeout = new AbortController();
    const deadline = setTimeout(
      () => timeout.abort(new Error("Daemon information timed out")),
      10_000,
    );
    try {
      const info = await untilAborted(
        readDaemonInfo(session),
        AbortSignal.any([session.signal, timeout.signal]),
      );
      if (managed === session && revision === infoRevision)
        publishDaemonInfo(session, info);
    } catch (error) {
      if (revision === infoRevision) loseSession(session.generation, error);
    } finally {
      clearTimeout(deadline);
    }
  }
  async function refreshCluster(
    daemonInfoOverride?: DaemonInfo,
  ): Promise<void> {
    const current = state().daemonInfo;
    const session = managed,
      machine = currentMachine(),
      info =
        daemonInfoOverride ??
        (current.phase === "ready" ? current.daemonInfo : undefined);
    if (
      !session ||
      session.closed ||
      closed ||
      session.clusterSyncing ||
      !session.authenticatedClientId ||
      !machine ||
      !info
    )
      return;
    clearTimeout(session.clusterTimer);
    session.clusterSyncing = true;
    try {
      const status = await synchronizeCluster(
        session.transport,
        session.authenticatedClientId === machine.clientId
          ? machine
          : { ...machine, clientId: undefined, clientSecret: undefined },
        info.supportedProcIds,
        session.newPairing,
        session.detached,
      );
      if (closed || session.closed || session.generation !== sessionGeneration)
        return;
      if (status.record) session.newPairing = false;
      if (status.record)
        await env.applyCluster(
          status.record,
          session.authenticatedClientId === machine.clientId &&
            machine.clientSecret
            ? machine.id
            : undefined,
          status.state?.type === "member"
            ? Array.from(status.state.localAdmissionId, (b) =>
                b.toString(16).padStart(2, "0"),
              ).join("")
            : undefined,
        );
      if (closed || session.closed || session.generation !== sessionGeneration)
        return;
      setState((current) => ({ ...current, cluster: status }));
      if (status.state?.type === "member" && status.record?.grantId)
        void refreshClusterAccessLifecycle(
          session,
          machine,
          status.record,
          hex(status.state.localAdmissionId),
          info,
        );
    } catch (error) {
      if (
        !closed &&
        !session.closed &&
        session.generation === sessionGeneration
      )
        setState((current) => ({
          ...current,
          cluster: {
            ...current.cluster,
            message: `Cluster sync: ${error instanceof Error ? error.message : String(error)}. Local pairing is unchanged.`,
          },
        }));
    } finally {
      session.clusterSyncing = false;
      if (
        !closed &&
        !session.closed &&
        session.generation === sessionGeneration
      )
        session.clusterTimer = setTimeout(() => void refreshCluster(), 5000);
    }
  }
  async function refreshClusterAccessLifecycle(
    session: ManagedRpcSession,
    machine: Machine,
    record: ClusterRecord,
    admissionId: string,
    info: DaemonInfo,
  ) {
    if (session.clusterLifecycleInFlight || !record.history || !record.grantId)
      return;
    session.clusterLifecycleInFlight = true;
    const binding = { id: record.id, admissionId };
    const current = () =>
      !closed && session.generation === sessionGeneration && !session.closed;
    try {
      let verified = await verifyHistory(record.history);
      const grant = verified.grants.get(hex(record.grantId));
      const now = Date.now();
      if (!grant || grant.expires * 1000 <= now || !current()) return;
      async function withPrimary<T>(
        operation: (transport: WebTransport) => Promise<T>,
      ): Promise<T | undefined> {
        const primaryId = hex(verified.head.primaryAdmissionId);
        const member = verified.members.get(primaryId);
        if (!member) return;
        if (
          primaryId === admissionId &&
          session.authenticatedClientId === clusterIdentity(binding)
        )
          return operation(session.transport);
        const primary = {
          id: machine.id,
          name: machine.name,
          baseUrl: endpoint(member.endpoint),
          cluster: { id: record.id, admissionId: primaryId },
        };
        const controller = new AbortController();
        let fresh: WebTransport | undefined;
        const timer = setTimeout(() => {
          controller.abort();
          if (fresh) closeProtocolWebTransport(fresh);
        }, 10_000);
        try {
          fresh = await openWebTransport(primary, undefined, controller.signal);
          await authenticateCluster(fresh, primary);
          if (!current() || controller.signal.aborted) return;
          return await operation(fresh);
        } finally {
          clearTimeout(timer);
          if (fresh) closeProtocolWebTransport(fresh);
        }
      }
      if (
        info.supportedProcIds.includes(ProcId.RenewClusterClientGrant) &&
        (session.clusterRenewRetryAt ?? 0) <= now &&
        (!verified.renewalEnabled ||
          grant.expires * 1000 - now <= 14 * 24 * 3600 * 1000)
      ) {
        session.clusterRenewRetryAt =
          now + (verified.renewalEnabled ? 60_000 : 300_000);
        const history = await withPrimary((transport) =>
          renewClusterClientGrant(transport),
        );
        if (history) {
          await verifyHistory(history, record.history);
          record = await storeHistory(history, record.grantId);
          if (!current()) return;
          if (record.history) {
            verified = await verifyHistory(record.history);
            await env.applyCluster(record);
          }
        }
      }
      if (
        current() &&
        grant.label === undefined &&
        info.supportedProcIds.includes(ProcId.SetClusterClientLabel) &&
        (session.clusterLabelRetryAt ?? 0) <= now
      ) {
        session.clusterLabelRetryAt = now + 300_000;
        try {
          const pairedLabel =
            session.localPairing &&
            machine.clientId &&
            session.authenticatedClientId === machine.clientId
              ? await readOwnPairingLabel(session.transport, machine.clientId)
              : undefined;
          if (!current()) return;
          const label = clusterDisplayLabel(
            pairedLabel || browserClientLabel(),
          );
          const history = await withPrimary((transport) =>
            setClusterClientLabel(transport, { label }),
          );
          if (history && current()) {
            await verifyHistory(history, record.history);
            record = await storeHistory(history, record.grantId);
            if (current()) await env.applyCluster(record);
          }
        } catch {
          // Display metadata must not block activation or promotion on mixed versions.
        }
      }
      if (
        verified.renewalEnabled &&
        current() &&
        info.supportedProcIds.includes(ProcId.FinalizeClusterClientPromotion)
      )
        await promoteLocalPairing(session, machine, binding);
    } catch {
      // The live grant remains usable. Unknown/mixed versions, an unavailable
      // primary or a failed cutover must never discard the direct pairing.
    } finally {
      session.clusterLifecycleInFlight = false;
    }
  }
  async function promoteLocalPairing(
    session: ManagedRpcSession,
    machine: Machine,
    binding: NonNullable<Machine["cluster"]>,
  ) {
    const { clientId, clientSecret } = machine;
    if (!clientId || !clientSecret || session.promotionInFlight) return;
    const stillCurrent = () =>
      !closed &&
      session.generation === sessionGeneration &&
      currentMachine()?.baseUrl === machine.baseUrl &&
      currentMachine()?.clientId === clientId &&
      currentMachine()?.clientSecret === clientSecret;
    const controller = new AbortController();
    let fresh: WebTransport | undefined;
    const timer = setTimeout(() => {
      controller.abort();
      if (fresh) closeProtocolWebTransport(fresh);
    }, 10_000);
    session.promotionInFlight = true;
    try {
      const alreadyCluster =
        session.authenticatedClientId === clusterIdentity(binding);
      const transport = alreadyCluster
        ? session.transport
        : (fresh = await openWebTransport(
            { ...machine, cluster: binding },
            undefined,
            controller.signal,
          ));
      if (!alreadyCluster)
        await authenticateCluster(transport, { ...machine, cluster: binding });
      if (!stillCurrent() || controller.signal.aborted) return;
      await finalizeClusterClientPromotion(transport, {
        clientId,
        clientSecret,
      });
      if (!stillCurrent()) return;
      env.finishPromotion(machine.id, clientId, clientSecret);
      if (!alreadyCluster)
        queueMicrotask(() => {
          if (!closed && session.generation === sessionGeneration) reconnect();
        });
    } catch {
      // A lost response or an older daemon must not clear the direct credential.
      // A fresh cluster connection can reconcile the idempotent remote result.
    } finally {
      clearTimeout(timer);
      if (fresh) closeProtocolWebTransport(fresh);
      session.promotionInFlight = false;
    }
  }
  function setConnectionOffline(daemonInfo?: ErrorDaemonInfoState) {
    setState((state) => ({
      ...state,
      connection: { phase: "offline" },
      daemonInfo: daemonInfo ?? { phase: "idle" },
    }));
  }
  function setDatagramRtt(rttMs: number) {
    setState((state) => {
      if (state.connection.phase !== "reachable") return state;
      return {
        ...state,
        connection: { ...state.connection, rttMs },
      };
    });
  }
  return rpcController;
}
function accessDenied(error: unknown) {
  return (
    error instanceof ClusterAccessError ||
    isInvalidCredentialsError(error) ||
    (error instanceof RpcError && error.code === "unauthorized")
  );
}
function manageRpcSession(
  transport: WebTransport,
  generation: number,
  signal: AbortSignal,
  onDatagramRtt: (rttMs: number) => void,
  onFailure: (error: Error) => void,
): ManagedRpcSession {
  const managed: ManagedRpcSession = {
    closed: false,
    generation,
    signal,
    authenticatedClientId: undefined,
    datagrams: startDatagramRuntime(transport, onDatagramRtt, fail),
    credentialRenewalStarted: false,
    transport,
  };
  // Observe loss as soon as transport.ready resolves, including while auth or
  // credential renewal is still pending. Both clean close and rejection count.
  transport.closed.then(
    () => fail(new Error("WebTransport connection closed")),
    (error) =>
      fail(
        error instanceof Error
          ? error
          : new Error("WebTransport connection failed"),
      ),
  );
  function fail(error: Error) {
    if (managed.closed) return;
    closeManagedRpcSession(managed);
    onFailure(error);
  }
  return managed;
}
function closeManagedRpcSession(session: ManagedRpcSession): void {
  if (session.closed) return;
  session.closed = true;
  clearInterval(session.renewalTimer);
  clearTimeout(session.clusterTimer);
  closeDatagramRuntime(session.datagrams);
  closeProtocolWebTransport(session.transport);
}
function startDatagramRuntime(
  transport: WebTransport,
  onRtt: (rttMs: number) => void,
  onFailure: (error: Error) => void,
): DatagramRuntime {
  const runtime: DatagramRuntime = {
    closed: false,
    udp: createUdpAssociations((bytes) => {
      if (
        runtime.closed ||
        bytes.byteLength > transport.datagrams.maxDatagramSize ||
        (runtime.writer.desiredSize ?? 0) <= 0
      ) {
        return false;
      }
      void runtime.writer
        .write(bytes)
        .catch(() => failDatagramRuntime(runtime));
      return true;
    }),
    nextPingId: 0,
    onRtt,
    onFailure,
    pingInterval: setInterval(
      () => sendDatagramPing(runtime),
      DATAGRAM_PING_INTERVAL_MS,
    ),
    writer: transport.datagrams.writable.getWriter(),
  };
  void readDatagrams(transport, runtime);
  sendDatagramPing(runtime);
  return runtime;
}
async function readDatagrams(
  transport: WebTransport,
  runtime: DatagramRuntime,
): Promise<void> {
  const reader = transport.datagrams.readable.getReader();
  runtime.reader = reader;
  try {
    while (!runtime.closed) {
      const { done, value } = await reader.read();
      if (runtime.closed) break;
      if (done) {
        failDatagramRuntime(runtime);
        break;
      }
      await handleIncomingDatagram(runtime, value);
    }
  } catch {
    failDatagramRuntime(runtime);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be detached by transport shutdown.
    }
  }
}
async function handleIncomingDatagram(
  runtime: DatagramRuntime,
  bytes: Uint8Array,
): Promise<void> {
  let message;
  try {
    message = decodeDatagramMessage(bytes);
  } catch {
    return;
  }
  if (message.kind === DatagramMessageKind.UdpPacket) {
    runtime.udp.receive(message);
    return;
  }
  if (message.kind === DatagramMessageKind.Ping) {
    try {
      await runtime.writer.write(
        encodeDatagramMessage({
          kind: DatagramMessageKind.Pong,
          pingId: message.pingId,
        }),
      );
    } catch {
      failDatagramRuntime(runtime);
    }
    return;
  }
  if (message.kind === DatagramMessageKind.Pong) {
    const pending = runtime.pendingPing;
    if (!pending || pending.pingId !== message.pingId) return;
    clearPendingDatagramPing(runtime);
    runtime.onRtt(
      Math.max(1, Math.round(performance.now() - pending.startedAt)),
    );
  }
}
function sendDatagramPing(runtime: DatagramRuntime): void {
  // Keep the outstanding deadline. The interval must not replace a ping just
  // before its timeout fires (both timers use the same interval).
  if (runtime.closed || runtime.pendingPing) return;
  const pingId = nextDatagramPingId(runtime);
  const pending: DatagramPing = {
    pingId,
    startedAt: performance.now(),
    timeout: setTimeout(() => {
      if (runtime.pendingPing !== pending) return;
      failDatagramRuntime(runtime, new Error("Heartbeat timed out"));
    }, DATAGRAM_PING_TIMEOUT_MS),
  };
  runtime.pendingPing = pending;
  runtime.writer
    .write(
      encodeDatagramMessage({
        kind: DatagramMessageKind.Ping,
        pingId,
      }),
    )
    .catch(() => {
      if (runtime.pendingPing === pending) clearPendingDatagramPing(runtime);
      failDatagramRuntime(runtime);
    });
}
function nextDatagramPingId(runtime: DatagramRuntime): number {
  runtime.nextPingId =
    runtime.nextPingId >= Number.MAX_SAFE_INTEGER ? 1 : runtime.nextPingId + 1;
  return runtime.nextPingId;
}
function clearPendingDatagramPing(runtime: DatagramRuntime): void {
  if (!runtime.pendingPing) return;
  clearTimeout(runtime.pendingPing.timeout);
  runtime.pendingPing = undefined;
}
function failDatagramRuntime(
  runtime: DatagramRuntime,
  error = new Error("Datagram channel closed"),
): void {
  if (runtime.closed) return;
  closeDatagramRuntime(runtime);
  runtime.onFailure(error);
}
function closeDatagramRuntime(runtime: DatagramRuntime): void {
  if (runtime.closed) return;
  runtime.closed = true;
  clearInterval(runtime.pingInterval);
  runtime.udp.close();
  void runtime.reader?.cancel().catch(() => {});
  clearPendingDatagramPing(runtime);
  try {
    runtime.writer.releaseLock();
  } catch {
    // The writer may be in an errored state after transport shutdown.
  }
}
