import type { JSX } from "@solidjs/web";
import { onCleanup } from "solid-js";
import { style, theme } from "../../../../zyzz.config.ts";

const sectionGapPx = 20;

export const daemonOverview = style({
  minWidth: 0,
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr)",
  gap: `${sectionGapPx}px`,
  alignItems: "start",
  "@container workbench-tab-page (min-width:1000px)": {
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    gridAutoRows: "1px",
    gridAutoFlow: "row dense",
    rowGap: "0",
    columnGap: "24px",
  },
});

export const daemonOverviewHeading = style({
  margin: 0,
  minWidth: 0,
  fontSize: "1rem",
  lineHeight: "1.5rem",
  fontWeight: 800,
  color: theme.textSecondary,
});

export const daemonOverviewCard = style({
  backgroundColor: "var(--workspace-card, var(--rieul-bg-primary))",
  border: `1px solid ${theme.borderLight}`,
  borderRadius: "0.5rem",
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
  const observer = new ResizeObserver(([measurement]) => {
    if (!measurement) return;
    const height =
      measurement.borderBoxSize[0]?.blockSize ??
      measurement.target.getBoundingClientRect().height;
    (measurement.target as HTMLElement).style.setProperty(
      "--daemon-section-rows",
      String(Math.ceil(height) + sectionGapPx),
    );
  });
  onCleanup(() => observer.disconnect());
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
