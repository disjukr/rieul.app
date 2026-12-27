import { Button, Sidebar } from "iu";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
} from "solid-js";
import { useBunja } from "bunja/solid";
import {
  ChevronRight,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
} from "../../solid/icons.tsx";
import { MachineProvider } from "../../state/machine.tsx";
import { machineModalBunja } from "../../state/machine-modal.ts";
import { machineStoreBunja } from "../../state/machine-store.ts";
import { style } from "../../zyzz.config.ts";
import { layoutBunja } from "../state.tsx";
import { MachineRow } from "./machine-row.tsx";
import { useMachineReorder } from "./machine-reorder.ts";

const projectLogoUrl = new URL("../../assets/rieul.svg", import.meta.url).href;

export function TopBarRegion() {
  const layout = useBunja(layoutBunja);
  const store = useBunja(machineStoreBunja);
  const modal = useBunja(machineModalBunja);
  const media = globalThis.matchMedia("(max-width: 680px)");
  const [mobile, setMobile] = createSignal(media.matches);
  media.addEventListener("change", resize);
  onCleanup(() => media.removeEventListener("change", resize));
  const collapsed = createMemo(
    () => !mobile() && layout().machinePanelCollapsed(),
  );
  const toggleLabel = () =>
    collapsed() ? "Expand sidebar" : "Collapse sidebar";
  let list: HTMLElement | undefined;
  const reorder = useMachineReorder(
    () => list,
    (source, target) => store().moveMachine(source, target),
  );
  const shell = () => list?.closest<HTMLElement>(".app-shell");
  function resize() {
    setMobile(media.matches);
    // Keep an open workspace in view when rotating or narrowing the window.
    // Initial phone navigation and a focused machine list stay on the rail.
    const target = shell();
    if (!target) return;
    if (!media.matches || target.querySelector(".app-rail:focus-within")) {
      target.scrollLeft = 0;
      return;
    }
    if (target.querySelector('.workbench [role="tab"]'))
      target.scrollLeft = target.clientWidth;
  }
  function revealWorkbench() {
    if (!mobile()) return;
    const target = shell();
    target
      ?.querySelector<HTMLElement>("[data-mobile-workbench-back]")
      ?.focus({ preventScroll: true });
    if (target)
      target.scrollTo({ left: target.clientWidth, behavior: "smooth" });
  }
  function add() {
    if (store().machines().length === 0) {
      revealWorkbench();
      shell()
        ?.querySelector<HTMLInputElement>(".workbench input")
        ?.focus({ preventScroll: true });
    } else modal().openAddMachineModal();
  }
  createEffect(
    () => store().revealRequest(),
    (request) => {
      if (!request) return;
      const row = list?.querySelector<HTMLElement>(
        '[data-machine-group="' + CSS.escape(request.machineId) + '"]',
      );
      row?.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (media.matches) shell()?.scrollTo({ left: 0 });
    },
  );
  return (
    <Sidebar
      label="Machines"
      class="app-rail"
      collapsed={collapsed()}
      listRef={(el) => {
        list = el;
      }}
      brand={
        <div {...styles.topbarBrand()} aria-label="Rieul">
          <img src={projectLogoUrl} alt="" aria-hidden="true" />
          {!collapsed() ? <span>Rieul</span> : null}
        </div>
      }
      navigation={
        mobile() ? (
          store().machines().length > 0 && (
            <Button
              variant="ghost"
              padding="fit"
              aria-label="Back to workspace"
              onClick={revealWorkbench}
            >
              <ChevronRight size={16} />
            </Button>
          )
        ) : (
          <Button
            padding="custom"
            variant="ghost"
            type="button"
            title={toggleLabel()}
            aria-label={toggleLabel()}
            aria-pressed={collapsed() ? "true" : "false"}
            onClick={() => layout().toggleMachinePanel()}
          >
            {collapsed() ? (
              <PanelLeftOpen size={16} />
            ) : (
              <PanelLeftClose size={16} />
            )}
          </Button>
        )
      }
      action={
        <Button
          padding="custom"
          variant="ghost"
          type="button"
          aria-label="Add machine"
          title="Add machine"
          onClick={add}
        >
          <Plus size={16} />
        </Button>
      }
    >
      <For
        each={store()
          .machines()
          .map((machine) => machine.id)}
      >
        {(id) => (
          <MachineProvider id={id}>
            <MachineRow
              id={id}
              collapsed={collapsed()}
              reorder={reorder}
              onLaunch={revealWorkbench}
            />
          </MachineProvider>
        )}
      </For>
    </Sidebar>
  );
}

namespace styles {
  export const topbarBrand = style({
    display: "flex",
    alignItems: "center",
    gap: "4px",
    selectors: { "& img": { width: "32px", height: "32px" } },
    "@media (max-width:680px)": {
      selectors: { "& img": { width: "23px", height: "23px" } },
    },
  });
}
