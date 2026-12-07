import { ExecuteDesktop, type ExecuteFileSystem } from "@disjukr/execute";
import "@disjukr/execute/style.css";
import { useBunja } from "bunja/solid";
import { createEffect, createSignal } from "solid-js";
import { style, theme } from "../../../../../../../../zyzz.config.ts";
import { fileViewerBunja } from "../../state.tsx";
import { daemonFileSystem, guestAppDirectory } from "./daemon-file-system.ts";
import { readExecutable } from "./read-executable.ts";

type ExecutableState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | {
      phase: "ready";
      fileSystem: ExecuteFileSystem;
      shortcuts: { path: string; label: string }[];
    };

export default function ExecuteFileViewer() {
  const viewer = useBunja(fileViewerBunja);
  const [state, setState] = createSignal<ExecutableState>({ phase: "loading" });
  const [launchError, setLaunchError] = createSignal("");
  const [output, setOutput] = createSignal("");
  const decoder = new TextDecoder();

  createEffect(viewer, ({ fsEntry, webTransport }) => {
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
      const file = await readExecutable(
        await webTransport(),
        fsEntry.path,
        fsEntry.size,
        signal,
      );
      signal.throwIfAborted();
      const name = fsEntry.name || "app.exe";
      // Use a private guest path, not the daemon's absolute path.
      const guestName = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
      const path = `${guestAppDirectory}${guestName}`;
      setState({
        phase: "ready",
        fileSystem: daemonFileSystem({
          daemonPath: fsEntry.path,
          guestPath: path,
          file,
          webTransport,
          signal,
        }),
        shortcuts: [{ path, label: name }],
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
  });

  const ready = () => {
    const current = state();
    return current.phase === "ready" ? current : undefined;
  };
  const message = () => {
    const current = state();
    return current.phase === "error" ? current.message : launchError();
  };

  return (
    <section aria-label="Execute viewer" {...styles.viewer()}>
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
          <p {...styles.notice()}>
            Double-click the shortcut or press Enter to run in this browser. The
            executable’s folder is available to read. In-app file changes stay
            in this tab and are not written to the daemon.
          </p>
          <div {...styles.desktop()}>
            <ExecuteDesktop
              assetsURL={`${import.meta.env.BASE_URL}execute-runtime/`}
              fileSystem={ready()!.fileSystem}
              shortcuts={ready()!.shortcuts}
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
      ) : null}
    </section>
  );
}

namespace styles {
  export const viewer = style({
    display: "flex",
    flexDirection: "column",
    minWidth: "0",
    minHeight: "0",
    overflow: "hidden",
    backgroundColor: theme.bgPrimary,
    color: theme.textPrimary,
  });
  export const notice = style({
    padding: "8px 12px",
    margin: "0",
    fontSize: "13px",
  });
  export const desktop = style({
    flexGrow: 1,
    minHeight: "0",
    backgroundColor: "rgb(29 49 74)",
  });
  export const output = style({
    margin: "0",
    padding: "8px 12px",
    maxHeight: "25%",
    overflow: "auto",
  });
}
