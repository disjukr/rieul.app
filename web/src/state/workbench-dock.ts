import type { DockNode, DockState, DockBounds, DockPane, DockFloat } from "iu";
import type { LayoutState } from "./layout.ts";
import type { WorkbenchPane } from "./workbench.ts";

export function validBounds({ x, y, width, height }: DockBounds) {
  return (
    [x, y, width, height].every(Number.isFinite) &&
    x >= 0 &&
    y >= 0 &&
    width > 0 &&
    height > 0 &&
    x + width <= 100.000001 &&
    y + height <= 100.000001
  );
}

// v2 stores n-way splits and weights. DockLayout stores binary splits and percentages.
export function toDock(
  layout: LayoutState,
  panes: WorkbenchPane[],
  focused: string,
): DockState {
  const owners = new Map(panes.map((p) => [p.id, p]));
  const used = new Set(owners.keys());
  function unique(base: string) {
    let id = base;
    while (used.has(id)) id += "-";
    used.add(id);
    return id;
  }
  const describe = (p: WorkbenchPane): DockPane => ({
    id: p.id,
    tabs: p.tabs.map((t) => t.id),
    active: p.activeTabId || null,
  });
  const floating = panes.flatMap((p) =>
    p.bounds && p.tabs.length ? [{ ...describe(p), bounds: p.bounds }] : [],
  );
  function visit(id: string): DockNode | undefined {
    const node = layout.nodes[id];
    if (node.type === "leaf") {
      const p = owners.get(node.paneId)!;
      return p.bounds || !p.tabs.length ? undefined : describe(p);
    }
    const children = node.children.flatMap((child, i) => {
      const part = visit(child);
      return part ? [{ part, weight: node.ratios[i] }] : [];
    });
    if (!children.length) return;
    let { part, weight } = children[children.length - 1];
    for (let i = children.length - 2; i >= 0; i--) {
      const child = children[i];
      weight += child.weight;
      part = {
        id: unique(i ? node.id + "-" + i : node.id),
        direction: node.direction === "horizontal" ? "row" : "column",
        ratio: (100 * child.weight) / weight,
        first: child.part,
        second: part,
      };
    }
    return part;
  }
  const root = visit(layout.rootId!) ?? {
    id: panes.find((p) => !p.tabs.length)?.id ?? unique("empty"),
    tabs: [],
    active: null,
  };
  return { root, focused, floating };
}

// Keep floating leaves in v2 so older clients can recover all tabs as tiled panes.
export function fromDock(dock: DockState) {
  const nodes: LayoutState["nodes"] = Object.create(null);
  const panes: (DockPane | DockFloat)[] = [];

  function add(node: DockNode): string {
    const id = node.id;
    if ("tabs" in node) {
      panes.push(node);
      nodes[id] = { id, type: "leaf", paneId: node.id };
    } else {
      const ratio = node.ratio / 100;
      nodes[id] = {
        id,
        type: "branch",
        direction: node.direction === "row" ? "horizontal" : "vertical",
        children: [add(node.first), add(node.second)],
        ratios: [ratio, 1 - ratio],
      };
    }
    return id;
  }
  const roots: string[] = [];
  if (!("tabs" in dock.root) || dock.root.tabs.length || !dock.floating?.length)
    roots.push(add(dock.root));
  for (const pane of dock.floating ?? []) roots.push(add(pane));
  let rootId = roots[0];
  if (roots.length > 1) {
    rootId = "windows";
    while (nodes[rootId]) rootId += "-";
    nodes[rootId] = {
      id: rootId,
      type: "branch",
      direction: "horizontal",
      children: roots,
      ratios: roots.map(() => 1 / roots.length),
    };
  }
  return { layout: { rootId, nodes }, panes };
}
