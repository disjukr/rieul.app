import { style, theme } from "../../../zyzz.config.ts";
import { createMemo, lazy, Loading } from "solid-js";

import { useBunja } from "bunja/solid";
import { workbenchTabBunja } from "../../../state/workbench.ts";
import { AppsTool } from "./apps/index.tsx";
import { DesktopTool } from "./desktop/index.tsx";
import { DaemonTool } from "./daemon/index.tsx";
import { DaemonManagementLinks } from "./daemon/management-links.tsx";
import { FilesTool } from "./files/index.tsx";
import { ProcessesTool } from "./processes/index.tsx";
import { TerminalTool } from "./terminal/index.tsx";
import { WindowsTool } from "./windows/index.tsx";
const ExecuteTool = lazy(() => import("./execute.tsx"));

export function WorkbenchToolContent() {
  const tabState = useBunja(workbenchTabBunja);
  const tab = () => tabState().tab();
  const tool = createMemo(() => tab()?.tool);
  const managementPage = createMemo(() => tab()?.daemonManagementPage);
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
          const path = tab()?.executePath;
          return path ? (
            <Loading
              fallback={
                <div {...styles.div()} role="status">
                  Loading Execute…
                </div>
              }
            >
              <ExecuteTool
                path={path}
                args={tab()?.executeArgs}
                cwd={tab()?.executeCwd}
                packageFullName={tab()?.executePackageFullName}
                packageSearchPaths={tab()?.executePackageSearchPaths}
              />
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
          return <TerminalTool />;
        }
        if (tool() === "windows") {
          return <WindowsTool />;
        }
        return null;
      })()}
    </>
  );
}

namespace styles {
  export const div = style({
    padding: "1rem",
    color: theme.textSecondary,
  });
}
