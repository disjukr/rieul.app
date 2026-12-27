import { style } from "../../../zyzz.config.ts";
import type { LayoutState } from "../../../state/layout.ts";
import type { TabSplitDropSide } from "./tab-drag.ts";
import { createMemo, createSignal, For, mapArray, onCleanup } from "solid-js";
import { WorkbenchPaneIdContext } from "../../../state/workbench-context.ts";

import { useBunja } from "bunja/solid";
import { layoutReducer, type BranchNode } from "../../../state/layout.ts";
import {
  terminalSessionsToClose,
  type WorkbenchTab,
  workbenchBunja,
} from "../../../state/workbench.ts";
import {
  WorkbenchPaneView,
  WorkbenchTabPage,
  type TerminalClosers,
} from "./pane-view.tsx";
import { PaneDivider } from "./pane-divider.tsx";
import type { WorkbenchTabDropTarget } from "./tab-drag.ts";
type Drag = {
  nodeId: string;
  paneId: string;
  tabId?: string;
  label: string;
};
type Target = {
  nodeId: string;
  paneId: string;
  tabId?: string;
  position?: "before" | "after" | "end";
  side?: TabSplitDropSide;
};
export function WorkbenchPaneLayout() {
  const workbench = useBunja(workbenchBunja);
  const layout = () => workbench().layout();
  const [drag, setDrag] = createSignal<Drag>();
  const [target, setTarget] = createSignal<Target>();
  const [point, setPoint] = createSignal({
    x: 0,
    y: 0,
  });
  let stopPointer: (() => void) | undefined;
  function clear() {
    setDrag(undefined);
    setTarget(undefined);
    document.body.classList.remove("workbench-tab-dnd-active");
    document
      .querySelector(".app-shell")
      ?.classList.remove("workbench-tab-dnd-active");
  }
  onCleanup(() => {
    stopPointer?.();
    clear();
  });
  function resolve(x: number, y: number, active: Drag): Target | undefined {
    const hit = document.elementFromPoint(x, y);
    const pane = hit?.closest<HTMLElement>(
      "section[data-node-id][data-pane-id]",
    );
    if (!pane) return;
    const nodeId = pane.dataset.nodeId!,
      paneId = pane.dataset.paneId!;
    const tab = hit?.closest<HTMLElement>(".workbench-tab[data-tab-id]");
    if (tab && active.tabId) {
      const rect = tab.getBoundingClientRect();
      return {
        nodeId,
        paneId,
        tabId: tab.dataset.tabId,
        position: x < rect.left + rect.width / 2 ? "before" : "after",
      };
    }
    if (hit?.closest("[data-tab-strip]") && active.tabId)
      return {
        nodeId,
        paneId,
        position: "end",
      };
    const rect = pane.getBoundingClientRect();
    const edges = [
      {
        side: "left" as const,
        d: x - rect.left,
      },
      {
        side: "right" as const,
        d: rect.right - x,
      },
      {
        side: "top" as const,
        d: y - rect.top,
      },
      {
        side: "bottom" as const,
        d: rect.bottom - y,
      },
    ];
    return {
      nodeId,
      paneId,
      side: edges.sort((a, b) => a.d - b.d)[0].side,
    };
  }
  function drop(from: Drag, to: Target | undefined) {
    if (!from || !to) return;
    if (!from.tabId) {
      if (from.nodeId !== to.nodeId)
        workbench().setLayout(
          layoutReducer(layout(), {
            type: "MOVE_PANE",
            sourceNodeId: from.nodeId,
            targetNodeId: to.nodeId,
            position: {
              side: to.side ?? "right",
              zone: "split",
            },
          }),
        );
      return;
    }
    if (to.position) {
      workbench().moveTab(
        from.paneId,
        from.tabId,
        to.paneId,
        to.tabId,
        to.position,
      );
      return;
    }
    if (to.side)
      workbench().moveTabToNewPane(from.paneId, from.tabId, to.paneId, to.side);
  }
  function start(event: PointerEvent) {
    if (event.button !== 0) return;
    const source = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-tab-drag], [data-pane-drag]",
    );
    if (!source) return;
    const pane = source.closest<HTMLElement>(
      "section[data-node-id][data-pane-id]",
    );
    if (!pane) return;
    const tab = source.closest<HTMLElement>("[data-tab-id]");
    const data: Drag = {
      nodeId: pane.dataset.nodeId!,
      paneId: pane.dataset.paneId!,
      tabId: tab?.dataset.tabId,
      label: source.getAttribute("title") ?? "Move pane",
    };
    const x = event.clientX,
      y = event.clientY;
    let started = false,
      cancelled = false;
    stopPointer?.();
    function activate() {
      if (cancelled) return;
      started = true;
      setDrag(data);
      setPoint({ x, y });
      document.body.classList.add("workbench-tab-dnd-active");
      document
        .querySelector(".app-shell")
        ?.classList.add("workbench-tab-dnd-active");
    }
    const timer =
      event.pointerType === "touch" ? setTimeout(activate, 250) : undefined;
    function move(e: PointerEvent) {
      if (e.pointerId !== event.pointerId) return;
      const distance = Math.hypot(e.clientX - x, e.clientY - y);
      if (!started) {
        if (event.pointerType === "touch") {
          if (distance > 5) {
            cancelled = true;
            clearTimeout(timer);
          }
        } else if (distance >= 4) activate();
      }
      if (!started) return;
      e.preventDefault();
      setPoint({
        x: e.clientX,
        y: e.clientY,
      });
      setTarget(resolve(e.clientX, e.clientY, data));
    }
    function touchMove(e: TouchEvent) {
      if (started) e.preventDefault();
    }
    function finish(e: PointerEvent) {
      if (e.pointerId !== event.pointerId) return;
      if (started && e.type === "pointerup") {
        const finalTarget = resolve(e.clientX, e.clientY, data);
        drop(data, finalTarget);
        suppressDropClick();
      }
      stopPointer?.();
      clear();
    }
    function key(e: KeyboardEvent) {
      if (e.key === "Escape") {
        stopPointer?.();
        clear();
      }
    }
    stopPointer = () => {
      clearTimeout(timer);
      document.removeEventListener("pointermove", move);
      document.removeEventListener("touchmove", touchMove);
      document.removeEventListener("pointerup", finish);
      document.removeEventListener("pointercancel", finish);
      document.removeEventListener("keydown", key);
      stopPointer = undefined;
    };
    document.addEventListener("pointermove", move, {
      passive: false,
    });
    document.addEventListener("touchmove", touchMove, { passive: false });
    document.addEventListener("pointerup", finish);
    document.addEventListener("pointercancel", finish);
    document.addEventListener("keydown", key);
  }
  const topRight = createMemo(() => topRightLeaf(layout()));
  // Pages are owned by the workspace. Moving a tab reparents its existing
  // DOM node instead of restarting a terminal, editor, Screen or Execute.
  const terminalClosers: TerminalClosers = new Map();
  function closeTerminalSessions(tabs: WorkbenchTab[]) {
    for (const { tabId, terminalSessionId } of terminalSessionsToClose(
      workbench().panes(),
      tabs,
    )) {
      void terminalClosers
        .get(tabId)?.(terminalSessionId)
        .catch(() => {
          // A stale or unreachable session must not block closing the local tab.
        });
    }
  }
  const tabPages = mapArray(
    () =>
      workbench()
        .panes()
        .flatMap((pane) => pane.tabs),
    (tab) => {
      const { id, machineId } = tab();
      const view = (
        <WorkbenchTabPage
          tabId={id}
          machineId={machineId}
          terminalClosers={terminalClosers}
        />
      );
      return [id, view] as const;
    },
    { keyed: (tab) => tab.id },
  );
  const pages = createMemo(() => new Map(tabPages()));
  // A split can replace a leaf with a whole branch. Own the view by pane ID
  // so moving it through the layout keeps its tab contents and workers alive.
  const paneViews = mapArray(
    () => Object.values(layout().nodes).filter((node) => node.type === "leaf"),
    (node) => {
      const paneId = node().paneId;
      const view = (
        <WorkbenchPaneIdContext value={() => paneId}>
          <WorkbenchPaneView
            canSplit
            pageForTab={(id) => pages().get(id)}
            closeTerminalSessions={closeTerminalSessions}
            nodeId={node().id}
            draggingTabId={drag()?.tabId}
            topRight={topRight() === node().id}
            tabDropTarget={
              target()?.paneId === paneId && target()?.position
                ? ({
                    position: target()!.position!,
                    tabId: target()?.tabId,
                  } as WorkbenchTabDropTarget)
                : undefined
            }
            tabSplitDropSide={
              target()?.paneId === paneId ? target()?.side : undefined
            }
          />
        </WorkbenchPaneIdContext>
      );
      return [paneId, view] as const;
    },
    { keyed: (node) => node.paneId },
  );
  const byPane = createMemo(() => new Map(paneViews()));
  function Node(props: { id: string }) {
    const branch = createMemo(
      () => layout().nodes[props.id]?.type === "branch",
    );
    const view = createMemo(() => {
      const node = layout().nodes[props.id];
      return node?.type === "leaf" ? byPane().get(node.paneId) : undefined;
    });
    return <>{branch() ? <Branch id={props.id} /> : view()}</>;
  }
  function Branch(props: { id: string }) {
    const node = createMemo(() => layout().nodes[props.id] as BranchNode);
    return (
      <div
        {...styles.div()}
        style={{
          "flex-direction":
            node().direction === "horizontal" ? "row" : "column",
        }}
      >
        <For each={node().children}>
          {(id, index) => (
            <>
              <div
                {...styles.div2()}
                style={{
                  flex: `${node().ratios[index()]} 1 0px`,
                }}
              >
                <Node id={id} />
              </div>
              {index() < node().children.length - 1 ? (
                <PaneDivider
                  nodeId={props.id}
                  index={index()}
                  direction={node().direction}
                  layout={layout}
                  onChange={(next) => workbench().setLayout(next)}
                />
              ) : null}
            </>
          )}
        </For>
      </div>
    );
  }
  return (
    <div
      {...styles.div3({ className: "workbench-pane-root" })}
      onPointerDown={start}
    >
      {layout().rootId ? <Node id={layout().rootId!} /> : <div>No panes</div>}
      {drag() ? (
        <div
          {...styles.div4()}
          style={{
            left: `${point().x + 12}px`,
            top: `${point().y + 12}px`,
          }}
        >
          {drag()?.label}
        </div>
      ) : null}
    </div>
  );
}

// A touch drag often ends without a click. Discard only the click from this
// gesture, never the next tap or a keyboard-activated button.
function suppressDropClick() {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  document.addEventListener("pointerdown", () => controller.abort(), options);
  document.addEventListener(
    "click",
    (event) => {
      controller.abort();
      if (!event.detail) return;
      event.preventDefault();
      event.stopPropagation();
    },
    options,
  );
}

function topRightLeaf(layout: LayoutState): string | undefined {
  let id = layout.rootId;
  while (id) {
    const node = layout.nodes[id];
    if (!node) return;
    if (node.type === "leaf") return id;
    id =
      node.direction === "horizontal"
        ? node.children.at(-1)!
        : node.children[0];
  }
}

namespace styles {
  export const div = style({
    height: "100%",
    minHeight: "0",
    minWidth: "0",
    width: "100%",
    display: "flex",
  });
  export const div2 = style({
    // Only the top-left leaf shares its tab strip with the workspace Back button.
    selectors: {
      "&:not(:first-child)": { "--mobile-back-width": "0px" },
    },
    minHeight: "0",
    minWidth: "0",
    overflow: "visible",
  });
  export const div3 = style({
    position: "relative",
    height: "100%",
    minHeight: "0",
    minWidth: "0",
    width: "100%",
    overflow: "visible",
    borderRadius: "15px",
    paddingBlock: "var(--workbench-edge-inset,0px)",
    paddingRight: "var(--workbench-edge-inset,0px)",
    "@media (max-width: 680px)": {
      borderRadius: "0",
    },
  });
  export const div4 = style({
    pointerEvents: "none",
    position: "fixed",
    zIndex: 100,
    borderRadius: "9999px",
    backgroundColor: "rgb(255 255 255 / 1)",
    paddingLeft: "0.75rem",
    paddingRight: "0.75rem",
    paddingTop: "0.25rem",
    paddingBottom: "0.25rem",
    boxShadow:
      "0 0 rgb(0 0 0 / 0), 0 0 rgb(0 0 0 / 0), 0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)",
  });
}
