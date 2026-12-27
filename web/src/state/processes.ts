import {
  createSignal,
  createMemo,
  createEffect,
  createRoot,
  getOwner,
  runWithOwner,
  untrack,
} from "solid-js";
import { bunja } from "bunja";
import { subscribeRpc } from "./rpc-recovery.ts";
import {
  ProcId,
  subscribeProcessesProc,
  type ProcessInfo,
  type ProcessesTableEvent,
} from "../protocol/generated/rpc.ts";
import { rpcSessionBunja } from "./rpc-session.ts";
interface ProcessesState {
  message?: string;
  phase: "loading" | "stale" | "ready" | "error" | "unsupported";
  rows: ProcessInfo[];
}
export const processesBunja = bunja(() => {
  const session = bunja.use(rpcSessionBunja);
  const [state, setState] = createSignal<ProcessesState>({
    phase: "loading",
    rows: [],
  });
  const owner = getOwner();
  bunja.effect(() => {
    let stop: (() => void) | undefined;
    let lastInstance: string | undefined;
    function start() {
      stop?.();
      stop = undefined;
      const info = untrack(session.daemonInfo);
      if (info.phase === "error") {
        setState({
          phase: "error",
          message: "Daemon info unavailable",
          rows: [],
        });
        return;
      }
      if (info.phase !== "ready") {
        const connection = untrack(session.connection);
        const recovering =
          connection.phase === "offline" && connection.recovery;
        setState((current) =>
          (recovering || info.phase === "loading") &&
          (current.phase === "ready" || current.phase === "stale")
            ? { phase: "stale", rows: current.rows }
            : { phase: "loading", rows: [] },
        );
        return;
      }
      if (
        !info.daemonInfo.supportedProcIds.includes(ProcId.SubscribeProcesses)
      ) {
        setState({
          phase: "unsupported",
          message: "This daemon does not support process subscriptions.",
          rows: [],
        });
        return;
      }
      setState((current) =>
        current.phase === "stale" && lastInstance === info.daemonInfo.instanceId
          ? current
          : { phase: "loading", rows: [] },
      );
      lastInstance = info.daemonInfo.instanceId;
      const controller = new AbortController();
      stop = () => controller.abort();
      void (async () => {
        try {
          for await (const event of subscribeRpc(
            session,
            subscribeProcessesProc,
            undefined,
            controller.signal,
            (error) =>
              setState((current) => ({
                phase: current.rows.length ? "stale" : "error",
                rows: current.rows,
                message: error instanceof Error ? error.message : String(error),
              })),
          )) {
            if (controller.signal.aborted) return;
            setState((current) => ({
              phase: "ready",
              rows: applyProcessesEvent(current.rows, event),
            }));
          }
        } catch (error) {
          if (!controller.signal.aborted)
            setState({
              phase: "error",
              rows: [],
              message: error instanceof Error ? error.message : String(error),
            });
        }
      })();
    }
    const dispose = runWithOwner(owner, () =>
      createRoot((dispose) => {
        // A metadata refresh (e.g. daemon name) does not invalidate a live stream.
        const subscription = createMemo(() => {
          const info = session.daemonInfo();
          if (info.phase !== "ready") return info.phase;
          return info.daemonInfo.supportedProcIds.includes(
            ProcId.SubscribeProcesses,
          )
            ? "ready:" + info.daemonInfo.instanceId
            : "unsupported";
        });
        createEffect(subscription, () => start());
        return dispose;
      }),
    );
    return () => {
      dispose();
      stop?.();
    };
  });
  return { state };
});
function applyProcessesEvent(
  currentRows: ProcessInfo[],
  event: ProcessesTableEvent,
): ProcessInfo[] {
  if (event.type === "snapshot") {
    return sortedProcesses(event.rows);
  }
  const rowsByPid = new Map(currentRows.map((row) => [row.pid, row]));
  for (const pid of event.removePids) {
    rowsByPid.delete(pid);
  }
  for (const row of event.upserts) {
    rowsByPid.set(row.pid, row);
  }
  return sortedProcesses([...rowsByPid.values()]);
}
function sortedProcesses(rows: ProcessInfo[]): ProcessInfo[] {
  return [...rows].sort((a, b) => a.pid - b.pid);
}
