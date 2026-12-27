import { Button, root } from "iu";
import { createEffect, createSignal, untrack } from "solid-js";
import { useBunja } from "bunja/solid";
import type {
  AvailableShellInfo,
  DesktopDisplay,
} from "../../protocol/generated/rpc.ts";
import {
  AppWindow,
  Folder,
  Monitor,
  MoreHorizontal,
  Radio,
  Terminal,
  Trash2,
} from "../../solid/icons.tsx";
import { desktopDisplaysBunja } from "../../state/desktop-displays.ts";
import { terminalShellsBunja } from "../../state/terminal-shells.ts";
import {
  workbenchBunja,
  type NewTab,
  type WorkbenchTool,
} from "../../state/workbench.ts";
import { style, theme } from "../../zyzz.config.ts";
import {
  clampFloatingMenuPosition,
  FloatingMenu,
  FloatingMenuItem,
  type FloatingMenuPosition,
  useFloatingMenuDismiss,
} from "../ui/floating-menu.tsx";

type LauncherTool = Exclude<WorkbenchTool, "execute" | "processes" | "windows">;

export const topbarTools: {
  icon: typeof Folder;
  label: string;
  tool: LauncherTool;
}[] = [
  { icon: Radio, label: "Daemon", tool: "daemon" },
  { icon: Monitor, label: "Screen", tool: "desktop" },
  { icon: Folder, label: "Files", tool: "files" },
  { icon: AppWindow, label: "Apps", tool: "apps" },
  { icon: Terminal, label: "Terminal", tool: "terminal" },
];

export function terminalRequest(shell?: AvailableShellInfo): NewTab {
  return shell
    ? {
        tool: "terminal",
        launch: { args: shell.args, command: shell.command },
        title: shell.name,
      }
    : { tool: "terminal" };
}

export function MachineTools(props: {
  machineId: string;
  onLaunch: () => void;
}) {
  const workbench = useBunja(workbenchBunja);
  const shells = useBunja(terminalShellsBunja);
  const displays = useBunja(desktopDisplaysBunja);
  const active = () => workbench().activeTab();
  return (
    <ToolLaunchers
      machineId={props.machineId}
      activeTool={
        active()?.machineId === props.machineId ? active()?.tool : undefined
      }
      terminalShells={shells().terminalShells()}
      desktopDisplays={displays().displays()}
      onRefreshDesktopDisplays={() => displays().refresh()}
      onLaunch={(request) => {
        workbench().openTab(props.machineId, request);
        props.onLaunch();
      }}
    />
  );
}

export function ToolLaunchers(props: {
  machineId: string;
  activeTool?: WorkbenchTool | "agent";
  terminalShells: AvailableShellInfo[];
  desktopDisplays: DesktopDisplay[];
  onRefreshDesktopDisplays: () => Promise<void>;
  onLaunch: (request: NewTab) => void;
}) {
  const menuRef = { current: null as HTMLDivElement | null };
  const [menu, setMenu] = createSignal<{
    tool: LauncherTool;
    position: FloatingMenuPosition;
  }>();
  const close = () => setMenu(undefined);
  useFloatingMenuDismiss(() => Boolean(menu()), menuRef, close, {
    closeOnScroll: true,
  });
  createEffect(
    () => props.machineId,
    () => {
      close();
    },
  );
  createEffect(
    () => props.desktopDisplays.length,
    (count) => {
      if (count < 2 && untrack(menu)?.tool === "desktop") close();
    },
  );
  function open(tool: LauncherTool, target: HTMLElement) {
    if (tool === "desktop") {
      if (props.desktopDisplays.length < 2) return;
      void props.onRefreshDesktopDisplays();
    }
    const rect = target.getBoundingClientRect();
    setMenu({
      tool,
      position: clampFloatingMenuPosition(rect.right + 8, rect.top, {
        itemCount:
          tool === "desktop"
            ? props.desktopDisplays.length + 1
            : tool === "terminal"
              ? props.terminalShells.length + 1
              : 4,
        width: 244,
      }),
    });
  }
  function launch(request: NewTab) {
    close();
    props.onLaunch(request);
  }
  function launchTool(tool: LauncherTool) {
    if (tool === "terminal")
      launch(
        terminalRequest(
          props.terminalShells.find((shell) => shell.isDefault) ??
            props.terminalShells[0],
        ),
      );
    else launch({ tool });
  }
  const title = () =>
    topbarTools.find((item) => item.tool === menu()?.tool)?.label;
  return (
    <>
      <nav
        {...styles.toolSwitcher({ className: "rail-tool-switcher " + root })}
        data-density="compact"
        aria-label="Workbench tools"
      >
        {topbarTools.map(({ icon: Icon, label, tool }) => (
          <div
            {...styles.toolSplit({
              className: props.activeTool === tool ? "active" : "",
            })}
          >
            <Button
              padding="custom"
              variant="ghost"
              class={styles.toolNameButton().class}
              aria-label={label}
              aria-current={props.activeTool === tool ? "page" : undefined}
              onClick={() => launchTool(tool)}
              onContextMenu={(event) => {
                event.preventDefault();
                open(tool, event.currentTarget);
              }}
              onKeyDown={(event) => {
                if (
                  event.key === "ArrowDown" &&
                  !event.currentTarget.closest('[role="dialog"]')
                ) {
                  event.preventDefault();
                  open(tool, event.currentTarget);
                }
              }}
              title={label}
            >
              <Icon size={14} />
              <span>{label}</span>
            </Button>
            {tool === "files" ||
            tool === "terminal" ||
            (tool === "desktop" && props.desktopDisplays.length > 1) ? (
              <Button
                padding="custom"
                variant="ghost"
                class={styles.toolMenuButton().class}
                aria-label={label + " menu"}
                title={label + " menu"}
                aria-haspopup="menu"
                aria-expanded={menu()?.tool === tool ? "true" : "false"}
                onClick={(event) => open(tool, event.currentTarget)}
              >
                <MoreHorizontal size={14} />
              </Button>
            ) : null}
          </div>
        ))}
      </nav>
      {menu() ? (
        <FloatingMenu
          className={styles.topbarMenu().class}
          menuRef={menuRef}
          position={menu()?.position}
        >
          <div {...styles.topbarMenuHeader()}>
            {menu()?.tool === "desktop" ? "Displays" : "New " + title()}
          </div>
          {menu()?.tool === "desktop" ? (
            props.desktopDisplays.map((display) => (
              <FloatingMenuItem
                onClick={() => {
                  if (
                    props.desktopDisplays.some(
                      (d) => d.displayId === display.displayId,
                    )
                  )
                    launch({ tool: "desktop", displayId: display.displayId });
                }}
              >
                <Monitor size={14} />
                <span>Display {display.displayId}</span>
              </FloatingMenuItem>
            ))
          ) : menu()?.tool === "files" ? (
            <>
              <FloatingMenuItem
                onClick={() => launch({ tool: "files", filesView: "roots" })}
              >
                <Folder size={14} />
                Root
              </FloatingMenuItem>
              <FloatingMenuItem
                onClick={() => launch({ tool: "files", filesView: "home" })}
              >
                <Folder size={14} />
                Home
              </FloatingMenuItem>
              <FloatingMenuItem
                onClick={() => launch({ tool: "files", filesView: "trash" })}
              >
                <Trash2 size={14} />
                Trash
              </FloatingMenuItem>
            </>
          ) : menu()?.tool === "terminal" ? (
            props.terminalShells.length === 0 ? (
              <FloatingMenuItem disabled>
                <Terminal size={14} />
                No shells available
              </FloatingMenuItem>
            ) : (
              props.terminalShells.map((shell) => (
                <FloatingMenuItem
                  onClick={() => launch(terminalRequest(shell))}
                >
                  <Terminal size={14} />
                  <span>{shell.name}</span>
                  {shell.isDefault ? (
                    <span {...styles.topbarMenuMeta()}>Default</span>
                  ) : null}
                </FloatingMenuItem>
              ))
            )
          ) : (
            <FloatingMenuItem
              onClick={() => {
                const tool = menu()?.tool;
                if (tool) launchTool(tool);
              }}
            >
              New {title()} Tab
            </FloatingMenuItem>
          )}
        </FloatingMenu>
      ) : null}
    </>
  );
}
namespace styles {
  export const toolSwitcher = style({
    fontFamily: "inherit",
    fontSize: "inherit",
    display: "grid",
    minWidth: "0",
    alignContent: "start",
    paddingInline: "2px",
  });
  export const toolSplit = style({
    display: "flex",
    alignItems: "center",
    height: "var(--iu-row-height)",
    borderRadius: "8px",
    color: "#202634",
    paddingRight: "3px",
    fontSize: "13px",
    "@media (pointer: coarse)": { fontSize: "14px" },
    selectors: {
      "&.active": {
        backgroundColor: "rgba(255,255,255,.81)",
        boxShadow: "0 1px 2px #1428410c",
      },
    },
    "@media (prefers-reduced-motion: no-preference)": {
      transition: "background-color 140ms, box-shadow 140ms",
    },
  });
  export const toolNameButton = style({
    flex: "1 1 0%",
    height: "100%",
    justifyContent: "flex-start",
    gap: "9px",
    padding: "0 9px 0 21px",
    fontSize: "inherit",
    borderRadius: "8px",
    color: "inherit",
    fontWeight: 500,
    selectors: {
      "& span": {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      },
      "& svg": { flex: "0 0 auto", opacity: 0.85 },
      "&[aria-current]": { fontWeight: 610 },
    },
  });
  export const toolMenuButton = style({
    height: "100%",
    width: "var(--iu-row-height)",
    padding: "0",
    color: "inherit",
  });
  export const topbarMenu = style({
    borderWidth: "1px",
    borderColor: "rgb(255 255 255 / 0.42)",
    backgroundColor: theme.materialFloatingBg,
    boxShadow:
      "0 0 rgb(0 0 0 / 0), 0 0 rgb(0 0 0 / 0), 0 24px 70px rgb(18 25 38 / 22%),0 4px 16px rgb(18 25 38 / 10%),inset 0 1px 0 rgb(255 255 255 / 82%)",
    WebkitBackdropFilter: "blur(40px)",
    backdropFilter: "blur(40px)",
    zIndex: 60,
    width: "244px",
    gap: "2px",
    borderRadius: theme.radiusLg,
    padding: "4px",
    color: theme.textPrimary,
  });
  export const topbarMenuHeader = style({
    paddingLeft: "8px",
    paddingRight: "8px",
    paddingTop: "6px",
    paddingBottom: "6px",
    fontSize: "11px",
    color: theme.textSecondary,
    fontWeight: 740,
  });
  export const topbarMenuMeta = style({
    marginLeft: "auto",
    maxWidth: "92px",
    minWidth: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: "12px",
    color: theme.textSecondary,
  });
}
