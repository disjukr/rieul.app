import { ClusterConnections } from "./cluster-connections.tsx";
import { style, theme } from "../zyzz.config.ts";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo } from "solid-js";

import { useBunja } from "bunja/solid";

import { machineStoreBunja } from "../state/machine-store.ts";
import { MachineBaseUrlContext, MachineIdContext } from "../state/machine.tsx";
import { className } from "./class-name.ts";
import { MachineModalHost } from "./machine-panel/index.tsx";
import { layoutBunja } from "./state.tsx";
import { TopBarRegion } from "./top-bar/index.tsx";
import { ResizeSeparator } from "./ui/resize-separator.tsx";
import { WorkbenchRegion } from "./workbench/index.tsx";
import { WorkbenchGlass } from "./workbench/glass.tsx";
import { WorkbenchWallpaper } from "./workbench/wallpaper.tsx";
import "./workbench/backdrop.css";

export default function View() {
  return (
    <Layout>
      <ClusterConnections />
      <SelectedMachineIdProvider>
        <TopBarRegion />
        <WorkbenchRegion />
        <MachineModalHost />
      </SelectedMachineIdProvider>
    </Layout>
  );
}

interface LayoutProps {
  children: JSX.Element;
}
function Layout(componentProps: LayoutProps) {
  const layout = useBunja(layoutBunja);
  const machineStore = useBunja(machineStoreBunja);
  const hasWorkspace = createMemo(() => Boolean(machineStore().selected()));
  const shellRef = { current: null as HTMLElement | null | null };
  const machinePanelCollapsed = () => layout().machinePanelCollapsed();
  const machinePanelTransitioning = () => layout().machinePanelTransitioning();
  const machinePanelWidth = () => layout().machinePanelWidth();

  createEffect(
    () => [],
    () => {
      if (!globalThis.matchMedia("(max-width: 680px)").matches) return;
      const shell = shellRef.current;
      if (!shell) return;
      const target = shell;

      function resetMobileRailPosition() {
        target.scrollLeft = 0;
      }

      resetMobileRailPosition();
      const timeout = globalThis.setTimeout(() => {
        // Never interrupt a launcher that the user activated during startup.
        if (!target.querySelector("[data-mobile-workbench-back]:focus")) {
          resetMobileRailPosition();
        }
      }, 80);
      return () => globalThis.clearTimeout(timeout);
    },
  );

  return (
    <main
      ref={(el) => {
        shellRef.current = el;
      }}
      class={className(
        styles.appShell({ className: "app-shell" }).class,
        machinePanelCollapsed() && "machine-panel-collapsed",
        machinePanelTransitioning() && "machine-panel-transitioning",
      )}
      data-workspace-wallpaper={hasWorkspace() ? "true" : undefined}
      style={
        {
          "--rail-width": machinePanelCollapsed()
            ? "64px"
            : `${machinePanelWidth()}px`,
        } as JSX.CSSProperties
      }
    >
      {hasWorkspace() ? (
        <>
          <WorkbenchWallpaper />
          <WorkbenchGlass />
        </>
      ) : null}
      {machinePanelCollapsed() ? null : (
        <ResizeSeparator
          className={
            styles.appRailResizer({ className: "app-rail-resizer" }).class
          }
          aria-label="Resize app rail"
          aria-orientation="vertical"
          aria-valuemin={layout().machinePanelMinWidth}
          aria-valuemax={layout().machinePanelMaxWidth}
          aria-valuenow={machinePanelWidth()}
          onPointerDown={(event) => layout().startMachinePanelResize(event)}
          onKeyDown={(event) => layout().resizeMachinePanelWithKeyboard(event)}
        />
      )}
      {componentProps.children}
    </main>
  );
}

function SelectedMachineIdProvider(componentProps: { children?: JSX.Element }) {
  const machineStore = useBunja(machineStoreBunja);
  // Scope identity changes only when the selected ID or endpoint changes.
  const selectedId = createMemo(() => machineStore().selected()?.id);
  const selectedUrl = createMemo(() => machineStore().selected()?.baseUrl);
  return (
    <MachineIdContext value={selectedId}>
      <MachineBaseUrlContext value={selectedUrl}>
        {componentProps.children}
      </MachineBaseUrlContext>
    </MachineIdContext>
  );
}

namespace styles {
  export const appShell = style({
    selectors: {
      "&.machine-panel-transitioning": {
        transition: "grid-template-columns 180ms ease",
      },
      "&>*": {
        position: "relative",
        zIndex: 1,
      },
      "&.machine-panel-collapsed .app-rail-expanded": {
        display: "none",
      },
      "&.machine-panel-collapsed .app-rail-label": {
        display: "none",
      },
      "&.machine-panel-transitioning .app-rail-section": {
        // Lay out rail controls at their final width while the grid track animates.
        width: "calc(var(--rail-width) - var(--rail-padding-left)) !important",
      },
      "&.machine-panel-collapsed .app-rail": {
        "--rail-machine-list-padding-inline": "6px",
      },
      "&.machine-panel-collapsed .workbench": {
        borderTopLeftRadius: theme.radius2xl,
      },
    },
    background: theme.canvasBackground,
    "--rail-padding-left": "12px",
    "--rail-separator-width": "var(--rail-padding-left)",
    "--pane-separator-size": "6px",
    "--workbench-edge-inset": "var(--pane-separator-size)",
    columnGap: "var(--rail-separator-width)",
    gridTemplateColumns: "var(--rail-width,204px) minmax(0,1fr)",
    gridTemplateRows: "minmax(0,1fr)",
    position: "relative",
    isolation: "isolate",
    display: "grid",
    height: "100%",
    minHeight: "0",
    overflow: "hidden",
    backgroundColor: theme.bgCanvas,
    "@media (max-width: 680px)": {
      "--rail-separator-width": "0px",
      "--workbench-edge-inset": "0px",
      gridTemplateColumns: "100% 100% !important",
      gridTemplateRows: "minmax(0,1fr) !important",
      selectors: {
        "&.workbench-tab-dnd-active": {
          scrollSnapType: "none !important",
          WebkitUserSelect: "none",
          userSelect: "none",
          overflowX: "hidden !important",
        },
        "&.machine-panel-collapsed .app-rail-label": {
          display: "inline !important",
        },
        "&::-webkit-scrollbar": {
          display: "none",
        },
        "&.machine-panel-transitioning .app-rail-section": {
          width: "100% !important",
        },
        "&.machine-panel-collapsed .app-rail-expanded": {
          display: "inline-flex !important",
        },
      },
      overscrollBehaviorX: "contain",
      scrollSnapType: "x mandatory",
      scrollbarWidth: "none",
      overflowX: "auto !important",
      overflowY: "hidden !important",
    },
    "@media (max-width: 980px)": {
      gridTemplateColumns: "var(--rail-width,184px) minmax(0,1fr)",
    },
  });
  export const appRailResizer = style({
    position: "absolute !important",
    // Anchor to the workbench track as the rail changes width.
    gridColumn: "2 / 3",
    gridRow: "1 / 2",
    bottom: "0",
    right: "100%",
    top: "0",
    zIndex: "20 !important",
    width: "var(--rail-separator-width)",
    "@media (max-width: 680px)": {
      display: "none",
    },
  });
}
