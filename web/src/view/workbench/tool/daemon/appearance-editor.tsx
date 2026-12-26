import { useBunja } from "bunja/solid";
import {
  createEffect,
  createSignal,
  createUniqueId,
  onCleanup,
  untrack,
} from "solid-js";
import { callUnary } from "../../../../protocol/client.ts";
import {
  DaemonImageKind,
  setDaemonNameProc,
  type DaemonImage,
  type SetDaemonImageReq,
} from "../../../../protocol/generated/rpc.ts";
import { Monitor } from "../../../../solid/icons.tsx";
import {
  daemonImageBlob,
  daemonImagesBunja,
} from "../../../../state/daemon-images.ts";
import { machineBunja } from "../../../../state/machine-store.ts";
import { inferMachineNameFromUrl } from "../../../../state/machines.ts";
import { untilAborted } from "../../../../state/rpc-recovery.ts";
import { rpcSessionBunja } from "../../../../state/rpc-session.ts";
import { style, theme } from "../../../../zyzz.config.ts";
import { MachineIcon } from "../../../machine-icon.tsx";
import { Button } from "../../../ui/button.tsx";
import { ModalDialog } from "../../../ui/dialog.tsx";
import { TextField } from "../../../ui/field.tsx";
import { iconAccept, photoAccept, prepareDaemonImage } from "./image-files.ts";

type Kind = "icon" | "photo";

function mediaDraft(
  kind: DaemonImageKind.Icon | DaemonImageKind.Photo,
  revision: () => string | undefined,
) {
  const [request, setRequest] = createSignal<SetDaemonImageReq>();
  const [preview, setPreview] = createSignal<string>();
  let url: string | undefined;
  function release() {
    if (url) URL.revokeObjectURL(url);
    url = undefined;
  }
  onCleanup(release);
  function undo() {
    release();
    setRequest(undefined);
    setPreview(undefined);
  }
  function stage(expectedRevision: string | undefined, image?: DaemonImage) {
    release();
    url = image && URL.createObjectURL(daemonImageBlob(image));
    setPreview(url);
    setRequest({
      kind,
      expectedRevision,
      change: image ? { type: "replace", image } : { type: "clear" },
    });
  }
  return {
    request,
    preview,
    stage,
    undo,
    clearing: () => request()?.change.type === "clear",
    changedElsewhere: () =>
      !!request() && request()?.expectedRevision !== revision(),
  };
}

export function AppearanceEditor() {
  const state = useBunja(machineBunja);
  const session = useBunja(rpcSessionBunja);
  const images = useBunja(daemonImagesBunja);
  const titleId = createUniqueId();
  const info = () => images().info();
  const initialName = untrack(() => {
    const info = session().daemonInfo();
    return info.phase === "ready" ? (info.daemonInfo.daemonName ?? "") : "";
  });
  const [name, setName] = createSignal(initialName);
  const [busy, setBusy] = createSignal(false);
  const [preparing, setPreparing] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const icon = mediaDraft(DaemonImageKind.Icon, () => info()?.iconRevision);
  const photo = mediaDraft(DaemonImageKind.Photo, () => info()?.photoRevision);
  const photoUrl = () =>
    photo.clearing() ? undefined : (photo.preview() ?? images().photo());
  const hasPhoto = () =>
    !photo.clearing() && !!(photo.preview() || info()?.photoRevision);
  const custom = () =>
    !icon.clearing() && (!!icon.preview() || info()?.iconIsBuiltIn === false);
  const changed = () =>
    !!(icon.request() || photo.request() || name().trim() !== initialName);
  const disabled = () => busy() || preparing();
  const conflict = () =>
    images().ready() && (icon.changedElsewhere() || photo.changedElsewhere());
  const alert = () => {
    const message = error() ?? images().error();
    if (!conflict()) return message;
    const field = icon.changedElsewhere() ? "icon" : "photo";
    const review = "Undo your " + field + " edit to see the latest version.";
    return (
      (message ?? "The " + field + " changed on another client.") + " " + review
    );
  };
  const canSave = () =>
    changed() &&
    !disabled() &&
    images().canEdit() &&
    !conflict() &&
    (!(icon.request() || photo.request()) ||
      (images().editable() && images().ready())) &&
    (name().trim() === initialName || images().canEditName());
  const fallback = () =>
    inferMachineNameFromUrl(state().machine()?.baseUrl ?? "") ||
    "Unnamed daemon";
  const controller = new AbortController();
  const close = () => images().setEditor(undefined);
  let iconFile!: HTMLInputElement;
  let photoFile!: HTMLInputElement;
  let nameInput: HTMLInputElement | undefined;
  let picker: { kind: Kind; revision?: string } | undefined;

  onCleanup(() => controller.abort());
  createEffect(
    () => images(),
    (current) => current.usePhoto(),
  );
  createEffect(
    () => true,
    () => {
      queueMicrotask(() => {
        if (controller.signal.aborted) return;
        if (images().editor() === "addPhoto" && photoFile?.isConnected)
          choose("photo");
        else nameInput?.focus();
      });
    },
  );

  function choose(kind: Kind) {
    if (disabled() || !images().ready()) return;
    picker = {
      kind,
      revision: kind === "icon" ? info()?.iconRevision : info()?.photoRevision,
    };
    (kind === "icon" ? iconFile : photoFile).click();
  }
  async function select(kind: Kind, input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = "";
    if (!file || disabled() || !images().ready()) return;
    // An absent photo at picker-open is also a meaningful expectation.
    const revision =
      picker?.kind === kind
        ? picker.revision
        : kind === "icon"
          ? info()?.iconRevision
          : info()?.photoRevision;
    picker = undefined;
    setPreparing(true);
    setError(undefined);
    try {
      const image = await prepareDaemonImage(kind, file);
      if (!controller.signal.aborted)
        (kind === "icon" ? icon : photo).stage(revision, image);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not prepare the image.",
      );
    } finally {
      setPreparing(false);
    }
  }
  function resetIcon() {
    if (info()?.iconIsBuiltIn) icon.undo();
    else icon.stage(info()?.iconRevision);
    setError(undefined);
  }
  function removePhoto() {
    if (!info()?.photoRevision) photo.undo();
    else photo.stage(info()?.photoRevision);
    setError(undefined);
  }
  async function save() {
    if (!canSave()) return;
    const nextName = name().trim();
    if ([...nextName].length > 80 || /\p{Cc}/u.test(nextName)) {
      setError("Use at most 80 characters without control characters.");
      return;
    }
    setBusy(true);
    setError(undefined);
    const applied: string[] = [];
    try {
      const transport = await session().webTransport();
      // These RPCs commit independently. Do not submit any stale edits or
      // replay an acknowledged change after a later field fails.
      for (const [label, draft] of [
        ["Icon", icon],
        ["Photo", photo],
      ] as const) {
        const request = draft.request();
        if (!request) continue;
        controller.signal.throwIfAborted();
        if (draft.changedElsewhere())
          throw new Error(label + " changed on another client.");
        await images().save(transport, request);
        applied.push(label);
        draft.undo();
      }
      if (nextName !== initialName) {
        controller.signal.throwIfAborted();
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(15_000),
        ]);
        await untilAborted(
          callUnary(transport, setDaemonNameProc, { name: nextName }, signal),
          signal,
        );
        if (controller.signal.aborted) return;
        await session().refreshDaemonInfo();
      }
      if (!controller.signal.aborted) close();
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Could not save changes.";
      setError(
        (applied.length ? applied.join(" and ") + " saved. " : "") + message,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalDialog
      title="Edit appearance"
      titleId={titleId}
      closeLabel="Close editor"
      onClose={close}
      closeDisabled={busy()}
      bodyClassName={styles.body().class}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div {...styles.fields()}>
          <div {...styles.field()}>
            <TextField
              label="Daemon name"
              autocomplete="off"
              spellcheck={false}
              value={name()}
              ref={(node) => {
                nameInput = node;
              }}
              placeholder={fallback()}
              disabled={busy() || !images().canEditName()}
              onInput={(event) => {
                setName(event.currentTarget.value);
                setError(undefined);
              }}
            />
            <small>Leave blank to use the name from the endpoint.</small>
          </div>
          {images().editable() && !info() && !images().error() ? (
            <small role="status">Loading machine images…</small>
          ) : null}
          {images().editable() && info() ? (
            <>
              <div {...styles.field()}>
                <h3>Icon</h3>
                <div {...styles.media()}>
                  <div {...styles.icon()}>
                    {icon.preview() ? (
                      <img alt="Icon preview" src={icon.preview()} />
                    ) : icon.clearing() ? (
                      <Monitor size={38} />
                    ) : (
                      <MachineIcon machine={state().machine()} size={42} />
                    )}
                  </div>
                  <div {...styles.field()}>
                    <div {...styles.actions()}>
                      <Button
                        size="sm"
                        aria-label="Change icon"
                        disabled={disabled() || !images().ready()}
                        onClick={() => choose("icon")}
                      >
                        Change…
                      </Button>
                      {custom() ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label="Use built-in icon"
                          disabled={disabled()}
                          onClick={resetIcon}
                        >
                          Use built-in
                        </Button>
                      ) : null}
                      {icon.request() ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label="Undo icon change"
                          disabled={disabled()}
                          onClick={() => {
                            icon.undo();
                            setError(undefined);
                          }}
                        >
                          Undo
                        </Button>
                      ) : null}
                    </div>
                    <small>
                      {custom()
                        ? "Custom · SVG or PNG"
                        : icon.clearing()
                          ? "Built-in after saving"
                          : "Built-in"}
                    </small>
                  </div>
                  <input
                    hidden
                    type="file"
                    ref={iconFile}
                    accept={iconAccept}
                    aria-label="Choose icon file"
                    onChange={(event) =>
                      void select("icon", event.currentTarget)
                    }
                  />
                </div>
              </div>
              <div {...styles.field()}>
                <h3>Photo</h3>
                <div {...styles.media()}>
                  {photoUrl() ? (
                    <img
                      {...styles.preview()}
                      alt="Photo preview"
                      src={photoUrl()}
                    />
                  ) : null}
                  <div {...styles.field()}>
                    <div {...styles.actions()}>
                      <Button
                        size="sm"
                        aria-label={
                          hasPhoto() ? "Replace photo" : "Choose photo"
                        }
                        disabled={disabled() || !images().ready()}
                        onClick={() => choose("photo")}
                      >
                        {hasPhoto() ? "Replace…" : "Choose photo…"}
                      </Button>
                      {hasPhoto() ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          tone="danger"
                          aria-label="Remove photo"
                          disabled={disabled()}
                          onClick={removePhoto}
                        >
                          Remove
                        </Button>
                      ) : null}
                      {photo.request() ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label="Undo photo change"
                          disabled={disabled()}
                          onClick={() => {
                            photo.undo();
                            setError(undefined);
                          }}
                        >
                          Undo
                        </Button>
                      ) : null}
                    </div>
                    <small>
                      {hasPhoto()
                        ? "Shown in Daemon only"
                        : "Optional · Resized automatically"}
                    </small>
                  </div>
                  <input
                    hidden
                    type="file"
                    ref={photoFile}
                    aria-label="Choose photo file"
                    accept={photoAccept}
                    onChange={(event) =>
                      void select("photo", event.currentTarget)
                    }
                  />
                </div>
              </div>
            </>
          ) : null}
          {alert() ? (
            <div role="alert" {...styles.error()}>
              {alert()}
            </div>
          ) : null}
          {preparing() ? <small role="status">Preparing preview…</small> : null}
          <small>All paired clients share the name, icon and photo.</small>
        </div>
        <footer {...styles.footer()}>
          <Button onClick={close} disabled={busy()}>
            Cancel
          </Button>
          <Button
            type="submit"
            className={styles.save().class}
            disabled={!canSave()}
          >
            {busy() ? "Saving…" : "Save"}
          </Button>
        </footer>
      </form>
    </ModalDialog>
  );
}

namespace styles {
  export const body = style({
    maxHeight: "calc(100dvh - 120px)",
    overflowY: "auto",
    overscrollBehavior: "contain",
    fontSize: "13px",
    color: theme.textPrimary,
    selectors: {
      "& small": {
        fontSize: "12px",
        lineHeight: 1.5,
        color: theme.textSecondary,
      },
      "& h3, & label > span": {
        fontSize: "13px",
        lineHeight: 1.5,
        fontWeight: 650,
        color: theme.textPrimary,
      },
      "& input[hidden]": { display: "none" },
    },
  });
  export const fields = style({
    display: "grid",
    gap: "16px",
    padding: "16px 18px",
  });
  export const field = style({
    display: "grid",
    minWidth: 0,
    gap: "6px",
    alignContent: "center",
  });
  export const media = style({
    display: "flex",
    gap: "13px",
    alignItems: "center",
  });
  export const actions = style({
    display: "flex",
    gap: "4px",
    flexWrap: "wrap",
  });
  export const icon = style({
    display: "grid",
    placeItems: "center",
    flexShrink: 0,
    width: "62px",
    height: "62px",
    border: `1px solid ${theme.borderLight}`,
    borderRadius: theme.radiusLg,
    backgroundColor: theme.bgSubtle,
    selectors: {
      "& img": { width: "42px", height: "42px", objectFit: "contain" },
    },
  });
  export const preview = style({
    width: "min(112px, 25vw)",
    aspectRatio: "3 / 2",
    objectFit: "cover",
    flexShrink: 0,
    borderRadius: theme.radiusMd,
    border: `1px solid ${theme.borderLight}`,
  });
  export const error = style({
    color: theme.danger,
    fontSize: "12px",
    overflowWrap: "anywhere",
  });
  export const footer = style({
    display: "flex",
    gap: "8px",
    justifyContent: "flex-end",
    padding: "12px 18px",
    position: "sticky",
    bottom: 0,
    backgroundColor: theme.bgPrimary,
    borderTop: `1px solid ${theme.borderLight}`,
    selectors: { "& button": { minWidth: "74px" } },
  });
  export const save = style({
    selectors: {
      "&&": {
        backgroundColor: theme.accent,
        borderColor: theme.accent,
        color: theme.textInverse,
      },
      "&&:hover:not(:disabled)": {
        backgroundColor: theme.accent,
        filter: "brightness(.93)",
      },
    },
  });
}
