import { createSignal, onCleanup } from "solid-js";

const holdMs = 400;
const slop = 9;

interface Point {
  clientX: number;
  clientY: number;
}

// Use a non-passive touchmove only during the gesture. A normal swipe is
// still native scrolling; movement is claimed only after the hold threshold.
export function useMachineReorder(
  list: () => HTMLElement | undefined,
  move: (source: string, target: string) => void,
) {
  const [preview, setPreview] = createSignal<{
    source: string;
    target?: string;
  }>();
  let stop: ((commit?: boolean) => void) | undefined;
  let suppressUntil = 0;
  let suppressId: string | undefined;
  let touchGesture = false;
  let lastGestureWasTouch = false;
  onCleanup(() => stop?.());

  function begin(
    id: string,
    start: Point,
    kind: "pointer" | "touch",
    identifier: number,
  ) {
    stop?.();
    suppressId = undefined;
    touchGesture = kind === "touch";
    let held = false;
    let target: string | undefined;
    let moved = false;
    const timer = setTimeout(() => {
      if (!list()?.querySelectorAll("[data-machine-id]")[1]) return;
      held = true;
      setPreview({ source: id, target: id });
    }, holdMs);
    const listeners = new AbortController();
    const signal = listeners.signal;
    stop = (commit = false) => {
      clearTimeout(timer);
      listeners.abort();
      stop = undefined;
      touchGesture = false;
      if (!held) return;
      suppressId = id;
      suppressUntil = performance.now() + 800;
      lastGestureWasTouch = kind === "touch";
      setPreview(undefined);
      if (commit && target && target !== id) move(id, target);
    };

    function update(point: Point, event: Event) {
      moved ||=
        Math.hypot(
          point.clientX - start.clientX,
          point.clientY - start.clientY,
        ) > slop;
      if (!held) {
        if (moved) stop?.();
        return;
      }
      if (event.cancelable) event.preventDefault();
      if (!moved) return;
      target = targetAt(list(), point);
      if (preview()?.target !== target) setPreview({ source: id, target });
    }
    function finish(point: Point, event: Event) {
      if (held && event.cancelable) event.preventDefault();
      if (held && moved) target = targetAt(list(), point);
      stop?.(true);
    }
    window.addEventListener("blur", () => stop?.(), { signal });
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Escape") return;
        if (held) event.preventDefault();
        stop?.();
      },
      { signal, capture: true },
    );

    if (kind === "pointer") {
      window.addEventListener(
        "pointermove",
        (event) => {
          if (event.pointerId === identifier) update(event, event);
        },
        { signal },
      );
      window.addEventListener(
        "pointerup",
        (event) => {
          if (event.pointerId === identifier) finish(event, event);
        },
        { signal },
      );
      window.addEventListener(
        "pointercancel",
        (event) => {
          if (event.pointerId === identifier) stop?.();
        },
        { signal },
      );
    } else {
      window.addEventListener(
        "touchstart",
        (event) => {
          if (event.touches.length !== 1) stop?.();
        },
        { signal, passive: true },
      );
      window.addEventListener(
        "touchmove",
        (event) => {
          const touch = Array.from(event.changedTouches).find(
            (item) => item.identifier === identifier,
          );
          if (touch) update(touch, event);
        },
        { signal, passive: false },
      );
      window.addEventListener(
        "touchend",
        (event) => {
          const touch = Array.from(event.changedTouches).find(
            (item) => item.identifier === identifier,
          );
          if (touch) finish(touch, event);
        },
        { signal, passive: false },
      );
      window.addEventListener("touchcancel", () => stop?.(), { signal });
    }
  }

  return {
    preview,
    pointerDown(event: PointerEvent, id: string) {
      if (
        event.button !== 0 ||
        !event.isPrimary ||
        event.pointerType === "touch"
      )
        return;
      begin(id, event, "pointer", event.pointerId);
    },
    touchStart(event: TouchEvent, id: string) {
      if (event.touches.length === 1 && event.changedTouches[0]) {
        const touch = event.changedTouches[0];
        begin(id, touch, "touch", touch.identifier);
      }
    },
    consumeClick(event: MouseEvent, id: string) {
      if (
        !event.detail ||
        suppressId !== id ||
        performance.now() > suppressUntil
      )
        return false;
      suppressId = undefined;
      event.preventDefault();
      return true;
    },
    consumeContextMenu(event: MouseEvent, id: string) {
      // Context menu keys and real right-clicks still open the machine menu.
      const touchMenu =
        touchGesture ||
        (lastGestureWasTouch &&
          suppressId === id &&
          performance.now() < suppressUntil);
      if (
        (event.button === 2 && !touchMenu) ||
        (!stop && (suppressId !== id || performance.now() > suppressUntil))
      )
        return false;
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
  };
}

function targetAt(list: HTMLElement | undefined, point: Point) {
  if (!list) return;
  const bounds = list.getBoundingClientRect();
  const { clientX: x, clientY: y } = point;
  if (
    x < bounds.left ||
    x > bounds.right ||
    y < bounds.top ||
    y > bounds.bottom
  )
    return;
  let distance = Infinity;
  let target: string | undefined;
  for (const button of list.querySelectorAll<HTMLElement>(
    "[data-machine-id]",
  )) {
    const rect = button.getBoundingClientRect();
    const dx = x - (rect.left + rect.width / 2);
    const dy = y - (rect.top + rect.height / 2);
    const next = dx * dx + dy * dy;
    if (next < distance) {
      target = button.dataset.machineId;
      distance = next;
    }
  }
  return target;
}
