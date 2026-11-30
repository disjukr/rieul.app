import { useBunja } from "bunja/solid";
import { ProcId } from "../../../../protocol/generated/rpc.ts";
import { Activity, AppWindow, ChevronRight } from "../../../../solid/icons.tsx";
import { rpcSessionBunja } from "../../../../state/rpc-session.ts";
import { workbenchTabBunja } from "../../../../state/workbench.ts";
import { style, theme } from "../../../../zyzz.config.ts";
import { Button } from "../../../ui/button.tsx";
import { daemonOverviewHeading } from "./overview-layout.tsx";

export function DaemonManagementLinks() {
  const session = useBunja(rpcSessionBunja);
  const tab = useBunja(workbenchTabBunja);
  const supports = (proc: ProcId) => {
    const info = session().daemonInfo();
    return (
      info.phase === "ready" && info.daemonInfo.supportedProcIds.includes(proc)
    );
  };
  return (
    <>
      {(() => {
        if (
          !supports(ProcId.SubscribeWindows) &&
          !supports(ProcId.SubscribeProcesses)
        )
          return null;
        return (
          <section {...styles.section()} aria-label="Windows and processes">
            <h2 {...daemonOverviewHeading()}>Windows &amp; processes</h2>
            <nav aria-label="Daemon management" {...styles.links()}>
              {supports(ProcId.SubscribeWindows) ? (
                <Button
                  className={styles.link().class}
                  onClick={() => tab().setDaemonManagementPage("windows")}
                  variant="outline"
                >
                  <AppWindow size={16} />
                  Windows
                  <ChevronRight size={14} />
                </Button>
              ) : null}
              {supports(ProcId.SubscribeProcesses) ? (
                <Button
                  className={styles.link().class}
                  onClick={() => tab().setDaemonManagementPage("processes")}
                  variant="outline"
                >
                  <Activity size={16} />
                  Processes
                  <ChevronRight size={14} />
                </Button>
              ) : null}
            </nav>
          </section>
        );
      })()}
    </>
  );
}

namespace styles {
  export const section = style({ display: "grid", gap: "8px", minWidth: 0 });
  export const links = style({
    display: "flex",
    flexWrap: "wrap",
    gap: "8px",
  });
  export const link = style({
    color: theme.textControl,
    selectors: {
      "& svg:last-child": { color: theme.textTertiary },
    },
  });
}
