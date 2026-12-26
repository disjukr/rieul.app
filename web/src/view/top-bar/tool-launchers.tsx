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
        {...styles.toolSwitcher({ className: "rail-tool-switcher" })}
        aria-label="Workbench tools"
      >
        {topbarTools.map(({ icon: Icon, label, tool }) => (
          <div
            {...styles.toolSplit({
              className: props.activeTool === tool ? "active" : "",
            })}
          >
            <button
              type="button"
              {...styles.toolNameButton()}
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
            </button>
            {tool === "files" ||
            tool === "terminal" ||
            (tool === "desktop" && props.desktopDisplays.length > 1) ? (
              <button
                type="button"
                {...styles.toolMenuButton()}
                aria-label={label + " menu"}
                title={label + " menu"}
                aria-haspopup="menu"
                aria-expanded={menu()?.tool === tool ? "true" : "false"}
                onClick={(event) => open(tool, event.currentTarget)}
              >
                <MoreHorizontal size={14} />
              </button>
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
    display: "grid",
    minWidth: "0",
    alignContent: "start",
    gap: "1px",
    padding: "2px 0 2px 12px",
    "@media (max-width: 680px)": { gap: "4px", paddingLeft: "18px" },
  });
  export const toolSplit = style({
    transition:
      "background var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1)),color var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1)),border-color var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1)),box-shadow var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1))",
    height: "31px",
    minWidth: "0",
    width: "100%",
    display: "inline-flex",
    alignItems: "center",
    borderWidth: "1px",
    selectors: {
      "&.active": {
        borderColor: "rgb(255 255 255 / 0.74)",
        backgroundColor: "rgba(255, 255, 255, 0.72)",
        color: theme.textPrimary,
        boxShadow:
          "0 0 rgb(0 0 0 / 0), 0 0 rgb(0 0 0 / 0), 0 6px 14px rgba(20,30,46,0.095),inset 0 1px 0 rgba(255,255,255,0.86),inset 0 -1px 0 rgba(32,48,70,0.035)",
      },
      "&:hover": {
        backgroundColor: "rgb(255 255 255 / 0.2)",
        color: theme.textSecondary,
      },
    },
    borderColor: "transparent",
    borderRadius: "10px",
    fontSize: "12px",
    color: theme.textTertiary,
    fontWeight: 650,
    "@media (max-width: 680px)": {
      height: "42px",
      justifyContent: "flex-start",
    },
  });
  export const toolNameButton = style({
    transition:
      "background var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1)),color var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1)),border-color var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1)),box-shadow var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1))",
    fontFamily: "inherit",
    selectors: {
      "& span": {
        minWidth: "0",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      },
      "& svg": {
        flex: "0 0 auto",
      },
      "&:hover": {
        backgroundColor: "rgb(255 255 255 / 0.18)",
        color: theme.textPrimary,
      },
    },
    minWidth: "0",
    height: "29px",
    display: "inline-flex",
    flex: "1 1 0%",
    cursor: "pointer",
    WebkitAppearance: "none",
    appearance: "none",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: "7px",
    borderWidth: "0px",
    borderRadius: "9px",
    backgroundColor: "transparent",
    paddingLeft: "8px",
    paddingRight: "8px",
    paddingTop: "0",
    paddingBottom: "0",
    color: "inherit",
    "@media (max-width: 680px)": {
      height: "100%",
      justifyContent: "flex-start",
      gap: "8px",
      paddingLeft: "9px",
      paddingRight: "9px",
    },
  });
  export const toolMenuButton = style({
    transition:
      "background var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1)),color var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1)),border-color var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1)),box-shadow var(--rieul-duration-fast,100ms) var(--rieul-ease-out,cubic-bezier(0.16,1,0.3,1))",
    fontFamily: "inherit",
    height: "29px",
    minWidth: "28px",
    width: "28px",
    display: "inline-flex",
    cursor: "pointer",
    WebkitAppearance: "none",
    appearance: "none",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: "0px",
    borderRadius: "9px",
    backgroundColor: "transparent",
    selectors: {
      "&:hover": {
        backgroundColor: "rgb(255 255 255 / 0.18)",
        color: theme.textPrimary,
        opacity: 1,
      },
      "&:focus-visible": {
        backgroundColor: "rgb(255 255 255 / 0.18)",
        color: theme.textPrimary,
        opacity: 1,
        outlineWidth: "0px",
      },
    },
    padding: "0",
    color: "inherit",
    "@media (max-width: 680px)": {
      height: "100%",
    },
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
