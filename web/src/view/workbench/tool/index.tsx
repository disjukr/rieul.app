import { style, theme } from "../../../zyzz.config.ts";
import { createEffect, createMemo, lazy, Loading } from "solid-js";

import { useBunja } from "bunja/solid";
import { machineBunja } from "../../../state/machine-store.ts";
import { terminalShellsBunja } from "../../../state/terminal-shells.ts";
import { workbenchBunja, workbenchTabBunja } from "../../../state/workbench.ts";
import { AppsTool } from "./apps/index.tsx";
import { DesktopTool } from "./desktop/index.tsx";
import { DaemonTool } from "./daemon/index.tsx";
import { DaemonManagementLinks } from "./daemon/management-links.tsx";
import { FilesTool } from "./files/index.tsx";
import { ProcessesTool } from "./processes/index.tsx";
import { TerminalTool } from "./terminal/index.tsx";
import { WindowsTool } from "./windows/index.tsx";
const ExecuteTool = lazy(() => import("./execute.tsx"));

function sameStrings(left?: string[], right?: string[]) {
  return (
    left === right ||
    (!!left &&
      !!right &&
      left.length === right.length &&
      left.every((value, index) => value === right[index]))
  );
}

export function WorkbenchToolContent() {
  const tabState = useBunja(workbenchTabBunja);
  const tab = () => tabState().tab();
  const tool = createMemo(() => tab()?.tool);
  const needsShell = createMemo(() => {
    const current = tab();
    return (
      current?.tool === "terminal" &&
      !current.terminalSessionId &&
      !current.terminalLaunch
    );
  });
  // Keep the daemon mounted when navigating between its own pages.
  const managementPage = createMemo(() => {
    const page = tab()?.daemonManagementPage;
    return page === "processes" || page === "windows" ? page : undefined;
  });
  // A tab selection or a storage update can replace the entire tab object.
  // Only a change to the launch request should replace a running desktop.
  const launch = createMemo(
    () => {
      const current = tab();
      if (current?.tool !== "execute" || !current.executePath) return;
      return {
        path: current.executePath,
        args: current.executeArgs,
        cwd: current.executeCwd,
        packageFullName: current.executePackageFullName,
        packageSearchPaths: current.executePackageSearchPaths,
      };
    },
    {
      equals: (a, b) =>
        a?.path === b?.path &&
        a?.cwd === b?.cwd &&
        a?.packageFullName === b?.packageFullName &&
        sameStrings(a?.args, b?.args) &&
        sameStrings(a?.packageSearchPaths, b?.packageSearchPaths),
    },
  );
  const openDaemon = () => tabState().setDaemonManagementPage(undefined);
  return (
    <>
      {(() => {
        if (!tool()) return null;
        if (tool() === "apps") return <AppsTool />;
        if (tool() === "agent") {
          return (
            <div {...styles.div()} role="status">
              This saved tab is no longer available. Close it or open another
              tool.
            </div>
          );
        }
        if (tool() === "desktop")
          return (
            <DesktopTool
              active={tabState().active()}
              displayId={tab()?.desktopDisplayId}
              onSelectDisplay={(id) => tabState().setDesktopDisplayId(id)}
            />
          );
        if (tool() === "daemon") {
          if (managementPage() === "processes") {
            return <ProcessesTool onOpenDaemon={openDaemon} />;
          }
          if (managementPage() === "windows") {
            return <WindowsTool onOpenDaemon={openDaemon} />;
          }
          return <DaemonTool managementLinks={<DaemonManagementLinks />} />;
        }
        if (tool() === "execute") {
          const request = launch();
          return request ? (
            <Loading
              fallback={
                <div {...styles.div()} role="status">
                  Loading Execute…
                </div>
              }
            >
              <ExecuteTool {...request} />
            </Loading>
          ) : null;
        }
        if (tool() === "files") {
          return <FilesTool />;
        }
        if (tool() === "processes") {
          return <ProcessesTool />;
        }
        if (tool() === "terminal") {
          return needsShell() ? <DefaultTerminal /> : <TerminalTool />;
        }
        if (tool() === "windows") {
          return <WindowsTool />;
        }
        return null;
      })()}
    </>
  );
}

// The compact rail and the + menu can disappear before the first shell
// snapshot arrives. Let the new tab wait on its own machine's subscription.
function DefaultTerminal() {
  const machine = useBunja(machineBunja);
  const shells = useBunja(terminalShellsBunja);
  const workbench = useBunja(workbenchBunja);
  const tab = useBunja(workbenchTabBunja);
  createEffect(
    () => ({
      shell: machine().isPaired() ? shells().defaultShell() : undefined,
      owner: workbench(),
      id: tab().tabId,
    }),
    ({ shell, owner, id }) => {
      if (!shell) return;
      owner.updateTab(id, (current) =>
        current.tool === "terminal" &&
        !current.terminalSessionId &&
        !current.terminalLaunch
          ? {
              ...current,
              title: shell.name,
              terminalLaunch: { command: shell.command, args: shell.args },
            }
          : current,
      );
    },
  );
  return (
    <>
      {machine().isPaired() ? (
        <div {...styles.div()} role="status">
          Waiting for a shell on {machine().machine()?.name}…
        </div>
      ) : (
        <TerminalTool />
      )}
    </>
  );
}

namespace styles {
  export const div = style({
    padding: "1rem",
    color: theme.textSecondary,
  });
}
