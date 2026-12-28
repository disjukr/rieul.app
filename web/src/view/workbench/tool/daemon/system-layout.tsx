import { root, type JSX } from "iu";
import { style, theme } from "../../../../zyzz.config.ts";

export function SystemTool(props: { children: JSX.Element }) {
  return (
    <section {...styles.tool({ className: root })}>{props.children}</section>
  );
}

export function rowAction(open?: () => void, select?: () => void) {
  return {
    tabIndex: open || select ? 0 : undefined,
    onClick: select,
    onDblClick: open,
    onKeyDown(event: KeyboardEvent) {
      if (event.repeat || event.isComposing) return;
      const action =
        event.key === "Enter"
          ? (open ?? select)
          : event.key === " "
            ? (select ?? open)
            : undefined;
      if (action) {
        event.preventDefault();
        action();
      }
    },
  };
}

export namespace styles {
  export const tool = style({
    containerType: "size",
    height: "100%",
    minHeight: 0,
    minWidth: 0,
    width: "100%",
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    selectors: {
      '& > [role="toolbar"]': { inlineSize: "100%", flexShrink: 0 },
    },
  });
  export const content = style({
    minHeight: 0,
    minWidth: 0,
    flex: "1 1 0%",
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    selectors: {
      "& > div:has(> table)": { flex: "1 1 0%", minHeight: 0 },
      // Keep the extra scroll range inside the table viewport, above the footer.
      "& > div:has(> table)::after": {
        content: '""',
        display: "block",
        height: "30cqh",
      },
      "& thead": {
        position: "sticky",
        top: 0,
        zIndex: 1,
        backgroundColor: theme.bgHeader,
      },
      "& tr:focus-visible": {
        outline: `2px solid ${theme.focus}`,
        outlineOffset: "-2px",
      },
      "& tbody tr:not([tabindex])": { cursor: "default" },
    },
  });
  export const name = style({
    display: "block",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  });
  export const emptyRow = style({
    display: "grid",
    gap: "4px",
    textAlign: "center",
    whiteSpace: "normal",
    padding: "1rem",
  });
  export const loading = style({
    flex: "1 1 0%",
    minHeight: 0,
    overflow: "auto",
    justifyContent: "safe center",
  });
  export const empty = style({
    flex: "1 1 0%",
    minHeight: 0,
    overflow: "auto",
  });
  export const footer = style({
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-end",
    flexShrink: 0,
    minHeight: "var(--iu-row-height)",
    paddingInline: "10px",
    borderTop: `1px solid ${theme.borderLight}`,
    color: theme.textSecondary,
  });
  export const scroll = style({
    minHeight: 0,
    flex: "1 1 0%",
    overflow: "auto",
  });
  export const body = style({
    display: "grid",
    minWidth: 0,
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: "1rem",
    padding: "1rem 1rem 30cqh",
    userSelect: "text",
  });
}
