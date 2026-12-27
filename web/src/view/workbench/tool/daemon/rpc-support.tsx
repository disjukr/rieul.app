import { createMemo, createSignal } from "solid-js";
import { style, theme } from "../../../../zyzz.config.ts";
import { procs } from "../../../../protocol/generated/rpc.ts";
import {
  summarizeRpcSupport,
  type RpcCategoryId,
} from "../../../../protocol/rpc-support.ts";
import { ChevronRight } from "../../../../solid/icons.tsx";
import { Button, Card, SearchField, StatusDot } from "iu";
import { daemonOverviewHeading } from "./overview-layout.tsx";

export function RpcSupportOverview(props: {
  supportedProcIds?: readonly number[];
  onOpenDetails: () => void;
}) {
  const aggregate = createMemo(() => {
    const { known, categories } = summarizeRpcSupport(props.supportedProcIds);
    const total = categories.reduce((sum, category) => sum + category.total, 0);
    const supported = known
      ? categories.reduce((sum, category) => sum + (category.supported ?? 0), 0)
      : undefined;
    return { total, supported };
  });
  return (
    <section {...styles.section()} aria-label="RPC support">
      <h2 {...daemonOverviewHeading()}>RPC support</h2>
      <Card variant="glass">
        <div {...styles.overview()}>
          <RpcSupportDonut
            total={aggregate().total}
            supported={aggregate().supported}
          />
          <div {...styles.counts()}>
            <strong>
              {aggregate().supported === undefined
                ? "Support unknown"
                : aggregate().supported +
                  " of " +
                  aggregate().total +
                  " RPCs supported"}
            </strong>
            <span>
              {aggregate().supported === undefined
                ? aggregate().total + " RPCs known to this client"
                : "Out of the RPCs known to this client"}
            </span>
            <Button
              class={styles.detailsButton().class}
              onClick={props.onOpenDetails}
            >
              View RPC details
              <ChevronRight size={13} />
            </Button>
          </div>
        </div>
      </Card>
    </section>
  );
}

function RpcSupportDonut(props: { total: number; supported?: number }) {
  const percent = createMemo(() =>
    props.supported === undefined || !props.total
      ? undefined
      : (props.supported / props.total) * 100,
  );
  return (
    <div {...styles.donut()} aria-hidden="true">
      <svg viewBox="0 0 100 100" {...styles.svg()}>
        <circle
          cx="50"
          cy="50"
          r="40"
          fill="none"
          stroke={theme.borderLight}
          stroke-width="9"
        />
        {percent() !== undefined && percent()! > 0 ? (
          <circle
            cx="50"
            cy="50"
            r="40"
            fill="none"
            stroke={theme.accent}
            stroke-width="9"
            pathLength="100"
            stroke-dasharray={percent() + " 100"}
            transform="rotate(-90 50 50)"
          />
        ) : null}
      </svg>
      <span {...styles.percent()}>
        {percent() === undefined ? "?" : Math.round(percent()!) + "%"}
      </span>
    </div>
  );
}

type RpcSupportCategory = ReturnType<
  typeof summarizeRpcSupport
>["categories"][number];

export function RpcSupportSection(props: {
  supportedProcIds?: readonly number[];
  categoryId?: RpcCategoryId;
  onOpenCategory: (id: RpcCategoryId) => void;
}) {
  const support = createMemo(() => summarizeRpcSupport(props.supportedProcIds));
  const category = createMemo(() =>
    support().categories.find(({ id }) => id === props.categoryId),
  );
  return (
    <>
      {category() ? (
        <RpcSupportCategoryPage
          category={category()!}
          known={support().known}
        />
      ) : (
        <section {...styles.section()} aria-label="RPC support">
          <h2 {...daemonOverviewHeading()}>RPC support</h2>
          <p {...styles.description()}>
            Supported RPCs out of those known to this client. This is protocol
            support, not feature quality or completeness.
          </p>
          {!support().known ? (
            <p role="status">RPC support information is not available yet.</p>
          ) : null}
          <div {...styles.grid()}>
            {support().categories.map((category) => (
              <Card
                as="article"
                variant="glass"
                aria-label={`${category.label} RPC support`}
              >
                <h3 {...styles.category()}>{category.label}</h3>
                <div {...styles.overview()}>
                  <RpcSupportDonut
                    total={category.total}
                    supported={category.supported}
                  />
                  <div {...styles.counts()}>
                    <strong>
                      {category.percent === undefined
                        ? "Unknown"
                        : `${category.percent}% supported`}
                    </strong>
                    <span>
                      {category.supported === undefined
                        ? `${category.total} known RPCs`
                        : `${category.supported} of ${category.total} RPCs`}
                    </span>
                    {category.unsupported !== undefined ? (
                      <span>{category.unsupported} not supported</span>
                    ) : null}
                  </div>
                </div>
                <Button
                  variant="ghost"
                  class={styles.categoryLink().class}
                  onClick={() => props.onOpenCategory(category.id)}
                >
                  View {category.label} RPCs
                  <ChevronRight size={13} />
                </Button>
              </Card>
            ))}
          </div>
          {support().unknownIds.length > 0 ? (
            <details {...styles.unknown()}>
              <summary {...styles.summary()}>
                Other advertised RPCs ({support().unknownIds.length})
              </summary>
              <p {...styles.description()}>
                These IDs are not in this client's current schema and are
                excluded from the percentages.
              </p>
              <ul {...styles.list()}>
                {support().unknownIds.map((id) => (
                  <li {...styles.row()}>
                    <span>RPC {id}</span>
                    <span>Supported · unknown to this client</span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </section>
      )}
    </>
  );
}

const streamLabel: Record<string, string> = {
  unary: "Unary",
  client: "Client stream",
  server: "Server stream",
  bidi: "Bidirectional stream",
};

function RpcSupportCategoryPage(props: {
  category: RpcSupportCategory;
  known: boolean;
}) {
  const [query, setQuery] = createSignal("");
  const entries = createMemo(() => {
    const term = query().trim().toLowerCase();
    return props.category.entries.filter(({ name, id }) => {
      const proc = procs[id];
      return [
        name,
        String(id),
        proc.requestType,
        proc.responseType,
        proc.errorType,
      ].some((part) => part.toLowerCase().includes(term));
    });
  });
  return (
    <section
      {...styles.section()}
      aria-label={props.category.label + " RPC support"}
    >
      <h2 {...daemonOverviewHeading()}>{props.category.label}</h2>
      {props.known ? (
        <p {...styles.description()}>
          {props.category.supported} of {props.category.total} RPCs supported
        </p>
      ) : (
        <p {...styles.description()} role="status">
          RPC support information is not available yet.
        </p>
      )}
      <SearchField
        aria-label="Filter RPCs"
        placeholder="Filter by name, ID or type"
        value={query()}
        onValueChange={setQuery}
      />
      {entries().length === 0 && <p role="status">No matching RPCs</p>}
      <ul {...styles.procedureList()}>
        {entries().map((entry) => {
          const proc = procs[entry.id];
          const input =
            proc.stream === "client" || proc.stream === "bidi"
              ? "stream<" + proc.requestType + ">"
              : proc.requestType;
          const output =
            proc.stream === "server" || proc.stream === "bidi"
              ? "stream<" + proc.responseType + ">"
              : proc.responseType;
          return (
            <li
              {...styles.procedureRow()}
              data-unsupported={entry.supported === false ? "" : undefined}
            >
              <div {...styles.procedureHeader()}>
                <h3>
                  <code>{entry.name}</code>
                </h3>
                <StatusDot
                  class={styles.state().class}
                  showLabel
                  tone={
                    entry.supported === undefined
                      ? "neutral"
                      : entry.supported
                        ? "success"
                        : "warning"
                  }
                  label={
                    entry.supported === undefined
                      ? "Unknown"
                      : entry.supported
                        ? "Supported"
                        : "Not supported"
                  }
                />
              </div>
              <div {...styles.procedureMeta()}>
                <span>RPC {entry.id}</span>
                <span>{streamLabel[proc.stream] ?? proc.stream}</span>
              </div>
              <code {...styles.signature()}>
                {entry.name}({input}) → {output}
              </code>
              {proc.errorType !== "void" ? (
                <div {...styles.procedureMeta()}>
                  <span>Errors</span>
                  <code>{proc.errorType}</code>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

namespace styles {
  export const section = style({
    containerType: "inline-size",
    containerName: "rpc-support",
    display: "grid",
    gap: "8px",
    minWidth: "0",
    color: theme.textPrimary,
  });
  export const description = style({
    color: theme.textSecondary,
    fontSize: "13px",
    lineHeight: 1.5,
    margin: "0",
  });
  export const grid = style({
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))",
    gap: "12px",
    alignItems: "start",
  });
  export const category = style({
    fontSize: "15px",
    fontWeight: 750,
  });
  export const overview = style({
    display: "flex",
    alignItems: "center",
    gap: "12px",
    paddingBlock: "6px",
  });
  export const donut = style({
    position: "relative",
    width: "88px",
    height: "88px",
    flexShrink: 0,
  });
  export const svg = style({ width: "100%", height: "100%", display: "block" });
  export const percent = style({
    position: "absolute",
    inset: "0",
    display: "grid",
    placeItems: "center",
    fontSize: "18px",
    fontWeight: 800,
    fontVariantNumeric: "tabular-nums",
  });
  export const counts = style({
    display: "grid",
    gap: "4px",
    fontSize: "13px",
    color: theme.textSecondary,
    selectors: { "& strong": { color: theme.textPrimary, fontSize: "14px" } },
  });
  export const detailsButton = style({
    justifySelf: "start",
    marginTop: "4px",
  });
  export const categoryLink = style({
    width: "100%",
  });
  export const procedureList = style({
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    "@container rpc-support (min-width: 640px)": {
      gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    },
    gap: "8px",
    minWidth: "0",
    listStyle: "none",
    margin: 0,
    padding: 0,
  });
  export const procedureRow = style({
    display: "grid",
    gap: "5px",
    minWidth: "0",
    padding: "0.75rem",
    border: `1px solid ${theme.borderLight}`,
    borderRadius: "8px",
    backgroundColor: theme.bgPrimary,
    overflowWrap: "anywhere",
    selectors: {
      "&[data-unsupported]": {
        color: theme.textTertiary,
        backgroundColor: theme.bgSubtle,
        borderStyle: "dashed",
      },
    },
  });
  export const procedureHeader = style({
    display: "flex",
    justifyContent: "space-between",
    alignItems: "baseline",
    gap: "0.65rem",
    minWidth: "0",
    selectors: {
      "& h3": { fontSize: "13px", fontWeight: 600, margin: "0", minWidth: "0" },
    },
  });
  export const procedureMeta = style({
    display: "flex",
    flexWrap: "wrap",
    columnGap: "0.5rem",
    color: theme.textSecondary,
    fontSize: "12px",
  });
  export const signature = style({
    fontSize: "12px",
    display: "block",
    minWidth: "0",
    padding: "0.35rem 0.5rem",
    borderRadius: "4px",
    backgroundColor: theme.bgSubtle,
    overflowWrap: "anywhere",
  });
  export const summary = style({
    cursor: "pointer",
    padding: "12px 16px",
    fontSize: "13px",
    fontWeight: 650,
    overflowWrap: "anywhere",
    selectors: {
      "&:hover": { backgroundColor: theme.bgHover },
      "&:focus-visible": {
        outline: `2px solid ${theme.focus}`,
        outlineOffset: "-3px",
      },
    },
  });
  export const list = style({ listStyle: "none", margin: "0", padding: "0" });
  export const row = style({
    display: "flex",
    alignItems: "start",
    justifyContent: "space-between",
    gap: "12px",
    padding: "10px 16px",
    borderTop: `1px solid ${theme.borderLight}`,
    fontSize: "12px",
    overflowWrap: "anywhere",
    minWidth: "0",
  });

  export const state = style({ flexShrink: 0, fontSize: "12px" });
  export const unknown = style({
    marginTop: "16px",
    border: `1px solid ${theme.borderLight}`,
    borderRadius: "8px",
    selectors: { "& p": { padding: "0 16px" } },
  });
}
