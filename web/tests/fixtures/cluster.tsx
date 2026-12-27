import { MachineProvider } from "../../src/state/machine.tsx";
import "../../src/solid/scopes.ts";
import { root } from "iu";
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { useBunja } from "bunja/solid";
import { override } from "bunja";
import { TestBunjaStoreProvider } from "./bunja-store.tsx";
import { rpcSessionStub } from "../helpers/rpc-session.ts";
import { rpcSessionBunja } from "../../src/state/rpc-session.ts";
import { machineStoreBunja } from "../../src/state/machine-store.ts";
import { ClusterSection } from "../../src/view/workbench/tool/daemon/cluster.tsx";
import { ClientsSection } from "../../src/view/workbench/tool/daemon/index.tsx";
import { useClusterClientRows } from "../../src/view/workbench/tool/daemon/cluster-client-rows.ts";
import type { ClusterStatus } from "../../src/cluster/connection.ts";
import "../../src/theme.css";
import { fixture, id } from "../helpers/cluster-history.ts";
import { hex } from "../../src/cluster/trust.ts";
const [status, setStatus] = createSignal<ClusterStatus>({
  supported: true,
  state: { type: "unaffiliated" },
  message: "Not in a cluster.",
});
const counters = { refreshCount: 0, mutationAttempts: 0 };
const localRemovals: string[] = [];
Object.assign(window, {
  clusterFixture: {
    counters,
    localRemovals,
    async management(
      transition: "active" | "sealed" | "awaitingActivation" | "replica",
      label?: string,
    ) {
      const f = await fixture();
      await f.admit();
      await f.adopt();
      if (label !== undefined) await f.label(label);
      const history = f.history;
      setStatus({
        supported: true,
        message: "Cluster access is ready.",
        state: {
          type: "member",
          genesis: history.genesis,
          head: history.head,
          localAdmissionId: id(transition === "replica" ? 3 : 2),
          members: [],
          primaryTransition: { type: transition },
        },
        record: {
          id: hex(history.head.clusterId),
          publicKey: f.client.public,
          privateKey: f.client.private,
          history,
          grantId: id(5),
        },
      });
    },
    repeatMembership() {
      setStatus((current) => structuredClone(current));
    },
    corruptMembership() {
      const current = structuredClone(status());
      if (!current.record?.history) throw new Error("fixture needs a journal");
      current.record.history.head.entryHash[0] ^= 1;
      setStatus(current);
    },
    unresolved() {
      setStatus({
        supported: true,
        message: "This node was removed from its cluster.",
        state: { type: "removed", clusterId: id(1), admissionId: id(2) },
        issues: [
          {
            clusterId: id(1),
            grantId: id(5),
            expiresAtUnix: 2_000_000_000,
            requiresActiveMember: true,
          },
        ],
      });
    },
    unsupported() {
      setStatus({
        supported: false,
        message:
          "Cluster enrollment is not supported by this daemon. Windows enrollment is currently unavailable.",
      });
    },
  },
});
function TopologyFixture() {
  const store = useBunja(machineStoreBunja);
  Object.assign(window, {
    setTopologyMachine() {
      const clusterId = status().record?.id;
      if (!clusterId) throw new Error("fixture needs cluster membership");
      store().addMachine({
        id: "test-replica",
        name: "Windows lab",
        baseUrl: "https://member.test",
        cluster: { id: clusterId, admissionId: hex(id(3)) },
      });
    },
  });
  return <ClusterSection />;
}
function ClientsFixture() {
  return (
    <ClientsSection
      cluster={useClusterClientRows()}
      clientsState={{
        phase: "ready",
        clients: [
          {
            label: "Firefox",
            clientId: "direct",
            createdAtUnix: 100,
            expiresAtUnix: 200,
          },
        ],
      }}
      onOpenClient={() => {}}
      onRemoveClient={async (id) => {
        localRemovals.push(id);
      }}
    />
  );
}
render(
  () => (
    <TestBunjaStoreProvider
      overrides={[
        override(rpcSessionBunja, () =>
          rpcSessionStub({
            cluster: status,
            refreshCluster: async () => {
              counters.refreshCount++;
            },
            webTransport: async () => {
              counters.mutationAttempts++;
              throw new Error("unexpected transport from presentation fixture");
            },
          }),
        ),
      ]}
    >
      <MachineProvider id="local">
        <div class={root}>
          <TopologyFixture />
        </div>
        <ClientsFixture />
      </MachineProvider>
    </TestBunjaStoreProvider>
  ),
  document.getElementById("root")!,
);
