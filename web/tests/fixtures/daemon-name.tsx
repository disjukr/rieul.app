import "../../src/theme.css";
import "../../src/solid/scopes.ts";
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { bunja, override } from "bunja";
import { decodeCbor, encodeCbor } from "../../src/protocol/cbor.ts";
import {
  DaemonImageKind,
  ProcId,
  decodeGetDaemonImageReqValue,
  decodeSetDaemonImageReqValue,
  decodeSetDaemonNameReqValue,
  encodeDaemonImageInfoValue,
  encodeDaemonImageValue,
  encodeDaemonImageErrorValue,
  encodeClientsTableEventValue,
  encodeTerminalSessionsTableEventValue,
  encodeProcessesTableEventValue,
  encodeWindowsTableEventValue,
  encodeAvailableShellsTableEventValue,
  type DaemonImage,
  type DaemonImageInfo,
} from "../../src/protocol/generated/rpc.ts";
import { RpcErrorKind } from "../../src/protocol/generated/wire.ts";
import {
  ReqResMessageKind,
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
  type ReqResMessage,
} from "../../src/protocol/wire.ts";
import type { ConnectionState } from "../../src/state/types.ts";
import { MachineIdScope } from "../../src/state/machine-scopes.ts";
import {
  rpcSessionBunja,
  type DaemonInfoState,
} from "../../src/state/rpc-session.ts";
import View from "../../src/view/index.tsx";
import { TestBunjaStoreProvider } from "./bunja-store.tsx";
import { rpcSessionStub } from "../helpers/rpc-session.ts";
import mac from "../../../daemon/host/assets/icons/macos.svg?raw";
import windows from "../../../daemon/host/assets/icons/windows.svg?raw";

const params = new URLSearchParams(location.search);
const ids = ["studio", "mini", "build"];
const machines = ids.map((id, i) => ({
  id,
  baseUrl: "https://" + id + ".example.test:9012",
  name: ["Studio Mac", "Mac mini", "Build PC"][i],
  clientId: id,
  clientSecret: "fixture",
}));
if (!localStorage.getItem("rieul.machines.v1")) {
  localStorage.setItem("rieul.machines.v1", JSON.stringify(machines));
  localStorage.setItem(
    "rieul.expanded-machines.v1",
    JSON.stringify(["studio"]),
  );
  if (!params.has("list"))
    localStorage.setItem(
      "rieul.workbench.v2",
      JSON.stringify({
        activePaneId: "p1",
        panes: [
          {
            id: "p1",
            activeTabId: "t1",
            tabs: [
              {
                id: "t1",
                machineId: "studio",
                tool: "daemon",
                title: "Daemon",
              },
              { id: "t2", machineId: "build", tool: "daemon", title: "Daemon" },
            ],
          },
        ],
        layout: {
          rootId: "root",
          nodes: { root: { type: "leaf", id: "root", paneId: "p1" } },
        },
      }),
    );
}
const requests: string[] = [];
Object.assign(window, { imageRequests: requests });

const sessions = override(rpcSessionBunja, () => {
  const id = bunja.use(MachineIdScope) ?? "";
  const persisted = "name-" + id;
  const supported = params.has("old")
    ? []
    : [
        ProcId.SetDaemonName,
        ProcId.SubscribeDaemonImageInfo,
        ProcId.GetDaemonImage,
        ProcId.SetDaemonImage,
        ...(params.has("management")
          ? [ProcId.SubscribeWindows, ProcId.SubscribeProcesses]
          : []),
      ];
  function ready(): DaemonInfoState {
    return {
      phase: "ready",
      receivedAtMs: Date.now(),
      daemonInfo: {
        daemonName:
          localStorage.getItem(persisted) ??
          (id === "studio"
            ? undefined
            : machines.find((m) => m.id === id)?.name),
        os: id === "build" ? "Windows 11" : "macOS",
        instanceId: "fixture-" + id,
        version: "0.6.20",
        startedAtMs: Date.now() - 5000,
        serverTimeMs: Date.now(),
        supportedProcIds: supported,
      },
    };
  }
  const [connection, setConnection] = createSignal<ConnectionState>({
    phase: "reachable",
  });
  const [daemonInfo, setInfo] = createSignal<DaemonInfoState>(ready());
  const initial: DaemonImage = {
    type: "svg",
    data: new TextEncoder().encode(id === "build" ? windows : mac),
  };
  let icon: DaemonImage = initial;
  let photo: DaemonImage | undefined;
  const info: DaemonImageInfo = {
    iconIsBuiltIn: true,
    iconRevision: "built-in",
  };
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  let revision = 0;
  let holdPhoto = false;
  let loseAck = false;
  function notify() {
    for (const stream of streams)
      stream.enqueue(
        encodeReqResMessageSequence([
          {
            kind: ReqResMessageKind.ResponseStreamChunk,
            payload: encodeCbor(encodeDaemonImageInfoValue(info)),
          },
        ]),
      );
  }
  bunja.effect(() => {
    const update = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail.id !== id) return;
      if (detail.action === "holdPhoto") holdPhoto = true;
      if (detail.action === "loseAck") loseAck = true;
      if (detail.action === "offline") setInfo({ phase: "idle" });
      if (detail.action === "revoked")
        setInfo({ phase: "error", message: "revoked", needsPairing: true });
      if (detail.action === "recovering") {
        setConnection({
          phase: "offline",
          recovery: { since: Date.now(), attempt: 1, error: "disconnected" },
        });
        setInfo({ phase: "idle" });
      }
      if (detail.action === "online") {
        setInfo(ready());
        setConnection({ phase: "reachable" });
      }
      if (detail.action === "end") {
        for (const stream of streams) stream.close();
        streams.clear();
      }
      if (detail.action === "icon") {
        info.iconRevision = String(++revision);
        notify();
      }
      if (detail.action === "photo") {
        photo = { type: "jpeg", data: Uint8Array.from(detail.data) };
        info.photoRevision = String(++revision);
        notify();
      }
    };
    window.addEventListener("fixture-images", update);
    return () => window.removeEventListener("fixture-images", update);
  });
  const transport = {
    async createBidirectionalStream() {
      let reader!: ReadableStreamDefaultController<Uint8Array>;
      let pendingPhoto: string | undefined;
      function send(message: ReqResMessage) {
        reader.enqueue(encodeReqResMessageSequence([message]));
        if (
          message.kind === ReqResMessageKind.ResponseUnaryOk ||
          message.kind === ReqResMessageKind.ResponseUnaryError
        )
          reader.close();
      }
      return {
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            reader = controller;
          },
          cancel() {
            if (pendingPhoto) requests.push(id + " cancel " + pendingPhoto);
            streams.delete(reader);
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(bytes) {
            const [request] = decodeReqResMessageSequence(bytes);
            const proc = request.procId;
            const start = (value: Parameters<typeof encodeCbor>[0]) =>
              send({
                kind: ReqResMessageKind.ResponseStreamStart,
                payload: encodeCbor(value),
              });
            if (proc === ProcId.SubscribeDaemonImageInfo) {
              requests.push(id + " subscribe");
              streams.add(reader);
              return start(encodeDaemonImageInfoValue(info));
            }
            if (proc === ProcId.GetDaemonImage) {
              const { kind, revision } = decodeGetDaemonImageReqValue(
                decodeCbor(request.payload!),
              );
              const isIcon = kind === DaemonImageKind.Icon;
              requests.push(id + (isIcon ? " icon " : " photo ") + revision);
              if (!isIcon && holdPhoto) {
                holdPhoto = false;
                pendingPhoto = revision;
                return;
              }
              return send({
                kind: ReqResMessageKind.ResponseUnaryOk,
                payload: encodeCbor(
                  encodeDaemonImageValue(isIcon ? icon : photo!),
                ),
              });
            }
            if (proc === ProcId.SetDaemonName) {
              localStorage.setItem(
                persisted,
                decodeSetDaemonNameReqValue(decodeCbor(request.payload!)).name,
              );
              return send({ kind: ReqResMessageKind.ResponseUnaryOk });
            }
            if (proc === ProcId.SetDaemonImage) {
              const { kind, expectedRevision, change } =
                decodeSetDaemonImageReqValue(decodeCbor(request.payload!));
              const isIcon = kind === DaemonImageKind.Icon;
              const image =
                change.type === "replace" ? change.image : undefined;
              requests.push(
                id +
                  " save " +
                  (isIcon ? "icon " : "photo ") +
                  (image?.type ?? "clear"),
              );
              if (
                expectedRevision !==
                (isIcon ? info.iconRevision : info.photoRevision)
              ) {
                return send({
                  kind: ReqResMessageKind.ResponseUnaryError,
                  errorKind: RpcErrorKind.Method,
                  error: encodeCbor(
                    encodeDaemonImageErrorValue({
                      type: "conflict",
                      message: "Image changed",
                    }),
                  ),
                });
              }
              if (isIcon) {
                icon = image ?? initial;
                info.iconIsBuiltIn = !image;
                info.iconRevision = image ? String(++revision) : "built-in";
              } else {
                photo = image;
                info.photoRevision = image ? String(++revision) : undefined;
              }
              if (loseAck) {
                // The write committed. No notification or ack arrived on the old streams.
                loseAck = false;
                reader.error(
                  new Error("Connection lost before acknowledgement"),
                );
                return;
              }
              notify();
              return send({ kind: ReqResMessageKind.ResponseUnaryOk });
            }
            const empty = { type: "snapshot" as const, rows: [] };
            if (proc === ProcId.SubscribeClients)
              return start(encodeClientsTableEventValue(empty));
            if (proc === ProcId.SubscribeTerminalSessions)
              return start(encodeTerminalSessionsTableEventValue(empty));
            if (proc === ProcId.SubscribeWindows)
              return start(encodeWindowsTableEventValue(empty));
            if (proc === ProcId.SubscribeProcesses)
              return start(encodeProcessesTableEventValue(empty));
            if (proc === ProcId.SubscribeAvailableShells)
              return start(encodeAvailableShellsTableEventValue(empty));
            throw new Error("Unexpected fixture RPC " + proc);
          },
        }),
      };
    },
  } as unknown as WebTransport;
  return rpcSessionStub({
    daemonInfo,
    webTransport: async () => transport,
    connection,
    refreshDaemonInfo: async () => {
      setInfo(ready());
    },
  });
});
render(
  () => (
    <TestBunjaStoreProvider overrides={[sessions]}>
      <View />
    </TestBunjaStoreProvider>
  ),
  document.querySelector("#root")!,
);
