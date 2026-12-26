import { style, theme } from "../../../zyzz.config.ts";
import { onCleanup, type Accessor } from "solid-js";
import {
  layoutReducer,
  type LayoutState,
  type Direction,
  type BranchNode,
} from "../../../state/layout.ts";
import { ResizeSeparator } from "../../ui/resize-separator.tsx";
export function PaneDivider(props: {
  nodeId: string;
  index: number;
  direction: Direction;
  layout: Accessor<LayoutState>;
  onChange: (layout: LayoutState) => void;
}) {
  let stop: (() => void) | undefined;
  onCleanup(() => stop?.());
  function resize(delta: number, start: number[], size: number) {
    if (size <= 0) return;
    const ratios = [...start];
    const pair = ratios[props.index] + ratios[props.index + 1];
    // The desktop minimum would lock two phone-sized columns at 50:50.
    // A layout restored at a narrower width must still be adjustable.
    const mobile = globalThis.matchMedia("(max-width: 680px)").matches;
    const minimum = Math.min(
      mobile ? pair / 3 : pair / 2,
      (props.direction === "horizontal" ? 320 : 220) / size,
      start[props.index],
      start[props.index + 1],
    );
    const next = Math.max(
      minimum,
      Math.min(pair - minimum, ratios[props.index] + delta),
    );
    ratios[props.index] = next;
    ratios[props.index + 1] = pair - next;
    props.onChange(
      layoutReducer(props.layout(), {
        type: "RESIZE",
        nodeId: props.nodeId,
        dividerIndex: props.index,
        ratios,
      }),
    );
  }
  function pointer(event: PointerEvent & { currentTarget: HTMLDivElement }) {
    event.preventDefault();
    event.stopPropagation();
    stop?.();
    const rect = event.currentTarget.parentElement!.getBoundingClientRect();
    const size = props.direction === "horizontal" ? rect.width : rect.height;
    const origin =
      props.direction === "horizontal" ? event.clientX : event.clientY;
    const start = [
      ...(props.layout().nodes[props.nodeId] as BranchNode).ratios,
    ];
    function move(e: PointerEvent) {
      if (e.pointerId !== event.pointerId) return;
      e.preventDefault();
      resize(
        ((props.direction === "horizontal" ? e.clientX : e.clientY) - origin) /
          size,
        start,
        size,
      );
    }
    function end() {
      stop?.();
    }
    stop = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", end);
      document.removeEventListener("pointercancel", end);
      stop = undefined;
    };
    document.addEventListener("pointermove", move, { passive: false });
    document.addEventListener("pointerup", end);
    document.addEventListener("pointercancel", end);
  }
  function key(event: KeyboardEvent & { currentTarget: HTMLDivElement }) {
    const decrement =
        props.direction === "horizontal" ? "ArrowLeft" : "ArrowUp",
      increment = props.direction === "horizontal" ? "ArrowRight" : "ArrowDown";
    if (event.key !== decrement && event.key !== increment) return;
    event.preventDefault();
    const rect = event.currentTarget.parentElement!.getBoundingClientRect();
    resize(
      (event.key === decrement ? -1 : 1) * (event.shiftKey ? 0.1 : 0.02),
      [...(props.layout().nodes[props.nodeId] as BranchNode).ratios],
      props.direction === "horizontal" ? rect.width : rect.height,
    );
  }
  return (
    <ResizeSeparator
      className={styles.divider().class}
      aria-orientation={
        props.direction === "horizontal" ? "vertical" : "horizontal"
      }
      aria-label="Resize panes"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(
        (props.layout().nodes[props.nodeId] as BranchNode).ratios[props.index] *
          100,
      )}
      onPointerDown={pointer}
      onKeyDown={key}
    />
  );
}

namespace styles {
  export const divider = style({
    zIndex: 5,
    selectors: {
      '&[aria-orientation="vertical"]': {
        width: "var(--pane-separator-size,6px)",
      },
      '&[aria-orientation="horizontal"]': {
        height: "var(--pane-separator-size,6px)",
      },
    },
    "@media (max-width: 680px)": {
      selectors: {
        // Keep the grip visible without making the gap as wide as its hit area.
        "&[aria-orientation]::before": {
          pointerEvents: "auto",
          inset: "-6px",
          width: "auto",
          height: "auto",
          backgroundColor: "transparent",
        },
        "&[aria-orientation]::after": {
          backgroundColor: theme.textSecondary,
          opacity: 0.55,
        },
        '&[aria-orientation="horizontal"]::after': {
          width: "min(40px,40%)",
          height: "3px",
        },
        '&[aria-orientation="vertical"]::after': {
          width: "3px",
          height: "min(40px,40%)",
        },
        "&:is(:hover,:active,:focus-visible)::after": {
          backgroundColor: theme.focus,
          opacity: 1,
        },
      },
    },
  });
}
