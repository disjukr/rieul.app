import { MachineIdScope } from "../../../state/machine-scopes.ts";
import { WorkbenchTabIdScope } from "../../../state/workbench-scopes.ts";
import { style, theme } from "../../../zyzz.config.ts";
import {
  createEffect,
  createSignal,
  createMemo,
  type Accessor,
} from "solid-js";
import { useBunja } from "bunja/solid";
import { recoveryOf } from "../../../state/types.ts";
import { KeyRound, Loader2, WifiOff } from "../../../solid/icons.tsx";
import { MachineIcon } from "../../machine-icon.tsx";
import { rpcSessionBunja } from "../../../state/rpc-session.ts";
import { machineBunja } from "../../../state/machine-store.ts";
import {
  displayName,
  explorerNavigationBunja,
  pathCrumbs,
} from "../../../state/explorer.ts";
import type { WorkbenchTab } from "../../../state/workbench.ts";
export function TabIcon(props: { id: string; machineId: string }) {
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
  // DockTab provides a label and title. Keep the connection status available
  // separately to screen readers without changing the tab's accessible name.
  const [icon, ref] = createSignal<HTMLSpanElement>();
  createEffect(
    () => ({
      icon: icon(),
      machine: machine().machine()?.name ?? props.machineId,
      status: issueLabel(),
    }),
    ({ icon, machine, status }) => {
      icon
        ?.closest('[role="tab"]')
        ?.setAttribute(
          "aria-description",
          status ? machine + " · " + status : machine,
        );
    },
  );
  return (
    <span
      ref={ref}
      {...styles.icon()}
      data-tab-id={props.id}
      data-tab-machine={props.machineId}
    >
      <MachineIcon machine={machine().machine()} size={14} />
      {issue() ? (
        <span {...styles.offline()} aria-hidden="true" title={issueLabel()}>
          {issue() === "recovering" ? (
            <Loader2 size={12} className={styles.retrying().class} />
          ) : issue() === "pairing" ? (
            <KeyRound size={11} />
          ) : (
            <WifiOff size={11} />
          )}
        </span>
      ) : null}
    </span>
  );
}
export function useWorkbenchTabLabel(
  tab: Accessor<WorkbenchTab>,
): Accessor<string> {
  const navigation = useBunja(explorerNavigationBunja, () => [
    MachineIdScope.bind(tab().machineId),
    WorkbenchTabIdScope.bind(tab().id),
  ]);
  const currentPath = () => navigation().currentPath();
  const openedFile = () => navigation().openedFile();
  const specialLocation = () => navigation().specialLocation();
  return createMemo(() => {
    if (tab().tool === "files") {
      if (specialLocation() === "trash") return "Trash";
      return openedFile()
        ? displayName(openedFile()!)
        : folderNameFromPath(currentPath());
    }
    if (tab().tool === "processes") {
      return tab().processDetailPid === undefined ? "Processes" : tab().title;
    }
    if (tab().tool === "windows") {
      return tab().windowDetailId === undefined ? "Windows" : tab().title;
    }
    return tab().title;
  });
}
function folderNameFromPath(path?: string): string {
  const crumbs = pathCrumbs(path);
  return crumbs[crumbs.length - 1]?.label ?? "Files";
}

namespace styles {
  export const icon = style({
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    flexShrink: 0,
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
}
