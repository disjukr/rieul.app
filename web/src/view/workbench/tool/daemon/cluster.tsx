import {
  ProcId,
  type ClusterHealth,
  type ClusterState,
} from "../../../../protocol/generated/rpc.ts";
import { getClusterHealth } from "../../../../protocol/generated/client.ts";
import {
  equalHead,
  hex,
  verifyHistory,
  type VerifiedCluster,
} from "../../../../cluster/trust.ts";
import { createSignal, createEffect, createMemo } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useBunja } from "bunja/solid";
import { workbenchBunja } from "../../../../state/workbench.ts";
import { rpcSessionBunja } from "../../../../state/rpc-session.ts";
import {
  machineBunja,
  machineStoreBunja,
} from "../../../../state/machine-store.ts";
import {
  createCluster,
  joinCluster,
  leaveCluster,
  cancelJoin,
  transferPrimary,
} from "../../../../cluster/manage.ts";
import {
  Alert,
  Button,
  Dialog,
  Presence,
  type PresenceBindings,
  root,
  Select,
} from "iu";

import { ClusterTopology } from "./cluster-topology.tsx";
import { daemonOverviewHeading } from "./overview-layout.tsx";
import { style, theme } from "../../../../zyzz.config.ts";
export function ClusterSection() {
  const workbench = useBunja(workbenchBunja);
  const session = useBunja(rpcSessionBunja),
    machines = useBunja(machineStoreBunja);
  const owner = useBunja(machineBunja);
  const [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal<string>(),
    [confirmation, setConfirmation] = createSignal<
      "create" | "join" | "leave" | "cancelJoin" | "transfer"
    >(),
    [source, setSource] = createSignal(""),
    [transferSelection, setTransferSelection] = createSignal<{
      mode: "active" | "sealed" | "awaitingActivation";
      admissionId: string;
      machineId: string;
    }>(),
    [verified, setVerified] = createSignal<VerifiedCluster>();
  createEffect(
    () => owner().machine()?.id,
    () => {
      setConfirmation(undefined);
      setError(undefined);
    },
  );
  const status = () => session().cluster();
  const supported = createMemo(() => status().supported);
  const state = () => status().state;
  let verification = 0;
  createEffect(
    () => status().record?.history,
    (history) => {
      const generation = ++verification;
      if (history)
        void verifyHistory(history)
          .then((value) => {
            if (generation === verification)
              setVerified((previous) =>
                previous && equalHead(previous.head, value.head)
                  ? previous
                  : value,
              );
          })
          .catch(() => {
            if (generation === verification) setVerified(undefined);
          });
      else setVerified(undefined);
    },
  );
  const memberState = () => {
    const value = state();
    return value?.type === "member" ? value : undefined;
  };
  const transition = () => memberState()?.primaryTransition.type;
  const topology = createMemo(() => {
    const current = memberState(),
      history = verified(),
      journal = status().record?.history;
    // The read-only state and signed history are fetched separately. A journal
    // can advance between the two reads, but both must describe the same cluster.
    if (
      !current ||
      !history ||
      !journal ||
      hex(current.head.clusterId) !== hex(history.head.clusterId) ||
      !equalHead(journal.head, history.head)
    )
      return undefined;
    return history;
  });
  const supportsHealth = createMemo(() => {
    const info = session().daemonInfo();
    return info.phase === "ready"
      ? info.daemonInfo.supportedProcIds.includes(ProcId.GetClusterHealth)
      : undefined;
  });
  const healthKey = createMemo(() => {
    const current = memberState(),
      snapshot = topology(),
      selected = owner().machine();
    return current && snapshot && selected && supportsHealth()
      ? JSON.stringify([
          selected.id,
          selected.baseUrl,
          hex(current.localAdmissionId),
          hex(snapshot.head.entryHash),
        ])
      : undefined;
  });
  const [probe, setProbe] = createSignal<{
    key: string;
    generation: number;
    state: "checking" | "ready" | "failed";
    report?: ClusterHealth;
  }>();
  let probeGeneration = 0;
  const currentProbe = () => {
    const current = probe();
    return current?.key === healthKey() ? current : undefined;
  };
  async function refreshHealth() {
    const key = healthKey();
    const current = currentProbe();
    if (
      !key ||
      (current?.state === "checking" && current.generation === probeGeneration)
    )
      return;
    const boundSession = session(),
      generation = ++probeGeneration;
    setProbe({ key, generation, state: "checking", report: current?.report });
    const relevant = () =>
      generation === probeGeneration && key === healthKey();
    try {
      const transport = await boundSession.webTransport();
      if (!relevant()) return;
      const report = await getClusterHealth(transport);
      if (!relevant()) return;
      const current = memberState(),
        snapshot = topology();
      if (
        !current ||
        !snapshot ||
        !equalHead(report.head, snapshot.head) ||
        hex(report.localAdmissionId) !== hex(current.localAdmissionId)
      ) {
        setProbe({ key, generation, state: "failed" });
        return;
      }
      setProbe({ key, generation, state: "ready", report });
    } catch {
      if (relevant()) setProbe({ key, generation, state: "failed" });
    }
  }
  createEffect(healthKey, (key) => {
    if (key)
      queueMicrotask(() => {
        if (key === healthKey()) void refreshHealth();
      });
    return () => {
      probeGeneration++;
    };
  });
  const health = createMemo(() => {
    const current = currentProbe();
    return (
      current?.state ?? (supportsHealth() === false ? "unsupported" : "unknown")
    );
  });
  function peerHealth(admissionId: string) {
    return currentProbe()?.report?.peers.find(
      (peer) => hex(peer.admissionId) === admissionId,
    )?.status.type;
  }
  function refreshTopology() {
    void Promise.allSettled([session().refreshCluster(), refreshHealth()]);
  }
  const transferTargets = createMemo(() =>
    machines()
      .machines()
      .filter((machine) => {
        const current = memberState(),
          snapshot = topology();
        if (
          !current ||
          !snapshot ||
          !equalHead(current.head, snapshot.head) ||
          !machine.cluster ||
          machine.cluster.id !== hex(current.head.clusterId) ||
          !snapshot.members.has(machine.cluster.admissionId)
        )
          return false;
        return transition() === "active"
          ? machine.cluster.admissionId !== hex(current.localAdmissionId)
          : machine.cluster.admissionId ===
              hex(current.head.primaryAdmissionId);
      }),
  );
  const canLeave = () => {
    const current = memberState(),
      snapshot = topology();
    return (
      current?.primaryTransition.type === "replica" &&
      Boolean(
        snapshot &&
          equalHead(current.head, snapshot.head) &&
          snapshot.members.has(hex(current.localAdmissionId)),
      )
    );
  };
  const transferTarget = (admissionId: string) =>
    transferTargets().find(
      (machine) => machine.cluster?.admissionId === admissionId,
    );
  const transferMode = () => transferSelection()?.mode;
  const confirmedTransferTarget = () => {
    const selection = transferSelection();
    if (!selection || selection.mode !== transition()) return undefined;
    const target = transferTarget(selection.admissionId);
    return target?.id === selection.machineId ? target : undefined;
  };
  function transferLabel(admissionId: string) {
    const mode = transition(),
      target = transferTarget(admissionId);
    if (!target || !mode || mode === "replica") return undefined;
    return mode === "active"
      ? `Transfer primary to ${target.name}`
      : `Resume primary activation on ${target.name}`;
  }
  function confirmTransfer(admissionId: string) {
    const mode = transition(),
      target = transferTarget(admissionId);
    if (!target || !mode || mode === "replica") return;
    setTransferSelection({ mode, admissionId, machineId: target.id });
    setConfirmation("transfer");
  }
  const candidates = () =>
    machines()
      .machines()
      .filter(
        (m) => m.id !== owner().machine()?.id && (m.cluster || m.clientSecret),
      );
  async function perform() {
    const action = confirmation();
    const targetId = owner().machine()?.id;
    if (!action || busy()) return;
    setBusy(true);
    setError(undefined);
    try {
      const transport = await session().webTransport();
      if (targetId !== owner().machine()?.id || action !== confirmation())
        return;
      let membership: ClusterState | undefined;
      if (action === "create") membership = await createCluster(transport);
      if (action === "join") {
        const selected = candidates().find((m) => m.id === source());
        if (!selected) throw new Error("Choose a cluster member");
        membership = await joinCluster(transport, selected);
      }
      if (action === "cancelJoin") {
        const selected = candidates().find((m) => m.id === source());
        if (!selected)
          throw new Error(
            "Choose a cluster member for removal synchronization",
          );
        await cancelJoin(transport, selected);
      }
      if (action === "leave") {
        if (!canLeave())
          throw new Error("This daemon can no longer leave the cluster");
        await leaveCluster(transport);
      }
      if (action === "transfer") {
        const selected = confirmedTransferTarget();
        if (!selected) throw new Error("Choose the verified transfer target");
        await transferPrimary(transport, selected);
      }
      if (targetId && membership?.type === "member") {
        const cluster = {
          id: hex(membership.head.clusterId),
          admissionId: hex(membership.localAdmissionId),
        };
        machines().updateMachine(targetId, (machine) => ({
          ...machine,
          cluster,
        }));
      }
      setConfirmation(undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await session().refreshCluster();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await session().refreshCluster();
    } finally {
      setBusy(false);
    }
  }
  return (
    <section {...styles.section()} aria-label="Cluster">
      {!topology() ? <h2 {...daemonOverviewHeading()}>Cluster</h2> : null}
      {!topology() || status().message !== "Cluster access is ready." ? (
        <p role="status">{status().message}</p>
      ) : null}
      {error() ? <Alert urgent>{error()}</Alert> : null}
      {supported() ? (
        <>
          {status().issues?.map((issue) => (
            <Alert urgent class={styles.identifier().class}>
              Unresolved cancellation for approval {hex(issue.grantId)}.{" "}
              {issue.requiresActiveMember
                ? "An active member must revoke it; the removed issuer cannot finish cancellation automatically."
                : "Primary cancellation is pending."}
            </Alert>
          ))}
          {topology() ? (
            <ClusterTopology
              history={topology()!}
              localAdmissionId={hex(memberState()!.localAdmissionId)}
              transition={
                equalHead(memberState()!.head, topology()!.head)
                  ? memberState()!.primaryTransition.type
                  : undefined
              }
              machines={machines().machines()}
              localMachine={owner().machine()}
              busy={busy()}
              canLeave={canLeave()}
              transferLabel={transferLabel}
              onOpenDaemon={(id) => workbench().openTab(id, { tool: "daemon" })}
              onTransfer={confirmTransfer}
              onLeave={() => setConfirmation("leave")}
              health={health()}
              peerHealth={peerHealth}
              onRefresh={refreshTopology}
            />
          ) : null}
          <div {...styles.actions()}>
            {state()?.type === "unaffiliated" || state()?.type === "removed" ? (
              <Button
                disabled={busy()}
                onClick={() => setConfirmation("create")}
              >
                Create cluster…
              </Button>
            ) : null}
            {state()?.type === "unaffiliated" ||
            state()?.type === "removed" ||
            state()?.type === "joining" ? (
              <Button
                disabled={busy() || !candidates().length}
                onClick={() => setConfirmation("join")}
              >
                {state()?.type === "joining"
                  ? "Resume joining…"
                  : "Join cluster…"}
              </Button>
            ) : null}
            {state()?.type === "joining" ||
            state()?.type === "removalPending" ? (
              <Button
                disabled={busy()}
                onClick={() => setConfirmation("cancelJoin")}
              >
                {state()?.type === "joining"
                  ? "Cancel joining…"
                  : "Finish join cleanup…"}
              </Button>
            ) : null}
            {!topology() ? (
              <Button
                disabled={busy()}
                onClick={() => void session().refreshCluster()}
              >
                Refresh cluster status
              </Button>
            ) : null}
          </div>
          <Presence when={confirmation()}>
            {(action, dialog) => (
              <ConfirmationFrame
                dialog={dialog}
                title={
                  action === "leave"
                    ? "Leave cluster"
                    : action === "transfer"
                      ? transferMode() === "active"
                        ? "Transfer primary"
                        : "Resume primary activation"
                      : undefined
                }
                busy={busy()}
                onClose={() => setConfirmation(undefined)}
              >
                {action === "transfer" ? (
                  <p {...styles.identifier()}>
                    {transferMode() === "active"
                      ? "Transfer membership management authority to"
                      : "Confirm durable activation of"}{" "}
                    {confirmedTransferTarget()?.name ?? "the selected daemon"}
                    {confirmedTransferTarget()
                      ? ` (${confirmedTransferTarget()!.baseUrl})`
                      : ""}
                    . Once sealed, the previous primary cannot resume writes. If
                    the target is offline, activation remains pending; there is
                    no automatic promotion.
                  </p>
                ) : action === "cancelJoin" ? (
                  <p>
                    Retire this pending join locally and ask the primary to
                    remove its admission. If the primary is offline, cleanup
                    remains pending and a late approval cannot activate this
                    join.
                  </p>
                ) : action === "leave" ? (
                  <p>
                    Removal must be confirmed by the primary. A primary must
                    transfer its role before leaving. Existing client grants are
                    not revoked by leaving.
                  </p>
                ) : (
                  <p>
                    Cluster members fully trust each other. Clients paired with
                    any member receive full access to all members after the
                    primary accepts their pairing. This daemon can belong to
                    only one cluster. Existing local pairings will be adopted
                    automatically.
                  </p>
                )}
                {action === "join" || action === "cancelJoin" ? (
                  <Select
                    native
                    label="Cluster member"
                    value={source()}
                    placeholder="Choose a member"
                    options={candidates().map((m) => ({
                      value: m.id,
                      label: m.name,
                    }))}
                    onValueChange={(id) => {
                      if (typeof id === "string") setSource(id);
                    }}
                  />
                ) : null}
                <div {...styles.actions()}>
                  <Button
                    disabled={busy()}
                    onClick={() => setConfirmation(undefined)}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant={
                      action === "leave" || action === "transfer"
                        ? "danger"
                        : "primary"
                    }
                    disabled={
                      busy() ||
                      (action === "transfer" && !confirmedTransferTarget()) ||
                      (action === "leave" && !canLeave()) ||
                      ((action === "join" || action === "cancelJoin") &&
                        !source())
                    }
                    onClick={() => void perform()}
                  >
                    {busy() ? "Working…" : "Confirm"}
                  </Button>
                </div>
              </ConfirmationFrame>
            )}
          </Presence>
        </>
      ) : null}
    </section>
  );
}
function ConfirmationFrame(props: {
  dialog: PresenceBindings;
  title?: string;
  busy: boolean;
  onClose: () => void;
  children: JSX.Element;
}) {
  return (
    <>
      {props.title ? (
        <Dialog
          {...props.dialog}
          title={props.title}
          class={root}
          closeLabel="Close dialog"
          onOpenChange={(open) => {
            if (!open && !props.busy) props.onClose();
          }}
        >
          <div {...styles.dialogBody()}>{props.children}</div>
        </Dialog>
      ) : (
        <div {...styles.confirm()}>{props.children}</div>
      )}
    </>
  );
}
namespace styles {
  export const identifier = style({ overflowWrap: "anywhere" });
  export const section = style({
    display: "grid",
    gap: "8px",
    minWidth: "0",
  });
  export const actions = style({
    display: "flex",
    flexWrap: "wrap",
    gap: "8px",
    selectors: { "&:empty": { display: "none" } },
  });
  export const confirm = style({
    display: "grid",
    gap: "12px",
    padding: "12px",
    border: `1px solid ${theme.borderSubtle}`,
  });
  export const dialogBody = style({
    display: "grid",
    gap: "12px",
  });
}
