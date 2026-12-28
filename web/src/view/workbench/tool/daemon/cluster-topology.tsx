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
import { Button, Card, StatusDot } from "iu";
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
  onOpenDaemon: (machineId: string) => void;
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
    const machine = node.machine;
    const local = () => node.admissionId === localId();
    const leaveBlocked = () => !props.canLeave || props.busy;
    const transfer = () => props.transferLabel(node.admissionId);
    const transition = () =>
      local() && props.transition === "sealed"
        ? "Management sealed"
        : local() && props.transition === "awaitingActivation"
          ? "Awaiting activation"
          : undefined;
    const status = createMemo(() => {
      const health = props.peerHealth(node.admissionId);
      if (props.health === "checking" && !health)
        return { label: "Checking", tone: "neutral" } as const;
      switch (health) {
        case "reachable":
          return { label: "Reachable", tone: "success" } as const;
        case "unreachable":
          return { label: "Unreachable", tone: "danger" } as const;
        case "unverified":
          return { label: "Identity not verified", tone: "warning" } as const;
        default:
          return { label: "Unknown", tone: "neutral" } as const;
      }
    });
    const content = () => (
      <>
        <span {...styles.icon()}>
          {machine ? (
            <MachineIcon machine={machine} size={22} />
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
            <StatusDot
              showLabel
              label={status().label}
              tone={status().tone}
              pulse={props.health === "checking"}
            />
          ) : null}
        </span>
      </>
    );
    return (
      <div
        {...styles.nodeGroup()}
        data-role={role}
        data-local={local() ? "true" : undefined}
      >
        <Card
          as={machine ? "button" : "div"}
          variant="glass"
          class={styles.card().class}
          aria-current={local() ? "true" : undefined}
          aria-label={
            machine ? `Open ${node.name} daemon in a new tab` : undefined
          }
          title={node.origin}
          onClick={machine ? () => props.onOpenDaemon(machine.id) : undefined}
        >
          <span {...styles.node()}>{content()}</span>
        </Card>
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
  // The actions share the card's row without nesting buttons.
  export const nodeGroup = style({
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) auto",
    minWidth: 0,
  });
  export const card = style({
    gridArea: "1 / 1 / 2 / -1",
    display: "grid",
    gridTemplateColumns: "subgrid",
  });
  export const nodeActions = style({
    gridArea: "1 / 2",
    alignSelf: "center",
    zIndex: 1,
    marginInline: "8px 0.75em",
    display: "flex",
    gap: "4px",
  });
  export const node = style({
    display: "flex",
    alignItems: "center",
    gap: "8px",
    minWidth: 0,
  });
  export const icon = style({
    display: "grid",
    placeItems: "center",
    flexShrink: 0,
  });
  export const labels = style({
    minWidth: 0,
    display: "grid",
    gap: "2px",
    fontSize: "12px",
    color: theme.textSecondary,
    selectors: {
      "& > strong": {
        fontSize: "13px",
        fontWeight: 600,
        color: theme.textPrimary,
      },
      "& > small": { fontSize: "inherit" },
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
