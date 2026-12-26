import { TestBunjaStoreProvider } from "./bunja-store.tsx";
import { override } from "bunja";
import { createSignal, Show } from "solid-js";
import { render } from "@solidjs/web";
import { useBunja } from "bunja/solid";
import { MachineStorageContext } from "../../src/solid/scopes.ts";
import {
  MachineIdContext,
  MachineBaseUrlContext,
} from "../../src/state/machine.tsx";
import { machineStoreBunja } from "../../src/state/machine-store.ts";
import { rpcSessionBunja } from "../../src/state/rpc-session.ts";
import {
  workbenchTabBunja,
  type WorkbenchTab,
} from "../../src/state/workbench.ts";
import { TerminalTool } from "../../src/view/workbench/tool/terminal/index.tsx";
import {
  decodeAttachTerminalSessionReqValue,
  decodeTakeTerminalControlReqValue,
  decodeWriteTerminalInputReqValue,
  encodeTakeTerminalControlResValue,
  encodeAttachTerminalSessionErrorValue,
  encodeTerminalSessionInfoValue,
  encodeTerminalEventValue,
  ProcId,
} from "../../src/protocol/generated/rpc.ts";
import { decodeCbor, encodeCbor } from "../../src/protocol/cbor.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
  ReqResMessageKind,
  RpcErrorKind,
} from "../../src/protocol/wire.ts";
import { rpcSessionStub } from "../helpers/rpc-session.ts";

const storage = new Map<string, string>();
const memoryStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value);
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
};
function unused(): never {
  throw new Error("Unexpected terminal action");
}
const controlFixture = new URLSearchParams(location.search).has("control");
const startupQuery = new URLSearchParams(location.search).has("startup-query");
const [focused, setFocused] = createSignal(controlFixture || startupQuery);
const [width, setWidth] = createSignal(640);
let completeAttach = (_event: "granted" | "notAttempted" | "rejected") => {};
let heldTransport: Promise<void> | undefined;
let releaseTransport = () => {};
let transportWaits = 0;
const controlReplies: Array<() => void> = [];
const attachRequests: Array<
  ReturnType<typeof decodeAttachTerminalSessionReqValue>
> = [];
const controlRequests: Array<
  ReturnType<typeof decodeTakeTerminalControlReqValue>
> = [];
const inputRequests: Array<
  ReturnType<typeof decodeWriteTerminalInputReqValue>
> = [];
Object.assign(window, {
  terminalControlFixture: {
    attachRequests,
    controlRequests,
    inputRequests,
    get transportWaits() {
      return transportWaits;
    },
    holdNextTransport() {
      heldTransport = new Promise((resolve) => {
        releaseTransport = resolve;
      });
    },
    releaseTransport: () => releaseTransport(),
    setFocused,
    resize(cols: number, rows: number) {
      Reflect.set(window, "terminalFixtureSize", { cols, rows });
      setWidth((value) => value + 100);
    },
    completeAttach: (event: "granted" | "notAttempted" | "rejected") =>
      completeAttach(event),
    completeControl: () => controlReplies.shift()?.(),
    sendEvent: (event: Parameters<typeof encodeTerminalEventValue>[0]) =>
      sendResumeEvent(event),
  },
});
const lateCreate = new URLSearchParams(location.search).has("late-create");
const resume = new URLSearchParams(location.search).has("resume");
let connection = new AbortController();
let generation = 1;
let reconnect: ReturnType<typeof Promise.withResolvers<void>> | undefined;
const [instanceId, setInstanceId] = createSignal<string | undefined>("daemon");
let missing = false;
let loseCreateReply: (() => void) | undefined;
Object.assign(window, {
  terminalConnectionFixture: {
    disconnect() {
      reconnect = Promise.withResolvers<void>();
      setInstanceId(undefined);
      connection.abort();
      loseCreateReply?.();
      loseCreateReply = undefined;
    },
    restore(restarted = false) {
      missing = restarted;
      connection = new AbortController();
      generation++;
      setInstanceId(restarted ? "new-daemon" : "daemon");
      reconnect?.resolve();
      reconnect = undefined;
    },
  },
});
const resumeCursors: Array<number | undefined> = [];
Object.assign(window, { terminalResumeCursors: resumeCursors });
let sendResumeEvent = (
  _event: Parameters<typeof encodeTerminalEventValue>[0],
) => {};
let disconnectTerminal = () => {};
const rpcMetrics = { creates: 0, closes: 0, tabWrites: 0, attaches: 0 };
let updateTitle = () => {};
const session = {
  terminalSessionId: "late-session",
  creatorClientId: "fixture",
  createdAtMs: 0,
  cols: 80,
  rows: 24,
  latestOutputSeq: 0,
  launch: { command: "/bin/sh", args: [] },
};
const startup = { cursor: undefined as number | undefined, replies: 0 };
Object.assign(window, { terminalStartupFixture: startup });
let completeCreate = () => {};
Object.assign(window, { terminalRpcFixture: rpcMetrics });
const transport = {
  async createBidirectionalStream() {
    let response!: ReadableStreamDefaultController<Uint8Array>;
    let inputStream = false;
    return {
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          response = controller;
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write(bytes) {
          const request = decodeReqResMessageSequence(bytes)[0];
          if (
            (controlFixture || startupQuery) &&
            (request.kind === ReqResMessageKind.RequestStreamStart ||
              request.kind === ReqResMessageKind.RequestStreamChunk) &&
            request.payload
          ) {
            inputStream = true;
            const input = decodeWriteTerminalInputReqValue(
              decodeCbor(request.payload),
            );
            inputRequests.push(input);
            if (startupQuery && input.type === "writeTerminalInputChunk") {
              if (new TextDecoder().decode(input.bytes) !== "\x1b[1;1R")
                throw new Error("Expected a cursor position response");
              startup.replies++;
              sendResumeEvent({
                type: "outputChunk",
                seq: 2,
                bytes: new TextEncoder().encode("PS C:\\Users\\user> "),
              });
            }
            return;
          }
          if (request.kind !== ReqResMessageKind.RequestUnary)
            throw new Error("Unexpected request kind");
          if (request.procId === ProcId.CreateTerminalSession) {
            rpcMetrics.creates++;
            loseCreateReply = () =>
              response.error(new Error("Lost launch reply"));
            completeCreate = () => {
              loseCreateReply = undefined;
              response.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseUnaryOk,
                    payload: encodeCbor(
                      encodeTerminalSessionInfoValue({
                        terminalSessionId: "late-session",
                        creatorClientId: "fixture",
                        createdAtMs: 0,
                        cols: 80,
                        rows: 24,
                        latestOutputSeq: 0,
                        launch: { command: "/bin/sh", args: [] },
                      }),
                    ),
                  },
                ]),
              );
              response.close();
            };
          } else if (request.procId === ProcId.AttachTerminalSession) {
            rpcMetrics.attaches++;
            if (resume && request.payload) {
              const attach = decodeAttachTerminalSessionReqValue(
                decodeCbor(request.payload),
              );
              resumeCursors.push(attach.afterSeq);
              if (missing) {
                response.enqueue(
                  encodeReqResMessageSequence([
                    {
                      kind: ReqResMessageKind.ResponseStreamErrorEnd,
                      errorKind: RpcErrorKind.Method,
                      error: encodeCbor(
                        encodeAttachTerminalSessionErrorValue({
                          type: "notFound",
                          message: "gone",
                        }),
                      ),
                    },
                  ]),
                );
                response.close();
                return;
              }
              if (!attach.screenSnapshots)
                throw new Error("Snapshots not requested");
            }
            if (controlFixture && request.payload) {
              attachRequests.push(
                decodeAttachTerminalSessionReqValue(
                  decodeCbor(request.payload),
                ),
              );
            }
            sendResumeEvent = (event) =>
              response.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseStreamChunk,
                    payload: encodeCbor(encodeTerminalEventValue(event)),
                  },
                ]),
              );
            disconnectTerminal = () => response.close();
            if (controlFixture) {
              const attached = sendResumeEvent;
              completeAttach = (outcome) => {
                const primaryAttachId =
                  outcome === "granted" ? "attach" : undefined;
                attached({
                  type: "attached",
                  attachId: "attach",
                  primaryAttachId,
                  session: { ...session, primaryAttachId },
                  controlResult:
                    outcome === "granted"
                      ? { type: "granted", primaryAttachId: "attach" }
                      : outcome === "rejected"
                        ? {
                            type: "rejected",
                            error: {
                              type: "invalidSize",
                              message: "Fixture refused terminal control",
                            },
                          }
                        : { type: "notAttempted" },
                });
              };
            } else if (startupQuery && request.payload) {
              const attach = decodeAttachTerminalSessionReqValue(
                decodeCbor(request.payload),
              );
              startup.cursor = attach.afterSeq;
              sendResumeEvent({
                type: "attached",
                attachId: "attach",
                primaryAttachId: "attach",
                controlResult: { type: "granted", primaryAttachId: "attach" },
                session: {
                  ...session,
                  cols: attach.viewportCols,
                  rows: attach.viewportRows,
                  latestOutputSeq: 1,
                  primaryAttachId: "attach",
                },
              });
              // The daemon snapshots the current viewport for an unspecified
              // cursor; only raw replay carries ConPTY's unanswered query.
              if (attach.afterSeq === 0) {
                sendResumeEvent({
                  type: "outputChunk",
                  seq: 1,
                  bytes: new TextEncoder().encode("\x1b[6n"),
                });
              } else {
                sendResumeEvent({
                  type: "screenSnapshot",
                  baseSeq: 1,
                  cols: 80,
                  rows: 24,
                  bytes: new Uint8Array(),
                });
              }
            } else {
              sendResumeEvent({
                type: "attached",
                attachId: "attach",
                session,
              });
            }
            updateTitle = () =>
              response.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseStreamChunk,
                    payload: encodeCbor(
                      encodeTerminalEventValue({
                        type: "titleChanged",
                        title: "Changed title",
                      }),
                    ),
                  },
                ]),
              );
          } else if (
            request.procId === ProcId.TakeTerminalControl &&
            controlFixture &&
            request.payload
          ) {
            const take = decodeTakeTerminalControlReqValue(
              decodeCbor(request.payload),
            );
            controlRequests.push(take);
            controlReplies.push(() => {
              response.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseUnaryOk,
                    payload: encodeCbor(
                      encodeTakeTerminalControlResValue({
                        primaryAttachId: take.attachId,
                      }),
                    ),
                  },
                ]),
              );
              response.close();
            });
          } else if (request.procId === ProcId.CloseTerminalSession) {
            rpcMetrics.closes++;
            response.enqueue(
              encodeReqResMessageSequence([
                { kind: ReqResMessageKind.ResponseUnaryOk },
              ]),
            );
            response.close();
          } else throw new Error(`Unexpected procedure ${request.procId}`);
        },
        close() {
          if (inputStream) {
            response.enqueue(
              encodeReqResMessageSequence([
                { kind: ReqResMessageKind.ResponseUnaryOk },
              ]),
            );
            response.close();
          }
        },
      }),
    };
  },
} as WebTransport;
const overrides = [
  override(rpcSessionBunja, () =>
    rpcSessionStub(
      lateCreate || resume || controlFixture || startupQuery
        ? {
            daemonInstanceId: instanceId,
            async waitForConnection(signal) {
              await reconnect?.promise;
              signal.throwIfAborted();
              return { transport, generation, signal: connection.signal };
            },
            webTransport: async () => {
              const wait = heldTransport;
              if (wait) {
                heldTransport = undefined;
                transportWaits++;
                await wait;
              }
              return transport;
            },
          }
        : {},
    ),
  ),
  override(workbenchTabBunja, () => {
    const [tab, setTab] = createSignal<WorkbenchTab | undefined>({
      id: "tab",
      machineId: "fixture",
      tool: "terminal",
      title: "Terminal",
      terminalLaunch: { command: "/bin/sh", args: [] },
      ...(resume || controlFixture
        ? { terminalSessionId: session.terminalSessionId }
        : {}),
    });
    return {
      paneId: () => "pane",
      openRelatedTab: unused,
      tabId: "tab",
      tab,
      active: createSignal(true)[0],
      dirty: createSignal(false)[0],
      focused,
      showClose: createSignal(false)[0],
      selectTab: unused,
      setDaemonClientDetailId: unused,
      setDaemonClientsPageOpen: unused,
      setDaemonManagementPage: unused,
      setProcessDetailPid: unused,
      setProcessPage: unused,
      setWindowDetailId: unused,
      setDirty: unused,
      setDesktopDisplayId: unused,
      setTerminalSessionSnapshot(snapshot) {
        setTab((current) =>
          current
            ? { ...current, terminalLastKnownTitle: snapshot.lastKnownTitle }
            : current,
        );
      },
      setTerminalSessionId(id) {
        rpcMetrics.tabWrites++;
        setTab((current) =>
          current ? { ...current, terminalSessionId: id } : current,
        );
      },
    };
  }),
];
function Fixture() {
  const machines = useBunja(machineStoreBunja);
  const selected = () =>
    machines()
      .machines()
      .find((m) => m.id === "fixture");
  const [shown, setShown] = createSignal(true);
  function selectMachine() {
    if (!machines().findMachine("fixture"))
      machines().addMachine({
        id: "fixture",
        name: "Fixture",
        baseUrl: "https://fixture.invalid:9012",
        clientId: "fixture",
        clientSecret: "fixture",
      });
  }
  return (
    <>
      <button onClick={selectMachine}>Select paired machine</button>
      <button onClick={() => machines().deleteMachine("fixture")}>
        Clear selection
      </button>
      <button onClick={() => setShown(false)}>Remove terminal</button>
      {resume && (
        <>
          <button
            onClick={() =>
              sendResumeEvent({
                type: "screenSnapshot",
                baseSeq: 5,
                cols: 80,
                rows: 24,
                bytes: Uint8Array.of(83),
              })
            }
          >
            Send snapshot
          </button>
          <button
            onClick={() =>
              sendResumeEvent({
                type: "outputChunk",
                seq: 6,
                bytes: Uint8Array.of(82),
              })
            }
          >
            Send output
          </button>
          <button onClick={() => disconnectTerminal()}>
            Disconnect terminal
          </button>
          <button
            onClick={() =>
              sendResumeEvent({
                type: "historyGap",
                nextSeq: 10,
                reconnect: true,
              })
            }
          >
            Lag terminal
          </button>
        </>
      )}
      <button onClick={() => updateTitle()}>Publish terminal title</button>
      <button onClick={() => completeCreate()}>Resolve pending creation</button>
      <button onClick={() => setShown(true)}>Remount terminal</button>
      <div style={{ width: `${width()}px`, height: "480px" }}>
        <MachineIdContext value={() => selected()?.id}>
          <MachineBaseUrlContext value={() => selected()?.baseUrl}>
            <Show when={shown()}>
              <TerminalTool />
            </Show>
          </MachineBaseUrlContext>
        </MachineIdContext>
      </div>
    </>
  );
}
render(
  () => (
    <TestBunjaStoreProvider overrides={overrides}>
      <MachineStorageContext value={() => memoryStorage}>
        <Fixture />
      </MachineStorageContext>
    </TestBunjaStoreProvider>
  ),
  document.getElementById("root")!,
);
