import { bunja } from "bunja";
import { createSignal } from "solid-js";
import { hex } from "../cluster/trust.ts";
import {
  ProcId,
  subscribeClusterPeerActivityProc,
  type ClusterPeerActivityEvent,
} from "../protocol/generated/rpc.ts";
import { connectionCoordinatorBunja } from "./connection-coordinator.ts";
import { subscribeRpc } from "./rpc-recovery.ts";
import type { Machine } from "./machines.ts";
import type { rpcSessionBunja } from "./rpc-session.ts";
import { recoveryOf } from "./types.ts";

interface Member {
  cluster: string;
  admission: string;
  name: string;
  since?: number;
  observer?: {
    instance: string;
    primary: boolean;
    events: (signal: AbortSignal) => AsyncIterable<ClusterPeerActivityEvent>;
  };
}
interface Observation {
  at: number;
  by: string;
  expedited?: number;
}
interface Watch {
  id: string;
  instance: string;
  controller: AbortController;
}

export class PeerActivity {
  private members = new Map<string, Member>();
  private watches = new Map<string, Watch>();
  private rejected = new Map<string, string>();
  private sequences = new Map<string, Map<string, number>>();
  private recent = new Map<string, Observation>();
  private revision = createSignal(0);
  private expedite: (id: string) => boolean;

  constructor(expedite: (id: string) => boolean) {
    this.expedite = expedite;
  }

  lastSeen(id: string) {
    this.revision[0]();
    return this.recent.get(id);
  }

  update(id: string, member?: Member) {
    const previous = this.members.get(id);
    if (
      previous?.cluster !== member?.cluster ||
      previous?.admission !== member?.admission ||
      previous?.since !== member?.since
    ) {
      if (this.recent.delete(id)) this.revision[1]((n) => n + 1);
    }
    if (
      previous?.cluster !== member?.cluster ||
      previous?.observer?.instance !== member?.observer?.instance
    ) {
      this.sequences.delete(id);
      this.rejected.delete(id);
    }
    if (member) this.members.set(id, member);
    else this.members.delete(id);
    if (previous && previous.cluster !== member?.cluster)
      this.reconcile(previous.cluster);
    if (member) this.reconcile(member.cluster);
  }

  private reconcile(cluster: string) {
    let recovering = false;
    let candidate:
      | { id: string; observer: NonNullable<Member["observer"]> }
      | undefined;
    for (const [id, m] of this.members) {
      if (m.cluster !== cluster) continue;
      if (m.since !== undefined) recovering = true;
      else if (
        m.observer &&
        this.rejected.get(id) !== m.observer.instance &&
        (!candidate || (!candidate.observer.primary && m.observer.primary))
      )
        candidate = { id, observer: m.observer };
    }
    const current = this.watches.get(cluster);
    if (current) {
      if (
        recovering &&
        current.id === candidate?.id &&
        current.instance === candidate.observer.instance
      )
        return;
      this.watches.delete(cluster);
      current.controller.abort();
    }
    if (!recovering || !candidate) return;
    const { id, observer } = candidate;
    const watch = {
      id,
      instance: observer.instance,
      controller: new AbortController(),
    };
    this.watches.set(cluster, watch);
    void this.listen(cluster, watch, observer);
  }

  private async listen(
    cluster: string,
    watch: Watch,
    observer: NonNullable<Member["observer"]>,
  ) {
    const { id, controller } = watch;
    const sequences = this.sequences.get(id) ?? new Map<string, number>();
    this.sequences.set(id, sequences);
    try {
      for await (const event of observer.events(controller.signal)) {
        if (controller.signal.aborted) return;
        for (const peer of event.type === "snapshot"
          ? event.peers
          : [event.peer]) {
          const admission = hex(peer.admissionId);
          if (
            peer.sequence <= (sequences.get(admission) ?? 0) ||
            peer.observedAgoMs < 0 ||
            peer.observedAgoMs > 10000
          )
            continue;
          sequences.set(admission, peer.sequence);
          const now = Date.now();
          const at = now - peer.observedAgoMs;
          for (const [target, m] of this.members) {
            if (
              m.cluster !== cluster ||
              m.admission !== admission ||
              m.since === undefined ||
              at < m.since
            )
              continue;
            const last = this.recent.get(target);
            if (last && at <= last.at) continue;
            // Ongoing replica sync says nothing about the browser's route.
            // Advance once, then only after a new gap in observations.
            let expedited = last?.expedited;
            if (
              (expedited === undefined ||
                (now - expedited >= 30000 && at - last!.at >= 8000)) &&
              this.expedite(target)
            )
              expedited = now;
            this.recent.set(target, {
              at,
              by: this.members.get(id)!.name,
              expedited,
            });
            this.revision[1]((n) => n + 1);
          }
        }
      }
    } catch {
      // subscribeRpc handles transient errors. A rejected subscription only
      // disqualifies this observer until its session changes.
    }
    if (controller.signal.aborted) return;
    this.rejected.set(id, watch.instance);
    this.reconcile(cluster);
  }
}

export const peerActivityBunja = bunja(() => {
  const coordinator = bunja.use(connectionCoordinatorBunja);
  return new PeerActivity((id) => coordinator.expedite(id, true));
});

export function activityMember(
  machine: Machine | undefined,
  rpc: ReturnType<typeof rpcSessionBunja.init>,
): Member | undefined {
  const binding = machine?.cluster;
  if (!binding || !machine || machine.detached) return;
  const connection = rpc.connection();
  const member: Member = {
    cluster: binding.id,
    admission: binding.admissionId,
    name: machine.name,
    since: recoveryOf(connection)?.since,
  };
  const info = rpc.daemonInfo();
  const state = rpc.cluster().state;
  if (
    connection.phase === "reachable" &&
    info.phase === "ready" &&
    info.daemonInfo.supportedProcIds.includes(
      ProcId.SubscribeClusterPeerActivity,
    ) &&
    state?.type === "member" &&
    hex(state.head.clusterId) === binding.id &&
    hex(state.localAdmissionId) === binding.admissionId
  ) {
    member.observer = {
      primary: hex(state.head.primaryAdmissionId) === binding.admissionId,
      instance: info.daemonInfo.instanceId,
      events: (signal) =>
        subscribeRpc(
          rpc,
          subscribeClusterPeerActivityProc,
          { clusterId: state.head.clusterId },
          signal,
        ),
    };
  }
  return member;
}
