import { onCleanup } from "solid-js";

const opening = "[data-workbench-clear-scene]";
const toolPage = "[data-workbench-tool]";

function observeOpenings(glass: HTMLDivElement) {
  const parent = glass.closest(".app-shell");
  if (!parent) return;
  const shell = parent;
  let targets: HTMLElement[] = [];
  let frame = 0;
  let previous = "";

  function measure() {
    frame = 0;
    const bounds = glass.getBoundingClientRect();
    const paths = targets.flatMap((node) => {
      const rect = node.getBoundingClientRect();
      if (!rect.width || !rect.height) return [];
      const page = node.closest(toolPage)?.getBoundingClientRect() ?? rect;
      const x = Math.max(0, Math.max(rect.left, page.left) - bounds.left);
      const y = Math.max(0, Math.max(rect.top, page.top) - bounds.top);
      const right = Math.min(
        bounds.width,
        Math.min(rect.right, page.right) - bounds.left,
      );
      const bottom = Math.min(
        bounds.height,
        Math.min(rect.bottom, page.bottom) - bounds.top,
      );
      if (right <= x || bottom <= y) return [];
      const style = getComputedStyle(node);
      const maxRadius = Math.min(right - x, bottom - y) / 2;
      const radius = (value: string) =>
        Math.min(maxRadius, parseFloat(value) || 0);
      const tl = radius(style.borderTopLeftRadius);
      const tr = radius(style.borderTopRightRadius);
      const bl = radius(style.borderBottomLeftRadius);
      const br = radius(style.borderBottomRightRadius);
      return [
        `M${x + tl} ${y}H${right - tr}Q${right} ${y} ${right} ${y + tr}` +
          `V${bottom - br}Q${right} ${bottom} ${right - br} ${bottom}` +
          `H${x + bl}Q${x} ${bottom} ${x} ${bottom - bl}` +
          `V${y + tl}Q${x} ${y} ${x + tl} ${y}Z`,
      ];
    });
    const path = paths.length
      ? `path(evenodd, "M0 0H${bounds.width}V${bounds.height}H0Z${paths.join("")}")`
      : "";
    if (path === previous) return;
    previous = path;
    if (path) glass.style.setProperty("--workspace-clear-scenes", path);
    else glass.style.removeProperty("--workspace-clear-scenes");
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(measure);
  }
  const sizes = new ResizeObserver(schedule);
  sizes.observe(glass);
  function reconcile() {
    for (const node of targets) sizes.unobserve(node);
    targets = Array.from(shell.querySelectorAll<HTMLElement>(opening));
    for (const node of targets) sizes.observe(node);
    schedule();
  }
  function containsOpening(node: Node) {
    return (
      node instanceof HTMLElement &&
      (node.matches(opening) || node.querySelector(opening))
    );
  }
  const changes = new MutationObserver((records) => {
    if (
      records.some(
        (record) =>
          record.type === "childList" &&
          (Array.from(record.addedNodes).some(containsOpening) ||
            Array.from(record.removedNodes).some(containsOpening)),
      )
    ) {
      reconcile();
    } else if (
      records.some(
        (record) =>
          record.type === "attributes" &&
          targets.some((node) => record.target.contains(node)),
      )
    ) {
      schedule();
    }
  });
  changes.observe(shell, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["hidden"],
  });
  // Relative positions are normally stable under scroll, but this also covers
  // sticky/mobile layouts and host resizes that move an opening.
  shell.addEventListener("scroll", schedule, { passive: true, capture: true });
  reconcile();
  return () => {
    cancelAnimationFrame(frame);
    sizes.disconnect();
    changes.disconnect();
    shell.removeEventListener("scroll", schedule, true);
  };
}

export function WorkbenchGlass() {
  let stop: (() => void) | undefined;
  onCleanup(() => stop?.());
  return (
    <div
      class="app-glass"
      aria-hidden="true"
      ref={(glass) => {
        // Refs run before Solid inserts the element in its parent.
        queueMicrotask(() => {
          if (glass.isConnected) stop = observeOpenings(glass);
        });
      }}
    />
  );
}
