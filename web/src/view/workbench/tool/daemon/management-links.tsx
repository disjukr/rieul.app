import { useBunja } from "bunja/solid";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
} from "solid-js";
import { callServerStream } from "../../../../protocol/client.ts";
import {
  ProcId,
  subscribeWindowsProc,
  type WindowInfo,
} from "../../../../protocol/generated/rpc.ts";
import { Activity, AppWindow, ChevronRight } from "../../../../solid/icons.tsx";
import { machineStoreBunja } from "../../../../state/machine-store.ts";
import { processesBunja } from "../../../../state/processes.ts";
import { rpcSessionBunja } from "../../../../state/rpc-session.ts";
import { workbenchTabBunja } from "../../../../state/workbench.ts";
import { style, theme } from "../../../../zyzz.config.ts";
import { Button } from "../../../ui/button.tsx";
import { useProcessIcons } from "../process-icons.tsx";
import { daemonOverviewHeading } from "./overview-layout.tsx";

interface Representative {
  pid: number;
  label?: string;
}

interface ManagementLinkProps {
  icons: ReturnType<typeof useProcessIcons>;
  onOpen: () => void;
}

export function DaemonManagementLinks() {
  const session = useBunja(rpcSessionBunja);
  const machines = useBunja(machineStoreBunja);
  const tab = useBunja(workbenchTabBunja);
  const icons = useProcessIcons();
  const supports = (proc: ProcId) => {
    const info = session().daemonInfo();
    return (
      info.phase === "ready" && info.daemonInfo.supportedProcIds.includes(proc)
    );
  };
  return (
    <>
      {(() => {
        if (!tab().active() || !machines().selectedIsPaired()) return null;
        if (
          !supports(ProcId.SubscribeWindows) &&
          !supports(ProcId.SubscribeProcesses)
        )
          return null;
        return (
          <section {...styles.section()} aria-label="Windows and processes">
            <h2 {...daemonOverviewHeading()}>Windows &amp; processes</h2>
            <nav aria-label="Daemon management" {...styles.links()}>
              {supports(ProcId.SubscribeWindows) ? (
                <WindowsSummary
                  icons={icons}
                  onOpen={() => tab().setDaemonManagementPage("windows")}
                />
              ) : null}
              {supports(ProcId.SubscribeProcesses) ? (
                <ProcessesSummary
                  icons={icons}
                  onOpen={() => tab().setDaemonManagementPage("processes")}
                />
              ) : null}
            </nav>
          </section>
        );
      })()}
    </>
  );
}

function WindowsSummary(props: ManagementLinkProps) {
  const session = useBunja(rpcSessionBunja);
  const machine = useBunja(machineStoreBunja);
  const [windows, setWindows] = createSignal<WindowInfo[]>();
  const [failed, setFailed] = createSignal(false);
  createEffect(
    createMemo(
      () =>
        [
          machine().selectedId(),
          machine().selectedIsPaired(),
          session().daemonInstanceId(),
          session(),
        ] as const,
      {
        equals: (a, b) => a.every((value, index) => value === b[index]),
      },
    ),
    ([machineId, paired, , rpc]) => {
      setWindows(undefined);
      setFailed(false);
      if (!machineId || !paired) return;
      const stop = new AbortController();
      const rows = new Map<string, WindowInfo>();
      void (async () => {
        try {
          const transport = await rpc.webTransport();
          if (stop.signal.aborted) return;
          for await (const event of callServerStream(
            transport,
            subscribeWindowsProc,
            undefined,
            stop.signal,
          )) {
            if (stop.signal.aborted) return;
            if (event.type === "snapshot") {
              rows.clear();
              for (const row of event.rows) rows.set(row.windowId, row);
            } else {
              for (const id of event.removes) rows.delete(id);
              for (const row of event.upserts) rows.set(row.windowId, row);
            }
            setWindows([...rows.values()]);
          }
        } catch {
          // Keep navigation usable even when the overview stream is unavailable.
        }
        if (!stop.signal.aborted) {
          setWindows(undefined);
          setFailed(true);
        }
      })();
      return () => stop.abort();
    },
  );
  const candidates = createMemo(() => {
    const result = new Map<number, Representative>();
    for (const row of windows() ?? []) {
      if (
        row.processId === undefined ||
        row.processId <= 0 ||
        result.has(row.processId)
      )
        continue;
      result.set(row.processId, { pid: row.processId, label: row.title });
      if (result.size === iconCandidateLimit) break;
    }
    return [...result.values()];
  });
  return (
    <ManagementSummary
      label="Windows"
      icon={AppWindow}
      count={windows()?.length}
      countFailed={failed()}
      singular="window"
      plural="windows"
      candidates={candidates()}
      icons={props.icons}
      onOpen={props.onOpen}
    />
  );
}

function ProcessesSummary(props: ManagementLinkProps) {
  const processes = useBunja(processesBunja);
  const state = () => processes().state();
  const candidates = createMemo(() => {
    if (state().phase !== "ready") return [];
    const rows = state().rows;
    const result = new Map<string, Representative>();
    // Recent PIDs are a useful sample without walking the whole system for icons.
    for (let i = rows.length - 1; i >= 0; i--) {
      const process = rows[i];
      if (process.pid <= 0 || result.has(process.name)) continue;
      result.set(process.name, { pid: process.pid, label: process.name });
      if (result.size === iconCandidateLimit) break;
    }
    return [...result.values()];
  });
  return (
    <ManagementSummary
      label="Processes"
      icon={Activity}
      count={state().phase === "ready" ? state().rows.length : undefined}
      countFailed={state().phase === "error" || state().phase === "unsupported"}
      singular="process"
      plural="processes"
      candidates={candidates()}
      icons={props.icons}
      onOpen={props.onOpen}
    />
  );
}

const iconCandidateLimit = 24;
const iconPreviewLimit = 5;

function ManagementSummary(
  props: {
    label: string;
    icon: typeof Activity;
    count?: number;
    countFailed: boolean;
    singular: string;
    plural: string;
    candidates: Representative[];
  } & ManagementLinkProps,
) {
  const countId = createUniqueId();
  const countLabel = () => {
    const count = props.count;
    if (count === undefined)
      return props.countFailed ? "Count unavailable" : "Loading count…";
    return (
      count.toLocaleString() +
      " " +
      (count === 1 ? props.singular : props.plural)
    );
  };
  createEffect(
    () => (props.icons.scope() ? props.candidates.map(({ pid }) => pid) : []),
    (pids) => props.icons.queue(pids),
  );
  const preview = createMemo(() => {
    const result = new Map<string, string | undefined>();
    for (const { pid, label } of props.candidates) {
      const src = props.icons.get(pid);
      if (!src || result.has(src)) continue;
      result.set(src, label);
      if (result.size === iconPreviewLimit) break;
    }
    return [...result].map(([src, label]) => ({ src, label }));
  });
  return (
    <div {...styles.summary()}>
      <Button
        aria-label={props.label}
        aria-describedby={countId}
        className={styles.link().class}
        onClick={props.onOpen}
        variant="outline"
      >
        <props.icon size={16} />
        <span>{props.label}</span>
        <ChevronRight size={14} />
      </Button>
      <span id={countId} {...styles.count()}>
        {countLabel()}
      </span>
      {preview().length ? (
        <div {...styles.icons()} aria-hidden="true">
          <For each={preview()}>
            {(item) => (
              <img
                {...styles.icon()}
                src={item.src}
                alt=""
                title={item.label}
              />
            )}
          </For>
        </div>
      ) : null}
    </div>
  );
}

namespace styles {
  export const section = style({ display: "grid", gap: "8px", minWidth: 0 });
  export const links = style({
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit,minmax(min(100%, 160px),1fr))",
    gap: "8px",
  });
  export const summary = style({
    display: "grid",
    minWidth: 0,
    alignContent: "start",
    gap: "0.5rem",
    padding: "0.5rem",
    backgroundColor: "var(--workspace-card, var(--rieul-bg-primary))",
    borderColor: theme.borderLight,
    borderWidth: "1px",
    borderRadius: "0.5rem",
  });
  export const link = style({
    justifyContent: "start",
    color: theme.textControl,
    selectors: {
      "& svg:last-child": { marginLeft: "auto", color: theme.textTertiary },
    },
  });
  export const count = style({
    paddingLeft: "0.5rem",
    color: theme.textSecondary,
    fontSize: "0.875rem",
  });
  export const icons = style({
    display: "flex",
    flexWrap: "wrap",
    paddingLeft: "0.5rem",
    gap: "0.4rem",
    alignItems: "center",
  });
  export const icon = style({
    width: "20px",
    height: "20px",
    objectFit: "contain",
  });
}
