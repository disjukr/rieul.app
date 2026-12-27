import { style, theme } from "../../zyzz.config.ts";
import type { ParentProps } from "solid-js";
import { createMemo } from "solid-js";

import { useBunja } from "bunja/solid";
import { ChevronLeft } from "../../solid/icons.tsx";
import { machineStoreBunja } from "../../state/machine-store.ts";
import { workbenchBunja } from "../../state/workbench.ts";
import { MachineAddFormContainer } from "../machine-panel/index.tsx";
import { WorkbenchPaneLayout } from "./pane-layout/index.tsx";
import { className } from "../class-name.ts";

export function WorkbenchRegion() {
  const store = useBunja(machineStoreBunja);
  const workbench = useBunja(workbenchBunja);
  const hasMachines = createMemo(() => store().machines().length > 0);
  const emptyWorkspace = createMemo(
    () =>
      hasMachines() &&
      workbench()
        .panes()
        .every((pane) => pane.tabs.length === 0),
  );
  return (
    <section
      class={className(
        styles.workbench({ className: "workbench" }).class,
        !hasMachines() && styles.section().class,
      )}
      data-empty-workspace={emptyWorkspace() ? "" : undefined}
    >
      <MobileWorkbenchBack />
      {hasMachines() ? (
        <>
          {emptyWorkspace() ? (
            <div class="workbench-opening" aria-hidden="true" />
          ) : null}
          <WorkbenchPaneLayout />
        </>
      ) : (
        <InlineMachineSetup>
          <MachineAddFormContainer showCancel={false} />
        </InlineMachineSetup>
      )}
    </section>
  );
}

function MobileWorkbenchBack() {
  const workbench = useBunja(workbenchBunja);
  const machineId = () => workbench().activeTab()?.machineId;
  let swipeStart: { pointerId: number; x: number; y: number } | undefined;

  return (
    <button
      type="button"
      {...styles.mobileBackButton()}
      data-mobile-workbench-back=""
      onClick={(event) => showMobileRail(event.currentTarget, machineId())}
      aria-label="Back to app rail"
      title="Back"
      onPointerDown={(event) => {
        if (event.pointerType !== "touch" || !event.isPrimary) return;
        swipeStart = {
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
        };
      }}
      onPointerUp={(event) => {
        if (swipeStart?.pointerId !== event.pointerId) return;
        const horizontal = event.clientX - swipeStart.x;
        const vertical = Math.abs(event.clientY - swipeStart.y);
        swipeStart = undefined;
        if (horizontal >= 64 && horizontal > vertical) {
          showMobileRail(event.currentTarget, machineId());
        }
      }}
      onPointerCancel={(event) => {
        if (swipeStart?.pointerId === event.pointerId) {
          swipeStart = undefined;
        }
      }}
    >
      <ChevronLeft size={20} strokeWidth={2.2} />
    </button>
  );
}
function showMobileRail(origin: HTMLElement, machineId?: string) {
  const shell = origin.closest<HTMLElement>(".app-shell");
  if (!shell) return;
  const rail = shell.querySelector(".app-rail");
  const focusTarget =
    (machineId
      ? rail?.querySelector<HTMLElement>(
          '[data-machine-id="' + CSS.escape(machineId) + '"]',
        )
      : undefined) ??
    rail?.querySelector<HTMLElement>('button[aria-label="Add machine"]');
  focusTarget?.focus({ preventScroll: true });
  focusTarget?.scrollIntoView({ block: "nearest", inline: "nearest" });
  shell.scrollTo({
    left: 0,
    behavior: "smooth",
  });
}
function InlineMachineSetup(props: ParentProps) {
  return (
    <>
      {(() => {
        return (
          <section {...styles.inlineMachineSetup()}>
            <div {...styles.inlineMachineCard()}>
              <header {...styles.modalHead()}>
                <div>
                  <span>Machine</span>
                  <h2>Add machine</h2>
                </div>
              </header>
              {props.children}
            </div>
          </section>
        );
      })()}
    </>
  );
}

namespace styles {
  export const workbench = style({
    gridColumn: "2",
    gridRow: "1",
    margin: "0",
    minHeight: "0",
    minWidth: "0",
    overflow: "visible",
    backgroundColor: "transparent",
    boxShadow: "0 0 rgb(0 0 0 / 0), 0 0 rgb(0 0 0 / 0), 0 0 rgb(0 0 0 / 0)",
    "@media (max-width: 680px)": {
      gridColumn: "2",
      gridRow: "1",
      gridTemplateRows: "minmax(0,1fr)",
      "--mobile-back-width": "34px",
      scrollSnapAlign: "start",
      scrollSnapStop: "always",
      display: "grid",
      margin: "0",
      overflow: "hidden",
      backgroundColor: theme.bgCanvas,
    },
  });
  export const mobileBackButton = style({
    transition:
      "background var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1)),color var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1)),border-color var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1)),box-shadow var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1))",
    fontFamily: "inherit",
    display: "none",
    "@media (max-width: 680px)": {
      display: "inline-flex",
      position: "absolute",
      top: "0",
      left: "0",
      zIndex: 2,
      width: "var(--mobile-back-width)",
      height: "34px",
      touchAction: "pan-y pinch-zoom",
    },
    cursor: "pointer",
    WebkitAppearance: "none",
    appearance: "none",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: "1px",
    borderColor: "transparent",
    selectors: {
      "[data-empty-workspace] > &": {
        top: "var(--workspace-frame-inset)",
        left: "var(--workspace-frame-inset)",
        backgroundColor: theme.bgPrimary,
      },
      "&:hover": {
        borderColor: "rgb(255 255 255 / 0.48)",
        backgroundColor: "rgb(255 255 255 / 0.42)",
        color: theme.textPrimary,
      },
      "&:active": {
        backgroundColor: theme.bgActive,
      },
    },
    borderRadius: "12px",
    backgroundColor: "transparent",
    padding: "0",
    color: theme.textSecondary,
  });
  export const inlineMachineSetup = style({
    display: "grid",
    minHeight: "0",
    alignContent: "center",
    justifyItems: "center",
    overflow: "auto",
    padding: "24px",
  });
  export const inlineMachineCard = style({
    width: "min(460px,100%)",
    overflow: "hidden",
    borderWidth: "1px",
    borderColor: theme.borderLight,
    borderRadius: "8px",
    backgroundColor: theme.bgPrimary,
  });
  export const modalHead = style({
    selectors: {
      "& div": {
        display: "grid",
        minWidth: "0",
        gap: "2px",
      },
      "& h2": {
        margin: "0",
        fontSize: "18px",
        color: theme.textPrimary,
        letterSpacing: "0",
      },
      "& span": {
        fontSize: "12px",
        color: theme.textTertiary,
        fontWeight: 700,
      },
    },
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    borderBottomWidth: "1px",
    borderBottomColor: theme.borderMuted,
    paddingLeft: "16px",
    paddingRight: "16px",
    paddingTop: "14px",
    paddingBottom: "14px",
  });
  export const section = style({
    display: "grid",
  });
}
