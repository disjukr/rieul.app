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
import { style, theme } from "../../zyzz.config.ts";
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
      target?.querySelector(".workbench-tab") &&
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
      {...styles.globalTopbar({ className: "app-rail" })}
      data-collapsed={collapsed() ? "" : undefined}
    >
      <div {...styles.railHeader({ className: "app-rail-section" })}>
        <div {...styles.topbarBrand()} aria-label="Rieul">
          <img src={projectLogoUrl} alt="" aria-hidden="true" />
          {!collapsed() ? <span>Rieul</span> : null}
        </div>
        <button
          {...styles.globalIconButton()}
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
        </button>
        {!collapsed() ? <span {...styles.heading()}>Machines</span> : null}
        <button
          {...styles.add()}
          type="button"
          aria-label="Add machine"
          title="Add machine"
          onClick={add}
        >
          <Plus size={16} />
        </button>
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
    gridColumn: "1",
    gridRow: "1",
    position: "relative",
    boxSizing: "border-box",
    height: "100%",
    minHeight: "0",
    minWidth: "0",
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    overflow: "hidden",
    backgroundColor: "transparent",
    paddingTop: "14px",
    paddingBottom: "14px",
    paddingLeft: "var(--rail-padding-left,12px)",
    paddingRight: "0",
    color: theme.textSecondary,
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
      gap: "8px",
      overflowX: "hidden",
      overflowY: "auto",
      paddingLeft: "14px",
      paddingRight: "14px",
      paddingTop: "14px",
      paddingBottom: "14px",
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
    height: "34px",
    minWidth: "0",
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    // Keep the mark centered on the 52px machine column in both states.
    paddingLeft: "10px",
    paddingRight: "2px",
    fontSize: "13px",
    color: theme.textPrimary,
    fontWeight: 780,
    "@media (max-width: 680px)": {
      paddingLeft: "2px",
      gap: "8px",
    },
  });
  export const globalIconButton = style({
    gridArea: "toggle",
    justifySelf: "end",
    fontFamily: "inherit",
    boxSizing: "border-box",
    height: "28px",
    minHeight: "28px",
    minWidth: "28px",
    width: "28px",
    display: "inline-flex",
    cursor: "pointer",
    WebkitAppearance: "none",
    appearance: "none",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: "1px",
    borderColor: "transparent",
    selectors: {
      // rieul.svg has 15% clear space on the right. Include that inset and
      // the unused rail separator, leaving 1px on either side of the button.
      "[data-collapsed] &": {
        justifySelf: "stretch",
        marginLeft: "calc(1px - var(--rail-logo-size) * 0.15)",
        marginRight: "calc(1px - var(--rail-separator-width))",
        width: "auto",
        minWidth: "0",
        height: "26px",
        minHeight: "26px",
        outlineOffset: "-2px",
      },
      "&:hover": {
        borderColor: "rgb(255 255 255 / 0.44)",
        backgroundColor: "rgb(255 255 255 / 0.36)",
        color: theme.textSecondary,
        opacity: 1,
      },
      "&:active": {
        backgroundColor: theme.bgActive,
      },
    },
    borderRadius: theme.radiusMd,
    backgroundColor: "transparent",
    padding: "0",
    color: theme.textTertiary,
    lineHeight: 1,
    opacity: 0.72,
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
    rowGap: "8px",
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
    fontSize: "11px",
    fontWeight: 720,
    color: theme.textSecondary,
    paddingInline: "5px",
  });
  export const add = style({
    gridArea: "add",
    justifySelf: "end",
    marginRight: "5px",
    height: "26px",
    width: "26px",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "0",
    borderRadius: "8px",
    backgroundColor: "rgba(255,255,255,.32)",
    color: theme.textSecondary,
    cursor: "pointer",
    border: "1px solid rgba(255,255,255,.4)",
    selectors: {
      "[data-collapsed] &": { justifySelf: "center", marginRight: "0" },
      "&:hover": {
        backgroundColor: "rgba(255,255,255,.65)",
        color: theme.textPrimary,
      },
    },
    "@media (max-width: 680px)": {
      width: "38px",
      height: "38px",
      borderRadius: "12px",
    },
  });
  export const list = style({
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    minHeight: "0",
    overflowY: "auto",
    overflowX: "hidden",
    paddingBottom: "10px",
    overscrollBehaviorY: "contain",
    scrollbarWidth: "thin",
  });
}
