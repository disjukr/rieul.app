import {
  Button,
  DockLayout,
  root,
  type DockPane,
  type Action,
  type DockTab,
} from "iu";
import {
  createSignal,
  createMemo,
  mapArray,
  createEffect,
  Show,
} from "solid-js";
import { useBunja } from "bunja/solid";
import { style, theme } from "../../../zyzz.config.ts";
import { Columns2, Plus, Rows2 } from "../../../solid/icons.tsx";
import { machineStoreBunja } from "../../../state/machine-store.ts";
import { MachineProvider } from "../../../state/machine.tsx";
import {
  terminalSessionsToClose,
  type WorkbenchTab,
  workbenchBunja,
} from "../../../state/workbench.ts";
import { useFloatingMenuDismiss } from "../../ui/floating-menu.tsx";
import { NewTabMenu } from "./new-tab-menu.tsx";
import { TabIcon, useWorkbenchTabLabel } from "./tab-item.tsx";
import {
  WorkbenchTabPage,
  UnsavedCloseConfirmModal,
  type TerminalClosers,
} from "./pane-view.tsx";

export function WorkbenchPaneLayout() {
  const workbench = useBunja(workbenchBunja);
  const machines = useBunja(machineStoreBunja);
  const name = (id: string) =>
    machines()
      .machines()
      .find((m) => m.id === id)?.name ?? "Machine unavailable";
  const terminalClosers: TerminalClosers = new Map();
  function closeTerminalSessions(tabs: WorkbenchTab[]) {
    for (const { tabId, terminalSessionId } of terminalSessionsToClose(
      workbench().panes(),
      tabs,
    )) {
      void terminalClosers
        .get(tabId)?.(terminalSessionId)
        .catch(() => {
          // A stale or unreachable session must not block closing the local tab.
        });
    }
  }
  type Request = { kind: "pane" | "tab"; id: string };
  const [pending, setPending] = createSignal<Request>();
  function closing(r: Request) {
    if (r.kind === "pane")
      return (
        workbench()
          .panes()
          .find((p) => p.id === r.id)?.tabs ?? []
      );
    const tab = workbench().locations().get(r.id)?.tab;
    return tab ? [tab] : [];
  }
  function request(r: Request, confirmed = false) {
    const tabs = closing(r);
    if (!tabs.length) return;
    if (!confirmed && tabs.some((t) => t.dirty)) {
      setPending(r);
      return;
    }
    if (r.kind === "pane" && workbench().panes().length < 2) return;
    closeTerminalSessions(tabs);
    if (r.kind === "pane") workbench().removePane(r.id);
    else workbench().closeTab(r.id);
  }
  function actions(pane: DockPane): Action[] {
    const id = pane.active;
    if (!id) return [];
    const tab = workbench().locations().get(id)?.tab;
    const items: Action[] = [
      {
        label: "Duplicate",
        onSelect: () => workbench().duplicateTab(pane.id, id),
      },
    ];
    if (tab?.tool === "terminal")
      items.push({ label: "Detach", onSelect: () => workbench().closeTab(id) });
    if (
      !workbench()
        .dock()
        .floating?.some((p) => p.id === pane.id)
    ) {
      for (const direction of ["horizontal", "vertical"] as const) {
        items.push({
          label:
            direction === "horizontal" ? "Duplicate right" : "Duplicate below",
          onSelect: () => workbench().splitPane(pane.id, direction, id),
        });
      }
    }
    if (workbench().panes().length > 1)
      items.push({
        label: "Close pane",
        onSelect: () => request({ kind: "pane", id: pane.id }),
      });
    return items;
  }
  // Keep page ownership keyed by tab id as DockLayout reorders its sibling panels.
  const records = mapArray(
    () =>
      workbench()
        .panes()
        .flatMap((p) => p.tabs),
    (tab) => {
      const { id, machineId } = tab();
      const label = useWorkbenchTabLabel(tab);
      const info: DockTab = {
        id,
        get label() {
          return label();
        },
        get title() {
          return name(machineId) + " · " + label();
        },
        get dirty() {
          return tab().dirty;
        },
        get icon() {
          return (
            <MachineProvider id={machineId}>
              <TabIcon id={id} machineId={machineId} />
            </MachineProvider>
          );
        },
      };
      const page = (
        <WorkbenchTabPage
          tabId={id}
          machineId={machineId}
          terminalClosers={terminalClosers}
        />
      );
      return { id, info, page };
    },
    { keyed: (t) => t.id },
  );
  const byId = createMemo(() => new Map(records().map((t) => [t.id, t])));
  const first = createMemo(() => {
    let n = workbench().dock().root;
    while ("first" in n) n = n.first;
    return n.id;
  });
  return (
    <div {...styles.frame({ className: "workbench-pane-root" })}>
      <DockLayout
        label="Workspace"
        class={[root, styles.dock().class]}
        height="100%"
        density="compact"
        minPaneWidth={136}
        minPaneHeight={120}
        tabs={records().map((t) => t.info)}
        value={workbench().dock()}
        onValueChange={(value) => workbench().applyDock(value)}
        onCloseRequest={(id) => request({ kind: "tab", id })}
        actions={actions}
        leadingControls={(pane) =>
          pane().id === first() && (
            <span data-back-space="" {...styles.backSpace()} />
          )
        }
        controls={(pane) => <PaneControls pane={pane()} />}
      >
        {(id) => byId().get(id)?.page}
      </DockLayout>
      <Show when={pending()} keyed>
        {(r) => {
          const dirty = () => closing(r).filter((t) => t.dirty);
          return (
            <UnsavedCloseConfirmModal
              kind={r.kind}
              dirtyCount={dirty().length}
              machineNames={[...new Set(dirty().map((t) => name(t.machineId)))]}
              onCancel={() => setPending(undefined)}
              onConfirm={() => {
                setPending(undefined);
                request(r, true);
              }}
            />
          );
        }}
      </Show>
    </div>
  );
}
function PaneControls(props: { pane: DockPane }) {
  const workbench = useBunja(workbenchBunja);
  const [open, setOpen] = createSignal(false);
  const [horizontal, setHorizontal] = createSignal(true);
  const anchor = { current: null as HTMLElement | null };
  useFloatingMenuDismiss(open, anchor, () => setOpen(false));
  const [element, ref] = createSignal<HTMLDivElement>();
  createEffect(element, (el) => {
    const pane = el?.closest("[data-pane]");
    if (!pane) return;
    anchor.current = el!;
    const observer = new ResizeObserver(([entry]) =>
      setHorizontal(entry.contentRect.width >= entry.contentRect.height),
    );
    observer.observe(pane);
    return () => observer.disconnect();
  });
  const splitLabel = () => (horizontal() ? "Split right" : "Split down");
  return (
    <div ref={ref} {...styles.actions()}>
      <Button
        variant="ghost"
        padding="custom"
        class={styles.action().class}
        title="New tab"
        aria-label="New tab"
        aria-expanded={open() ? "true" : "false"}
        aria-haspopup="menu"
        onClick={() => setOpen(!open())}
      >
        <Plus size={14} />
      </Button>
      {open() && (
        <NewTabMenu
          anchorRef={anchor}
          paneId={props.pane.id}
          initialMachineId={
            workbench()
              .locations()
              .get(props.pane.active ?? "")?.tab.machineId
          }
          onClose={() => setOpen(false)}
        />
      )}
      {!workbench()
        .dock()
        .floating?.some((p) => p.id === props.pane.id) && (
        <Button
          variant="ghost"
          padding="custom"
          class={styles.action().class}
          data-duplicate-pane=""
          aria-label={splitLabel()}
          title={splitLabel()}
          onClick={() => {
            setOpen(false);
            workbench().splitPane(
              props.pane.id,
              horizontal() ? "horizontal" : "vertical",
            );
          }}
        >
          {horizontal() ? <Columns2 size={14} /> : <Rows2 size={14} />}
        </Button>
      )}
    </div>
  );
}
namespace styles {
  export const frame = style({
    height: "100%",
    minHeight: "0",
    minWidth: "0",
    paddingBlock: "var(--workbench-edge-inset,0px)",
    paddingRight: "var(--workbench-edge-inset,0px)",
  });
  export const dock = style({
    fontSize: "14px",
    fontFamily: "inherit",
    selectors: {
      "& > div > [data-pane]": { container: "dock-pane / inline-size" },
      "& > div > [data-pane] > div:first-child > div:last-child > button": {
        height: "var(--iu-row-height)",
        outlineOffset: "-2px",
      },
      "& > div > [data-pane]:not([data-floating])": {
        backgroundColor: "transparent",
        borderRadius: "14px",
      },
      "& > div > [data-pane] > div:first-child": {
        backgroundColor: "var(--workspace-bar)",
        position: "relative",
        zIndex: 1,
        borderRadius: "14px 14px 0 0",
      },
      "& > div > [data-pane][data-focused] > div:first-child": {
        boxShadow: "inset 0 -1px var(--rieul-focus)",
      },
      "& > div > [role=tabpanel]": {
        container: "dock-page / inline-size",
        backgroundColor: "transparent",
        overflow: "hidden",
      },
      "& > div > [role=tabpanel][data-floating]": {
        backgroundColor: theme.bgPrimary,
      },
      "& [data-pane] [role=tab]": { fontSize: "12.5px", touchAction: "none" },
    },
    // Keep the tab strip and pane menu reachable even in quarter-width columns.
    // Duplicate right/below remain available from the menu.
    "@container dock-pane (max-width: 174px)": {
      selectors: {
        "& [data-back-space] ~ div [data-duplicate-pane]": { display: "none" },
      },
    },
    "@container dock-pane (max-width: 272px)": {
      selectors: {
        "& > div > [data-pane] > div:first-child": {
          height: "calc(var(--iu-row-height) * 2)",
          flexWrap: "wrap",
          rowGap: "0",
          justifyContent: "flex-end",
        },
        "& > div > [data-pane] > div:first-child > div:has(> [role=tablist])": {
          order: 1,
          flex: "0 0 100%",
          height: "var(--iu-row-height)",
        },
      },
    },
    "@media (max-width:680px)": {
      selectors: {
        "& > div > [data-pane]:not([data-floating]), & > div > [data-pane]:not([data-floating]) > div:first-child":
          { borderRadius: "0" },
      },
    },
  });
  export const actions = style({ display: "flex", alignItems: "center" });
  export const action = style({
    width: "var(--iu-row-height)",
    height: "var(--iu-row-height)",
    padding: "0",
    outlineOffset: "-2px",
  });
  export const backSpace = style({
    display: "none",
    "@media (max-width:680px)": {
      display: "block",
      flex: "0 0 var(--mobile-back-width)",
    },
  });
}
