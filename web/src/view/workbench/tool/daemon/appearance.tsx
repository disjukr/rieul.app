import { useBunja } from "bunja/solid";
import {
  createEffect,
  createSignal,
  createUniqueId,
  onCleanup,
} from "solid-js";
import { Maximize2, Pencil, Plus } from "../../../../solid/icons.tsx";
import { daemonImagesBunja } from "../../../../state/daemon-images.ts";
import { machineBunja } from "../../../../state/machine-store.ts";
import { inferMachineNameFromUrl } from "../../../../state/machines.ts";
import { style, theme } from "../../../../zyzz.config.ts";
import { MachineIcon } from "../../../machine-icon.tsx";
import { Button } from "../../../ui/button.tsx";
import { ModalDialog } from "../../../ui/dialog.tsx";

export function DaemonAppearance(props: {
  active: boolean;
  name?: string;
  endpoint?: string;
}) {
  const state = useBunja(machineBunja);
  const images = useBunja(daemonImagesBunja);
  const name = () =>
    props.name?.trim() ||
    inferMachineNameFromUrl(props.endpoint ?? "") ||
    "Unnamed daemon";
  const [zoom, setZoom] = createSignal(false);
  const [visible, setVisible] = createSignal(!document.hidden);
  const titleId = createUniqueId();
  const visibility = () => setVisible(!document.hidden);
  document.addEventListener("visibilitychange", visibility);
  onCleanup(() => document.removeEventListener("visibilitychange", visibility));
  createEffect(
    () => (props.active && visible() ? images() : undefined),
    (current) => current?.usePhoto(),
  );
  createEffect(
    () => props.active && images().photo(),
    (url) => {
      if (!url) setZoom(false);
    },
  );
  const photo = () => images().photo();
  const error = () =>
    images().error() ?? images().photoError() ?? images().iconError();

  return (
    <header {...styles.profile()} data-photo={photo() ? "true" : undefined}>
      {photo() ? (
        <button
          type="button"
          {...styles.photo()}
          aria-label="View machine photo"
          onClick={() => setZoom(true)}
        >
          <img src={photo()} alt="" draggable={false} />
          <span {...styles.expand()}>
            <Maximize2 size={15} />
          </span>
        </button>
      ) : null}
      <div {...styles.summary()}>
        <MachineIcon
          machine={state().machine()}
          size={42}
          onPhoto={!!photo()}
        />
        <div {...styles.identity()}>
          <h1 title={name()}>{name()}</h1>
          <div {...styles.endpoint()} title={props.endpoint}>
            {props.endpoint ?? "Unknown endpoint"}
          </div>
          {!photo() && images().editable() && images().ready() ? (
            images().info()?.photoRevision ? (
              !error() ? (
                <span {...styles.note()}>Loading photo…</span>
              ) : null
            ) : (
              <button
                {...styles.add()}
                type="button"
                onClick={() => images().setEditor("addPhoto")}
              >
                <Plus size={14} /> Add photo
              </button>
            )
          ) : null}
          {error() ? (
            <div role="status" {...styles.note()}>
              {error()}{" "}
              <button
                {...styles.retry()}
                type="button"
                onClick={() => images().refresh()}
              >
                Retry
              </button>
            </div>
          ) : null}
        </div>
        {images().canEdit() ? (
          <Button
            size="sm"
            variant="outline"
            aria-label="Edit appearance"
            onClick={() => images().setEditor("edit")}
          >
            <Pencil size={13} /> Edit
          </Button>
        ) : null}
      </div>
      {zoom() && photo() ? (
        <ModalDialog
          titleId={titleId}
          title={name()}
          className={styles.lightbox().class}
          closeLabel="Close photo"
          onClose={() => setZoom(false)}
        >
          <img {...styles.full()} src={photo()} alt={`Photo of ${name()}`} />
        </ModalDialog>
      ) : null}
    </header>
  );
}

namespace styles {
  export const profile = style({
    display: "grid",
    position: "relative",
    isolation: "isolate",
    minWidth: 0,
    overflow: "hidden",
    backgroundColor: "var(--workspace-card, var(--rieul-bg-primary))",
    border: `1px solid ${theme.borderLight}`,
    borderRadius: theme.radiusLg,
    selectors: {
      "&[data-photo] > div": {
        alignItems: "center",
        alignSelf: "end",
        color: "#fff",
        paddingTop: "58px",
        background:
          "linear-gradient(0deg, #081323ed, #0813239c 58%, transparent)",
        pointerEvents: "none",
      },
      "&[data-photo] > div button": { pointerEvents: "auto" },
      "&[data-photo] > div [title]": { color: "inherit" },
    },
  });
  export const photo = style({
    position: "relative",
    gridArea: "1 / 1",
    minHeight: "clamp(188px, 36cqi, 300px)",
    width: "100%",
    cursor: "zoom-in",
    backgroundColor: theme.bgMuted,
    selectors: {
      "& img": {
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        objectFit: "cover",
        objectPosition: "50% 37%",
      },
      "&:focus-visible": {
        outline: `3px solid ${theme.focus}`,
        outlineOffset: "-3px",
      },
      "&:hover > span": {
        backgroundColor: theme.bgPrimary,
        color: theme.textPrimary,
      },
    },
  });
  export const expand = style({
    position: "absolute",
    top: "10px",
    right: "10px",
    display: "grid",
    placeItems: "center",
    width: "29px",
    height: "29px",
    borderRadius: theme.radiusMd,
    backgroundColor: "#08132394",
    color: "white",
  });
  export const summary = style({
    display: "flex",
    gridArea: "1 / 1",
    alignItems: "flex-start",
    position: "relative",
    gap: "12px",
    minWidth: "0",
    padding: "15px 16px",
    color: theme.textStrong,
    selectors: { "& > button": { flexShrink: 0, marginBlock: "4px" } },
    "@container workbench-tab-page (max-width:420px)": {
      gap: "8px",
      padding: "12px",
      selectors: {
        "& > button svg": { display: "none" },
        "& [data-icon-source]": {
          width: "32px !important",
          height: "32px !important",
        },
      },
    },
  });
  export const identity = style({
    flex: "1 1 0%",
    minWidth: "0",
    selectors: {
      "& h1": {
        fontSize: "clamp(16px, 3cqi, 21px)",
        fontWeight: 760,
        lineHeight: 1.25,
        letterSpacing: "-0.02em",
        overflowWrap: "anywhere",
      },
    },
  });
  export const endpoint = style({
    marginTop: "3px",
    color: theme.textSecondary,
    fontFamily: "ui-monospace, monospace",
    fontSize: "12px",
    lineHeight: 1.5,
    overflowWrap: "anywhere",
    userSelect: "text",
  });
  export const add = style({
    display: "inline-flex",
    gap: "4px",
    alignItems: "center",
    color: theme.accent,
    cursor: "pointer",
    fontSize: "12px",
    fontWeight: 650,
    marginTop: "6px",
    minHeight: "23px",
    borderRadius: theme.radiusSm,
    selectors: {
      "&:hover": { textDecoration: "underline" },
      "&:focus-visible": { outline: `2px solid ${theme.focus}` },
    },
  });
  export const note = style({
    display: "block",
    marginTop: "5px",
    fontSize: "12px",
    overflowWrap: "anywhere",
  });
  export const retry = style({
    cursor: "pointer",
    textDecoration: "underline",
  });
  export const lightbox = style({
    width: "min(960px,calc(100vw - 32px)) !important",
  });
  export const full = style({
    width: "100%",
    maxHeight: "calc(100dvh - 132px)",
    objectFit: "contain",
    backgroundColor: theme.bgMuted,
  });
}
