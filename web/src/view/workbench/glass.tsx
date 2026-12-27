import { onCleanup } from "solid-js";

const opening = "[data-workbench-clear-scene]";
const toolPage = "[data-workbench-tool]";
const paneBody = ".workbench-pane-body";

function observeOpenings(glass: HTMLDivElement) {
  const parent = glass.closest(".app-shell");
  if (!parent) return;
  const shell = parent;
  let targets: HTMLElement[] = [];
  let observed = new Set<Element>();
  let frame = 0;
  let previous = "";

  function measure() {
    frame = 0;
    const bounds = glass.getBoundingClientRect();
    const paths = targets.flatMap((node) => {
      const rect = node.getBoundingClientRect();
      if (!rect.width || !rect.height) return [];
      const page = node.closest(toolPage)?.getBoundingClientRect() ?? rect;
      // Only the shared stage and floating windows clip the lower corners.
      const pane =
        node.closest(
          '[role="tabpanel"][data-floating], .app-shell > [data-content]',
        ) ?? node.closest(paneBody);
      const paneRect = pane?.getBoundingClientRect();
      const paneStyle = pane && getComputedStyle(pane);
      const px = (value?: string) => parseFloat(value ?? "") || 0;
      const paneLeft = paneRect
        ? paneRect.left + px(paneStyle?.borderLeftWidth)
        : page.left;
      const paneRight = paneRect
        ? paneRect.right - px(paneStyle?.borderRightWidth)
        : page.right;
      const paneBottom = paneRect
        ? paneRect.bottom - px(paneStyle?.borderBottomWidth)
        : page.bottom;
      const x = Math.max(
        0,
        Math.max(rect.left, page.left, paneLeft) - bounds.left,
      );
      const y = Math.max(0, Math.max(rect.top, page.top) - bounds.top);
      const right = Math.min(
        bounds.width,
        Math.min(rect.right, page.right, paneRight) - bounds.left,
      );
      const bottom = Math.min(
        bounds.height,
        Math.min(rect.bottom, page.bottom, paneBottom) - bounds.top,
      );
      if (right <= x || bottom <= y) return [];
      const style = getComputedStyle(node);
      const maxRadius = Math.min(right - x, bottom - y) / 2;
      const radius = (value: string) =>
        Math.min(maxRadius, parseFloat(value) || 0);
      const tl = radius(style.borderTopLeftRadius);
      const tr = radius(style.borderTopRightRadius);
      // The glass is a sibling of the panes, so CSS overflow doesn't clip its
      // openings. Preserve the pane's inner corners even on square Screen stages.
      const bottomInset = paneBottom - bounds.top - bottom;
      const paneBottomRadius = (
        value: string | undefined,
        sideInset: number,
        border: number,
      ) => {
        const r = Math.max(0, px(value) - border);
        return sideInset >= r || bottomInset >= r
          ? 0
          : r - Math.min(sideInset, bottomInset);
      };
      const bottomBorder = px(paneStyle?.borderBottomWidth);
      const bl = Math.min(
        maxRadius,
        Math.max(
          radius(style.borderBottomLeftRadius),
          paneBottomRadius(
            paneStyle?.borderBottomLeftRadius,
            x + bounds.left - paneLeft,
            Math.min(bottomBorder, px(paneStyle?.borderLeftWidth)),
          ),
        ),
      );
      const br = Math.min(
        maxRadius,
        Math.max(
          radius(style.borderBottomRightRadius),
          paneBottomRadius(
            paneStyle?.borderBottomRightRadius,
            paneRight - bounds.left - right,
            Math.min(bottomBorder, px(paneStyle?.borderRightWidth)),
          ),
        ),
      );
      return [
        `M${x + tl} ${y}H${right - tr}Q${right} ${y} ${right} ${y + tr}` +
          `V${bottom - br}A${br} ${br} 0 0 1 ${right - br} ${bottom}` +
          `H${x + bl}A${bl} ${bl} 0 0 1 ${x} ${bottom - bl}` +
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
    for (const node of observed) sizes.unobserve(node);
    targets = Array.from(shell.querySelectorAll<HTMLElement>(opening));
    observed = new Set(targets);
    for (const node of targets) {
      const pane = node.closest(paneBody);
      if (pane) observed.add(pane);
    }
    for (const node of observed) sizes.observe(node);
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
