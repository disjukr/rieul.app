import "../../src/solid/scopes.ts";
import "../../src/theme.css";
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { override, type Bunja } from "bunja";
import { TestBunjaStoreProvider } from "./bunja-store.tsx";
import { rpcSessionStub } from "../helpers/rpc-session.ts";
import { concat, fixture, id } from "../helpers/cluster-history.ts";
import { hex } from "../../src/cluster/trust.ts";
import { encodeCbor, decodeCbor } from "../../src/protocol/cbor.ts";
import {
  ProcId,
  decodeRevokeClusterClientGrantReqValue,
  encodeClientsTableEventValue,
  encodeClusterHistoryValue,
  encodeClusterJournalEntryValue,
  encodeClusterStateValue,
  encodeTerminalSessionsTableEventValue,
  type ClientInfo,
  type TerminalSessionInfo,
} from "../../src/protocol/generated/rpc.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
  ReqResMessageKind,
} from "../../src/protocol/wire.ts";
import { DaemonTool } from "../../src/view/workbench/tool/daemon/index.tsx";
import {
  rpcSessionBunja,
  type DaemonInfoState,
} from "../../src/state/rpc-session.ts";
import {
  workbenchBunja,
  workbenchTabBunja,
  type WorkbenchTab,
} from "../../src/state/workbench.ts";
import type { ClusterStatus } from "../../src/cluster/connection.ts";

type Model<T> = T extends Bunja<infer Value> ? Value : never;

const journal = await fixture();
await journal.admit();
await journal.adopt();
await journal.label("Chrome on Windows");
function clusterStatus(): ClusterStatus {
  const { history } = journal;
  return {
    supported: true,
    message: "Cluster access is ready.",
    state: {
      type: "member",
      genesis: history.genesis,
      head: history.head,
      localAdmissionId: id(2),
      members: [],
      primaryTransition: { type: "active" },
    },
    record: {
      id: hex(history.head.clusterId),
      publicKey: journal.client.public,
      privateKey: journal.client.private,
      history,
      grantId: id(5),
    },
  };
}
const [status, setStatus] = createSignal(clusterStatus());
const [tab, setTab] = createSignal<WorkbenchTab>({
  tool: "daemon",
  title: "Daemon",
  id: "daemon",
});
const direct: ClientInfo = {
  clientId: "direct",
  label: "Firefox",
  createdAtUnix: 100,
  expiresAtUnix: 200,
};
const admission = hex(id(2));
const cluster = hex(journal.history.head.clusterId);
const grant = hex(id(5));
const session = (
  creatorClientId: string,
  command: string,
): TerminalSessionInfo => ({
  creatorClientId,
  terminalSessionId: command,
  launch: { command, args: [] },
  createdAtMs: 1000,
  cols: 80,
  rows: 24,
  latestOutputSeq: 0,
});
const sessions = [
  session("direct", "direct-shell"),
  session(
    "cluster:" + cluster + ":" + admission + ":" + grant,
    "cluster-shell",
  ),
  session(
    "cluster:" + cluster + ":" + hex(id(3)) + ":" + grant,
    "wrong-daemon-shell",
  ),
  session(
    "cluster:" + cluster + ":" + admission + ":" + hex(id(6)),
    "wrong-grant-shell",
  ),
];
const revoked: string[] = [];
const opened: string[] = [];
let clients: ReadableStreamDefaultController<Uint8Array> | undefined;
function localSnapshot(count = 1) {
  const rows = Array.from({ length: count }, (_, index) =>
    index === 0
      ? direct
      : {
          ...direct,
          clientId: `direct-${index}`,
          label: `Client ${index + 1}`,
        },
  );
  clients?.enqueue(
    encodeReqResMessageSequence([
      {
        kind: ReqResMessageKind.ResponseStreamChunk,
        payload: encodeCbor(
          encodeClientsTableEventValue({
            type: "snapshot",
            rows,
          }),
        ),
      },
    ]),
  );
}
const transport = {
  async createBidirectionalStream() {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    return {
      readable: new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      }),
      writable: new WritableStream<Uint8Array>({
        async write(bytes) {
          const [request] = decodeReqResMessageSequence(bytes);
          function reply(
            kind:
              | ReqResMessageKind.ResponseStreamStart
              | ReqResMessageKind.ResponseUnaryOk,
            payload: Uint8Array,
          ) {
            controller.enqueue(
              encodeReqResMessageSequence([{ kind, payload }]),
            );
            if (kind === ReqResMessageKind.ResponseUnaryOk) controller.close();
          }
          switch (request.procId) {
            case ProcId.SubscribeClients:
              clients = controller;
              reply(
                ReqResMessageKind.ResponseStreamStart,
                encodeCbor(
                  encodeClientsTableEventValue({
                    type: "snapshot",
                    rows: [direct],
                  }),
                ),
              );
              break;
            case ProcId.SubscribeTerminalSessions:
              reply(
                ReqResMessageKind.ResponseStreamStart,
                encodeCbor(
                  encodeTerminalSessionsTableEventValue({
                    type: "snapshot",
                    rows: sessions,
                  }),
                ),
              );
              break;
            case ProcId.GetClusterState:
              reply(
                ReqResMessageKind.ResponseUnaryOk,
                encodeCbor(encodeClusterStateValue(clusterStatus().state!)),
              );
              break;
            case ProcId.ReadClusterHistory:
              reply(
                ReqResMessageKind.ResponseUnaryOk,
                encodeCbor(encodeClusterHistoryValue(journal.history)),
              );
              break;
            case ProcId.RevokeClusterClientGrant: {
              const revoke = decodeRevokeClusterClientGrantReqValue(
                decodeCbor(request.payload!),
              );
              revoked.push(hex(revoke.grantId));
              const updated = await journal.append(
                [4, revoke.grantId],
                concat(new Uint8Array([4]), revoke.grantId),
              );
              reply(
                ReqResMessageKind.ResponseUnaryOk,
                encodeCbor(
                  encodeClusterJournalEntryValue(updated.entries.at(-1)!),
                ),
              );
              break;
            }
            default:
              throw new Error("Unexpected RPC: " + request.procId);
          }
        },
      }),
    };
  },
} as unknown as WebTransport;

Object.assign(window, {
  clientDetailFixture: { localSnapshot, revoked, opened, grant },
});
localStorage.setItem(
  "rieul.machines.v1",
  JSON.stringify([
    {
      id: "detail-local",
      name: "Mac Studio",
      baseUrl: "https://root.test",
      cluster: { id: cluster, admissionId: admission },
    },
    {
      id: "detail-issuer",
      name: "Windows mini PC",
      baseUrl: "https://member.test",
      cluster: { id: cluster, admissionId: hex(id(3)) },
    },
  ]),
);
localStorage.setItem("rieul.selected-machine-id.v1", "detail-local");

render(
  () => (
    <TestBunjaStoreProvider
      overrides={[
        override(rpcSessionBunja, () =>
          rpcSessionStub({
            cluster: status,
            daemonInfo: createSignal<DaemonInfoState>({
              phase: "ready",
              daemonInfo: {
                instanceId: "fixture",
                os: "macos",
                version: "0.6.35",
                supportedProcIds: [],
                startedAtMs: 0,
                serverTimeMs: 0,
              },
              receivedAtMs: 0,
            })[0],
            webTransport: async () => transport,
            refreshCluster: async () => {
              setStatus(clusterStatus());
            },
          }),
        ),
        override(
          workbenchTabBunja,
          () =>
            ({
              tab,
              setDaemonClientDetailId: (daemonClientDetailId?: string) =>
                setTab((previous) => ({ ...previous, daemonClientDetailId })),
              setDaemonClientsPageOpen: (daemonClientsPageOpen: boolean) =>
                setTab((previous) => ({ ...previous, daemonClientsPageOpen })),
            }) as unknown as Model<typeof workbenchTabBunja>,
        ),
        override(
          workbenchBunja,
          () =>
            ({
              openTerminalTab: (session: { terminalSessionId: string }) =>
                opened.push(session.terminalSessionId),
            }) as unknown as Model<typeof workbenchBunja>,
        ),
      ]}
    >
      <DaemonTool />
    </TestBunjaStoreProvider>
  ),
  document.getElementById("root")!,
);
