import { useBunja } from "bunja/solid";
import { createEffect, createMemo, createSignal, For, untrack } from "solid-js";
import { ChevronRight } from "../../../solid/icons.tsx";
import { MachineProvider } from "../../../state/machine.tsx";
import { machineStoreBunja } from "../../../state/machine-store.ts";
import { terminalShellsBunja } from "../../../state/terminal-shells.ts";
import { workbenchBunja, type NewTab } from "../../../state/workbench.ts";
import { style, theme } from "../../../zyzz.config.ts";
import { MachineIcon } from "../../machine-icon.tsx";
import { terminalRequest, topbarTools } from "../../top-bar/tool-launchers.tsx";
import { FloatingMenu, FloatingMenuItem } from "../../ui/floating-menu.tsx";

export function NewTabMenu(props: {
  initialMachineId?: string;
  paneId: string;
  onClose: () => void;
  anchorRef: { current: HTMLElement | null };
}) {
  const store = useBunja(machineStoreBunja);
  const workbench = useBunja(workbenchBunja);
  const [machineId, setMachineId] = createSignal(
    untrack(() => props.initialMachineId),
  );
  const machines = () => store().machines();
  const machine = createMemo(() =>
    machines().find((m) => m.id === machineId()),
  );
  const menuRef = { current: null as HTMLDivElement | null };
  createEffect(machineId, () => {
    menuRef.current
      ?.querySelector<HTMLElement>("[role=menuitem]:not(:disabled)")
      ?.focus({ preventScroll: true });
  });
  function launch(request: NewTab) {
    const target = machine();
    if (target) workbench().openTab(target.id, request, props.paneId);
    props.onClose();
  }
  return (
    <FloatingMenu
      align="end"
      anchorRef={props.anchorRef}
      menuRef={menuRef}
      className={styles.menu().class}
      aria-label={machine() ? "New tab" : "Choose machine"}
    >
      {machine() ? (
        <>
          <FloatingMenuItem
            disabled={machines().length === 1}
            onClick={() => setMachineId(undefined)}
            aria-label={"Change machine: " + machine()?.name}
          >
            <MachineIcon machine={machine()} size={15} />
            <span {...styles.name()}>{machine()?.name}</span>
            {machines().length > 1 ? <ChevronRight size={14} /> : null}
          </FloatingMenuItem>
          <div {...styles.divider()} />
          <MachineProvider id={machineId()}>
            <ToolMenuItems onLaunch={launch} />
          </MachineProvider>
        </>
      ) : (
        <For each={machines()}>
          {(item) => (
            <FloatingMenuItem onClick={() => setMachineId(item.id)}>
              <MachineIcon machine={item} size={15} />
              <span {...styles.name()}>{item.name}</span>
            </FloatingMenuItem>
          )}
        </For>
      )}
    </FloatingMenu>
  );
}
function ToolMenuItems(props: { onLaunch: (request: NewTab) => void }) {
  const shells = useBunja(terminalShellsBunja);
  return (
    <>
      {topbarTools.map(({ icon: Icon, label, tool }) => (
        <FloatingMenuItem
          onClick={() =>
            props.onLaunch(
              tool === "terminal"
                ? terminalRequest(shells().defaultShell())
                : { tool },
            )
          }
        >
          <Icon size={14} />
          New {label} Tab
        </FloatingMenuItem>
      ))}
    </>
  );
}
namespace styles {
  export const menu = style({
    width: "212px",
    padding: "4px",
    maxHeight: "min(420px,90dvh)",
    overflowY: "auto",
  });
  export const name = style({
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    flex: "1 1 0%",
    fontWeight: 680,
  });
  export const divider = style({
    height: "1px",
    backgroundColor: theme.borderLight,
    margin: "2px 6px",
  });
}
