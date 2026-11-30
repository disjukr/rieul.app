// Real view and Bunja scopes; signed synthetic history and offline transports only.
import { render } from "@solidjs/web";
import { BunjaStoreProvider, useBunja } from "bunja/solid";
import "../../src/solid/scopes";
import "../../src/theme.css";
import View from "../../src/view/index.tsx";
import { machineStoreBunja } from "../../src/state/machine-store.ts";
import { fixture, id, concat } from "../helpers/cluster-history.ts";
import { hex } from "../../src/cluster/trust.ts";
import { installClusterRecoveryFixture } from "./cluster-pairing-recovery.ts";
const machines = JSON.parse(localStorage.getItem("rieul.machines.v1")!);
const recovery = new URL(location.href).searchParams.get("recovery");
machines[0].baseUrl = recovery
  ? "https://member.test:443"
  : "https://root.test:443";
machines[0].clientId = "fixture";
machines[0].clientSecret = "fixture";
localStorage.setItem("rieul.machines.v1", JSON.stringify(machines));
const history = await fixture();
await history.admit();
await history.adopt();
const record = {
  id: hex(history.history.head.clusterId),
  privateKey: history.client.private,
  publicKey: history.client.public,
  grantId: id(5),
  history: history.history,
};
const detachedHistory =
  recovery === "detached"
    ? await history.append([1, id(3)], concat(new Uint8Array([1]), id(3)))
    : undefined;
const metrics = recovery
  ? await installClusterRecoveryFixture(
      record,
      history,
      recovery === "bad-key",
      detachedHistory,
    )
  : undefined;
export interface ClusterLifetimeFixture {
  poll(): Promise<void>;
  addExistingPairing(): void;
  recoveryMetrics():
    | {
        challenges: number;
        proofRequests: number;
        localPairings: number;
        detachedProofs: number;
      }
    | undefined;
  rename(): void;
  removeSelectedShortcut(): void;
  removeMember(): Promise<void>;
}
declare global {
  interface Window {
    clusterFixture: ClusterLifetimeFixture;
  }
}
function Fixture() {
  const store = useBunja(machineStoreBunja);
  Object.assign(window, {
    clusterFixture: {
      recoveryMetrics: () => metrics,
      addExistingPairing: () => {
        store().addMachine({
          id: "direct-member",
          name: "My Windows PC",
          baseUrl: "https://member.test",
          clientId: "fixture",
          clientSecret: "fixture",
        });
        store().selectMachine("A");
      },
      poll: () =>
        store().applyCluster(
          {
            ...record,
            history: detachedHistory ? record.history : history.history,
          },
          recovery ? undefined : "A",
          recovery ? undefined : hex(id(2)),
        ),
      removeMember: async () => {
        await history.append([1, id(3)], concat(new Uint8Array([1]), id(3)));
      },
      rename: () =>
        store().updateMachine("A", (m) => ({ ...m, name: "Renamed" })),
      removeSelectedShortcut: () => store().deleteSelectedMachine(),
    },
  });
  return <View />;
}
render(
  () => (
    <BunjaStoreProvider>
      <Fixture />
    </BunjaStoreProvider>
  ),
  document.getElementById("root")!,
);
