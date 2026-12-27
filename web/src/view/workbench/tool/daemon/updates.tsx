import { style, theme } from "../../../../zyzz.config.ts";
import { createSignal } from "solid-js";
import { useBunja } from "bunja/solid";
import {
  daemonUpdatesBunja,
  updatePhaseLabel,
} from "../../../../state/daemon-updates.ts";
import { UpdatePhase } from "../../../../protocol/generated/rpc.ts";
import { Alert, Button, Card, Progress } from "iu";
import { legacyDaemonUpgradeBunja } from "../../../../state/legacy-daemon-upgrade.ts";

export function DaemonVersionRow(props: {
  version: string;
  recovering: boolean;
  onOpen: () => void;
}) {
  const legacy = useBunja(legacyDaemonUpgradeBunja);
  return (
    <div {...styles.version()}>
      <dt>Daemon version</dt>
      <dd>
        <div>
          <code>{props.version}</code>
          {!props.recovering &&
            (legacy().supported() ? (
              <small>Legacy update protocol</small>
            ) : (
              <UpdateSummary />
            ))}
        </div>
        <Button onClick={props.onOpen} aria-label="Software update">
          Details
        </Button>
      </dd>
    </div>
  );
}

function UpdateSummary() {
  const updates = useBunja(daemonUpdatesBunja);
  const summary = () => {
    const status = updates().status();
    if (!updates().supported() || !status || status.phase === UpdatePhase.Idle)
      return;
    const label = updatePhaseLabel(status.phase);
    return status.targetVersion ? status.targetVersion + " · " + label : label;
  };
  return <>{summary() && <small>{summary()}</small>}</>;
}

export function DaemonUpdatePage(props: {
  version: string;
  recovering?: boolean;
}) {
  return (
    <section aria-label="Software update" {...styles.page()}>
      <h2>Software update</h2>
      <Card variant="glass">
        <div {...styles.installed()}>
          Daemon version <code>{props.version}</code>
        </div>
        {props.recovering ? (
          <p role="status">Update status will refresh when reconnected.</p>
        ) : (
          <DaemonUpdateSection version={props.version} />
        )}
      </Card>
    </section>
  );
}

function DaemonUpdateSection(props: { version: string }) {
  const legacy = useBunja(legacyDaemonUpgradeBunja);
  return (
    <>
      {legacy().supported() ? (
        <LegacyUpgradeSection />
      ) : (
        <StreamingUpdateSection version={props.version} />
      )}
    </>
  );
}

export function LegacyUpgradeSection() {
  const upgrade = useBunja(legacyDaemonUpgradeBunja);
  const status = () => upgrade().status();
  const [confirmation, setConfirmation] = createSignal<string>();
  const confirming = () =>
    confirmation() !== undefined &&
    confirmation() === upgrade().confirmationToken();
  return (
    <section {...styles.section()} aria-label="Legacy daemon upgrade">
      <div {...styles.details()}>
        <p>
          This connected daemon uses the older update protocol. Read its
          installed version before upgrading. Status refreshes only when you
          click.
        </p>
        <div role="status" aria-live="polite">
          {status()
            ? updatePhaseLabel(status()!.phase)
            : "Read update status to confirm the installed version."}
        </div>
        {status()?.currentVersion ? (
          <div>Installed: {status()!.currentVersion}</div>
        ) : null}
        {status()?.targetVersion ? (
          <div>Update target: {status()!.targetVersion}</div>
        ) : null}
        {status()?.reason ? <p {...styles.p()}>{status()!.reason}</p> : null}
        {upgrade().message() ? (
          <Alert urgent>{upgrade().message()}</Alert>
        ) : null}
        <div {...styles.actions()}>
          <Button
            disabled={upgrade().busy()}
            onClick={() => void upgrade().readStatus()}
          >
            Read update status
          </Button>
          <Button
            disabled={upgrade().busy() || !upgrade().verified()}
            onClick={() => void upgrade().check()}
          >
            Check for updates
          </Button>
          <Button
            disabled={
              upgrade().busy() ||
              !upgrade().verified() ||
              !status()?.canInstall ||
              !status()?.targetVersion
            }
            onClick={() => setConfirmation(upgrade().confirmationToken())}
          >
            Install update…
          </Button>
          <Button onClick={() => upgrade().reconnect()}>Reconnect</Button>
        </div>
        {confirming() && upgrade().supported() ? (
          <div
            role="alertdialog"
            aria-label="Confirm older daemon upgrade"
            {...styles.confirmation()}
          >
            <p>
              Installing restarts the server and disconnects all clients. Active
              work will postpone installation and will not be forcibly
              terminated.
            </p>
            <div {...styles.actions()}>
              <Button onClick={() => setConfirmation(undefined)}>Cancel</Button>
              <Button
                variant="primary"
                disabled={
                  upgrade().busy() ||
                  !upgrade().verified() ||
                  !status()?.canInstall
                }
                onClick={() => {
                  const token = confirmation()!;
                  setConfirmation(undefined);
                  void upgrade().installConfirmed(token);
                }}
              >
                Confirm and install
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function StreamingUpdateSection(props: { version: string }) {
  const updates = useBunja(daemonUpdatesBunja);
  const status = () => updates().status();
  const message = () => updates().message();
  const busy = () => updates().busy();
  const supported = () => updates().supported();
  const confirmationToken = () => updates().confirmationToken();
  const [confirmedToken, setConfirmedToken] = createSignal<string>();
  const confirming = () =>
    confirmedToken() !== undefined && confirmedToken() === confirmationToken();
  const working = () =>
    busy() ||
    [
      UpdatePhase.Checking,
      UpdatePhase.Downloading,
      UpdatePhase.Verifying,
      UpdatePhase.Installing,
      UpdatePhase.Restarting,
    ].includes(status()?.phase ?? UpdatePhase.Idle);
  return (
    <section {...styles.section()} aria-label="Daemon updates">
      <div {...styles.details()}>
        <div role="status" aria-live="polite">
          {!supported()
            ? "This daemon does not support update management."
            : status()
              ? updatePhaseLabel(status()!.phase)
              : "Loading update status…"}
        </div>
        {working() && supported() && <Progress label="Update in progress" />}
        {status()?.currentVersion &&
        status()?.currentVersion !== props.version ? (
          <div>Installed: {status()!.currentVersion}</div>
        ) : null}
        {status()?.targetVersion ? (
          <div>Update target: {status()!.targetVersion}</div>
        ) : null}
        {status()?.reason ? <p {...styles.p()}>{status()!.reason}</p> : null}
        {supported() && message() ? <Alert urgent>{message()}</Alert> : null}
        {supported() && status()?.phase !== UpdatePhase.Unavailable ? (
          <div {...styles.actions()}>
            <Button disabled={working()} onClick={() => void updates().check()}>
              Check for updates
            </Button>
            <Button
              disabled={busy() || !status()?.canInstall}
              onClick={() => setConfirmedToken(confirmationToken())}
            >
              Install update…
            </Button>
          </div>
        ) : null}
        {confirming() ? (
          <div
            role="alertdialog"
            aria-label="Confirm server update"
            {...styles.confirmation()}
          >
            <p>
              Installing restarts the server and disconnects all clients. You
              will need to reconnect.
            </p>
            <p>
              Active terminals, commands, file transfers and agent runtimes will
              postpone installation. They will not be forcibly terminated.
            </p>
            <div {...styles.actions()}>
              <Button onClick={() => setConfirmedToken(undefined)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={busy() || !supported() || !status()?.canInstall}
                onClick={() => {
                  setConfirmedToken(undefined);
                  void updates().installConfirmed(confirmationToken());
                }}
              >
                Confirm and install
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}

namespace styles {
  export const page = style({
    maxWidth: "620px",
    marginInline: "auto",
    display: "grid",
    gap: "16px",
    selectors: { "& h2": { fontSize: "20px", fontWeight: 650 } },
  });
  export const installed = style({
    display: "flex",
    justifyContent: "space-between",
    alignItems: "baseline",
    gap: "8px",
    marginBottom: "12px",
    fontWeight: 600,
    overflowWrap: "anywhere",
  });
  export const version = style({
    selectors: {
      "&& > dd": {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: "6px",
      },
      "& small": {
        display: "block",
        color: theme.textSecondary,
        fontSize: "12px",
      },
    },
  });
  export const section = style({
    width: "100%",
    minWidth: "0",
    overflowWrap: "anywhere",
  });
  export const details = style({
    display: "grid",
    gap: "8px",
    minWidth: "0",
    fontSize: "13px",
    lineHeight: 1.5,
  });
  export const p = style({
    color: theme.textSecondary,
  });
  export const actions = style({
    display: "flex",
    flexWrap: "wrap",
    gap: "8px",
  });
  export const confirmation = style({
    display: "grid",
    gap: "8px",
    borderTopWidth: "1px",
    borderColor: theme.borderLight,
    paddingTop: "1rem",
  });
}
