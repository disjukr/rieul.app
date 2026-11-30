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
import { IconButton } from "../../../ui/icon-button.tsx";

interface ClusterTopologyProps {
  history: VerifiedCluster;
  localAdmissionId: string;
  transition: ClusterPrimaryTransition["type"] | undefined;
  machines: Machine[];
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
  admissionId: string;
  name: string;
  origin: string;
}

export function ClusterTopology(props: ClusterTopologyProps) {
  const nodes = createMemo(() => {
    const clusterId = hex(props.history.head.clusterId);
    const configured = new Map<string, Machine>();
    for (const machine of props.machines)
      if (machine.cluster?.id === clusterId)
        configured.set(machine.cluster.admissionId, machine);
    return [...props.history.members].map(([admissionId, member]): Node => {
      const origin = endpoint(member.endpoint);
      const machine = configured.get(admissionId);
      return {
        admissionId,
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
    const local = () => node.admissionId === props.localAdmissionId;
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
      if (props.health === "checking") return "Checking";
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
          <Server size={18} aria-hidden="true" />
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
                <IconButton
                  tone="danger"
                  variant="soft"
                  className={styles.iconButton().class}
                  aria-label="Leave cluster"
                  disabled={leaveBlocked()}
                  onClick={props.onLeave}
                >
                  <Unlink size={16} aria-hidden="true" />
                </IconButton>
              </span>
            ) : null}
            {transfer() ? (
              <IconButton
                tone="danger"
                variant="soft"
                className={styles.iconButton().class}
                aria-label={transfer()!}
                title={transfer()}
                disabled={props.busy}
                onClick={() => props.onTransfer(node.admissionId)}
              >
                <ArrowUp size={16} aria-hidden="true" />
              </IconButton>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <figure {...styles.graph()} aria-label="Cluster topology">
      <figcaption {...styles.heading()}>
        <h3 {...styles.title()}>Cluster topology</h3>
        <div {...styles.headerActions()}>
          <span>
            {nodes().length} {nodes().length === 1 ? "daemon" : "daemons"}
          </span>
          <IconButton
            variant="ghost"
            className={styles.iconButton().class}
            aria-label="Refresh cluster status"
            title="Refresh cluster status"
            disabled={props.busy || props.health === "checking"}
            onClick={props.onRefresh}
          >
            <RefreshCw size={16} aria-hidden="true" />
          </IconButton>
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
      {replicas().length && props.health !== "unsupported" ? (
        <p {...styles.note()}>
          {props.health === "failed"
            ? "Health check did not complete."
            : "Checked from this daemon."}
        </p>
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
  export const title = style({
    margin: 0,
    fontSize: "1rem",
    fontWeight: 800,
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
  export const iconButton = style({ borderRadius: theme.radiusSm });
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
    background: theme.bgPrimary,
    border: `1px solid ${theme.borderSubtle}`,
    borderRadius: theme.radiusMd,
    selectors: {
      '&[data-local="true"]': {
        background: theme.accentSoft,
        borderColor: theme.accent,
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
