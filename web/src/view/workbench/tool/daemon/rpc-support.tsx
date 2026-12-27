import { createEffect, createMemo, createSignal } from "solid-js";
import { style, theme } from "../../../../zyzz.config.ts";
import { procs } from "../../../../protocol/generated/rpc.ts";
import {
  summarizeRpcSupport,
  type RpcCategoryId,
} from "../../../../protocol/rpc-support.ts";
import { ChevronRight } from "../../../../solid/icons.tsx";
import {
  Accordion,
  Button,
  Card,
  Checkbox,
  Progress,
  SearchField,
  StatusDot,
  Table,
} from "iu";
import { daemonOverviewHeading } from "./overview-layout.tsx";

type Support = ReturnType<typeof summarizeRpcSupport>;

function totals(support: Support) {
  const total = support.categories.reduce((n, c) => n + c.total, 0);
  const count = support.categories.reduce((n, c) => n + (c.supported ?? 0), 0);
  return {
    total,
    count,
    label: support.known
      ? count + " of " + total + " RPCs supported"
      : "Support unknown",
    percent:
      support.known && total ? Math.round((100 * count) / total) + "%" : "—",
  };
}

export function RpcSupportOverview(props: {
  supportedProcIds?: readonly number[];
  onOpenDetails: () => void;
}) {
  const aggregate = createMemo(() =>
    totals(summarizeRpcSupport(props.supportedProcIds)),
  );
  return (
    <section {...styles.section()} aria-label="RPC support">
      <h2 {...daemonOverviewHeading()}>RPC support</h2>
      <Card
        as="button"
        variant="glass"
        class={styles.coverage().class}
        aria-label="View RPC details"
        onClick={props.onOpenDetails}
      >
        <span {...styles.ring()} aria-hidden="true">
          <Progress
            circular
            label="Supported"
            max={aggregate().total}
            value={aggregate().count}
          />
          <strong>{aggregate().percent}</strong>
        </span>
        <span {...styles.counts()}>
          <strong>{aggregate().label}</strong>
          <small>View RPC details</small>
        </span>
        <ChevronRight size={16} />
      </Card>
    </section>
  );
}

type RpcSupportCategory = Support["categories"][number];

export function RpcSupportSection(props: {
  supportedProcIds?: readonly number[];
  categoryId?: RpcCategoryId;
  onOpenCategory: (id: RpcCategoryId) => void;
}) {
  const support = createMemo(() => summarizeRpcSupport(props.supportedProcIds));
  const category = createMemo(() =>
    support().categories.find(({ id }) => id === props.categoryId),
  );
  const aggregate = createMemo(() => totals(support()));
  const [query, setQuery] = createSignal("");
  const [unsupported, restrict] = createSignal(false);
  const [expanded, expand] = createSignal<readonly string[]>([]);
  createEffect(
    () => props.categoryId,
    (id) => {
      if (id) expand((ids) => (ids.includes(id) ? ids : [...ids, id]));
    },
  );
  const [collapsedMatches, collapse] = createSignal<readonly string[]>([]);
  const searching = () => !!query().trim();
  const groups = createMemo(() => {
    const term = query().trim().toLowerCase();
    return support()
      .categories.map((group) => ({
        ...group,
        visible: group.entries.filter(
          (entry) =>
            (!support().known || !unsupported() || entry.supported === false) &&
            (group.label.toLowerCase().includes(term) || matches(entry, term)),
        ),
      }))
      .filter((group) => group.visible.length);
  });
  const matchesOpen = () =>
    groups()
      .map((group) => group.id)
      .filter((id) => !collapsedMatches().includes(id));
  return (
    <>
      {category() ? (
        <RpcSupportCategoryPage
          category={category()!}
          known={support().known}
        />
      ) : (
        <section {...styles.index()} aria-label="RPC support">
          <h2>{aggregate().label}</h2>
          {support().known ? (
            <Progress
              label="RPC support"
              value={aggregate().count}
              max={aggregate().total}
            />
          ) : (
            <p role="status">RPC support information is not available yet.</p>
          )}
          <SearchField
            aria-label="Search methods"
            placeholder="Search methods, categories or types"
            value={query()}
            onValueChange={(value) => {
              setQuery(value);
              collapse([]);
            }}
          />
          {support().known && (
            <Checkbox
              label="Unsupported only"
              checked={unsupported()}
              onChange={(e) => restrict(e.currentTarget.checked)}
            />
          )}
          {groups().length ? (
            <Accordion
              multiple
              value={searching() ? matchesOpen() : expanded()}
              onValueChange={(ids) => {
                if (searching())
                  collapse(
                    groups()
                      .map((g) => g.id)
                      .filter((id) => !ids.includes(id)),
                  );
                else expand(ids);
              }}
              items={groups().map((group) => ({
                value: group.id,
                label:
                  group.label +
                  " · " +
                  (group.supported === undefined
                    ? "Unknown"
                    : group.supported + " / " + group.total),
                content: (
                  <>
                    <Table
                      aria-label={group.label + " methods"}
                      class={styles.methods().class}
                    >
                      <tbody>
                        {group.visible.map((entry) => (
                          <tr>
                            <th scope="row">
                              <code>{entry.name}</code>
                            </th>
                            <td>
                              {entry.supported === false ? (
                                <StatusDot
                                  showLabel
                                  tone="warning"
                                  label="Not supported"
                                />
                              ) : entry.supported ? (
                                "Supported"
                              ) : (
                                "Unknown"
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </Table>
                    <Button
                      variant="ghost"
                      aria-label={"View " + group.label + " RPCs"}
                      onClick={() => props.onOpenCategory(group.id)}
                    >
                      <span>View signatures</span> <ChevronRight size={13} />
                    </Button>
                  </>
                ),
              }))}
            />
          ) : (
            <p role="status">No matching methods</p>
          )}
          {!searching() && !unsupported() && support().unknownIds.length > 0 ? (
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

function matches(entry: RpcSupportCategory["entries"][number], term: string) {
  if (!term) return true;
  const proc = procs[entry.id];
  return [
    entry.name,
    String(entry.id),
    proc.requestType,
    proc.responseType,
    proc.errorType,
  ].some((part) => part.toLowerCase().includes(term));
}

function RpcSupportCategoryPage(props: {
  category: RpcSupportCategory;
  known: boolean;
}) {
  const [query, setQuery] = createSignal("");
  const entries = createMemo(() => {
    const term = query().trim().toLowerCase();
    return props.category.entries.filter((entry) => matches(entry, term));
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
  export const index = style({
    display: "grid",
    gridTemplateColumns: "minmax(0,1fr)",
    gap: "12px",
    maxWidth: "660px",
    marginInline: "auto",
    selectors: { "& > h2": { fontSize: "20px", fontWeight: 650 } },
  });
  export const methods = style({
    width: "100%",
    tableLayout: "fixed",
    selectors: {
      "& th, & td": {
        fontSize: "12px",
        overflowWrap: "anywhere",
        whiteSpace: "normal",
      },
      "& td": { textAlign: "right", width: "115px" },
    },
  });
  export const coverage = style({
    display: "flex",
    alignItems: "center",
    gap: "12px",
    width: "100%",
  });
  export const ring = style({
    display: "grid",
    placeItems: "center",
    fontSize: "20px",
    flexShrink: 0,
    selectors: {
      "& > *": { gridArea: "1 / 1" },
      "& strong": { fontSize: "10px", fontVariantNumeric: "tabular-nums" },
    },
  });
  export const counts = style({
    display: "grid",
    gap: "3px",
    flex: 1,
    minWidth: 0,
    selectors: { "& small": { color: theme.textSecondary, fontSize: "12px" } },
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
