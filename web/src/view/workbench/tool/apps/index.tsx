import { useBunja } from "bunja/solid";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import {
  addCustomApp,
  removeCustomApp,
  resolveAppLaunch,
} from "../../../../protocol/generated/client.ts";
import {
  ProcId,
  type AddCustomAppReq,
  type AppArg,
  type AppEntry,
  type AppLaunchResult,
} from "../../../../protocol/generated/rpc.ts";
import {
  AppWindow,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "../../../../solid/icons.tsx";
import { machineBunja } from "../../../../state/machine-store.ts";
import { recoveryOf } from "../../../../state/types.ts";
import {
  rpcSessionBunja,
  type DaemonInfoState,
} from "../../../../state/rpc-session.ts";
import { workbenchTabBunja } from "../../../../state/workbench.ts";
import { style, theme } from "../../../../zyzz.config.ts";
import { Button } from "../../../ui/button.tsx";
import { TextField } from "../../../ui/field.tsx";
import { IconButton } from "../../../ui/icon-button.tsx";

import { readCachedApps, writeCachedApps } from "./catalog-cache.ts";
import { requestAppsCatalog } from "./catalog-request.ts";

export function AppsTool() {
  const session = useBunja(rpcSessionBunja);
  const tab = useBunja(workbenchTabBunja);
  const machines = useBunja(machineBunja);
  const selected = () => machines().machine();
  const info = () => session().daemonInfo();
  const online = createMemo(() => info().phase === "ready");
  const catalogInfo = createMemo((previous: DaemonInfoState | undefined) => {
    const current = info();
    return recoveryOf(session().connection()) && previous ? previous : current;
  });
  const context = createMemo(
    () => {
      const machine = selected();
      const daemon = catalogInfo();
      if (!machine || daemon.phase !== "ready") return undefined;
      const ids = daemon.daemonInfo.supportedProcIds;
      if (!ids.includes(ProcId.ListApps)) return undefined;
      return {
        cacheKey: JSON.stringify([
          machine.id,
          machine.baseUrl,
          machine.clientId,
          machine.cluster,
          machine.detached,
          daemon.daemonInfo.instanceId,
        ]),
        rpc: session(),
        add: ids.includes(ProcId.AddCustomApp),
        remove: ids.includes(ProcId.RemoveCustomApp),
        launch: ids.includes(ProcId.ResolveAppLaunch),
      };
    },
    {
      equals: (a, b) =>
        a === b ||
        (!!a &&
          !!b &&
          a.cacheKey === b.cacheKey &&
          a.rpc === b.rpc &&
          a.add === b.add &&
          a.remove === b.remove &&
          a.launch === b.launch),
    },
  );

  function status() {
    const daemon = info();
    if (!selected()) return "This machine is unavailable.";
    if (daemon.phase === "error") return daemon.message;
    if (daemon.phase !== "ready") return "Waiting for the daemon to connect.";
    return "This daemon does not support Apps. Update it to view its app catalog.";
  }

  return (
    <section {...styles.page()} aria-label="Apps">
      <Show
        when={context()}
        keyed
        fallback={
          <>
            <header {...styles.header()}>
              <h2 {...styles.heading()}>Apps</h2>
            </header>
            <p role="status" {...styles.empty()}>
              {status()}
            </p>
          </>
        }
      >
        {(current) => (
          <AppsCatalog
            online={online()}
            cacheKey={current.cacheKey}
            add={current.add}
            remove={current.remove}
            launch={current.launch}
            openExecute={(title, launch) =>
              tab().openRelatedTab({ tool: "execute", title, launch })
            }
            transport={() => current.rpc.webTransport()}
            isCurrent={() => context() === current}
          />
        )}
      </Show>
    </section>
  );
}

function AppsCatalog(props: {
  online: boolean;
  cacheKey: string;
  add: boolean;
  remove: boolean;
  launch: boolean;
  openExecute: (
    title: string,
    launch: Extract<AppLaunchResult, { type: "windowsPe" }>,
  ) => void;
  transport: () => Promise<WebTransport>;
  isCurrent: () => boolean;
}) {
  const cacheKey = untrack(() => props.cacheKey);
  const [apps, setApps] = createSignal(readCachedApps(cacheKey));
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const [showForm, setShowForm] = createSignal(false);
  const [pendingRemove, setPendingRemove] = createSignal<AppEntry>();
  const [filter, setFilter] = createSignal("");
  let scrollBody: HTMLDivElement | undefined;
  let alive = true;
  onCleanup(() => {
    alive = false;
  });
  let revision = 0;
  const current = () => alive && props.isCurrent() && props.online;

  const visible = createMemo(() => {
    const query = filter().trim().toLocaleLowerCase();
    return (apps() ?? []).filter(
      (app) =>
        !query ||
        app.name.toLocaleLowerCase().includes(query) ||
        app.path?.toLocaleLowerCase().includes(query),
    );
  });

  async function run(
    operation: (transport: WebTransport, valid: () => boolean) => Promise<void>,
  ) {
    if (!current() || busy()) return;
    const token = revision;
    const valid = () => current() && token === revision;
    setBusy(true);
    setError(undefined);
    try {
      const transport = await props.transport();
      if (valid()) await operation(transport, valid);
    } catch (problem) {
      if (valid()) {
        setError(
          problem instanceof Error ? problem.message : "Apps request failed.",
        );
      }
    } finally {
      if (valid()) setBusy(false);
    }
  }

  async function fetchApps(
    transport: WebTransport,
    valid: () => boolean,
    afterMutation = false,
  ) {
    const result = await requestAppsCatalog(transport, cacheKey, afterMutation);
    if (valid()) saveApps(result.apps);
  }

  function saveApps(next?: AppEntry[]) {
    setApps(next);
    writeCachedApps(cacheKey, next);
  }

  function scrollToStart() {
    if (scrollBody) scrollBody.scrollTop = 0;
  }

  function refresh() {
    void run(fetchApps);
  }
  createEffect(
    () => props.online,
    (connected) => {
      revision++;
      setBusy(!connected);
      if (connected) queueMicrotask(refresh);
      else setPendingRemove(undefined);
    },
  );

  function launch(app: AppEntry) {
    void run(async (transport, valid) => {
      const result = await resolveAppLaunch(transport, { appId: app.id });
      if (!valid()) return;
      if (result.type === "unsupported") {
        setError(result.reason);
        return;
      }
      props.openExecute(app.name, result);
    });
  }

  function register(request: AddCustomAppReq) {
    void run(async (transport, valid) => {
      const app = await addCustomApp(transport, request);
      if (!valid()) return;
      setShowForm(false);
      const previous = apps();
      if (previous)
        saveApps([...previous.filter((entry) => entry.id !== app.id), app]);
      await fetchApps(transport, valid, true);
    });
  }

  function remove() {
    const app = pendingRemove();
    if (!app || app.type !== "custom") return;
    void run(async (transport, valid) => {
      await removeCustomApp(transport, { id: app.id });
      if (!valid()) return;
      setPendingRemove(undefined);
      if (apps()) saveApps(apps()!.filter((entry) => entry.id !== app.id));
      await fetchApps(transport, valid, true);
    });
  }

  return (
    <>
      <header {...styles.header()}>
        <div {...styles.toolbar()}>
          <h2 {...styles.heading()}>Apps</h2>
          <div {...styles.actions()}>
            <IconButton
              aria-label="Refresh apps"
              title="Refresh apps"
              disabled={busy()}
              onClick={refresh}
            >
              <RefreshCw size={15} aria-hidden="true" />
            </IconButton>
            <Show when={props.add && !showForm()}>
              <Button
                size="sm"
                disabled={busy()}
                onClick={() => {
                  setPendingRemove(undefined);
                  setShowForm(true);
                  scrollToStart();
                }}
              >
                <Plus size={15} aria-hidden="true" />
                Add custom app
              </Button>
            </Show>
          </div>
        </div>
        <Show when={apps()?.length}>
          <TextField
            label="Search apps"
            type="search"
            value={filter()}
            onInput={(event) => {
              setFilter(event.currentTarget.value);
              scrollToStart();
            }}
          />
        </Show>
        <Show when={error()}>
          <p role="alert" {...styles.error()}>
            {error()}
          </p>
        </Show>
      </header>
      <div {...styles.body()} ref={scrollBody}>
        <Show when={showForm()}>
          <AddAppForm
            busy={busy()}
            onCancel={() => setShowForm(false)}
            onAdd={register}
          />
        </Show>
        <Show when={pendingRemove()} keyed>
          {(app) => (
            <div
              {...styles.panel()}
              role="group"
              aria-label="Remove custom app"
            >
              <span>
                Remove <strong>{app.name}</strong> from Apps? Its files will not
                be deleted.
              </span>
              <div {...styles.actions()}>
                <Button
                  size="sm"
                  disabled={busy()}
                  onClick={() => setPendingRemove(undefined)}
                >
                  Cancel
                </Button>
                <Button
                  size="sm"
                  tone="danger"
                  disabled={busy()}
                  onClick={remove}
                >
                  Remove
                </Button>
              </div>
            </div>
          )}
        </Show>
        <Show when={busy() && !apps()}>
          <p role="status" {...styles.muted()}>
            Loading apps…
          </p>
        </Show>
        <Show when={apps() && !visible().length}>
          <p role="status" {...styles.muted()}>
            {apps()?.length ? "No apps match your search." : "No apps found."}
          </p>
        </Show>
        <ul
          {...styles.list()}
          aria-label="App catalog"
          aria-busy={busy() ? "true" : "false"}
        >
          <For each={visible()}>
            {(app) => (
              <li {...styles.row()}>
                <AppIcon png={app.iconPng} />
                <div {...styles.details()}>
                  <div {...styles.appHeading()}>
                    <strong>{app.name}</strong>
                    <span {...styles.badge()}>
                      {app.type === "custom" ? "Custom" : "System"}
                    </span>
                  </div>
                  <Show when={app.path} keyed>
                    {(path) => <code {...styles.path()}>{path}</code>}
                  </Show>
                  <Show when={app.extensions.length}>
                    <small {...styles.muted()}>
                      Opens {app.extensions.join(", ")}
                    </small>
                  </Show>
                  <Show when={app.type === "custom" && app.launch} keyed>
                    {(launch) => (
                      <details {...styles.launchDetails()}>
                        <summary>Launch settings</summary>
                        <dl {...styles.launchFields()}>
                          <dt>Executable</dt>
                          <dd>
                            <code>{launch.executablePath}</code>
                          </dd>
                          {launch.workingDirectory ? (
                            <>
                              <dt>Working directory</dt>
                              <dd>
                                <code>{launch.workingDirectory}</code>
                              </dd>
                            </>
                          ) : null}
                          <dt>Arguments</dt>
                          <dd>
                            {launch.args.length ? (
                              <ol>
                                <For each={launch.args}>
                                  {(arg) => (
                                    <li>
                                      {arg.type === "literal" ? (
                                        <code>{JSON.stringify(arg.value)}</code>
                                      ) : (
                                        <span>Selected file</span>
                                      )}
                                    </li>
                                  )}
                                </For>
                              </ol>
                            ) : (
                              "None"
                            )}
                          </dd>
                        </dl>
                      </details>
                    )}
                  </Show>
                </div>
                <div {...styles.actions()}>
                  <Show when={props.launch}>
                    <Button
                      size="sm"
                      aria-label={`Run ${app.name}`}
                      disabled={busy()}
                      onClick={() => launch(app)}
                    >
                      Run
                    </Button>
                  </Show>
                  <Show when={props.remove && app.type === "custom"}>
                    <IconButton
                      aria-label={`Remove ${app.name}`}
                      title={`Remove ${app.name}`}
                      disabled={busy()}
                      onClick={() => {
                        setShowForm(false);
                        setPendingRemove(app);
                        scrollToStart();
                      }}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </IconButton>
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ul>
      </div>
    </>
  );
}

function AppIcon(props: { png?: Uint8Array }) {
  const [broken, setBroken] = createSignal(false);
  const src = createMemo(() => {
    const bytes = props.png;
    if (!bytes || bytes.length > 256 * 1024 || !bytes.length) return undefined;
    let data = "";
    for (let start = 0; start < bytes.length; start += 8192)
      data += String.fromCharCode(...bytes.subarray(start, start + 8192));
    return `data:image/png;base64,${btoa(data)}`;
  });
  return (
    <span {...styles.appIcon()} aria-hidden="true">
      <Show when={src() && !broken()} fallback={<AppWindow size={19} />}>
        <img src={src()} alt="" onError={() => setBroken(true)} />
      </Show>
    </span>
  );
}

function AddAppForm(props: {
  busy: boolean;
  onCancel: () => void;
  onAdd: (request: AddCustomAppReq) => void;
}) {
  const [name, setName] = createSignal("");
  const [path, setPath] = createSignal("");
  const [extensions, setExtensions] = createSignal("");
  const [launch, setLaunch] = createSignal(false);
  const [executable, setExecutable] = createSignal("");
  const [directory, setDirectory] = createSignal("");
  const [argumentsList, setArguments] = createSignal<number[]>([]);
  const argumentValues = new Map<number, AppArg>();
  let nextId = 0;
  function append(arg: AppArg) {
    const id = nextId++;
    argumentValues.set(id, arg);
    setArguments((ids) => [...ids, id]);
  }
  function remove(id: number) {
    argumentValues.delete(id);
    setArguments((ids) => ids.filter((existing) => existing !== id));
  }

  return (
    <form
      {...styles.panel()}
      aria-label="Add custom app"
      onSubmit={(event) => {
        event.preventDefault();
        if (
          !name().trim() ||
          !path().trim() ||
          (launch() && !executable().trim())
        )
          return;
        props.onAdd({
          name: name().trim(),
          path: path(),
          extensions: [
            ...new Set(
              extensions()
                .split(/[,\s]+/)
                .filter(Boolean)
                .map((extension) =>
                  (extension.startsWith(".")
                    ? extension
                    : `.${extension}`
                  ).toLowerCase(),
                ),
            ),
          ],
          launch: launch()
            ? {
                executablePath: executable(),
                workingDirectory: directory() || undefined,
                args: argumentsList().map((id) => argumentValues.get(id)!),
              }
            : undefined,
        });
      }}
    >
      <TextField
        label="Name"
        required
        value={name()}
        disabled={props.busy}
        onInput={(event) => setName(event.currentTarget.value)}
      />
      <TextField
        label="App path"
        required
        value={path()}
        disabled={props.busy}
        onInput={(event) => setPath(event.currentTarget.value)}
      />
      <TextField
        label="File extensions"
        placeholder=".txt, .md"
        value={extensions()}
        disabled={props.busy}
        onInput={(event) => setExtensions(event.currentTarget.value)}
      />
      <label {...styles.checkbox()}>
        <input
          type="checkbox"
          checked={launch()}
          disabled={props.busy}
          onChange={(event) => setLaunch(event.currentTarget.checked)}
        />
        Set custom launch options
      </label>
      <Show when={launch()}>
        <TextField
          label="Executable path"
          required
          value={executable()}
          disabled={props.busy}
          onInput={(event) => setExecutable(event.currentTarget.value)}
        />
        <TextField
          label="Working directory"
          value={directory()}
          disabled={props.busy}
          onInput={(event) => setDirectory(event.currentTarget.value)}
        />
        <div
          {...styles.argumentGroup()}
          role="group"
          aria-label="Launch arguments"
        >
          <span>Launch arguments</span>
          <For each={argumentsList()}>
            {(id, index) => (
              <div {...styles.argument()}>
                {argumentValues.get(id)?.type === "inputFile" ? (
                  <span {...styles.badge()}>Selected file</span>
                ) : (
                  <TextField
                    label={`Argument ${index() + 1}`}
                    disabled={props.busy}
                    onInput={(event) =>
                      argumentValues.set(id, {
                        type: "literal",
                        value: event.currentTarget.value,
                      })
                    }
                  />
                )}
                <IconButton
                  aria-label={`Remove argument ${index() + 1}`}
                  disabled={props.busy}
                  onClick={() => remove(id)}
                >
                  <X size={15} aria-hidden="true" />
                </IconButton>
              </div>
            )}
          </For>
          <div {...styles.actions()}>
            <Button
              size="sm"
              disabled={props.busy}
              onClick={() => append({ type: "literal", value: "" })}
            >
              Add argument
            </Button>
            <Button
              size="sm"
              disabled={props.busy}
              onClick={() => append({ type: "inputFile" })}
            >
              Add file placeholder
            </Button>
          </div>
        </div>
      </Show>
      <div {...styles.actions()}>
        <Button size="sm" disabled={props.busy} onClick={props.onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="solid" type="submit" disabled={props.busy}>
          Add app
        </Button>
      </div>
    </form>
  );
}

namespace styles {
  export const page = style({
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    minHeight: "0",
    minWidth: "0",
    height: "100%",
    overflow: "hidden",
  });
  export const body = style({
    flexGrow: 1,
    flexBasis: "0px",
    minHeight: "0",
    display: "grid",
    alignContent: "start",
    gap: "12px",
    overflow: "auto",
    padding: "0 12px 12px",
  });
  export const empty = style({
    color: theme.textSecondary,
    margin: "0",
    padding: "0 12px 12px",
  });
  export const heading = style({
    margin: "0",
    fontSize: "1.25rem",
    color: theme.textPrimary,
  });
  export const header = style({
    flexShrink: 0,
    display: "grid",
    gap: "10px",
    padding: "12px",
  });
  export const toolbar = style({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    flexWrap: "wrap",
  });
  export const actions = style({
    display: "flex",
    gap: "6px",
    alignItems: "center",
    flexWrap: "wrap",
  });
  export const panel = style({
    display: "grid",
    gap: "10px",
    padding: "12px",
    borderWidth: "1px",
    borderColor: theme.borderLight,
    borderRadius: theme.radiusMd,
    backgroundColor: "var(--workspace-card, var(--rieul-bg-primary))",
  });
  export const list = style({
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    columnGap: "20px",
    "@container workbench-tab-page (min-width: 680px)": {
      gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    },
    "@container workbench-tab-page (min-width: 1080px)": {
      gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
    },
    margin: "0",
    padding: "0",
    listStyle: "none",
    borderTopWidth: "1px",
    borderColor: theme.borderLight,
  });
  export const row = style({
    display: "grid",
    gridTemplateColumns: "36px minmax(0,1fr) auto",
    gap: "10px",
    alignItems: "center",
    paddingTop: "9px",
    paddingBottom: "9px",
    borderBottomWidth: "1px",
    borderColor: theme.borderLight,
  });
  export const details = style({ display: "grid", gap: "3px", minWidth: "0" });
  export const launchDetails = style({
    fontSize: "12px",
    color: theme.textSecondary,
    overflowWrap: "anywhere",
    selectors: { "& summary": { cursor: "pointer" } },
  });
  export const launchFields = style({
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr)",
    gap: "3px 8px",
    margin: "4px 0 0",
    selectors: {
      "& dd": { margin: "0" },
      "& ol": { margin: "0", paddingInlineStart: "1.25rem" },
    },
  });
  export const appHeading = style({
    display: "flex",
    alignItems: "center",
    gap: "7px",
    flexWrap: "wrap",
    overflowWrap: "anywhere",
  });
  export const path = style({
    fontSize: "12px",
    color: theme.textSecondary,
    overflowWrap: "anywhere",
  });
  export const badge = style({
    borderRadius: theme.radiusSm,
    backgroundColor: theme.bgHoverWeak,
    padding: "2px 5px",
    color: theme.textSecondary,
    fontSize: "11px",
  });
  export const muted = style({
    color: theme.textSecondary,
    margin: "0",
    overflowWrap: "anywhere",
  });
  export const error = style({
    color: theme.danger,
    margin: "0",
    overflowWrap: "anywhere",
  });
  export const appIcon = style({
    display: "grid",
    placeItems: "center",
    width: "36px",
    height: "36px",
    borderRadius: theme.radiusMd,
    color: theme.textSecondary,
    backgroundColor: theme.bgHoverWeak,
    selectors: {
      "& img": { width: "28px", height: "28px", objectFit: "contain" },
    },
  });
  export const checkbox = style({
    display: "flex",
    alignItems: "center",
    gap: "6px",
  });
  export const argumentGroup = style({ display: "grid", gap: "6px" });
  export const argument = style({
    display: "grid",
    gridTemplateColumns: "minmax(0,1fr) auto",
    alignItems: "end",
    gap: "6px",
  });
}
