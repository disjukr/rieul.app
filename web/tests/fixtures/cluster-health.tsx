import { MachineProvider } from "../../src/state/machine.tsx";
import "../../src/solid/scopes.ts";
import "../../src/theme.css";
import { root } from "iu";
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { override } from "bunja";
import { TestBunjaStoreProvider } from "./bunja-store.tsx";
import { rpcSessionStub } from "../helpers/rpc-session.ts";
import { fixture, id } from "../helpers/cluster-history.ts";
import { hex } from "../../src/cluster/trust.ts";
import { encodeCbor } from "../../src/protocol/cbor.ts";
import {
  encodeClusterHealthValue,
  ProcId,
  type ClusterPeerHealthStatus,
} from "../../src/protocol/generated/rpc.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
  ReqResMessageKind,
} from "../../src/protocol/wire.ts";
import { ClusterSection } from "../../src/view/workbench/tool/daemon/cluster.tsx";
import {
  rpcSessionBunja,
  type DaemonInfoState,
} from "../../src/state/rpc-session.ts";
import type { ClusterStatus } from "../../src/cluster/connection.ts";

const f = await fixture();
await f.admit();
const { history } = f;
const clusterId = hex(history.head.clusterId);
const [info, setInfo] = createSignal<DaemonInfoState>({
  phase: "ready",
  receivedAtMs: 0,
  daemonInfo: {
    instanceId: "cluster-health-fixture",
    version: "fixture",
    os: "fixture",
    supportedProcIds: [],
    startedAtMs: 0,
    serverTimeMs: 0,
  },
});
const status: ClusterStatus = {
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
    id: clusterId,
    publicKey: f.client.public,
    privateKey: f.client.private,
    history,
  },
};
let result: ClusterPeerHealthStatus = { type: "reachable" };
let pending: PromiseWithResolvers<void> | undefined;
let wrongReporter = false;
const calls = { membership: 0, health: 0 };
Object.assign(window, {
  healthFixture: {
    calls,
    enable() {
      const current = info();
      if (current.phase === "ready")
        setInfo({
          ...current,
          daemonInfo: {
            ...current.daemonInfo,
            supportedProcIds: [ProcId.GetClusterHealth],
          },
        });
    },
    result(type: ClusterPeerHealthStatus["type"]) {
      result = { type };
    },
    pause() {
      pending = Promise.withResolvers<void>();
    },
    resume() {
      pending?.resolve();
      pending = undefined;
    },
    wrongReporter() {
      wrongReporter = true;
    },
  },
});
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
          if (request.procId !== ProcId.GetClusterHealth)
            throw new Error("Expected only a health read");
          calls.health++;
          if (pending) await pending.promise;
          controller.enqueue(
            encodeReqResMessageSequence([
              {
                kind: ReqResMessageKind.ResponseUnaryOk,
                payload: encodeCbor(
                  encodeClusterHealthValue({
                    head: history.head,
                    localAdmissionId: id(wrongReporter ? 3 : 2),
                    peers: [{ admissionId: id(3), status: result }],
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
} as unknown as WebTransport;

localStorage.setItem(
  "rieul.machines.v1",
  JSON.stringify([
    {
      id: "health-local",
      name: "Mac Studio",
      iconSlot: 2,
      baseUrl: "https://root.test",
      cluster: { id: clusterId, admissionId: hex(id(2)) },
    },
    {
      id: "health-peer",
      name: "Replica server",
      baseUrl: "https://replica.test",
      iconSlot: 5,
      cluster: { id: clusterId, admissionId: hex(id(3)) },
    },
  ]),
);
render(
  () => (
    <TestBunjaStoreProvider
      overrides={[
        override(rpcSessionBunja, () =>
          rpcSessionStub({
            daemonInfo: info,
            cluster: () => status,
            webTransport: async () => transport,
            refreshCluster: async () => {
              calls.membership++;
            },
          }),
        ),
      ]}
    >
      <MachineProvider id="health-local">
        <div class={root}>
          <ClusterSection />
        </div>
      </MachineProvider>
    </TestBunjaStoreProvider>
  ),
  document.getElementById("root")!,
);
