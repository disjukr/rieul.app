import { AppShell, Presence, root } from "iu";
import { activityMember, peerActivityBunja } from "../state/peer-activity.ts";
import { rpcSessionBunja } from "../state/rpc-session.ts";
import { connectionCoordinatorBunja } from "../state/connection-coordinator.ts";
import { workbenchBunja } from "../state/workbench.ts";
import { style, theme } from "../zyzz.config.ts";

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

import { WorkbenchRegion } from "./workbench/index.tsx";
import { WorkbenchGlass } from "./workbench/glass.tsx";
import { WorkbenchWallpaper } from "./workbench/wallpaper.tsx";
import "./workbench/backdrop.css";

export default function View() {
  return (
    <>
      <Layout />
      <MachineConnections />
      <MachineModalHost />
    </>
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
  return (
    <Presence when={images().editor()}>
      {(_, bindings) => <AppearanceEditor dialog={bindings} />}
    </Presence>
  );
}

function Layout() {
  const workbench = useBunja(workbenchBunja);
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
    <AppShell
      ref={(el) => {
        shell = el;
      }}
      class={className(
        styles.appShell({ className: "app-shell " + root }).class,
        machinePanelCollapsed() && "machine-panel-collapsed",
        machinePanelTransitioning() && "machine-panel-transitioning",
      )}
      data-workspace-wallpaper={hasWorkspace() ? "true" : undefined}
      sidebarWidth={machinePanelWidth()}
      collapsed={machinePanelCollapsed()}
      opening={
        hasWorkspace() &&
        workbench()
          .panes()
          .every((pane) => !pane.tabs.length || !!pane.bounds)
      }
      sidebar={<TopBarRegion />}
      backdrop={
        hasWorkspace() ? (
          <>
            <WorkbenchWallpaper />
            <WorkbenchGlass />
          </>
        ) : null
      }
      resizeHandle={
        machinePanelCollapsed() ? null : (
          <div
            class="app-rail-resizer"
            role="separator"
            tabindex={0}
            aria-label="Resize app rail"
            aria-orientation="vertical"
            aria-valuemin={layout().machinePanelMinWidth}
            aria-valuemax={layout().machinePanelMaxWidth}
            aria-valuenow={machinePanelWidth()}
            onPointerDown={(event) => layout().startMachinePanelResize(event)}
            onKeyDown={(event) =>
              layout().resizeMachinePanelWithKeyboard(event)
            }
          />
        )
      }
    >
      <WorkbenchRegion />
    </AppShell>
  );
}

namespace styles {
  export const appShell = style({
    isolation: "isolate",
    background: theme.canvasBackground,
    selectors: {
      "& > aside, & > [data-content]": { zIndex: 1 },
    },
  });
}
