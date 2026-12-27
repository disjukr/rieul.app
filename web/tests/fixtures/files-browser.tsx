import { root } from "iu";
import { readFileBytes } from "../../src/view/workbench/tool/files/content/file-viewer/read-file-bytes.ts";
import "../../src/theme.css";
import "../../src/view/workbench/backdrop.css";
import { WorkbenchGlass } from "../../src/view/workbench/glass.tsx";
import { WorkbenchWallpaper } from "../../src/view/workbench/wallpaper.tsx";
import "../../src/solid/scopes.ts";
import { WorkbenchPaneLayout } from "../../src/view/workbench/pane-layout/index.tsx";
import { terminalShellsBunja } from "../../src/state/terminal-shells.ts";
import {
  fileViewerBunja,
  FsEntryPathScope,
} from "../../src/view/workbench/tool/files/content/file-viewer/state.tsx";
import type { FileViewerImplId } from "../../src/view/workbench/tool/files/content/file-viewer/impl/index.ts";
import { WorkbenchTabIdScope } from "../../src/state/workbench-scopes.ts";
import { FsEntryKind } from "../../src/protocol/generated/rpc.ts";
import { executable } from "./execute-program.ts";
import { registryProgram } from "./execute-registry-program.ts";
import { sidecarProgram, sidecarLibrary } from "./execute-sidecar.ts";
import { watchProgram } from "./execute-watch-program.ts";
const query = new URLSearchParams(location.search);
const withExecute = query.has("execute");
const withGlass = query.has("glass");
const withWatch = query.has("watch");
const windowsPaths = withWatch || query.has("windows");
const withRegistry = query.has("registry");
const supportsRegistry = withRegistry && !query.has("without-registry-support");
const infoUnavailable = query.has("without-daemon-info");
const withApiSet = query.has("api-set");
const supportsApiSet =
  windowsPaths && withApiSet && !query.has("without-api-set-support");
const apiSetBehavior = query.get("api-set");
// Synthetic v6 table for api-ms-win-test-rieul-fixture-l1-1-0 → kernel32.dll.
const apiSetSchema = Uint8Array.from(
  atob(
    "BgAAALAAAAAAAAAAAQAAABwAAACoAAAAHwAAAAEAAABIAAAASAAAAEQAAAA0AAAAAQAAAAAAAAAAAAAAAAAAAJAAAAAYAAAAYQBwAGkALQBtAHMALQB3AGkAbgAtAHQAZQBzAHQALQByAGkAZQB1AGwALQBmAGkAeAB0AHUAcgBlAC0AbAAxAC0AMQAtADAAawBlAHIAbgBlAGwAMwAyAC4AZABsAGwAK6TlUwAAAAA=",
  ),
  (char) => char.charCodeAt(0),
);

const home = withWatch
  ? "C:\\Watch"
  : windowsPaths
    ? "C:\\Users\\fixture\\another-long-directory"
    : "/Users/fixture/deeply-nested-project-directory/another-long-directory";
const daemonPath = (relative: string) =>
  [home, ...relative.split("/")].join(windowsPaths ? "\\" : "/");
const text = new TextEncoder().encode("Synthetic file contents\n");
const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);
const entries: FsEntry[] = [
  {
    name: "nested-folder-with-a-long-name",
    path: daemonPath("nested-folder-with-a-long-name"),
    kind: FsEntryKind.Directory,
    readonly: false,
  },
  ...[
    "a-very-long-synthetic-filename-for-mobile-layout.txt",
    "fixture.png",
    "binary.bin",
    ...(withExecute
      ? [
          "HELLO.EXE",
          "sidecar.exe",
          "invalid.exe",
          "resized.exe",
          ...(withWatch ? ["watch.exe"] : []),
          ...(withRegistry ? ["registry.exe"] : []),
        ]
      : []),
  ].map((name) => ({
    name,
    path: daemonPath(name),
    kind: FsEntryKind.File,
    readonly: false,
    size:
      name === "HELLO.EXE"
        ? executable.length
        : name === "watch.exe"
          ? watchProgram.length
          : name === "sidecar.exe"
            ? sidecarProgram.length
            : name === "registry.exe"
              ? registryProgram.length
              : name === "resized.exe"
                ? 2 ** 32 + 1 // Stale listing before the image was replaced.
                : name.endsWith(".png")
                  ? png.length
                  : text.length,
    modifiedAtMs: 1_700_000_000_000,
  })),
];
if (!localStorage.getItem("rieul.workbench.v2"))
  localStorage.setItem(
    "rieul.workbench.v2",
    JSON.stringify({
      activePaneId: "pane",
      panes: [
        {
          id: "pane",
          activeTabId: "tab",
          tabs: [
            {
              id: "tab",
              machineId: "fixture",
              tool: "files",
              title: "Home",
              filesView: "home",
            },
          ],
        },
      ],
      layout: {
        rootId: "root",
        nodes: { root: { id: "root", type: "leaf", paneId: "pane" } },
      },
    }),
  );

import { render } from "@solidjs/web";
import { createMemo, createSignal } from "solid-js";
import type {
  AvailableShellInfo,
  FsEntry,
} from "../../src/protocol/generated/rpc.ts";
import { bunja, override } from "bunja";
import { TestBunjaStoreProvider } from "./bunja-store.tsx";
import { filesToolBunja } from "../../src/view/workbench/tool/files/state.ts";
import {
  explorerBunja,
  explorerNavigationBunja,
} from "../../src/state/explorer.ts";
import { rpcSessionBunja } from "../../src/state/rpc-session.ts";
import { rpcSessionStub } from "../helpers/rpc-session.ts";
import { machineStoreBunja } from "../../src/state/machine-store.ts";
import { machineModalBunja } from "../../src/state/machine-modal.ts";
import { MachineIdContext } from "../../src/state/machine.tsx";
import { decodeCbor, encodeCbor } from "../../src/protocol/cbor.ts";
import {
  ProcId,
  decodeReadFileReqValue,
  decodeWindowsRegistryValueRefValue,
  encodeWindowsRegistryErrorValue,
  encodeWindowsRegistryValueValue,
  encodeDaemonInfoValue,
  encodeGetWindowsApiSetSchemaResValue,
  encodeWindowsApiSetSchemaErrorValue,
  decodeSubscribeDirectoryReqValue,
  encodeDirectoryTableEventValue,
  encodeDaemonEnvironmentValue,
  encodeReadFileChunkValue,
  encodeReadFileErrorValue,
  decodeWriteFileReqValue,
  encodeWriteFileResultValue,
} from "../../src/protocol/generated/rpc.ts";
import {
  decodeReqResMessageSequencePrefix,
  encodeReqResMessageSequence,
  ReqResMessageKind,
} from "../../src/protocol/wire.ts";
import { RpcErrorKind } from "../../src/protocol/generated/wire.ts";
const sidecarData = Uint8Array.of(90);
const sidecarFiles = new Map([
  [daemonPath("sidecar.exe"), sidecarProgram],
  ...(withWatch ? [[daemonPath("watch.exe"), watchProgram] as const] : []),
  [daemonPath("registry.exe"), registryProgram],
  [daemonPath("Fixture-Helper.DLL"), sidecarLibrary],
  [daemonPath("Data/Config.INI"), sidecarData],
]);
const sidecarRows = [
  {
    name: "Fixture-Helper.DLL",
    path: daemonPath("Fixture-Helper.DLL"),
    kind: FsEntryKind.File,
    size: sidecarLibrary.length,
    readonly: false,
  },
  {
    name: "Data",
    path: daemonPath("Data"),
    kind: FsEntryKind.Directory,
    readonly: false,
  },
  {
    name: "alias.ini",
    path: daemonPath("alias.ini"),
    kind: FsEntryKind.Symlink,
    readonly: false,
  },
];
const readPaths: string[] = [];
const writePaths: string[] = [];
if (withExecute)
  Object.assign(window, {
    executeFixtureReads: readPaths,
    executeFixtureWrites: writePaths,
    executeFixtureEntries: sidecarRows,
  });
const lookupPath = (path: string) =>
  windowsPaths
    ? ([...sidecarFiles.keys()].find(
        (key) => key.toLowerCase() === path.toLowerCase(),
      ) ?? path)
    : path;
const daemonInfo = {
  instanceId: "fixture",
  version: "fixture",
  os: windowsPaths ? "Windows 11 Pro 64bit 25H2 build 26200.9974" : "macOS",
  supportedProcIds: [
    ...(supportsRegistry ? [ProcId.ReadWindowsRegistryValue] : []),
    ...(supportsApiSet ? [ProcId.GetWindowsApiSetSchema] : []),
  ],
  startedAtMs: 0,
  serverTimeMs: 0,
};
const registryReads: unknown[] = [];
const daemonInfoQueries: number[] = [];
const apiSetQueries: number[] = [];
if (withApiSet) Object.assign(window, { executeApiSetQueries: apiSetQueries });
if (withRegistry) {
  Object.assign(window, {
    executeRegistryReads: registryReads,
    executeDaemonInfoQueries: daemonInfoQueries,
  });
}
let writeGate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
const watchFixture = {
  opened: 0,
  canceled: 0,
  offline: false,
  refreshFile(_size?: number) {},
  holdWrite() {
    writeGate = Promise.withResolvers<void>();
  },
  releaseWrite() {
    writeGate?.resolve();
    writeGate = undefined;
  },
  emitSnapshot(_resync?: boolean) {},
  emitPatch() {},
};
declare global {
  interface Window {
    executeWatchFixture: typeof watchFixture;
  }
}
if (withWatch) window.executeWatchFixture = watchFixture;
const transport = {
  async createBidirectionalStream() {
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let writePath: string | undefined;
    const writeChunks: Uint8Array[] = [];
    let liveWatch = false;
    const readable = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      cancel() {
        if (liveWatch) ++watchFixture.canceled;
      },
    });
    return {
      readable,
      writable: new WritableStream<Uint8Array>({
        write(bytes) {
          const message = decodeReqResMessageSequencePrefix(bytes).messages[0];
          if (
            ("procId" in message && message.procId === ProcId.WriteFile) ||
            message.kind === ReqResMessageKind.RequestStreamChunk
          ) {
            const frame = decodeWriteFileReqValue(decodeCbor(message.payload!));
            if (frame.type === "writeFileStart")
              writePath = lookupPath(frame.path);
            else writeChunks.push(frame.bytes);
            return;
          }
          if (!("procId" in message)) throw new Error("Missing procedure");
          let payload: Uint8Array;
          let kind = ReqResMessageKind.ResponseUnaryOk;
          if (message.procId === ProcId.GetDaemonEnvironment) {
            payload = encodeCbor(
              encodeDaemonEnvironmentValue({ homeDirectory: home }),
            );
          } else if (message.procId === ProcId.GetDaemonInfo) {
            daemonInfoQueries.push(message.procId);
            if (infoUnavailable) throw new Error("Daemon info unavailable");
            payload = encodeCbor(encodeDaemonInfoValue(daemonInfo));
          } else if (message.procId === ProcId.GetWindowsApiSetSchema) {
            apiSetQueries.push(message.procId);
            if (apiSetBehavior === "slow") return;
            if (apiSetBehavior === "unavailable") {
              controller.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseUnaryError,
                    errorKind: RpcErrorKind.Method,
                    error: encodeCbor(
                      encodeWindowsApiSetSchemaErrorValue({
                        type: "unavailable",
                        message: "Fixture Windows API Set schema unavailable",
                      }),
                    ),
                  },
                ]),
              );
              controller.close();
              return;
            }
            payload = encodeCbor(
              encodeGetWindowsApiSetSchemaResValue({
                schema:
                  apiSetBehavior === "malformed"
                    ? Uint8Array.of(6)
                    : apiSetSchema,
              }),
            );
          } else if (
            withRegistry &&
            message.procId === ProcId.ReadWindowsRegistryValue
          ) {
            const target = decodeWindowsRegistryValueRefValue(
              decodeCbor(message.payload!),
            );
            registryReads.push(target);
            if (!supportsRegistry) throw new Error("Unexpected registry RPC");
            if (target.name === "DllPath") {
              controller.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseUnaryError,
                    errorKind: RpcErrorKind.Method,
                    error: encodeCbor(
                      encodeWindowsRegistryErrorValue({
                        type: "missingValue",
                        message: "Synthetic key has no DllPath value",
                      }),
                    ),
                  },
                ]),
              );
              controller.close();
              return;
            }
            if (target.name !== "Threading")
              throw new Error("Unexpected registry value");
            payload = encodeCbor(
              encodeWindowsRegistryValueValue({
                type: 4,
                bytes: Uint8Array.of(42, 0, 0, 0),
              }),
            );
          } else if (
            message.procId === ProcId.SubscribeDirectory &&
            withExecute
          ) {
            const { path } = decodeSubscribeDirectoryReqValue(
              decodeCbor(message.payload!),
            );
            if (withWatch && path === home) {
              liveWatch = true;
              ++watchFixture.opened;
              watchFixture.emitSnapshot = (resync = false) =>
                controller.enqueue(
                  encodeReqResMessageSequence([
                    {
                      kind: resync
                        ? ReqResMessageKind.ResponseStreamChunk
                        : ReqResMessageKind.ResponseStreamStart,
                      payload: encodeCbor(
                        encodeDirectoryTableEventValue({
                          type: "snapshot",
                          rows: entries,
                        }),
                      ),
                    },
                  ]),
                );
              watchFixture.emitPatch = () =>
                controller.enqueue(
                  encodeReqResMessageSequence([
                    {
                      kind: ReqResMessageKind.ResponseStreamChunk,
                      payload: encodeCbor(
                        encodeDirectoryTableEventValue({
                          type: "patch",
                          removes: [],
                          upserts: [
                            {
                              name: "new.txt",
                              path: daemonPath("new.txt"),
                              kind: FsEntryKind.File,
                              readonly: false,
                            },
                          ],
                        }),
                      ),
                    },
                  ]),
                );
              return;
            }
            const rows =
              withWatch && path === "C:\\"
                ? [
                    {
                      name: "Watch",
                      path: home,
                      kind: FsEntryKind.Directory,
                      readonly: false,
                    },
                  ]
                : path === home
                  ? [...entries, ...sidecarRows]
                  : path === daemonPath("Data")
                    ? [
                        {
                          name: "Config.INI",
                          path: daemonPath("Data/Config.INI"),
                          kind: FsEntryKind.File,
                          size: sidecarData.length,
                          readonly: false,
                        },
                      ]
                    : [];
            kind = ReqResMessageKind.ResponseStreamStart;
            payload = encodeCbor(
              encodeDirectoryTableEventValue({ type: "snapshot", rows }),
            );
          } else if (message.procId === ProcId.ReadFile) {
            kind = ReqResMessageKind.ResponseStreamStart;
            const request = decodeReadFileReqValue(
              decodeCbor(message.payload!),
            );
            const file = lookupPath(request.path);
            const row = entries.find(({ path }) => path === file);
            const content =
              sidecarFiles.get(file) ??
              (file === daemonPath("HELLO.EXE") ||
              file === daemonPath("resized.exe")
                ? executable
                : row
                  ? text
                  : undefined);
            if (!content) {
              controller.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseStreamErrorEnd,
                    errorKind: RpcErrorKind.Method,
                    error: encodeCbor(
                      encodeReadFileErrorValue({
                        type: "notFound",
                        message: "fixture file not found",
                      }),
                    ),
                  },
                ]),
              );
              controller.close();
              return;
            }
            readPaths.push(file.slice(home.length + 1).replaceAll("\\", "/"));
            if (
              request.path === daemonPath("resized.exe") &&
              request.length !== undefined
            )
              throw new Error("Expected a full executable stream.");
            const slice = content.subarray(
              request.offset ?? 0,
              request.length === undefined
                ? undefined
                : (request.offset ?? 0) + request.length,
            );
            const split = Math.min(slice.length, 64);
            payload = encodeCbor(
              encodeReadFileChunkValue({
                offset: request.offset ?? 0,
                bytes: slice.subarray(0, split),
              }),
            );
            if (slice.length > split) {
              controller.enqueue(
                encodeReqResMessageSequence([{ kind, payload }]),
              );
              kind = ReqResMessageKind.ResponseStreamChunk;
              payload = encodeCbor(
                encodeReadFileChunkValue({
                  offset: (request.offset ?? 0) + split,
                  bytes: slice.subarray(split),
                }),
              );
            }
          } else {
            throw new Error(`Unexpected Files RPC ${message.procId}`);
          }
          controller.enqueue(encodeReqResMessageSequence([{ kind, payload }]));
          controller.close();
        },
        async close() {
          if (!writePath) return;
          if (writeGate) await writeGate.promise;
          const size = writeChunks.reduce(
            (total, chunk) => total + chunk.length,
            0,
          );
          const file = new Uint8Array(size);
          let offset = 0;
          for (const bytes of writeChunks) {
            file.set(bytes, offset);
            offset += bytes.length;
          }
          sidecarFiles.set(writePath, file);
          const existing = sidecarRows.find(({ path }) => path === writePath);
          if (existing) {
            existing.size = size;
          } else {
            sidecarRows.push({
              name: writePath.split(/[\\/]/).at(-1)!,
              path: writePath,
              kind: FsEntryKind.File,
              readonly: false,
              size,
            });
          }
          writePaths.push(writePath);
          controller.enqueue(
            encodeReqResMessageSequence([
              {
                kind: ReqResMessageKind.ResponseUnaryOk,
                payload: encodeCbor(
                  encodeWriteFileResultValue({
                    bytesWritten: size,
                    resultSize: size,
                  }),
                ),
              },
            ]),
          );
          controller.close();
        },
      }),
    };
  },
} as WebTransport;
const overrides = [
  ...(withExecute
    ? []
    : [
        override(fileViewerBunja, () => {
          const path = bunja.use(FsEntryPathScope);
          const tabId = bunja.use(WorkbenchTabIdScope)!;
          const fsEntry = entries.find((entry) => entry.path === path)!;
          const initialImpl: FileViewerImplId = path?.endsWith(".png")
            ? "image"
            : path?.endsWith(".bin")
              ? "hex"
              : "text";
          const [impl, setImpl] = createSignal<FileViewerImplId | undefined>(
            initialImpl,
          );
          return {
            fsEntry,
            impl,
            setImpl,
            tabId,
            machine: createSignal({
              id: "fixture",
              name: "Fixture",
              baseUrl: "https://fixture.invalid",
              clientId: "fixture",
              clientSecret: "fixture",
            })[0],
            state: createSignal({
              phase: "ready" as const,
              initialBytes: initialImpl === "image" ? png : text,
              impl: initialImpl,
            })[0],
            webTransport: async () => transport,
            readBytes: (signal: AbortSignal) =>
              readFileBytes(transport, fsEntry.path, signal),
          };
        }),
      ]),
  override(rpcSessionBunja, () =>
    rpcSessionStub({
      connection: createSignal({ phase: "reachable" as const })[0],
      daemonInfo: createSignal({
        phase: "ready" as const,
        receivedAtMs: 0,
        // Keep UI capability state out of sync in the registry fixture to
        // verify Execute negotiates on the connection that served the PE.
        daemonInfo: withRegistry
          ? {
              ...daemonInfo,
              supportedProcIds: supportsRegistry
                ? []
                : [ProcId.ReadWindowsRegistryValue],
            }
          : daemonInfo,
      })[0],
      webTransport: async () => {
        if (watchFixture.offline) throw new Error("Fixture disconnected");
        return transport;
      },
    }),
  ),
  override(
    machineStoreBunja,
    () =>
      ({
        machines: () => [
          {
            id: "fixture",
            name: "Fixture",
            baseUrl: "https://fixture.invalid",
            clientId: "fixture",
            clientSecret: "fixture",
          },
        ],
      }) as never,
  ),
  override(machineModalBunja, () => ({}) as never),

  override(terminalShellsBunja, () => {
    const [terminalShells] = createSignal<AvailableShellInfo[]>([]);
    return {
      terminalShells,
      defaultShell: createMemo(() => terminalShells()[0]),
    };
  }),
  override(filesToolBunja, () => {
    const [terminalShells] = createSignal<AvailableShellInfo[]>([]);
    return {
      terminalShells,
      defaultShell: createMemo(() => terminalShells()[0]),
    };
  }),
  override(explorerBunja, () => {
    const nav = bunja.use(explorerNavigationBunja);
    // Like explorerBunja, resolve the open path against new directory rows.
    const [refreshed, setRefreshed] = createSignal<FsEntry>();
    watchFixture.refreshFile = (size) => {
      const entry = nav.openedFile();
      if (!entry) throw new Error("No open file to refresh");
      setRefreshed({ ...entry, size: size ?? entry.size });
    };
    return {
      ...nav,
      openedFile: createMemo(() => {
        const entry = nav.openedFile();
        const update = refreshed();
        return update && update.path === entry?.path ? update : entry;
      }),
      visibleRows: createMemo<FsEntry[]>(() =>
        nav.currentPath() === home ? entries : [],
      ),
      selectedEntry: createMemo(() =>
        entries.find((entry) => entry.path === nav.selectedPath()),
      ),
      refresh() {},
      refreshRevision: createSignal(0)[0],
    };
  }),
];
render(
  () => (
    <TestBunjaStoreProvider overrides={overrides}>
      <MachineIdContext value={() => "fixture"}>
        <main
          class={[root, withGlass && "app-shell"]}
          data-density="compact"
          data-workspace-wallpaper={withGlass ? "" : undefined}
          style={{
            height: "100dvh",
            display: "grid",
            "min-width": "0",
            position: "relative",
          }}
        >
          {withGlass ? (
            <>
              <WorkbenchWallpaper />
              <WorkbenchGlass />
              <div
                class="workbench"
                style={{ position: "relative", "z-index": 1 }}
              >
                <WorkbenchPaneLayout />
              </div>
            </>
          ) : (
            <WorkbenchPaneLayout />
          )}
        </main>
      </MachineIdContext>
    </TestBunjaStoreProvider>
  ),
  document.getElementById("root")!,
);
