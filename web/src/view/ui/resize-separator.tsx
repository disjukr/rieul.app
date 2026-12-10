import type { JSX } from "@solidjs/web";
import { omit } from "solid-js";

import { style } from "../../zyzz.config.ts";

interface ResizeSeparatorProps
  extends Omit<JSX.IntrinsicElements["div"], "className" | "aria-orientation"> {
  className?: string;
  "aria-orientation": "horizontal" | "vertical";
}

export function ResizeSeparator(props: ResizeSeparatorProps) {
  const rest = omit(props, "className");
  return (
    <div
      {...rest}
      {...styles.separator({ className: props.className })}
      role="separator"
      tabindex={0}
    />
  );
}

namespace styles {
  export const separator = style({
    position: "relative",
    flexShrink: 0,
    touchAction: "none",
    cursor: "col-resize",
    backgroundColor: "transparent",
    selectors: {
      "&::before, &::after": {
        content: "''",
        position: "absolute",
        pointerEvents: "none",
        inset: "0",
        margin: "auto",
        borderRadius: "9999px",
        opacity: 0,
      },
      "&::before": {
        width: "2px",
        height: "calc(100% - 36px)",
        backgroundColor: "rgba(108, 126, 151, 0.22)",
      },
      "&::after": {
        width: "4px",
        height: "16%",
        backgroundColor: "rgb(255 255 255 / 0.38)",
      },
      '&[aria-orientation="horizontal"]': {
        cursor: "row-resize",
      },
      '&[aria-orientation="horizontal"]::before': {
        width: "calc(100% - 36px)",
        height: "2px",
      },
      '&[aria-orientation="horizontal"]::after': {
        width: "16%",
        height: "4px",
      },
      "&:hover::before, &:focus-visible::before": {
        opacity: 1,
      },
      "&:hover::after, &:focus-visible::after": {
        opacity: 0.92,
      },
      "&:focus-visible": {
        outlineWidth: "0px",
      },
    },
  });
}
