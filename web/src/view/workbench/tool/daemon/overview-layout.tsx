import type { JSX } from "@solidjs/web";
import { onCleanup } from "solid-js";
import { style, theme } from "../../../../zyzz.config.ts";

const sectionGapPx = 20;

export const daemonOverview = style({
  width: "min(100%, 1000px)",
  marginInline: "auto",
  // Leave half the pane below the last entry, including the content padding.
  paddingBlockEnd: "calc(50cqh - 1rem)",
  minWidth: 0,
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr)",
  gap: `${sectionGapPx}px`,
  alignItems: "start",
  "@container workbench-tab-page (min-width:1000px)": {
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    // Each measured row span already includes one trailing gap.
    paddingBlockEnd: `calc(50cqh - 1rem - ${sectionGapPx}px)`,
    gridAutoRows: "1px",
    gridAutoFlow: "row dense",
    rowGap: "0",
    columnGap: "clamp(30px, 5cqi, 64px)",
  },
});

export const daemonOverviewHeading = style({
  margin: 0,
  minWidth: 0,
  fontSize: "14px",
  lineHeight: "var(--iu-row-height)",
  fontWeight: 640,
  color: theme.textPrimary,
});

const entry = style({
  minWidth: 0,
  alignSelf: "start",
  selectors: {
    "&:empty": { display: "none" },
    "&[data-full-width]": { gridColumn: "1 / -1" },
  },
  "@container workbench-tab-page (min-width:1000px)": {
    gridRowEnd: "span var(--daemon-section-rows, 1)",
  },
});

// On wide panes each section occupies only its own measured height. Dense
// grid placement fills the first available column rather than sharing row heights.
export function DaemonOverviewEntry(props: {
  children: JSX.Element;
  fullWidth?: boolean;
}) {
  let frame = 0;
  const observer = new ResizeObserver(([measurement]) => {
    if (!measurement) return;
    const height =
      measurement.borderBoxSize[0]?.blockSize ??
      measurement.target.getBoundingClientRect().height;
    // Grid placement can change the width of another observed section.
    // Apply spans together after this resize notification cycle.
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      (measurement.target as HTMLElement).style.setProperty(
        "--daemon-section-rows",
        String(Math.ceil(height) + sectionGapPx),
      );
    });
  });
  onCleanup(() => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  });
  return (
    <div
      {...entry()}
      data-full-width={props.fullWidth || undefined}
      ref={(node) => observer.observe(node, { box: "border-box" })}
    >
      {props.children}
    </div>
  );
}
