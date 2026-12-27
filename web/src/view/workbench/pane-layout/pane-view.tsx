import { unroot } from "iu";
import { style, theme } from "../../../zyzz.config.ts";
import {
  onCleanup,
  untrack,
  createSignal,
  createMemo,
  createEffect,
} from "solid-js";
import { WorkbenchTabIdContext } from "../../../state/workbench-context.ts";
import { useBunja } from "bunja/solid";
import { MachineProvider } from "../../../state/machine.tsx";
import { Loader2 } from "../../../solid/icons.tsx";
import { closeTerminalSession } from "../../../protocol/generated/client.ts";
import { machineStoreBunja } from "../../../state/machine-store.ts";
import { recoveryOf } from "../../../state/types.ts";
import { rpcSessionBunja } from "../../../state/rpc-session.ts";
import { workbenchBunja, workbenchTabBunja } from "../../../state/workbench.ts";
import { WorkbenchToolContent } from "../tool/index.tsx";
import { Button } from "../../ui/button.tsx";
import { ModalDialog } from "../../ui/dialog.tsx";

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
    <div
      {...styles.body({ className: "workbench-pane-body " + unroot })}
      data-pane-id={location()?.pane.id}
    >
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
            Machine unavailable. Close this tab or restore access to the
            machine.
          </div>
        )}
      </section>
    </div>
  );
}

interface UnsavedCloseConfirmModalProps {
  machineNames: string[];
  dirtyCount: number;
  kind: "pane" | "tab";
  onCancel: () => void;
  onConfirm: () => void;
}
export function UnsavedCloseConfirmModal(props: UnsavedCloseConfirmModalProps) {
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

  export const body = style({
    font: "inherit",
    fontSize: "12px",
    fontFamily: "var(--rieul-font-native)",
    color: theme.textPrimary,
    lineHeight: 1.5,
    height: "100%",
    position: "relative",
    overflow: "hidden",
    borderRadius: "0 0 12px 12px",
    "--iu-row-height": "initial",
    "@container dock-page (max-width: 272px)": {
      marginTop: "var(--iu-dock-header)",
      height: "calc(100% - var(--iu-dock-header))",
    },
    "@media (max-width:680px)": { borderRadius: "0" },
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
  export const div = style({
    display: "flex",
    justifyContent: "flex-end",
    gap: "0.5rem",
  });
}
