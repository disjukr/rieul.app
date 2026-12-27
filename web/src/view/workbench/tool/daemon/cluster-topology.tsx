import { For, createMemo } from "solid-js";
import {
  endpoint,
  hex,
  type VerifiedCluster,
} from "../../../../cluster/trust.ts";
import type {
  ClusterPeerHealthStatus,
  ClusterPrimaryTransition,
} from "../../../../protocol/generated/rpc.ts";
import {
  inferMachineNameFromUrl,
  type Machine,
} from "../../../../state/machines.ts";
import {
  ArrowUp,
  RefreshCw,
  Server,
  Unlink,
} from "../../../../solid/icons.tsx";
import { style, theme } from "../../../../zyzz.config.ts";
import { Button } from "iu";
import { MachineIcon } from "../../../machine-icon.tsx";
import { daemonOverviewHeading } from "./overview-layout.tsx";

interface ClusterTopologyProps {
  history: VerifiedCluster;
  localAdmissionId: string;
  transition: ClusterPrimaryTransition["type"] | undefined;
  machines: Machine[];
  localMachine?: Machine;
  busy: boolean;
  canLeave: boolean;
  transferLabel: (admissionId: string) => string | undefined;
  onTransfer: (admissionId: string) => void;
  health: "checking" | "ready" | "failed" | "unsupported" | "unknown";
  peerHealth: (
    admissionId: string,
  ) => ClusterPeerHealthStatus["type"] | undefined;
  onRefresh: () => void;
  onLeave: () => void;
}

interface Node {
  machine?: Machine;
  admissionId: string;
  name: string;
  origin: string;
}

export function ClusterTopology(props: ClusterTopologyProps) {
  // Polling replaces the membership snapshot even when this ID stays the same.
  const localId = createMemo(() => props.localAdmissionId);
  const nodes = createMemo(() => {
    const clusterId = hex(props.history.head.clusterId);
    const configured = new Map<string, Machine>();
    for (const machine of props.machines)
      if (machine.cluster?.id === clusterId)
        configured.set(machine.cluster.admissionId, machine);
    return [...props.history.members].map(([admissionId, member]): Node => {
      const origin = endpoint(member.endpoint);
      const machine =
        admissionId === localId()
          ? (props.localMachine ?? configured.get(admissionId))
          : configured.get(admissionId);
      return {
        admissionId,
        machine,
        name: machine?.name ?? inferMachineNameFromUrl(origin),
        origin,
      };
    });
  });
  const primaryId = () => hex(props.history.head.primaryAdmissionId);
  const primary = () =>
    nodes().find((node) => node.admissionId === primaryId());
  const replicas = () =>
    nodes().filter((node) => node.admissionId !== primaryId());

  function renderNode(node: Node, role: "Primary" | "Replica") {
    const local = () => node.admissionId === localId();
    const leaveBlocked = () => !props.canLeave || props.busy;
    const transfer = () => props.transferLabel(node.admissionId);
    const transition = () =>
      local() && props.transition === "sealed"
        ? "Management sealed"
        : local() && props.transition === "awaitingActivation"
          ? "Awaiting activation"
          : undefined;
    const peerHealth = () => props.peerHealth(node.admissionId);
    const healthLabel = () => {
      if (props.health === "checking" && !peerHealth()) return "Checking";
      switch (peerHealth()) {
        case "reachable":
          return "Reachable";
        case "unreachable":
          return "Unreachable";
        case "unverified":
          return "Identity not verified";
        default:
          return "Unknown";
      }
    };
    const content = () => (
      <>
        <span {...styles.icon()}>
          {node.machine ? (
            <MachineIcon machine={node.machine} size={22} />
          ) : (
            <Server size={18} aria-hidden="true" />
          )}
        </span>
        <span {...styles.labels()}>
          <strong>{node.name}</strong>
          <small>
            {role}
            {local() ? " · This daemon" : ""}
            {transition() ? ` · ${transition()}` : ""}
          </small>
          {!local() && props.health !== "unsupported" ? (
            <span {...styles.healthChip()} data-health={peerHealth()}>
              {healthLabel()}
            </span>
          ) : null}
        </span>
      </>
    );
    return (
      <div
        {...styles.node()}
        data-role={role}
        data-local={local() ? "true" : undefined}
        title={node.origin}
      >
        {content()}
        {local() || transfer() ? (
          <div {...styles.nodeActions()}>
            {local() ? (
              <span
                title={
                  props.canLeave
                    ? "Leave cluster"
                    : "Transfer primary before leaving"
                }
              >
                <Button
                  variant="danger"
                  aria-label="Leave cluster"
                  disabled={leaveBlocked()}
                  onClick={props.onLeave}
                >
                  <Unlink size={16} aria-hidden="true" />
                </Button>
              </span>
            ) : null}
            {transfer() ? (
              <Button
                variant="danger"
                aria-label={transfer()!}
                title={transfer()}
                disabled={props.busy}
                onClick={() => props.onTransfer(node.admissionId)}
              >
                <ArrowUp size={16} aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <figure {...styles.graph()} aria-label="Cluster topology">
      <figcaption {...styles.heading()}>
        <h2 {...daemonOverviewHeading()}>Cluster topology</h2>
        <div {...styles.headerActions()}>
          <span>
            {nodes().length} {nodes().length === 1 ? "daemon" : "daemons"}
          </span>
          <Button
            variant="ghost"
            aria-label="Refresh cluster status"
            title="Refresh cluster status"
            disabled={props.busy || props.health === "checking"}
            onClick={props.onRefresh}
          >
            <RefreshCw size={16} aria-hidden="true" />
          </Button>
        </div>
      </figcaption>
      {primary() ? renderNode(primary()!, "Primary") : null}
      {replicas().length ? (
        <ol {...styles.branches()} aria-label="Replicas">
          <For each={replicas()}>
            {(node) => (
              <li {...styles.branch()}>
                <span {...styles.arrow()} aria-hidden="true" />
                {renderNode(node, "Replica")}
              </li>
            )}
          </For>
        </ol>
      ) : (
        <p {...styles.note()}>No replicas yet.</p>
      )}
      {replicas().length && props.health === "failed" ? (
        <p {...styles.note()}>Health check did not complete.</p>
      ) : null}
    </figure>
  );
}

namespace styles {
  export const healthChip = style({
    justifySelf: "start",
    padding: "1px 5px",
    marginTop: "2px",
    borderRadius: theme.radiusSm,
    background: theme.bgMuted,
    color: theme.textSecondary,
    fontSize: "11px",
    selectors: {
      '&[data-health="reachable"]': {
        background: theme.successSoft,
        color: theme.success,
      },
      '&[data-health="unreachable"], &[data-health="unverified"]': {
        background: theme.warningSoft,
        color: theme.textStrong,
      },
    },
  });
  export const graph = style({
    display: "grid",
    gap: "10px",
    minWidth: 0,
    margin: 0,
  });
  export const heading = style({
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "space-between",
    alignItems: "center",
    gap: "2px 12px",
    color: theme.textSecondary,
    fontSize: "12px",
  });
  export const headerActions = style({
    marginLeft: "auto",
    display: "flex",
    alignItems: "center",
    gap: "6px",
  });
  export const nodeActions = style({
    alignSelf: "flex-start",
    marginLeft: "auto",
    flexShrink: 0,
    display: "flex",
    gap: "4px",
  });
  export const node = style({
    display: "flex",
    alignItems: "center",
    gap: "8px",
    minWidth: 0,
    width: "100%",
    boxSizing: "border-box",
    padding: "8px",
    textAlign: "left",
    color: theme.textPrimary,
    background: "var(--workspace-card, var(--rieul-bg-primary))",
    border: `1px solid ${theme.borderLight}`,
    borderRadius: "0.5rem",
    selectors: {
      '&[data-local="true"]': {
        borderColor: theme.accent,
        "& > span:first-child": {
          background: theme.accentSoft,
          color: "var(--rieul-link)",
        },
      },
    },
  });
  export const icon = style({
    display: "grid",
    placeItems: "center",
    flexShrink: 0,
    width: "28px",
    height: "28px",
    borderRadius: theme.radiusSm,
    background: theme.bgHoverWeak,
    color: theme.textSecondary,
  });
  export const labels = style({
    minWidth: 0,
    display: "grid",
    overflowWrap: "anywhere",
    selectors: {
      "& > strong": { fontSize: "13px" },
      "& > small": { fontSize: "11px", color: theme.textSecondary },
    },
  });
  export const branches = style({
    margin: "-10px 0 0",
    padding: 0,
    listStyle: "none",
    display: "grid",
  });
  export const branch = style({
    position: "relative",
    minWidth: 0,
    padding: "10px 0 0 38px",
    selectors: {
      "&::before": {
        content: '""',
        pointerEvents: "none",
        position: "absolute",
        left: "22px",
        top: "0",
        height: "100%",
        borderLeft: `1px solid ${theme.borderMedium}`,
      },
      "&:last-child::before": { height: "calc(50% + 5px)" },
    },
  });
  export const arrow = style({
    position: "absolute",
    pointerEvents: "none",
    top: "calc(50% + 5px)",
    left: "22px",
    width: "13px",
    borderTop: `1px solid ${theme.borderMedium}`,
    selectors: {
      "&::after": {
        content: '""',
        position: "absolute",
        right: "0",
        top: "-3px",
        width: "5px",
        height: "5px",
        borderTop: `1px solid ${theme.borderMedium}`,
        borderRight: `1px solid ${theme.borderMedium}`,
        transform: "rotate(45deg)",
      },
    },
  });
  export const note = style({
    margin: 0,
    color: theme.textSecondary,
    fontSize: "11px",
    overflowWrap: "anywhere",
  });
}
