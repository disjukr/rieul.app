import { activityMember, peerActivityBunja } from "../state/peer-activity.ts";
import { rpcSessionBunja } from "../state/rpc-session.ts";
import { connectionCoordinatorBunja } from "../state/connection-coordinator.ts";
import { workbenchBunja } from "../state/workbench.ts";
import { style, theme } from "../zyzz.config.ts";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, For, onCleanup, untrack } from "solid-js";

import { useBunja } from "bunja/solid";

import { MachineProvider } from "../state/machine.tsx";
import { daemonImagesBunja } from "../state/daemon-images.ts";
import { machineStoreBunja, machineBunja } from "../state/machine-store.ts";
import { className } from "./class-name.ts";
import { MachineModalHost } from "./machine-panel/index.tsx";
import { AppearanceEditor } from "./workbench/tool/daemon/appearance-editor.tsx";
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
      <MachineConnections />
      <TopBarRegion />
      <WorkbenchRegion />
      <MachineModalHost />
    </Layout>
  );
}

// Keep every registered machine alive independently of which rows or tabs
// are visible. Bunja shares the same id + endpoint instance with all tools.
function MachineConnections() {
  const store = useBunja(machineStoreBunja);
  const coordinator = useBunja(connectionCoordinatorBunja);
  const workbench = useBunja(workbenchBunja);
  createEffect(
    () => ({
      panes: workbench().panes(),
      selected: workbench().activeTab()?.id,
    }),
    ({ panes, selected }) => untrack(coordinator).layout(panes, selected),
  );
  return (
    <For
      each={store()
        .machines()
        .map((machine) => machine.id)}
    >
      {(id) => (
        <MachineProvider id={id}>
          <MachineConnection id={id} />
        </MachineProvider>
      )}
    </For>
  );
}
function MachineConnection(props: { id: string }) {
  const activity = useBunja(peerActivityBunja);
  const machine = useBunja(machineBunja);
  const rpc = useBunja(rpcSessionBunja);
  const tracker = untrack(activity);
  const id = untrack(() => props.id);
  createEffect(
    () => activityMember(machine().machine(), rpc()),
    (member) => tracker.update(id, member),
  );
  onCleanup(() => tracker.update(id));
  const images = useBunja(daemonImagesBunja);
  return <>{images().editor() ? <AppearanceEditor /> : null}</>;
}

interface LayoutProps {
  children: JSX.Element;
}
function Layout(componentProps: LayoutProps) {
  const layout = useBunja(layoutBunja);
  const machineStore = useBunja(machineStoreBunja);
  const hasWorkspace = createMemo(() => machineStore().machines().length > 0);
  let shell: HTMLElement | undefined;
  const machinePanelCollapsed = () => layout().machinePanelCollapsed();
  const machinePanelTransitioning = () => layout().machinePanelTransitioning();
  const machinePanelWidth = () => layout().machinePanelWidth();

  createEffect(
    () => [],
    () => {
      if (!globalThis.matchMedia("(max-width: 680px)").matches) return;
      if (!shell) return;
      const target = shell;
      target.scrollLeft = 0;
      // Browser scroll restoration can run after mount. Once the user taps,
      // swipes or types, their navigation takes precedence over this reset.
      const listeners = new AbortController();
      const timeout = globalThis.setTimeout(() => {
        listeners.abort();
        target.scrollLeft = 0;
      }, 80);
      function cancelReset() {
        globalThis.clearTimeout(timeout);
        listeners.abort();
      }
      for (const event of ["pointerdown", "keydown", "click", "wheel"])
        target.addEventListener(event, cancelReset, {
          capture: true,
          passive: true,
          signal: listeners.signal,
        });
      return cancelReset;
    },
  );

  return (
    <main
      ref={(el) => {
        shell = el;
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
      "&.machine-panel-transitioning .app-rail-section, &.machine-panel-collapsed .app-rail-section":
        {
          // The grid animation can outlast its timer by a frame. Keep the
          // collapsed controls pinned to their final width across that boundary.
          width:
            "calc(var(--rail-width) - var(--rail-padding-left)) !important",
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
      "--pane-separator-size": "12px",
      "--workbench-edge-inset": "0px",
      gridTemplateColumns: "100% 100% !important",
      gridTemplateRows: "minmax(0,1fr) !important",
      selectors: {
        "&:has(.workbench-pane-root [data-dragging])": {
          scrollSnapType: "none !important",
          WebkitUserSelect: "none",
          userSelect: "none",
          overflowX: "hidden !important",
        },
        "&::-webkit-scrollbar": {
          display: "none",
        },
        "&.machine-panel-transitioning .app-rail-section, &.machine-panel-collapsed .app-rail-section":
          {
            width: "100% !important",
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
