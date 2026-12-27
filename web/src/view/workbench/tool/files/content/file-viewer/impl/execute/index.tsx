import {
  ExecuteDesktop,
  readRegisteredPackage,
  type DesktopShortcut,
  type ExecuteFileSystem,
  type ExecuteRegistry,
} from "@disjukr/execute";
import "@disjukr/execute/style.css";
import { useBunja } from "bunja/solid";
import { createEffect, createMemo, createSignal, Show } from "solid-js";
import {
  getDaemonInfo,
  getDaemonEnvironment,
} from "../../../../../../../../protocol/generated/client.ts";
import { ProcId } from "../../../../../../../../protocol/generated/rpc.ts";
import { workbenchTabBunja } from "../../../../../../../../state/workbench.ts";
import { style } from "../../../../../../../../zyzz.config.ts";
import { fileViewerBunja } from "../../state.tsx";
import {
  registeredPackageGraph,
  daemonFileSystem,
  executeGuestPath,
  localWindowsPath,
  mapWorkingDirectory,
  packageDllSearch,
} from "./daemon-file-system.ts";
import { daemonApiSetSchema } from "./daemon-api-set.ts";
import { daemonNetwork } from "./network-access.ts";
import { hostRegistry } from "./registry-access.ts";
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
      options: {
        network?: ReturnType<typeof daemonNetwork>;
        dllSearch?: ReturnType<typeof packageDllSearch>;
        apiSetSchema?: Uint8Array;
      };
    };

export default function ExecuteFileViewer() {
  const viewer = useBunja(fileViewerBunja);
  const tab = useBunja(workbenchTabBunja);
  // File metadata belongs to the image opened at launch. A directory
  // refresh can change the on-disk file while that image is running.
  const transport = createMemo(() => viewer().webTransport);
  const image = createMemo(() => viewer().fsEntry, {
    equals: (previous, next) => previous.path === next.path,
  });
  return (
    <ExecuteViewer
      focused={tab().focused()}
      path={image().path}
      name={image().name}
      transport={transport()}
    />
  );
}

export function ExecuteViewer(props: {
  focused: boolean;
  path: string;
  name: string;
  args?: readonly string[];
  cwd?: string;
  packageFullName?: string;
  packageSearchPaths?: readonly string[];
  transport: () => Promise<WebTransport>;
}) {
  const [state, setState] = createSignal<ExecutableState>({ phase: "loading" });
  const [launchError, setLaunchError] = createSignal("");
  const [output, setOutput] = createSignal("");
  const decoder = new TextDecoder();

  // Switching tabs hides the desktop without closing the guest. The browser
  // can leave focus on the clicked tab. Preserve keyboard and toolbar focus.
  let lastSurface: WeakRef<HTMLCanvasElement> | undefined;
  createEffect(
    () => props.focused,
    (focused) => {
      if (!focused || !lastSurface) return;
      const frame = requestAnimationFrame(() => {
        const canvas = lastSurface?.deref();
        const active = document.activeElement;
        const panel = canvas?.closest('[role="tabpanel"]');
        const clickedTab =
          panel?.id &&
          active?.matches(
            '[role="tab"][aria-selected="true"]:not(:focus-visible)',
          ) &&
          active.getAttribute("aria-controls") === panel.id;
        if (
          canvas?.isConnected &&
          document.hasFocus() &&
          (active === document.body || clickedTab)
        )
          canvas.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    },
  );

  createEffect(
    () => ({
      webTransport: props.transport,
      path: props.path,
      name: props.name,
      args: props.args,
      cwd: props.cwd,
      packageFullName: props.packageFullName,
      packageSearchPaths: props.packageSearchPaths,
    }),
    ({
      webTransport,
      path: daemonPath,
      name: fileName,
      args,
      cwd,
      packageFullName,
      packageSearchPaths,
    }) => {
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
        const transport = await webTransport();
        signal.throwIfAborted();
        // Probe the same authenticated connection serving the PE, without
        // delaying the file download or requiring a registry RPC on older daemons.
        const [{ file, machine }, info] = await Promise.all([
          readExecutable(transport, daemonPath, signal),
          getDaemonInfo(transport).catch(() => undefined),
        ]);
        signal.throwIfAborted();
        const apiSetSchema = await daemonApiSetSchema(transport, info, machine);
        signal.throwIfAborted();
        const name = fileName || "app.exe";
        const path = executeGuestPath(daemonPath, name);
        const workingDirectory = mapWorkingDirectory(daemonPath, cwd);
        const dllSearch = packageDllSearch(packageSearchPaths);
        const canRead =
          info?.supportedProcIds.includes(ProcId.ReadWindowsRegistryValue) ??
          false;
        const homeDirectory =
          localWindowsPath(daemonPath) &&
          info?.supportedProcIds.includes(ProcId.GetDaemonEnvironment)
            ? async () => (await getDaemonEnvironment(transport)).homeDirectory
            : undefined;
        const fileSystem = daemonFileSystem({
          daemonPath,
          guestPath: path,
          workingDirectory: cwd,
          file,
          canRename: info?.supportedProcIds.includes(ProcId.RenamePaths),
          canMutateFile: info?.supportedProcIds.includes(
            ProcId.MutateWindowsFile,
          ),
          canReadFileRanges: info?.supportedProcIds.includes(
            ProcId.ReadFileRanges,
          ),
          canQueryFileInfo: info?.supportedProcIds.includes(
            ProcId.QueryWindowsFileInfo,
          ),
          canCreateDirectory: info?.supportedProcIds.includes(
            ProcId.CreateWindowsDirectory,
          ),
          webTransport,
          signal,
        });
        const registry =
          localWindowsPath(daemonPath) &&
          canRead &&
          info?.supportedProcIds.includes(ProcId.QueryWindowsRegistryKey)
            ? hostRegistry(transport, signal, {
                write: info.supportedProcIds.includes(
                  ProcId.WriteWindowsRegistryValue,
                ),
                mutate: info.supportedProcIds.includes(
                  ProcId.MutateWindowsRegistryKey,
                ),
              })
            : canRead || homeDirectory
              ? daemonRegistry(transport, signal, homeDirectory, canRead)
              : undefined;
        const graph = registeredPackageGraph(
          path,
          packageFullName,
          packageSearchPaths,
        );
        const packageData = graph
          ? await readRegisteredPackage(
              fileSystem,
              path,
              graph.fullName,
              graph.searchPaths,
              registry ? { registry, signal } : undefined,
            )
          : undefined;
        signal.throwIfAborted();
        setState({
          phase: "ready",
          fileSystem,
          shortcut: {
            path,
            label: name,
            args,
            cwd: workingDirectory,
            packageData,
          },
          options: {
            dllSearch,
            apiSetSchema,
            network: daemonNetwork(transport, signal, info?.supportedProcIds),
          },
          registry,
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
      <Show when={ready()} keyed>
        {(current) => (
          <>
            <div
              {...styles.desktop()}
              onFocusIn={({ target }) => {
                lastSurface =
                  target instanceof HTMLCanvasElement
                    ? new WeakRef(target)
                    : undefined;
              }}
            >
              <ExecuteDesktop
                {...current.options}
                assetsURL={`${import.meta.env.BASE_URL}execute-runtime/`}
                fileSystem={current.fileSystem}
                registry={current.registry}
                shortcuts={[current.shortcut]}
                autoRun={current.shortcut}
                onExit={(code) => {
                  if (code !== 0)
                    setLaunchError(
                      "Guest exited with code 0x" +
                        (code >>> 0).toString(16).padStart(8, "0"),
                    );
                }}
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
          </>
        )}
      </Show>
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
  export const output = style({
    margin: "0",
    padding: "8px 12px",
    maxHeight: "25%",
    overflow: "auto",
  });
}
