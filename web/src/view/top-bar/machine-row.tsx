import { createMemo, createSignal } from "solid-js";
import { useBunja } from "bunja/solid";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  MoreHorizontal,
  KeyRound,
  Loader2,
  Radio,
  RefreshCw,
  Settings,
  Trash2,
  Unlink,
} from "../../solid/icons.tsx";
import { machineBunja, machineStoreBunja } from "../../state/machine-store.ts";
import { machineModalBunja } from "../../state/machine-modal.ts";
import { machineColors, type Machine } from "../../state/machines.ts";
import {
  rpcSessionBunja,
  type DaemonInfoState,
} from "../../state/rpc-session.ts";
import { nowBunja } from "../../state/now.ts";
import {
  connectionStageLabel,
  recoveryOf,
  type ConnectionState,
} from "../../state/types.ts";
import { workbenchBunja } from "../../state/workbench.ts";
import { style, theme } from "../../zyzz.config.ts";
import {
  MachineIcon,
  machineIconOptions,
  ColorSwatch,
} from "../machine-icon.tsx";
import {
  clampFloatingMenuPosition,
  FloatingMenu,
  FloatingMenuItem,
  type FloatingMenuPosition,
  useFloatingMenuDismiss,
} from "../ui/floating-menu.tsx";
import type { useMachineReorder } from "./machine-reorder.ts";
import { MachineTools } from "./tool-launchers.tsx";

type MenuKind = "tools" | "connection" | "actions";

export function MachineRow(props: {
  id: string;
  collapsed: boolean;
  reorder: ReturnType<typeof useMachineReorder>;
  onLaunch: () => void;
}) {
  const store = useBunja(machineStoreBunja);
  const modal = useBunja(machineModalBunja);
  const state = useBunja(machineBunja);
  const workbench = useBunja(workbenchBunja);
  // One live status per machine. Workbench tools reuse this same scoped session.
  const rpc = useBunja(rpcSessionBunja);
  const machine = () => state().machine();
  const name = () => machine()?.name ?? props.id;
  const focused = () => workbench().activeTab()?.machineId === props.id;
  const expanded = () => store().expandedIds().includes(props.id);
  const detail = () => connectionDetail(rpc().connection(), rpc().daemonInfo());
  const needsPairing = () => {
    const info = rpc().daemonInfo();
    return info.phase === "error" && info.needsPairing;
  };
  const phase = () => {
    if (needsPairing()) return "pairing";
    const connection = rpc().connection();
    const recovery = recoveryOf(connection);
    if (recovery) return recovery.attempt >= 6 ? "unavailable" : "recovering";
    return connection.phase;
  };
  const menuRef = { current: null as HTMLDivElement | null };
  const [menu, setMenu] = createSignal<{
    kind: MenuKind;
    position: FloatingMenuPosition;
  }>();
  const close = () => setMenu(undefined);
  useFloatingMenuDismiss(() => !!menu(), menuRef, close, {
    closeOnScroll: true,
  });
  function open(kind: MenuKind, target: HTMLElement) {
    const rect = target.getBoundingClientRect();
    setMenu({
      kind,
      position: clampFloatingMenuPosition(rect.right + 8, rect.top, {
        itemCount: kind === "actions" ? 15 : 8,
        width: kind === "connection" ? 320 : 216,
      }),
    });
  }
  function onKeyDown(
    event: KeyboardEvent & { currentTarget: HTMLButtonElement },
  ) {
    if (
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      ["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"].includes(event.key)
    ) {
      event.preventDefault();
      const items = store().machines();
      const index = items.findIndex((m) => m.id === props.id);
      const target =
        items[
          index +
            (event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1)
        ];
      if (index < 0 || !target) return;
      const button = event.currentTarget;
      store().moveMachine(props.id, target.id);
      queueMicrotask(() => button.focus({ preventScroll: true }));
    } else if (
      event.key === "ContextMenu" ||
      (event.shiftKey && event.key === "F10")
    ) {
      event.preventDefault();
      open("actions", event.currentTarget);
    }
  }
  function launch() {
    close();
    props.onLaunch();
  }
  function customize(changes: Pick<Machine, "color" | "icon">) {
    store().updateMachine(props.id, (old) => ({ ...old, ...changes }));
    close();
  }
  function unpair() {
    close();
    store().clearMachineCredentials(props.id);
    rpc().resetController();
  }
  function status() {
    return (
      <button
        {...styles.action()}
        type="button"
        title={detail()}
        aria-label={"Connection: " + detail() + " · " + name()}
        aria-haspopup="dialog"
        aria-expanded={menu()?.kind === "connection" ? "true" : "false"}
        onClick={(event) => open("connection", event.currentTarget)}
      >
        {phase() === "recovering" || phase() === "unavailable" ? (
          <span {...styles.reconnecting()} data-phase={phase()}>
            <Loader2 size={14} aria-hidden="true" />
          </span>
        ) : needsPairing() ? (
          <KeyRound size={14} className={styles.pairing().class} />
        ) : (
          <span {...styles.dot()} data-phase={phase()} />
        )}
      </button>
    );
  }
  function actions() {
    return (
      <button
        {...styles.action()}
        type="button"
        title={name() + " actions"}
        aria-label="Machine actions"
        aria-haspopup="menu"
        aria-expanded={menu()?.kind === "actions" ? "true" : "false"}
        onClick={(event) => open("actions", event.currentTarget)}
      >
        <MoreHorizontal size={14} />
      </button>
    );
  }
  return (
    <section
      {...styles.group()}
      data-machine-group={props.id}
      data-compact={props.collapsed ? "" : undefined}
      data-focused={focused() ? "" : undefined}
      aria-label={name()}
    >
      <div {...styles.row()}>
        <button
          type="button"
          {...styles.toggle()}
          data-machine-id={props.id}
          data-machine-dragging={
            props.reorder.preview()?.source === props.id ? "" : undefined
          }
          data-machine-drop-target={
            props.reorder.preview()?.target === props.id ? "" : undefined
          }
          aria-label={name()}
          title={props.collapsed ? name() + " · " + detail() : name()}
          aria-expanded={
            (props.collapsed ? menu()?.kind === "tools" : expanded())
              ? "true"
              : "false"
          }
          aria-haspopup={props.collapsed ? "dialog" : undefined}
          onClick={(event) => {
            if (props.reorder.consumeClick(event, props.id)) return;
            if (props.collapsed) open("tools", event.currentTarget);
            else store().toggleMachine(props.id);
          }}
          onKeyDown={onKeyDown}
          onPointerDown={(event) => props.reorder.pointerDown(event, props.id)}
          onTouchStart={(event) => props.reorder.touchStart(event, props.id)}
          onContextMenu={(event) => {
            if (props.reorder.consumeContextMenu(event, props.id)) return;
            event.preventDefault();
            open("actions", event.currentTarget);
          }}
        >
          {!props.collapsed ? (
            expanded() ? (
              <ChevronDown size={12} />
            ) : (
              <ChevronRight size={12} />
            )
          ) : null}
          <MachineIcon machine={machine()} size={props.collapsed ? 19 : 16} />
          {props.collapsed ? (
            <span {...styles.dot()} data-phase={phase()} data-compact="" />
          ) : (
            <span {...styles.name()}>{name()}</span>
          )}
        </button>
        {!props.collapsed ? (
          <>
            {status()}
            {actions()}
          </>
        ) : null}
      </div>
      {!props.collapsed && expanded() ? (
        <MachineTools machineId={props.id} onLaunch={launch} />
      ) : null}
      {menu()?.kind === "connection" ? (
        <ConnectionPopover
          menuRef={menuRef}
          position={menu()?.position}
          machine={machine()}
          connection={rpc().connection()}
          daemonInfo={rpc().daemonInfo()}
          pairAgain={
            needsPairing()
              ? () => {
                  unpair();
                  modal().openPairMachineModal(props.id);
                }
              : undefined
          }
          reconnect={() => {
            close();
            rpc().reconnect();
          }}
        />
      ) : null}
      {menu()?.kind === "tools" ? (
        <FloatingMenu
          menuRef={menuRef}
          position={menu()?.position}
          className={styles.machineMenu().class}
          role="dialog"
          aria-label={name() + " tools"}
        >
          <div {...styles.row()}>
            <span {...styles.name()}>{name()}</span>
            {status()}
            {actions()}
          </div>
          <MachineTools machineId={props.id} onLaunch={launch} />
        </FloatingMenu>
      ) : null}
      {menu()?.kind === "actions" ? (
        <FloatingMenu
          menuRef={menuRef}
          position={menu()?.position}
          className={styles.machineMenu().class}
          aria-label={name() + " actions"}
        >
          <div {...styles.machineMenuHeader()}>{name()}</div>
          <FloatingMenuItem
            onClick={() => {
              close();
              void rpc().reconnect();
            }}
          >
            <RefreshCw size={15} />
            Reconnect
          </FloatingMenuItem>
          <FloatingMenuItem
            onClick={() => {
              close();
              modal().openConfigMachineModal(props.id);
            }}
          >
            <Settings size={15} />
            Configure
          </FloatingMenuItem>
          {machine()?.clientId && machine()?.clientSecret ? (
            <FloatingMenuItem onClick={unpair}>
              <Unlink size={15} />
              Unpair
            </FloatingMenuItem>
          ) : state().isPaired() ? null : (
            <FloatingMenuItem
              onClick={() => {
                close();
                modal().openPairMachineModal(props.id);
              }}
            >
              <Radio size={15} />
              Pair
            </FloatingMenuItem>
          )}
          <div {...styles.machineMenuDivider()} aria-hidden="true" />
          <div {...styles.machineMenuHeader()}>Icon</div>
          <div {...styles.iconPickerMenu()} role="group" aria-label="Icon">
            {machineIconOptions.map(({ icon: Icon, label, name: icon }) => (
              <FloatingMenuItem
                className={styles.iconPickerItem().class}
                aria-label={label}
                title={label}
                aria-pressed={
                  (machine()?.icon ?? "monitor") === icon ? "true" : "false"
                }
                onClick={() => customize({ icon })}
              >
                <Icon size={17} />
              </FloatingMenuItem>
            ))}
          </div>
          <div {...styles.machineMenuHeader()}>Color</div>
          <div {...styles.colorPicker()} role="group" aria-label="Color">
            {machineColors.map((color) => (
              <FloatingMenuItem
                className={styles.iconPickerItem().class}
                aria-label={color}
                title={color}
                aria-pressed={machine()?.color === color ? "true" : "false"}
                onClick={() => customize({ color })}
              >
                <ColorSwatch color={color} />
              </FloatingMenuItem>
            ))}
          </div>
          <div {...styles.machineMenuDivider()} aria-hidden="true" />
          <FloatingMenuItem
            tone="danger"
            className={styles.machineMenuDangerItem().class}
            onClick={() => {
              close();
              modal().openDeleteMachineModal(props.id);
            }}
          >
            <Trash2 size={15} />
            Delete
          </FloatingMenuItem>
        </FloatingMenu>
      ) : null}
    </section>
  );
}
function ConnectionPopover(componentProps: {
  reconnect: () => void;
  pairAgain?: () => void;
  connection?: ConnectionState;
  daemonInfo: DaemonInfoState;
  machine?: Machine;
  menuRef: { current: HTMLDivElement | null };
  position?: FloatingMenuPosition;
}) {
  const clock = useBunja(nowBunja);
  const recovery = () => recoveryOf(componentProps.connection);
  const retryLabel = () => {
    const retry = recovery();
    if (!retry?.retryAt) return connectionStageLabel(retry?.stage);
    const seconds = Math.ceil(
      (retry.retryAt - clock().nowEverySecond()) / 1000,
    );
    return seconds > 0 ? `In ${seconds}s` : "Now";
  };
  const daemon = createMemo(() =>
    componentProps.daemonInfo.phase === "ready"
      ? componentProps.daemonInfo.daemonInfo
      : undefined,
  );
  return (
    <FloatingMenu
      className={styles.connectionPopover().class}
      menuRef={componentProps.menuRef}
      position={componentProps.position}
      role="dialog"
      aria-label={`${componentProps.machine?.name ?? "Machine"} connection`}
    >
      <div {...styles.popoverHeader()}>
        <div {...styles.popoverTitle()}>
          {componentProps.connection?.phase === "reachable" ? (
            <CheckCircle2 size={14} className={styles.checkCircle2().class} />
          ) : (
            <Radio size={14} className={styles.radio().class} />
          )}
          <span>{componentProps.machine?.name ?? "No machine"}</span>
        </div>
        <div {...styles.popoverMeta()}>
          {connectionDetail(
            componentProps.connection,
            componentProps.daemonInfo,
          )}
        </div>
      </div>
      <ConnectionRow
        label="Transport"
        value={
          componentProps.connection?.phase === "reachable"
            ? "WebTransport"
            : "-"
        }
      />
      <ConnectionRow
        label="Endpoint"
        value={
          componentProps.machine?.baseUrl.replace(/^https?:\/\//, "") ?? "-"
        }
      />
      {recovery() ? (
        <>
          <ConnectionRow
            label="Disconnected"
            value={new Date(recovery()!.since).toLocaleTimeString()}
          />
          <ConnectionRow label="Last error" value={recovery()!.error} wrap />
          <ConnectionRow label="Next retry" value={retryLabel()} />
        </>
      ) : daemon() ? (
        <>
          <ConnectionRow label="OS" value={daemon()?.os ?? "-"} />
          <ConnectionRow label="Version" value={daemon()?.version ?? "-"} />
          <ConnectionRow
            label="Instance"
            value={daemon()?.instanceId ?? componentProps.daemonInfo.phase}
          />
          <ConnectionRow
            label="RPC"
            value={
              daemon() ? `${daemon()!.supportedProcIds.length} procedures` : "-"
            }
          />
        </>
      ) : null}
      {componentProps.pairAgain ? (
        <FloatingMenuItem onClick={componentProps.pairAgain}>
          <KeyRound size={15} />
          Pair again
        </FloatingMenuItem>
      ) : null}
      {componentProps.connection?.phase === "offline" && !recovery()?.stage ? (
        <FloatingMenuItem onClick={componentProps.reconnect}>
          <RefreshCw size={15} />
          {recovery() ? "Reconnect now" : "Reconnect"}
        </FloatingMenuItem>
      ) : null}
    </FloatingMenu>
  );
}

function ConnectionRow(componentProps: {
  label: string;
  value: string;
  wrap?: boolean;
}) {
  return (
    <div {...styles.popoverRow()}>
      <span {...styles.popoverLabel()}>{componentProps.label}</span>
      <span
        {...styles.popoverValue()}
        data-wrap={componentProps.wrap ? "" : undefined}
        title={componentProps.value}
      >
        {componentProps.value}
      </span>
    </div>
  );
}

function connectionDetail(
  connection: ConnectionState | undefined,
  daemonInfo: DaemonInfoState,
): string {
  if (daemonInfo.phase === "error" && daemonInfo.needsPairing)
    return "Pairing required";
  if (recoveryOf(connection)) return "Daemon unavailable · Reconnecting…";
  if (connection?.phase === "reachable") {
    const rtt =
      connection.rttMs === undefined ? "live" : `${connection.rttMs} ms`;
    return daemonInfo.phase === "ready"
      ? `Daemon ready · ${rtt}`
      : `Transport ready · daemon ${daemonInfo.phase}`;
  }
  if (connection?.phase === "idle")
    return connectionStageLabel(connection.stage);
  return "Daemon unavailable";
}

namespace styles {
  export const group = style({
    minWidth: "0",
    padding: "4px",
    borderRadius: "14px",
    border: "1px solid rgba(255,255,255,.34)",
    backgroundColor: "rgba(248,248,248,.28)",
    boxShadow:
      "inset 0 1px 0 rgba(255,255,255,.55),0 5px 15px rgba(18,25,38,.035)",
    WebkitBackdropFilter: "blur(30px)",
    backdropFilter: "blur(30px)",
    selectors: {
      "&[data-focused]": {
        backgroundColor: "rgba(248,248,248,.45)",
        borderColor: "rgba(255,255,255,.65)",
      },
      "&[data-compact]": { padding: "3px", alignSelf: "center", width: "100%" },
      "&[data-compact][data-focused]": {
        backgroundColor: "rgba(255,255,255,.77)",
      },
    },
  });
  export const row = style({
    display: "flex",
    alignItems: "center",
    minWidth: "0",
  });
  export const toggle = style({
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "5px",
    minWidth: "0",
    flex: "1 1 0%",
    border: "0",
    borderRadius: "9px",
    padding: "0 4px",
    backgroundColor: "transparent",
    height: "34px",
    cursor: "pointer",
    color: theme.textSecondary,
    position: "relative",
    userSelect: "none",
    WebkitTouchCallout: "none",
    selectors: {
      "& svg": { flex: "0 0 auto" },
      "&:only-child": { height: "40px" },
      "&:hover": { backgroundColor: "rgba(255,255,255,.38)" },
      "&[data-machine-dragging]": { cursor: "grabbing", opacity: 0.55 },
      "&[data-machine-drop-target]": {
        outline: "2px solid",
        outlineColor: theme.accent,
      },
    },
    "@media (max-width: 680px)": { height: "44px", gap: "8px" },
  });
  export const name = style({
    minWidth: "0",
    flex: "1 1 0%",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
    overflow: "hidden",
    textAlign: "left",
    fontSize: "12px",
    lineHeight: 1.5,
    fontWeight: 720,
    color: theme.textPrimary,
    "@media (max-width: 680px)": { fontSize: "14px" },
  });
  export const action = style({
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "24px",
    height: "28px",
    color: theme.textSecondary,
    backgroundColor: "transparent",
    padding: "0",
    border: "0",
    borderRadius: "8px",
    cursor: "pointer",
    selectors: {
      "&:hover": {
        backgroundColor: "rgb(255 255 255 / .45)",
        color: theme.textPrimary,
      },
    },
    "@media (max-width: 680px)": { width: "38px", height: "40px" },
  });
  export const reconnecting = style({
    display: "inline-flex",
    color: theme.warning,
    selectors: { '&[data-phase="unavailable"]': { color: theme.danger } },
    "@media (prefers-reduced-motion: no-preference)": {
      animation: "spin 1.4s linear infinite",
    },
  });
  export const pairing = style({ color: theme.danger });
  export const dot = style({
    height: "7px",
    width: "7px",
    borderRadius: "50%",
    backgroundColor: theme.warning,
    selectors: {
      '&[data-phase="reachable"]': { backgroundColor: theme.success },
      '&[data-phase="offline"]': { backgroundColor: theme.textTertiary },
      '&[data-phase="unavailable"], &[data-phase="pairing"]': {
        backgroundColor: theme.danger,
      },
      "&[data-compact]": {
        position: "absolute",
        bottom: "5px",
        right: "5px",
        boxShadow: "0 0 0 1px white",
      },
    },
  });
  export const colorPicker = style({
    display: "grid",
    gridTemplateColumns: "repeat(6,minmax(0,1fr))",
    gap: "2px",
    paddingInline: "4px",
  });
  export const machineMenu = style({
    borderWidth: "1px",
    borderColor: "rgb(255 255 255 / 0.42)",
    backgroundColor: theme.materialFloatingBg,
    boxShadow:
      "0 0 rgb(0 0 0 / 0), 0 0 rgb(0 0 0 / 0), 0 24px 70px rgb(18 25 38 / 22%),0 4px 16px rgb(18 25 38 / 10%),inset 0 1px 0 rgb(255 255 255 / 82%)",
    WebkitBackdropFilter: "blur(40px)",
    backdropFilter: "blur(40px)",
    zIndex: 60,
    width: "216px",
    gap: "3px",
    borderRadius: theme.radiusLg,
    padding: "5px",
    color: theme.textPrimary,
  });
  export const machineMenuHeader = style({
    paddingLeft: "8px",
    paddingRight: "8px",
    paddingBottom: "5px",
    paddingTop: "6px",
    fontSize: "11px",
    color: theme.textTertiary,
    fontWeight: 760,
    letterSpacing: "0",
  });
  export const machineMenuDivider = style({
    marginLeft: "5px",
    marginRight: "5px",
    marginTop: "5px",
    marginBottom: "5px",
    height: "1px",
    backgroundColor: "rgba(18, 25, 38, 0.12)",
    boxShadow:
      "0 0 rgb(0 0 0 / 0), 0 0 rgb(0 0 0 / 0), 0 1px 0 rgba(255, 255, 255, 0.64)",
  });
  export const machineMenuDangerItem = style({
    selectors: {
      "&:hover": {
        backgroundColor: theme.dangerSoft,
        color: theme.danger,
      },
      "& svg": {
        color: theme.danger,
      },
    },
    color: theme.danger,
  });
  export const connectionPopover = style({
    borderWidth: "1px",
    borderColor: "rgb(255 255 255 / 0.42)",
    backgroundColor: theme.materialFloatingBg,
    boxShadow:
      "0 0 rgb(0 0 0 / 0), 0 0 rgb(0 0 0 / 0), 0 24px 70px rgb(18 25 38 / 22%),0 4px 16px rgb(18 25 38 / 10%),inset 0 1px 0 rgb(255 255 255 / 82%)",
    WebkitBackdropFilter: "blur(40px)",
    backdropFilter: "blur(40px)",
    zIndex: 60,
    width: "320px",
    maxWidth: "calc(100vw - 16px)",
    gap: "0",
    borderRadius: theme.radiusXl,
    padding: "0",
    color: theme.textPrimary,
  });
  export const popoverHeader = style({
    display: "grid",
    gap: "8px",
    borderBottomWidth: "1px",
    borderBottomColor: "rgb(0 0 0 / 0.06)",
    paddingLeft: "12px",
    paddingRight: "12px",
    paddingTop: "11px",
    paddingBottom: "11px",
  });
  export const popoverTitle = style({
    minWidth: "0",
    display: "flex",
    alignItems: "center",
    gap: "8px",
    fontSize: "13px",
    fontWeight: 760,
  });
  export const popoverMeta = style({
    minWidth: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: "12px",
    color: theme.textTertiary,
    fontWeight: 650,
  });
  export const popoverRow = style({
    display: "grid",
    gridTemplateColumns: "92px minmax(0,1fr)",
    minHeight: "32px",
    alignItems: "center",
    gap: "10px",
    borderBottomWidth: "1px",
    selectors: {
      "&:last-child": {
        borderBottomWidth: "0px",
      },
    },
    borderBottomColor: "rgb(0 0 0 / 0.05)",
    paddingLeft: "12px",
    paddingRight: "12px",
    fontSize: "12px",
  });
  export const popoverLabel = style({
    color: theme.textTertiary,
    fontWeight: 650,
  });
  export const popoverValue = style({
    selectors: {
      "&[data-wrap]": {
        whiteSpace: "normal",
        overflowWrap: "anywhere",
        paddingTop: "6px",
        paddingBottom: "6px",
      },
    },
    minWidth: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    textAlign: "right",
    color: theme.textSecondary,
    fontWeight: 720,
  });
  export const iconPickerMenu = style({
    display: "grid",
    gridTemplateColumns: "repeat(4,minmax(0,1fr))",
    gap: "5px",
    paddingLeft: "5px",
    paddingRight: "5px",
    paddingBottom: "2px",
  });
  export const iconPickerItem = style({
    selectors: { "&[aria-pressed=true]": { backgroundColor: theme.bgActive } },
    height: "38px !important",
    minHeight: "38px !important",
    justifyContent: "center !important",
    borderRadius: "var(--rieul-radius-md) !important",
    paddingLeft: "0 !important",
    paddingRight: "0 !important",
  });
  export const checkCircle2 = style({
    color: theme.success,
  });
  export const radio = style({
    color: theme.textTertiary,
  });
}
