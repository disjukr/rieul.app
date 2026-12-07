import {
  ExecuteDesktop,
  type DesktopShortcut,
  type ExecuteFileSystem,
  type ExecuteRegistry,
} from "@disjukr/execute";
import "@disjukr/execute/style.css";
import { useBunja } from "bunja/solid";
import { createEffect, createSignal } from "solid-js";
import { getDaemonInfo } from "../../../../../../../../protocol/generated/client.ts";
import { ProcId } from "../../../../../../../../protocol/generated/rpc.ts";
import { rpcSessionBunja } from "../../../../../../../../state/rpc-session.ts";
import { style } from "../../../../../../../../zyzz.config.ts";
import { fileViewerBunja } from "../../state.tsx";
import {
  daemonFileSystem,
  guestAppDirectory,
  guestWorkingDirectory,
  mapWorkingDirectory,
} from "./daemon-file-system.ts";
import { daemonRegistry } from "./daemon-registry.ts";
import { readExecutable } from "./read-executable.ts";

type ExecutableState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | {
      phase: "ready";
      fileSystem: ExecuteFileSystem;
      shortcut: DesktopShortcut;
      registry?: ExecuteRegistry;
    };

export default function ExecuteFileViewer() {
  const viewer = useBunja(fileViewerBunja);
  return (
    <ExecuteViewer
      path={viewer().fsEntry.path}
      name={viewer().fsEntry.name}
      size={viewer().fsEntry.size}
      transport={() => viewer().webTransport()}
    />
  );
}

export function ExecuteViewer(props: {
  path: string;
  name: string;
  size?: number;
  args?: readonly string[];
  cwd?: string;
  transport: () => Promise<WebTransport>;
}) {
  const [state, setState] = createSignal<ExecutableState>({ phase: "loading" });
  const [launchError, setLaunchError] = createSignal("");
  const [output, setOutput] = createSignal("");
  const session = useBunja(rpcSessionBunja);
  const [registryRequest, setRegistryRequest] = createSignal<{
    path: string;
  }>();
  const supportsRegistry = () => {
    const info = session().daemonInfo();
    return (
      info.phase === "ready" &&
      info.daemonInfo.supportedProcIds.includes(ProcId.ReadWindowsRegistryValue)
    );
  };
  const decoder = new TextDecoder();

  createEffect(
    () => ({
      path: props.path,
      name: props.name,
      size: props.size,
      args: props.args,
      cwd: props.cwd,
      withRegistry: registryRequest()?.path === props.path,
    }),
    ({ path: daemonPath, name: fileName, size, args, cwd, withRegistry }) => {
      setState({ phase: "loading" });
      setLaunchError("");
      setOutput("");
      if (!globalThis.crossOriginIsolated) {
        setState({
          phase: "error",
          message:
            "Execute requires an isolated browser page. Open Rieul directly in a supported browser.",
        });
        return;
      }

      const controller = new AbortController();
      const { signal } = controller;
      void (async () => {
        const transport = await props.transport();
        const file = await readExecutable(transport, daemonPath, size, signal);
        // Recheck the opt-in against the exact connection serving this executable.
        // Failure to discover the optional capability still allows normal launch.
        const info = withRegistry
          ? await getDaemonInfo(transport).catch(() => undefined)
          : undefined;
        signal.throwIfAborted();
        const name = fileName || "app.exe";
        // Use a private guest path, not the daemon's absolute path.
        const guestName = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
        const path = `${guestAppDirectory}${guestName}`;
        const workingDirectory = mapWorkingDirectory(daemonPath, cwd);
        setState({
          phase: "ready",
          fileSystem: daemonFileSystem({
            daemonPath,
            guestPath: path,
            workingDirectory:
              workingDirectory === guestWorkingDirectory ? cwd : undefined,
            file,
            webTransport: props.transport,
            signal,
          }),
          shortcut: { path, label: name, args, cwd: workingDirectory },
          registry: info?.supportedProcIds.includes(
            ProcId.ReadWindowsRegistryValue,
          )
            ? daemonRegistry(transport, signal)
            : undefined,
        });
      })().catch((error: unknown) => {
        if (!signal.aborted) {
          setState({
            phase: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      });
      return () => controller.abort();
    },
  );

  const ready = () => {
    const current = state();
    return current.phase === "ready" ? current : undefined;
  };
  const message = () => {
    const current = state();
    return current.phase === "error" ? current.message : launchError();
  };

  return (
    <section
      aria-label="Execute viewer"
      data-workbench-clear-scene=""
      {...styles.viewer()}
    >
      {message() ? (
        <p role="alert" {...styles.notice()}>
          {message()}
        </p>
      ) : null}
      {state().phase === "loading" ? (
        <p role="status" {...styles.notice()}>
          Loading executable…
        </p>
      ) : null}
      {ready() ? (
        <>
          <div {...styles.desktop()}>
            <ExecuteDesktop
              assetsURL={`${import.meta.env.BASE_URL}execute-runtime/`}
              fileSystem={ready()!.fileSystem}
              registry={ready()!.registry}
              shortcuts={[ready()!.shortcut]}
              autoRun={ready()!.shortcut}
              onError={(error) => setLaunchError(error.message)}
              onOutput={(chunk) => {
                const text = decoder.decode(chunk, { stream: true });
                setOutput((previous) => (previous + text).slice(-16_384));
              }}
            />
          </div>
          {output() ? (
            <pre aria-label="Program output" {...styles.output()}>
              {output()}
            </pre>
          ) : null}
          {supportsRegistry() ? (
            <div {...styles.controls()}>
              <button
                type="button"
                title="Only Windows Runtime class mappings are shared, read-only"
                onClick={() =>
                  setRegistryRequest(
                    ready()?.registry ? undefined : { path: props.path },
                  )
                }
                {...styles.registryButton()}
              >
                {ready()!.registry
                  ? "Restart without registry access"
                  : "Restart with read-only registry access"}
              </button>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

namespace styles {
  export const viewer = style({
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minWidth: "0",
    minHeight: "0",
    overflow: "hidden",
    backgroundColor: "var(--workspace-dark, #0b0f16)",
    color: "rgb(216 222 233 / 1)",
  });
  export const notice = style({
    padding: "8px 12px",
    margin: "0",
    fontSize: "13px",
  });
  export const desktop = style({
    flexGrow: 1,
    minHeight: "0",
  });
  export const controls = style({
    display: "flex",
    justifyContent: "end",
    padding: "4px 8px",
  });
  export const registryButton = style({
    font: "inherit",
    fontSize: "12px",
    color: "inherit",
    background: "transparent",
    border: "1px solid rgb(216 222 233 / 0.35)",
    borderRadius: "4px",
    padding: "4px 8px",
    cursor: "pointer",
  });
  export const output = style({
    margin: "0",
    padding: "8px 12px",
    maxHeight: "25%",
    overflow: "auto",
  });
}
