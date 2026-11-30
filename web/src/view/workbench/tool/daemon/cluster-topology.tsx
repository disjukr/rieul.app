import { For, createMemo } from "solid-js";
import {
  endpoint,
  hex,
  type VerifiedCluster,
} from "../../../../cluster/trust.ts";
import type { ClusterPrimaryTransition } from "../../../../protocol/generated/rpc.ts";
import {
  inferMachineNameFromUrl,
  type Machine,
} from "../../../../state/machines.ts";
import { Server } from "../../../../solid/icons.tsx";
import { style, theme } from "../../../../zyzz.config.ts";

interface ClusterTopologyProps {
  history: VerifiedCluster;
  localAdmissionId: string;
  transition: ClusterPrimaryTransition["type"] | undefined;
  machines: Machine[];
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
    const transition = () =>
      local() && props.transition === "sealed"
        ? "Management sealed"
        : local() && props.transition === "awaitingActivation"
          ? "Awaiting activation"
          : undefined;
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
        </span>
      </>
    );
    return (
      <div
        {...styles.node()}
        data-role={role}
        data-local={local() || undefined}
        title={node.origin}
      >
        {content()}
      </div>
    );
  }

  return (
    <figure {...styles.graph()} aria-label="Cluster topology">
      <figcaption {...styles.heading()}>
        <strong>Cluster topology</strong>
        <span>
          {nodes().length} {nodes().length === 1 ? "daemon" : "daemons"}
        </span>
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
      <p {...styles.note()}>
        Arrows show signed membership relationships, not live network links.
      </p>
    </figure>
  );
}

namespace styles {
  export const graph = style({
    display: "grid",
    gap: "10px",
    minWidth: 0,
    maxWidth: "540px",
    margin: 0,
    padding: "12px",
    border: `1px solid ${theme.borderSubtle}`,
    borderRadius: theme.radiusLg,
    background: theme.bgSubtle,
  });
  export const heading = style({
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "space-between",
    gap: "2px 12px",
    color: theme.textSecondary,
    fontSize: "12px",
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
      '&[data-role="Primary"]': { background: theme.accentSoft },
      '&[data-local="true"]': { borderColor: theme.accent },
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
    color: theme.accent,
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
