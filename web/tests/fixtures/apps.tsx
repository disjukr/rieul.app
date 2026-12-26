import "../../src/theme.css";
import "../../src/solid/scopes.ts";
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { override } from "bunja";
import { decodeCbor, encodeCbor } from "../../src/protocol/cbor.ts";
import {
  ProcId,
  FsEntryKind,
  decodeSubscribeDirectoryReqValue,
  encodeDirectoryTableEventValue,
  type AppEntry,
  decodeAddCustomAppReqValue,
  decodeRemoveCustomAppReqValue,
  decodeReadFileReqValue,
  decodeResolveAppLaunchReqValue,
  encodeAppLaunchResultValue,
  encodeReadFileChunkValue,
  encodeReadFileErrorValue,
  encodeAppEntryValue,
  encodeAppsListValue,
} from "../../src/protocol/generated/rpc.ts";
import {
  ReqResMessageKind,
  RpcErrorKind,
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
} from "../../src/protocol/wire.ts";
import {
  rpcSessionBunja,
  type DaemonInfoState,
} from "../../src/state/rpc-session.ts";
import View from "../../src/view/index.tsx";
import type { ConnectionState } from "../../src/state/types.ts";
import { rpcSessionStub } from "../helpers/rpc-session.ts";
import { launchExecutable } from "./execute-launch-program.ts";
import { executable } from "./execute-program.ts";
import { TestBunjaStoreProvider } from "./bunja-store.tsx";

const key = "fixture-custom-apps";
const custom: AppEntry[] = JSON.parse(localStorage.getItem(key) ?? "[]");
const system: AppEntry = {
  type: "system",
  id: "system:editor",
  name: "System editor",
  path: String.raw`C:\Program Files\Editor\editor.exe`,
  osAppId: "editor",
  extensions: [".txt"],
  iconPng: Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
    ),
    (byte) => byte.charCodeAt(0),
  ),
};
const sampleApps: AppEntry[] = new URLSearchParams(location.search).has("many")
  ? Array.from({ length: 48 }, (_, index) => ({
      type: "system",
      id: "system:sample-" + index,
      name: "Sample app " + (index + 1),
      extensions: [],
    }))
  : [];
const catalogBehavior = new URLSearchParams(location.search).get("catalog");
const withLaunch = new URLSearchParams(location.search).has("launch");
const withPackageContext = new URLSearchParams(location.search).has("package");
const packageRoot = String.raw`C:\Program Files\WindowsApps\Example.Viewer_1.0.0.0_x64__123456789abcd`;
const frameworkRoot = String.raw`C:\Program Files\WindowsApps\Example.Framework_2.0.0.0_x64__123456789abcd`;
const manifestFiles = new Map<string, Uint8Array>();
for (const [root, name, version, body] of [
  [
    packageRoot,
    "Example.Viewer",
    "1.0.0.0",
    '<Applications><Application Id="Read" Executable="Viewer/viewer.exe"/><Application Id="Edit" Executable="Viewer/edit.exe"/></Applications>',
  ],
  [
    frameworkRoot,
    "Example.Framework",
    "2.0.0.0",
    "<Properties><Framework>true</Framework></Properties>",
  ],
]) {
  manifestFiles.set(
    root + "\\AppxManifest.xml",
    new TextEncoder().encode(
      `<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10">
        <Identity Name="${name}" Version="${version}" ProcessorArchitecture="x64" Publisher="CN=Example"/>
        ${body}
      </Package>`,
    ),
  );
}
const packagedExe =
  packageRoot +
  (new URLSearchParams(location.search).has("unregistered")
    ? "\\Viewer\\helper.exe"
    : "\\Viewer\\viewer.exe");
const packagedLaunch = {
  type: "windowsPe" as const,
  exe: packagedExe,
  args: [],
  packageContext: {
    packageFullName: "Example.Viewer_1.0.0.0_x64__123456789abcd",
    searchPaths: [packageRoot, frameworkRoot],
  },
};
const customExe = String.raw`C:\Apps\Launch\app.exe`;
const launchCwd = new URLSearchParams(location.search).has("nested")
  ? String.raw`c:\apps\launch\Data`
  : String.raw`D:\Work Folder`;
const launchDataPath = launchCwd + "\\launch.txt";
const launchData = new TextEncoder().encode(
  "Read from configured working directory!",
);
const launches: string[] = [];
const methods: number[] = [];
const packaged: AppEntry = {
  type: "system",
  id: "system:packaged",
  name: "Packaged viewer",
  osAppId: "Example.Viewer_123456789abcd",
  extensions: [],
};
Object.assign(window, {
  fixtureAppMethods: methods,
  fixtureAppLaunches: launches,
});
const transport = {
  async createBidirectionalStream() {
    let reader!: ReadableStreamDefaultController<Uint8Array>;
    return {
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          reader = controller;
        },
      }),
      writable: new WritableStream<Uint8Array>({
        async write(bytes) {
          const [request] = decodeReqResMessageSequence(bytes);
          const proc = request.procId;
          if (proc === undefined) throw new Error("Missing procedure ID");
          if (
            [ProcId.ListApps, ProcId.AddCustomApp, ProcId.RemoveCustomApp].some(
              (id) => id === proc,
            )
          ) {
            methods.push(proc);
          }
          let payload: Uint8Array | undefined;
          let kind = ReqResMessageKind.ResponseUnaryOk;
          if (proc === ProcId.ListApps) {
            if (catalogBehavior === "changed") {
              await new Promise<void>((resolve) => {
                Object.assign(window, { fixtureCompleteCatalog: resolve });
              });
            }
            if (catalogBehavior === "failed") {
              reader.error(new Error("Catalog offline"));
              return;
            }
            const editor =
              catalogBehavior === "changed"
                ? { ...system, name: "Fresh editor" }
                : system;
            payload = encodeCbor(
              encodeAppsListValue({
                apps: [editor, packaged, ...sampleApps, ...custom],
              }),
            );
          } else if (
            proc === ProcId.ResolveAppLaunch &&
            request.payload &&
            withLaunch
          ) {
            const { appId } = decodeResolveAppLaunchReqValue(
              decodeCbor(request.payload),
            );
            launches.push(appId);
            payload = encodeCbor(
              encodeAppLaunchResultValue(
                appId === system.id
                  ? { type: "windowsPe", exe: system.path!, args: [] }
                  : appId === packaged.id
                    ? withPackageContext
                      ? packagedLaunch
                      : {
                          type: "unsupported",
                          reason: "Packaged apps are not supported.",
                        }
                    : {
                        type: "windowsPe",
                        exe: customExe,
                        args: ["", "two words", 'a"b'],
                        cwd: launchCwd,
                      },
              ),
            );
          } else if (
            proc === ProcId.SubscribeDirectory &&
            request.payload &&
            withLaunch
          ) {
            const { path } = decodeSubscribeDirectoryReqValue(
              decodeCbor(request.payload),
            );
            const rows =
              path.toLowerCase() === launchCwd.toLowerCase()
                ? [
                    {
                      name: "launch.txt",
                      path: launchDataPath,
                      kind: FsEntryKind.File,
                      size: launchData.length,
                      readonly: true,
                    },
                  ]
                : path === String.raw`C:\Apps\Launch` &&
                    launchCwd.endsWith("\\Data")
                  ? [
                      {
                        name: "Data",
                        path: launchCwd,
                        kind: FsEntryKind.Directory,
                        readonly: true,
                      },
                    ]
                  : [];
            kind = ReqResMessageKind.ResponseStreamStart;
            payload = encodeCbor(
              encodeDirectoryTableEventValue({ type: "snapshot", rows }),
            );
          } else if (
            proc === ProcId.ReadFile &&
            request.payload &&
            withLaunch
          ) {
            const {
              path,
              offset = 0,
              length,
            } = decodeReadFileReqValue(decodeCbor(request.payload));
            const content =
              path === system.path || path === packagedExe
                ? executable
                : path === customExe
                  ? launchExecutable
                  : path.toLowerCase() === launchDataPath.toLowerCase()
                    ? launchData
                    : manifestFiles.get(path);
            if (!content) {
              reader.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseStreamErrorEnd,
                    errorKind: RpcErrorKind.Method,
                    error: encodeCbor(
                      encodeReadFileErrorValue({
                        type: "notFound",
                        message: "No fixture file at " + path,
                      }),
                    ),
                  },
                ]),
              );
              reader.close();
              return;
            }
            kind = ReqResMessageKind.ResponseStreamStart;
            payload = encodeCbor(
              encodeReadFileChunkValue({
                offset,
                bytes: content.subarray(
                  offset,
                  length === undefined ? undefined : offset + length,
                ),
              }),
            );
          } else if (proc === ProcId.AddCustomApp && request.payload) {
            const app: AppEntry = {
              type: "custom",
              id: "custom:test",
              ...decodeAddCustomAppReqValue(decodeCbor(request.payload)),
            };
            custom.push(app);
            localStorage.setItem(key, JSON.stringify(custom));
            payload = encodeCbor(encodeAppEntryValue(app));
          } else if (proc === ProcId.RemoveCustomApp && request.payload) {
            const { id } = decodeRemoveCustomAppReqValue(
              decodeCbor(request.payload),
            );
            const index = custom.findIndex((app) => app.id === id);
            if (index === -1) throw new Error("Unexpected custom app ID");
            custom.splice(index, 1);
            localStorage.setItem(key, JSON.stringify(custom));
          } else {
            throw new Error("Unexpected fixture procedure: " + proc);
          }
          reader.enqueue(encodeReqResMessageSequence([{ kind, payload }]));
          reader.close();
        },
      }),
    };
  },
} as unknown as WebTransport;
const old = new URLSearchParams(location.search).has("old");
const initialInfo: DaemonInfoState = {
  phase: "ready",
  receivedAtMs: 0,
  daemonInfo: {
    instanceId: "fixture",
    version: "fixture",
    os: "windows",
    supportedProcIds: old
      ? []
      : [
          ProcId.ListApps,
          ProcId.AddCustomApp,
          ProcId.RemoveCustomApp,
          ...(withLaunch ? [ProcId.ResolveAppLaunch] : []),
        ],
    startedAtMs: 0,
    serverTimeMs: 0,
  },
};
const [daemonInfo, setDaemonInfo] = createSignal<DaemonInfoState>(initialInfo);
const [connection, setConnection] = createSignal<ConnectionState>({
  phase: "reachable",
});
Object.assign(window, {
  fixtureAppsOnline(online: boolean) {
    setDaemonInfo(online ? initialInfo : { phase: "idle" });
    setConnection(
      online
        ? { phase: "reachable" }
        : {
            phase: "offline",
            recovery: {
              since: Date.now(),
              error: "Network offline",
              attempt: 2,
              retryAt: Date.now() + 5000,
            },
          },
    );
    if (online) system.name = "Recovered editor";
  },
});
const session = rpcSessionStub({
  daemonInfo,
  connection,
  webTransport: async () => transport,
});

localStorage.setItem(
  "rieul.machines.v1",
  JSON.stringify([
    {
      id: "fixture",
      name: "Fixture",
      baseUrl: "https://fixture.invalid",
      clientId: "fixture-client",
      clientSecret: "fixture-secret",
    },
  ]),
);

render(
  () => (
    <TestBunjaStoreProvider
      overrides={[override(rpcSessionBunja, () => session)]}
    >
      <View />
    </TestBunjaStoreProvider>
  ),
  document.querySelector("#root")!,
);
