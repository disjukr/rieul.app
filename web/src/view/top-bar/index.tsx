import { Button, root } from "iu";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
} from "solid-js";
import { useBunja } from "bunja/solid";
import { PanelLeftClose, PanelLeftOpen, Plus } from "../../solid/icons.tsx";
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
    if (!media.matches) return;
    const target = shell();
    if (
      target?.querySelector('.workbench [role="tab"]') &&
      !target.querySelector(".app-rail:focus-within")
    )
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
    <header
      {...styles.globalTopbar({ className: "app-rail " + root })}
      data-density="compact"
      data-collapsed={collapsed() ? "" : undefined}
    >
      <div {...styles.railHeader({ className: "app-rail-section" })}>
        <div {...styles.topbarBrand()} aria-label="Rieul">
          <img src={projectLogoUrl} alt="" aria-hidden="true" />
          {!collapsed() ? <span>Rieul</span> : null}
        </div>
        <Button
          padding="custom"
          variant="ghost"
          class={styles.globalIconButton().class}
          type="button"
          title={toggleLabel()}
          aria-label={toggleLabel()}
          aria-pressed={collapsed() ? "true" : "false"}
          onClick={() => layout().toggleMachinePanel()}
        >
          {collapsed() ? (
            <PanelLeftOpen size={15} />
          ) : (
            <PanelLeftClose size={15} />
          )}
        </Button>
        {!collapsed() ? <span {...styles.heading()}>Machines</span> : null}
        <Button
          padding="custom"
          variant="ghost"
          class={styles.add().class}
          type="button"
          aria-label="Add machine"
          title="Add machine"
          onClick={add}
        >
          <Plus size={16} />
        </Button>
      </div>
      <nav
        {...styles.list({ className: "app-rail-section" })}
        aria-label="Machines"
        ref={(el) => {
          list = el;
        }}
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
      </nav>
    </header>
  );
}

namespace styles {
  export const globalTopbar = style({
    fontSize: "13px",
    fontWeight: 450,
    WebkitFontSmoothing: "antialiased",
    gridColumn: "1",
    gridRow: "1",
    position: "relative",
    boxSizing: "border-box",
    height: "100%",
    minHeight: "0",
    minWidth: "0",
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    overflow: "hidden",
    backgroundColor: "transparent",
    paddingTop: "16px",
    paddingBottom: "6px",
    paddingLeft: "var(--rail-padding-left,12px)",
    paddingRight: "0",
    color: "#202634",
    lineHeight: 1.45,
    "--rail-logo-size": "32px",
    selectors: {
      // Keep the gap beside the machine list inside the rail's hover area.
      "&[data-collapsed]": {
        marginRight: "calc(-1 * var(--rail-separator-width))",
        paddingRight: "var(--rail-separator-width)",
      },
    },
    "@media (max-width: 680px)": {
      "--rail-logo-size": "23px",
      gridColumn: "1",
      gridRow: "1",
      scrollSnapAlign: "start",
      scrollSnapStop: "always",
      height: "100%",
      width: "100%",
      alignItems: "stretch",
      justifyContent: "flex-start",
      gap: "6px",
      overflowX: "hidden",
      overflowY: "auto",
      paddingLeft: "16px",
      paddingRight: "16px",
      paddingTop: "max(12px,env(safe-area-inset-top))",
      paddingBottom: "max(12px,env(safe-area-inset-bottom))",
    },
  });
  export const topbarBrand = style({
    gridArea: "brand",
    selectors: {
      "[data-collapsed] &": { paddingInline: "0" },
      "& img": {
        height: "var(--rail-logo-size)",
        width: "var(--rail-logo-size)",
      },
    },
    height: "var(--iu-row-height)",
    minWidth: "0",
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    // Keep the mark centered on the 52px machine column in both states.
    paddingLeft: "10px",
    paddingRight: "2px",
    fontSize: "13px",
    color: "inherit",
    fontWeight: 780,
    "@media (max-width: 680px)": {
      paddingLeft: "2px",
      gap: "4px",
    },
  });
  export const globalIconButton = style({
    gridArea: "toggle",
    marginRight: "2px",
    justifySelf: "end",
    height: "var(--iu-row-height)",
    width: "var(--iu-row-height)",
    padding: "0",
    color: "inherit",
    borderRadius: "7px",
    selectors: {
      // rieul.svg has 15% clear space on the right. Include that inset and
      // the unused rail separator, leaving 1px on either side of the button.
      "[data-collapsed] &": {
        justifySelf: "stretch",
        marginLeft: "calc(1px - var(--rail-logo-size) * 0.15)",
        marginRight: "calc(1px - var(--rail-separator-width))",
        width: "auto",
        minWidth: "0",
        maxInlineSize: "none",
        outlineOffset: "-2px",
      },
      "&:hover": { opacity: 1 },
    },
    "@media (hover: hover)": {
      selectors: {
        "[data-collapsed]:not(:hover) &:not(:focus-visible)": { opacity: 0 },
      },
    },
    "@media (hover: hover) and (prefers-reduced-motion: no-preference)": {
      transition: "opacity 100ms ease-out",
    },
    "@media (max-width: 680px)": {
      display: "none",
    },
  });
  export const railHeader = style({
    minWidth: "0",
    display: "grid",
    gridTemplateAreas: '"brand toggle" "heading add"',
    gridTemplateColumns: "minmax(0,1fr) auto",
    alignItems: "center",
    rowGap: "10px",
    "@media (max-width: 680px)": { rowGap: "8px" },
    selectors: {
      "[data-collapsed] &": {
        gridTemplateAreas: '". brand toggle" ". add ."',
        gridTemplateColumns:
          "minmax(0,1fr) var(--rail-logo-size) minmax(0,1fr)",
        justifyItems: "center",
      },
    },
  });
  export const heading = style({
    gridArea: "heading",
    fontSize: "12px",
    fontWeight: 625,
    letterSpacing: "-.014em",
    color: "#384658",
    paddingInline: "10px",
  });
  export const add = style({
    gridArea: "add",
    justifySelf: "end",
    width: "var(--iu-row-height)",
    height: "var(--iu-row-height)",
    padding: "0",
    selectors: {
      "[data-collapsed] &": { justifySelf: "center", maxInlineSize: "none" },
      ".app-rail:not([data-collapsed]) &": { marginRight: "3px" },
    },
  });
  export const list = style({
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    minHeight: "0",
    overflowY: "auto",
    overflowX: "hidden",
    paddingBlock: "3px",
    marginBlock: "-3px",
    overscrollBehaviorY: "contain",
    scrollbarWidth: "thin",
  });
}
