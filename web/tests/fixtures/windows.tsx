import "../../src/solid/scopes.ts";
import "../../src/theme.css";
import { render } from "@solidjs/web";
import { override, type Bunja } from "bunja";
import { createSignal, untrack } from "solid-js";

import { decodeCbor, encodeCbor } from "../../src/protocol/cbor.ts";
import {
  decodeGetProcessIconsReqValue,
  decodeSubscribeWindowDetailReqValue,
  encodeSubscribeWindowDetailErrorValue,
  encodeClientsTableEventValue,
  encodeTerminalSessionsTableEventValue,
  encodeProcessDetailEventValue,
  encodeProcessResourcesInUseTableEventValue,
  encodeProcessSocketsInUseTableEventValue,
  encodeProcessModulesTableEventValue,
  ProcessResourceInUseKind,
  ProcessModuleKind,
  encodeProcessIconsValue,
  encodeProcessesTableEventValue,
  type ProcessInfo,
  encodeWindowDetailEventValue,
  encodeWindowsTableEventValue,
  ProcId,
  type WindowInfo,
} from "../../src/protocol/generated/rpc.ts";
import { RpcErrorKind } from "../../src/protocol/generated/wire.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
  ReqResMessageKind,
  type ReqResMessage,
} from "../../src/protocol/wire.ts";
import { machineModalBunja } from "../../src/state/machine-modal.ts";
import { machineBunja } from "../../src/state/machine-store.ts";
import {
  rpcSessionBunja,
  type DaemonInfoState,
} from "../../src/state/rpc-session.ts";
import {
  type WorkbenchTab,
  type WorkbenchWindowsTabConfig,
  workbenchTabBunja,
} from "../../src/state/workbench.ts";
import View from "../../src/view/index.tsx";
import { WindowsTool } from "../../src/view/workbench/tool/windows/index.tsx";
import { rpcSessionStub } from "../helpers/rpc-session.ts";
import { TestBunjaStoreProvider } from "./bunja-store.tsx";

const windowWithPid: WindowInfo = {
  windowId: "opaque-epoch-fixture-a",
  processId: 4125,
};
const windowWithoutPid: WindowInfo = { windowId: "opaque-epoch-fixture-b" };
const titledWindow: WindowInfo = {
  windowId: "opaque-epoch-fixture-c",
  title: "Fixture editor",
};
const vanishedWindow: WindowInfo = {
  windowId: "opaque-epoch-fixture-stale",
  title: "Stale entry",
};
const rows = [windowWithPid, windowWithoutPid, titledWindow, vanishedWindow];
const options = new URLSearchParams(location.search);
const daemonPage = options.has("daemon");
const longLists = options.has("long-lists");
if (longLists) {
  for (let i = 0; i < 100; i++)
    rows.push({ windowId: "window-" + i, title: "Window " + i });
}
const processPages = options.has("process-pages")
  ? new Map([
      [
        ProcId.SubscribeProcessResourcesInUse,
        encodeProcessResourcesInUseTableEventValue({
          type: "snapshot",
          rows: [
            {
              resourceId: "fd-4",
              name: "Output pipe",
              kind: ProcessResourceInUseKind.AnonymousPipe,
              access: { write: true },
            },
          ],
        }),
      ],
      [
        ProcId.SubscribeProcessSocketsInUse,
        encodeProcessSocketsInUseTableEventValue({
          type: "snapshot",
          rows: [
            {
              socketId: "tcp-1",
              kind: { type: "tcp" },
              localEndpoint: { type: "ip", address: "127.0.0.1", port: 9000 },
              listening: true,
            },
          ],
        }),
      ],
      [
        ProcId.SubscribeProcessModules,
        encodeProcessModulesTableEventValue({
          type: "snapshot",
          rows: [
            {
              moduleId: "lib-1",
              name: "fixture.dylib",
              kind: ProcessModuleKind.DynamicLibrary,
              path: "/lib/fixture.dylib",
            },
          ],
        }),
      ],
    ])
  : undefined;
const daemonIcons = daemonPage && !options.has("legacy");
const rpcFixture = options.get("rpc");
const iconPng = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2yoAAAAASUVORK5CYII=",
  ),
  (byte) => byte.charCodeAt(0),
);
const process: ProcessInfo = {
  pid: 4125,
  name: "Fixture process",
  status: { type: "run" },
};
if (daemonPage && !localStorage.getItem("rieul.machines.v1")) {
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
}

type Model<T> = T extends Bunja<infer Value> ? Value : never;
function Fixture() {
  const [cancelledLists, setCancelledLists] = createSignal(0);
  const [tab, setTab] = createSignal<WorkbenchTab>({
    id: "fixture",
    machineId: "fixture",
    tool: "windows",
    title: "Windows",
  });
  let listEpoch = 0;
  let detailEpoch = 0;
  let list: ReadableStreamDefaultController<Uint8Array> | undefined;
  let detail: ReadableStreamDefaultController<Uint8Array> | undefined;
  const initialUsage = {
    memoryBytes: 0,
    virtualMemoryBytes: 0,
    cpuUsagePercent: 0,
    accumulatedCpuTimeMs: 0,
    ioUsage: {
      readBytes: 0,
      writtenBytes: 0,
      totalReadBytes: 0,
      totalWrittenBytes: 0,
    },
  };
  let processDetail: ReadableStreamDefaultController<Uint8Array> | undefined;
  let processList: ReadableStreamDefaultController<Uint8Array> | undefined;
  if (daemonPage)
    Object.assign(window, {
      daemonCountsFixture: {
        endDetailStream() {
          detail?.close();
          processDetail?.close();
        },
        updateDetail(value: number) {
          detail?.enqueue(
            encodeReqResMessageSequence([
              {
                kind: ReqResMessageKind.ResponseStreamChunk,
                payload: encodeCbor(
                  encodeWindowDetailEventValue({
                    type: "boundsChanged",
                    bounds: { x: value, y: 54, width: 480, height: 120 },
                  }),
                ),
              },
            ]),
          );
          processDetail?.enqueue(
            encodeReqResMessageSequence([
              {
                kind: ReqResMessageKind.ResponseStreamChunk,
                payload: encodeCbor(
                  encodeProcessDetailEventValue({
                    type: "usageChanged",
                    usage: { ...initialUsage, cpuUsagePercent: value },
                  }),
                ),
              },
            ]),
          );
        },
        patch() {
          list?.enqueue(
            encodeReqResMessageSequence([
              {
                kind: ReqResMessageKind.ResponseStreamChunk,
                payload: encodeCbor(
                  encodeWindowsTableEventValue({
                    type: "patch",
                    removes: [titledWindow.windowId],
                    upserts: [],
                  }),
                ),
              },
            ]),
          );
          processList?.enqueue(
            encodeReqResMessageSequence([
              {
                kind: ReqResMessageKind.ResponseStreamChunk,
                payload: encodeCbor(
                  encodeProcessesTableEventValue({
                    type: "patch",
                    removePids: [],
                    upserts: [
                      { ...process, pid: 7394, name: "Another process" },
                    ],
                  }),
                ),
              },
            ]),
          );
        },
      },
    });
  const transport = {
    async createBidirectionalStream() {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let procId: number;
      const readable = new ReadableStream<Uint8Array>({
        start: (value) => (controller = value),
        cancel: () => {
          if (procId === ProcId.SubscribeWindows) {
            if (list === controller) list = undefined;
            setCancelledLists((n) => n + 1);
          } else if (detail === controller) {
            detail = undefined;
          } else if (processDetail === controller) {
            processDetail = undefined;
          } else if (processList === controller) {
            processList = undefined;
          }
        },
      });
      return {
        readable,
        writable: new WritableStream<Uint8Array>({
          write(bytes) {
            const [request] = decodeReqResMessageSequence(bytes);
            procId = request!.procId!;
            const send = (event: ReqResMessage) =>
              controller.enqueue(encodeReqResMessageSequence([event]));
            if (procId === ProcId.SubscribeWindows) {
              list = controller;
              send({
                kind: ReqResMessageKind.ResponseStreamStart,
                payload: encodeCbor(
                  encodeWindowsTableEventValue({
                    type: "snapshot",
                    rows: listEpoch
                      ? rows.map((r) =>
                          r === titledWindow
                            ? { ...r, title: "Recovered editor" }
                            : r,
                        )
                      : rows,
                  }),
                ),
              });
            } else if (procId === ProcId.SubscribeWindowDetail) {
              const { windowId } = decodeSubscribeWindowDetailReqValue(
                decodeCbor(request!.payload!),
              );
              const info = rows.find((row) => row.windowId === windowId);
              if (!info || info === vanishedWindow) {
                send({
                  kind: ReqResMessageKind.ResponseStreamErrorEnd,
                  errorKind: RpcErrorKind.Method,
                  error: encodeCbor(
                    encodeSubscribeWindowDetailErrorValue({
                      type: "notFound",
                      message: "Unknown ID",
                    }),
                  ),
                });
                controller.close();
                return;
              }
              detail = controller;
              send({
                kind: ReqResMessageKind.ResponseStreamStart,
                payload: encodeCbor(
                  encodeWindowDetailEventValue({
                    type: "snapshot",
                    detail: {
                      info,
                      state: { visible: true },
                      bounds: {
                        x: detailEpoch ? 81 : -132,
                        y: 54,
                        width: 480,
                        height: 120,
                      },
                    },
                  }),
                ),
              });
            } else if (daemonIcons && procId === ProcId.GetProcessIcons) {
              const { pids } = decodeGetProcessIconsReqValue(
                decodeCbor(request.payload!),
              );
              send({
                kind: ReqResMessageKind.ResponseUnaryOk,
                payload: encodeCbor(
                  encodeProcessIconsValue({
                    icons: pids.includes(process.pid)
                      ? [{ pid: process.pid, iconPng }]
                      : [],
                  }),
                ),
              });
              controller.close();
            } else if (daemonPage) {
              if (procId === ProcId.SubscribeProcesses)
                processList = controller;
              if (procId === ProcId.SubscribeProcessDetail)
                processDetail = controller;
              const payload =
                procId === ProcId.SubscribeClients
                  ? encodeClientsTableEventValue({ type: "snapshot", rows: [] })
                  : procId === ProcId.SubscribeTerminalSessions
                    ? encodeTerminalSessionsTableEventValue({
                        type: "snapshot",
                        rows: [],
                      })
                    : procId === ProcId.SubscribeProcesses
                      ? encodeProcessesTableEventValue({
                          type: "snapshot",
                          rows: longLists
                            ? Array.from({ length: 100 }, (_, index) => ({
                                ...process,
                                pid: process.pid + index,
                                name: "Process " + index,
                              }))
                            : processPages
                              ? [
                                  process,
                                  {
                                    ...process,
                                    pid: 4126,
                                    ppid: process.pid,
                                    name: "Fixture child",
                                  },
                                ]
                              : [process],
                        })
                      : procId === ProcId.SubscribeProcessDetail
                        ? encodeProcessDetailEventValue({
                            type: "snapshot",
                            detail: {
                              info: process,
                              metadata: {
                                command: processPages
                                  ? [
                                      "node",
                                      "--title=Fixture  process",
                                      "src/server.js",
                                    ]
                                  : [],
                                executablePath: processPages
                                  ? "/opt/runtime/bin/node"
                                  : undefined,
                                cwd: processPages
                                  ? "/Users/fixture/Projects/a-long-working-directory-with-no-spaces-to-check-wrapping"
                                  : undefined,
                                startTimeUnix: 0,
                              },
                              usage: initialUsage,
                            },
                          })
                        : processPages?.get(procId);
              if (payload === undefined)
                throw new Error(`Unexpected fixture procedure: ${procId}`);
              send({
                kind: ReqResMessageKind.ResponseStreamStart,
                payload: encodeCbor(payload),
              });
            } else {
              throw new Error(`Unexpected fixture procedure: ${procId}`);
            }
          },
        }),
      };
    },
  };
  const [daemonInfo, setDaemonInfo] = createSignal<DaemonInfoState>(
    rpcFixture === "unknown"
      ? { phase: "idle" }
      : {
          phase: "ready",
          receivedAtMs: 0,
          daemonInfo: {
            instanceId: "fixture",
            version: "fixture",
            os: "macos",
            supportedProcIds:
              rpcFixture === "empty"
                ? []
                : [
                    ProcId.SubscribeWindows,
                    ProcId.SubscribeWindowDetail,
                    ...(daemonPage
                      ? [
                          ProcId.SubscribeProcesses,
                          ProcId.SubscribeProcessDetail,
                          ...(processPages?.keys() ?? []),
                        ]
                      : []),
                    ...(daemonIcons ? [ProcId.GetProcessIcons] : []),
                    ...(rpcFixture === "advertised"
                      ? [ProcId.SubscribeProcesses, 65000]
                      : []),
                  ],
            startedAtMs: 0,
            serverTimeMs: 0,
          },
        },
  );
  if (longLists) {
    const initial = untrack(daemonInfo);
    if (initial.phase !== "ready") throw new Error("Expected daemon metadata");
    window.addEventListener("fixture-loading", () =>
      setDaemonInfo({ phase: "loading" }),
    );
    window.addEventListener("fixture-ready", () =>
      setDaemonInfo({
        ...initial,
        receivedAtMs: Date.now(),
        daemonInfo: { ...initial.daemonInfo, version: "refreshed" },
      }),
    );
  }
  const rpc = rpcSessionStub({
    daemonInfo,
    webTransport: async () => transport as unknown as WebTransport,
  });
  const changeDetail = (windowDetailId?: string, title = "Windows") =>
    setTab({
      id: "fixture",
      machineId: "fixture",
      tool: "windows",
      windowDetailId,
      title,
    });

  if (daemonPage) {
    return (
      <TestBunjaStoreProvider
        overrides={[override(rpcSessionBunja, () => rpc)]}
      >
        <View />
      </TestBunjaStoreProvider>
    );
  }

  return (
    <main
      style={{ height: "100vh", display: "flex", "flex-direction": "column" }}
    >
      <div>
        <button
          onClick={() => {
            detailEpoch++;
            detail?.close();
          }}
        >
          End detail stream
        </button>
        <button
          onClick={() => {
            listEpoch++;
            list?.close();
          }}
        >
          End list stream
        </button>
        <button
          onClick={() => {
            detail?.enqueue(
              encodeReqResMessageSequence([
                {
                  kind: ReqResMessageKind.ResponseStreamChunk,
                  payload: encodeCbor(
                    encodeWindowDetailEventValue({ type: "closed" }),
                  ),
                },
              ]),
            );
            detail?.close();
          }}
        >
          Remove window
        </button>
        <output aria-label="Cancelled list count">{cancelledLists()}</output>
        <output aria-label="Tab title">{tab().title}</output>
      </div>
      <TestBunjaStoreProvider
        overrides={[
          override(
            machineModalBunja,
            () => ({}) as Model<typeof machineModalBunja>,
          ),
          override(
            machineBunja,
            () =>
              ({
                machineId: "fixture",
                machine: createSignal({
                  id: "fixture",
                  name: "Fixture",
                  baseUrl: "https://fixture.invalid",
                })[0],
                isPaired: createSignal(true)[0],
              }) as Model<typeof machineBunja>,
          ),
          override(rpcSessionBunja, () => rpc),
          override(
            workbenchTabBunja,
            () =>
              ({
                tab,
                setWindowDetailId: changeDetail,
                openRelatedTab: (config: WorkbenchWindowsTabConfig) =>
                  changeDetail(config.windowDetailId, config.title),
              }) as unknown as Model<typeof workbenchTabBunja>,
          ),
        ]}
      >
        <WindowsTool />
      </TestBunjaStoreProvider>
    </main>
  );
}

render(() => <Fixture />, document.getElementById("root")!);
