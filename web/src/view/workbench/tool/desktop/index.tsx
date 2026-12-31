import { global } from "zyzz/web";
import { style, theme } from "../../../../zyzz.config.ts";
import {
  Breadcrumbs,
  Button,
  Icon,
  MenuButton,
  Presence,
  Spinner,
  StatusDot,
  Toolbar,
  root,
} from "iu";
import back from "@iconify-icons/material-symbols/arrow-back";
import refresh from "@iconify-icons/material-symbols/refresh";
import check from "@iconify-icons/material-symbols/check";
import unlock from "@iconify-icons/material-symbols/lock-open-outline";
import tune from "@iconify-icons/material-symbols/tune";
import keyboard from "@iconify-icons/material-symbols/keyboard-outline";
import cursor from "@iconify-icons/material-symbols/arrow-selector-tool-outline";
import { StreamSettings } from "./stream-settings.tsx";
import { For, createEffect, createMemo, createSignal, untrack } from "solid-js";
import { desktopContentRect } from "../../../../protocol/desktop-input.ts";
import {
  desktopArrangement,
  fitDesktopArrangement,
} from "../../../../protocol/desktop-arrangement.ts";
import {
  desktopCursorMaxWidth,
  desktopCursorPng,
} from "../../../../protocol/desktop-cursor.ts";
import { useBunja } from "bunja/solid";
import { rpcSessionBunja } from "../../../../state/rpc-session.ts";
import { managedDesktopBunja } from "../../../../state/desktop.ts";
import { DesktopDisplayIdContext } from "../../../../state/desktop-context.ts";
import {
  type DesktopTrack,
  type DesktopDisplay,
} from "../../../../protocol/generated/rpc.ts";

export function DesktopTool(
  props: {
    active?: boolean;
    displayId?: string;
    onSelectDisplay?: (displayId: string | undefined) => void;
  } = {},
) {
  const [localSelected, setLocalSelected] = createSignal<string>();
  const selected = () =>
    props.onSelectDisplay ? props.displayId : localSelected();
  const setSelected = (displayId: string | undefined) => {
    if (props.onSelectDisplay) props.onSelectDisplay(displayId);
    else setLocalSelected(displayId);
  };
  return (
    <>
      {props.active !== false &&
        (selected() ? (
          <DesktopDisplayIdContext value={selected}>
            <DesktopSelectedView onBack={() => setSelected(undefined)} />
          </DesktopDisplayIdContext>
        ) : (
          <DesktopDisplayIdContext value={undefined}>
            <DesktopCatalogView onSelect={setSelected} />
          </DesktopDisplayIdContext>
        ))}
    </>
  );
}
function DesktopSelectedView(props: { onBack: () => void }) {
  const desktop = useBunja(managedDesktopBunja);
  const rpc = useBunja(rpcSessionBunja);
  // Keep the canvas itself during a temporary loss, never the old input
  // channel, video receiver or control lease. Drop it on unpair/removal.
  const visibleTracks = createMemo((previous: DesktopTrack[] | undefined) => {
    const screen = desktop();
    const selected = screen.selectedDisplayId();
    const tracks = screen.configuration()?.tracks;
    if (tracks) return tracks.filter((t) => t.viewport.displayId === selected);
    const connection = rpc().connection();
    if (
      (connection.phase === "offline" && connection.recovery) ||
      (connection.phase === "reachable" &&
        (screen.phase() === "idle" || screen.phase() === "connecting"))
    )
      return previous?.filter((t) => t.viewport.displayId === selected) ?? [];
    return [];
  });
  const viewer = Symbol("Screen viewer");
  const [settings, showSettings] = createSignal(false);
  const controls = () => desktop().controlling() && desktop().ownsInput(viewer);
  const viewport = () => visibleTracks()[0]?.viewport;
  const bitrate = () => desktop().configuration()?.totalBitrate;
  const automatic = () => desktop().qualityPolicy()?.type === "auto";
  const loading = () =>
    desktop().phase() === "connecting" || desktop().phase() === "idle";
  const failure = () =>
    desktop().phase() === "error" || desktop().phase() === "unsupported";
  const inputSource = () => desktop().inputSources();
  const sourceName = () =>
    inputSource()?.sources.find((s) => s.id === inputSource()?.currentId)
      ?.name ?? inputSource()?.currentId;
  createEffect(
    createMemo(() => desktop()),
    (model) => model.registerViewer(viewer),
  );
  createEffect(
    createMemo(() => ({
      phase: desktop().phase(),
      selected: desktop().selectedDisplayId(),
    })),
    ({ phase, selected }) => {
      if (phase === "viewing" && !selected) props.onBack();
    },
  );
  return (
    <section
      {...styles.root({ className: "rieul-desktop " + root })}
      data-phase={desktop().phase()}
      data-controlling={desktop().controlling()}
      aria-label="Screen"
    >
      <Toolbar label="Display controls" class="rieul-desktop-toolbar">
        <Button
          variant="ghost"
          padding="fit"
          aria-label="Back to displays"
          title="Back to displays"
          onClick={props.onBack}
        >
          <Icon icon={back} size="1.2em" />
        </Button>
        {controls() ? (
          <Button
            variant="primary"
            aria-label="Release control"
            title="Release control"
            aria-pressed="true"
            disabled={desktop().busy()}
            onClick={() => void desktop().release()}
          >
            <Icon icon={unlock} size="1.2em" />
            <span {...styles.controlLabel()}>Release control</span>
          </Button>
        ) : (
          <Button
            variant="secondary"
            disabled={
              !desktop().inputReady() ||
              desktop().busy() ||
              desktop().phase() !== "viewing"
            }
            aria-label={
              desktop().controlling()
                ? "Control here"
                : desktop().control().holderAttachId
                  ? "Take control from another viewer"
                  : "Control screen"
            }
            title={
              desktop().message() ??
              desktop().availabilityMessage() ??
              (desktop().controlling()
                ? "Move control to this pane"
                : desktop().control().holderAttachId
                  ? "Take control from another viewer and release their held inputs"
                  : "Enable physical keyboard and pointer input. Ctrl+Alt+Escape leaves screen keyboard focus.")
            }
            aria-pressed="false"
            onClick={() =>
              void (desktop().controlling() ||
              !desktop().control().holderAttachId
                ? desktop().acquire(viewer)
                : desktop().takeover(viewer))
            }
          >
            <Icon icon={cursor} size="1.2em" />
            <span {...styles.controlLabel()}>
              {desktop().controlling()
                ? "Control here"
                : desktop().control().holderAttachId
                  ? "Take control"
                  : "Control screen"}
            </span>
          </Button>
        )}
        <span {...styles.spacer()} />
        {viewport() && (
          <span {...styles.quality()}>
            {automatic()
              ? "Auto"
              : viewport()!.width +
                " × " +
                viewport()!.height +
                " · " +
                viewport()!.fps +
                " fps"}
          </span>
        )}
        {inputSource() && (
          <MenuButton
            label="Host input source"
            icon={<Icon icon={keyboard} size="1.2em" />}
            disabled={!controls() || desktop().inputSourceBusy()}
            onOpenChange={(open) => {
              if (open) void desktop().refreshInputSources();
            }}
            actions={(inputSource()?.sources ?? []).map((source) => ({
              label: source.name,
              icon: (
                <Icon
                  icon={
                    source.id === inputSource()?.currentId ? check : keyboard
                  }
                  size="1.2em"
                />
              ),
              onSelect: () =>
                void desktop().chooseInputSource(source.id, viewer),
            }))}
          />
        )}
        {(!desktop().serverOwnsGeometry() || desktop().qualitySupported()) && (
          <Button
            variant="ghost"
            padding="fit"
            aria-label="Stream settings"
            title="Stream settings"
            disabled={!viewport() || desktop().phase() !== "viewing"}
            onClick={() => showSettings(true)}
          >
            <Icon icon={tune} size="1.2em" />
          </Button>
        )}
        <Button
          variant="ghost"
          padding="fit"
          aria-label="Reconnect display"
          title="Reconnect display"
          disabled={loading() || desktop().busy() || !desktop().supported()}
          onClick={() => void desktop().connect()}
        >
          <Icon icon={refresh} size="1.2em" />
        </Button>
      </Toolbar>
      {desktop().inputSourceMessage() && (
        <span role="alert" {...styles.error()}>
          {desktop().inputSourceMessage()}
        </span>
      )}
      <div
        {...styles.viewports({ className: "rieul-desktop-viewports" })}
        data-workbench-clear-scene=""
      >
        <For each={visibleTracks().map((t) => t.viewport.viewportId)}>
          {(id) => (
            <DesktopSurface
              viewer={viewer}
              track={visibleTracks().find((t) => t.viewport.viewportId === id)!}
            />
          )}
        </For>
        {loading() && (
          <div {...styles.loading()}>
            <Spinner label="Connecting display" />
          </div>
        )}
        {failure() && (
          <p {...styles.catalogStatus()} role="alert">
            {desktop().message() ??
              desktop().availabilityMessage() ??
              "Screen is unavailable."}
          </p>
        )}
      </div>
      <footer {...styles.status()}>
        <StatusDot
          tone={failure() ? "danger" : loading() ? "warning" : "success"}
          pulse={loading()}
          label={"Display " + (desktop().selectedDisplayId() ?? "")}
          showLabel
        />
        {controls() && sourceName() && <span>{sourceName()}</span>}
        <span
          title={
            controls()
              ? "Ctrl+Alt+Escape leaves screen keyboard focus"
              : undefined
          }
        >
          {controls()
            ? "Ctrl+Alt+Esc to unfocus"
            : automatic()
              ? "Auto"
              : bitrate()
                ? Number((bitrate()! / 1_000_000).toFixed(2)) + " Mbps"
                : ""}
        </span>
      </footer>
      <Presence when={settings()}>
        {(_, bindings) => (
          <StreamSettings
            bindings={bindings}
            close={() => showSettings(false)}
          />
        )}
      </Presence>
    </section>
  );
}
// Leave space between previews without moving their physical hit targets.
function previewSize(shortSide: number) {
  const gap = Math.min(10, shortSide * 0.15);
  return shortSide > 0 ? (1 - gap / shortSide) * 100 + "%" : "100%";
}

function DesktopCatalogView(props: { onSelect: (displayId: string) => void }) {
  const desktop = useBunja(managedDesktopBunja);
  const [pane, setPane] = createSignal<HTMLElement>();
  const [paneSize, setPaneSize] = createSignal({ width: 0, height: 0 });
  const narrow = createMemo(
    () => paneSize().width > 0 && paneSize().width <= 600,
  );
  const [catalog, setCatalog] = createSignal<HTMLElement>();
  const [size, setSize] = createSignal({ width: 0, height: 0 });
  const arrangement = createMemo(() =>
    desktopArrangement(desktop().displays(), desktop().hostOs()),
  );
  const fit = createMemo(() =>
    fitDesktopArrangement(arrangement(), size().width, size().height),
  );
  // Captions must never cover another monitor in a stacked layout.
  const useList = createMemo(
    () =>
      narrow() ||
      paneSize().height < 170 ||
      arrangement().overlapping ||
      arrangement().tiles.some(
        (tile) =>
          tile.width * fit().scale < 90 ||
          tile.height * fit().scale < 24 ||
          arrangement().tiles.some(
            (other) =>
              other !== tile &&
              other.x < tile.x + tile.width &&
              other.x + other.width > tile.x &&
              other.y >= tile.y + tile.height &&
              (other.y - tile.y - tile.height) * fit().scale < 50,
          ),
      ),
  );
  createEffect(
    createMemo(() => ({ catalog: catalog(), pane: pane() })),
    ({ catalog, pane }) => {
      if (!catalog || !pane) return;
      let frame = 0;
      let stageSize = { width: 0, height: 0 };
      let parentSize = { width: 0, height: 0 };
      const observer = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const next = {
            width: entry.contentRect.width,
            height: entry.contentRect.height,
          };
          if (entry.target === catalog) stageSize = next;
          else parentSize = next;
        }
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          setSize(stageSize);
          setPaneSize(parentSize);
        });
      });
      observer.observe(catalog);
      observer.observe(pane);
      return () => {
        cancelAnimationFrame(frame);
        observer.disconnect();
      };
    },
  );
  const emptyState = createMemo(() => {
    const screen = desktop();
    if (screen.catalogStatusPending()) return;
    const phase = screen.phase();
    if (phase === "error" || phase === "unsupported") {
      return (
        screen.message() ??
        screen.availabilityMessage() ??
        "Screen is unavailable."
      );
    }
    return (
      screen.availabilityMessage() ??
      (phase === "viewing" && !screen.displays().length
        ? "No displays are available."
        : undefined)
    );
  });

  return (
    <section
      {...styles.root({ className: "rieul-desktop " + root })}
      ref={setPane}
      style={{ overflow: "auto" }}
      data-phase={desktop().phase()}
      data-controlling={desktop().controlling()}
      aria-label="Screen"
    >
      <Toolbar label="Displays">
        <Breadcrumbs label="Screen location" items={[{ label: "Displays" }]} />
        {arrangement().tiles.length > 0 && (
          <span {...styles.note()}>Choose a display</span>
        )}
      </Toolbar>
      <nav
        {...styles.catalog()}
        data-workbench-clear-scene=""
        aria-label="Displays"
        style={
          narrow() && arrangement().tiles.length > 0
            ? {
                flex: "0 0 auto",
                height: "auto",
              }
            : undefined
        }
      >
        <div
          {...styles.arrangementContent({
            className: "rieul-desktop-arrangement-content",
          })}
          ref={setCatalog}
          style={
            narrow() && arrangement().tiles.length > 0
              ? {
                  height: "auto",
                  "aspect-ratio": `${arrangement().width} / ${arrangement().height}`,
                  "max-height": "max(80px, calc(65cqh - 4rem))",
                }
              : undefined
          }
        >
          {desktop().catalogStatusPending() && !arrangement().tiles.length && (
            <div {...styles.loading()}>
              <Spinner label="Loading displays" />
            </div>
          )}
          {emptyState() && (
            <p role="status" {...styles.catalogStatus()}>
              {emptyState()}
            </p>
          )}
          <For each={arrangement().tiles}>
            {(tile) => (
              <button
                type="button"
                {...styles.previewTile()}
                style={{
                  "--preview-size": previewSize(
                    Math.min(tile.width, tile.height) * fit().scale,
                  ),
                  left: `${fit().left + tile.x * fit().scale}px`,
                  top: `${fit().top + tile.y * fit().scale}px`,
                  width: `${tile.width * fit().scale}px`,
                  height: `${tile.height * fit().scale}px`,
                }}
                aria-label={`Display ${tile.display.displayId}`}
                title={`Open display ${tile.display.displayId}`}
                disabled={desktop().phase() !== "viewing"}
                onClick={() => props.onSelect(tile.display.displayId)}
              >
                <DesktopPreview display={tile.display} />
                {!useList() && (
                  <span {...styles.caption()}>
                    <strong>Display {tile.display.displayId}</strong>
                    <small>
                      {tile.display.bounds.width} × {tile.display.bounds.height}
                    </small>
                  </span>
                )}
              </button>
            )}
          </For>
        </div>
      </nav>
      {paneSize().width > 0 &&
        paneSize().height > 0 &&
        desktop().displays().length > 0 &&
        useList() && (
          <nav
            {...styles.displayChoices()}
            aria-label="Monitor list"
            style={{ "max-height": narrow() ? "none" : "30%" }}
          >
            <For each={desktop().displays()}>
              {(display) => (
                <button
                  type="button"
                  {...styles.displayChoice()}
                  disabled={desktop().phase() !== "viewing"}
                  aria-label={`Choose monitor ${display.displayId}`}
                  onClick={() => props.onSelect(display.displayId)}
                >
                  <span>Display {display.displayId}</span>
                  <span {...styles.choiceMetadata()}>
                    {display.bounds.width} × {display.bounds.height}
                  </span>
                </button>
              )}
            </For>
          </nav>
        )}
    </section>
  );
}
function DesktopPreview(props: { display: DesktopDisplay }) {
  const desktop = useBunja(managedDesktopBunja);
  const [canvas, setCanvas] = createSignal<HTMLCanvasElement>();
  createEffect(
    createMemo(() => ({
      canvas: canvas(),
      model: desktop(),
      display: props.display,
    })),
    ({ canvas, model, display }) => {
      if (!canvas) return;
      const scale = Math.min(
        1,
        320 / display.bounds.width,
        180 / display.bounds.height,
      );
      canvas.width = Math.max(
        2,
        Math.floor((display.bounds.width * scale) / 2) * 2,
      );
      canvas.height = Math.max(
        2,
        Math.floor((display.bounds.height * scale) / 2) * 2,
      );
      let stop: (() => void) | undefined;
      let visible = false;
      let contextLost = false;
      const sync = () => {
        if (visible && !contextLost && !canvas.ownerDocument.hidden)
          stop ??= model.registerPreviewSurface(display.displayId, canvas);
        else {
          stop?.();
          stop = undefined;
        }
      };
      const observer = new IntersectionObserver((entries) => {
        // A resize can hide and reveal this canvas in the same delivery.
        // Only the final intersection describes its current visibility.
        visible = entries.at(-1)!.isIntersecting;
        sync();
      });
      observer.observe(canvas);
      const lost = () => {
        contextLost = true;
        sync();
      };
      const restored = () => {
        contextLost = false;
        sync();
      };
      canvas.addEventListener("contextlost", lost);
      canvas.addEventListener("contextrestored", restored);
      canvas.ownerDocument.addEventListener("visibilitychange", sync);
      return () => {
        observer.disconnect();
        canvas.removeEventListener("contextlost", lost);
        canvas.removeEventListener("contextrestored", restored);
        canvas.ownerDocument.removeEventListener("visibilitychange", sync);
        stop?.();
      };
    },
  );
  return (
    <>
      <canvas
        ref={setCanvas}
        class="rieul-desktop-preview-canvas"
        aria-hidden="true"
      />
    </>
  );
}
function DesktopSurface(props: { track: DesktopTrack; viewer: symbol }) {
  const desktop = useBunja(managedDesktopBunja);
  const [canvas, setCanvas] = createSignal<HTMLCanvasElement>();
  const [canvasSize, setCanvasSize] = createSignal({ width: 0, height: 0 });
  createEffect(
    createMemo(() => canvas()),
    (element) => {
      if (!element) return;
      // Start on the mounted frame, after Solid has adopted its template nodes.
      const fade =
        element.isConnected &&
        !matchMedia("(prefers-reduced-motion: reduce)").matches
          ? element.parentElement?.animate([{ opacity: 0 }, { opacity: 1 }], {
              duration: 200,
              easing: "ease-out",
            })
          : undefined;
      const observer = new ResizeObserver(([entry]) =>
        setCanvasSize({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        }),
      );
      observer.observe(element);
      return () => {
        observer.disconnect();
        fade?.cancel();
      };
    },
  );
  const contentRect = createMemo(() =>
    desktopContentRect(
      { left: 0, top: 0, ...canvasSize() },
      props.track.viewport.width,
      props.track.viewport.height,
    ),
  );
  const surfaceGeometry = createMemo(() =>
    JSON.stringify([
      props.track.viewport.viewportId,
      props.track.viewport.width,
      props.track.viewport.height,
    ]),
  );
  createEffect(
    createMemo(() => ({
      canvas: canvas(),
      geometry: surfaceGeometry(),
      model: desktop(),
    })),
    ({ canvas, geometry, model }) => {
      if (!canvas) return;
      const [id, width, height] = JSON.parse(geometry) as [
        string,
        number,
        number,
      ];
      canvas.width = width;
      canvas.height = height;
      const cleanup = untrack(() =>
        model.registerSurface(id, canvas, props.viewer),
      );
      return () => untrack(cleanup);
    },
  );
  const [shape, setShape] = createSignal<{
    url: string;
    width: number;
    height: number;
  }>();
  createEffect(
    createMemo(() => desktop().cursor()?.shape),
    (bytes) => {
      if (!bytes) {
        setShape(undefined);
        return;
      }
      const dimensions = desktopCursorPng(bytes);
      if (!dimensions) {
        setShape(undefined);
        return;
      }
      const url = URL.createObjectURL(
        new Blob([new Uint8Array(bytes)], { type: "image/png" }),
      );
      setShape({ url, ...dimensions });
      return () => URL.revokeObjectURL(url);
    },
  );
  const cursor = createMemo(() => {
    const cursor = desktop().cursor(),
      display = desktop()
        .displays()
        .find((d) => d.displayId === props.track.viewport.displayId),
      crop = props.track.viewport.crop;
    if (
      !cursor?.visible ||
      !display ||
      (cursor.displayId !== undefined &&
        cursor.displayId !== display.displayId) ||
      cursor.layoutEpoch !== desktop().configuration()?.layoutEpoch
    )
      return;
    const x = cursor.x - display.bounds.x - crop.x,
      y = cursor.y - display.bounds.y - crop.y;
    if (x < 0 || y < 0 || x >= crop.width || y >= crop.height) return;
    const rect = contentRect();
    if (!rect) return;
    return {
      left: `${rect.left + (x / crop.width) * rect.width}px`,
      top: `${rect.top + (y / crop.height) * rect.height}px`,
    };
  });
  return (
    <article
      {...styles.viewport({ className: "rieul-desktop-viewport" })}
      data-viewport-id={props.track.viewport.viewportId}
    >
      <div {...styles.frame({ className: "rieul-desktop-frame" })}>
        {contentRect() ? (
          <div
            {...styles.monitorBacking({
              className: "rieul-desktop-monitor-backing",
            })}
            aria-hidden="true"
            style={{
              left: `${contentRect()!.left}px`,
              top: `${contentRect()!.top}px`,
              width: `${contentRect()!.width}px`,
              height: `${contentRect()!.height}px`,
            }}
          />
        ) : null}
        <canvas
          ref={setCanvas}
          class="rieul-desktop-canvas"
          tabindex={0}
          aria-label={`Display ${props.track.viewport.displayId}`}
          aria-description="Physical keys only. Ctrl+Alt+Escape leaves screen keyboard focus."
        />
        <span
          {...styles.cursor({ className: "rieul-desktop-cursor" })}
          data-visible={!!cursor()}
          aria-hidden="true"
          style={{
            display: cursor() ? undefined : "none",
            left: cursor()?.left,
            top: cursor()?.top,
            width: shape()
              ? `${(shape()!.width / props.track.viewport.crop.width) * (contentRect()?.width ?? 0)}px`
              : undefined,
            "max-width": shape()
              ? `${desktopCursorMaxWidth(shape()!)}px`
              : undefined,
            transform: shape()
              ? `translate(-${((desktop().cursor()?.hotspotX ?? 0) / shape()!.width) * 100}%, -${((desktop().cursor()?.hotspotY ?? 0) / shape()!.height) * 100}%)`
              : undefined,
          }}
        >
          {shape() ? (
            <img src={shape()!.url} alt="" {...styles.cursorImage()} />
          ) : (
            "↖"
          )}
        </span>
      </div>
    </article>
  );
}

namespace styles {
  export const spacer = style({ flex: 1 });
  export const note = style({
    fontSize: "12px",
    color: theme.textSecondary,
    whiteSpace: "nowrap",
    "@container screen (max-width:240px)": { display: "none" },
  });
  export const controlLabel = style({
    "@container screen (max-width:330px)": { display: "none" },
  });
  export const quality = style({
    fontSize: "12px",
    color: theme.textSecondary,
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
    "@container screen (max-width:505px)": { display: "none" },
  });
  export const status = style({
    display: "flex",
    alignItems: "center",
    flex: "none",
    height: "var(--iu-row-height)",
    "@container screen (max-height:90px)": { display: "none" },
    justifyContent: "space-between",
    gap: "10px",
    paddingInline: "14px",
    fontSize: "12px",
    color: theme.textSecondary,
    backgroundColor: "var(--workspace-bar, var(--rieul-bg-header))",
    boxShadow: `inset 0 1px ${theme.borderLight}`,
    selectors: {
      "& > *": {
        minWidth: "0",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
      },
      "& > :last-child": { flex: "none", maxWidth: "65%" },
    },
  });
  export const error = style({
    maxHeight: "25%",
    overflow: "auto",
    padding: "4px 12px",
    fontSize: "12px",
    overflowWrap: "anywhere",
  });
  export const loading = style({
    position: "absolute",
    inset: "0",
    display: "grid",
    placeItems: "center",
    color: "white",
    backgroundColor: "#192334a1",
    fontSize: "2em",
    pointerEvents: "none",
  });
  export const caption = style({
    position: "absolute",
    top: "calc(100% + 10px)",
    insetInline: "0",
    display: "grid",
    gap: "3px",
    lineHeight: 1.25,
    color: "#f6f8ff",
    pointerEvents: "none",
    selectors: {
      "& strong": {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      },
      "& small": { fontSize: "11px", color: "#bdc7da" },
    },
  });
  export const previewTile = style({
    position: "absolute",
    display: "grid",
    placeItems: "center",
    gridTemplateColumns: "minmax(0, 1fr)",
    gridTemplateRows: "minmax(0, 1fr)",
    boxSizing: "border-box",
    padding: "0",
    border: "0",
    borderRadius: "6px",
    textAlign: "center",
    cursor: "pointer",
    "@media (prefers-reduced-motion: no-preference)": {
      transition: "scale .2s, outline-offset .2s",
      selectors: { "&:hover:enabled": { scale: 1.012 } },
    },
    selectors: {
      "&:hover:enabled, &:focus-visible": {
        outline: "2px solid #a2d3ff",
        outlineOffset: "2px",
        zIndex: 1,
      },
      "&:disabled": { opacity: 0.6, cursor: "default" },
    },
  });
  export const catalog = style({
    position: "relative",
    background: "radial-gradient(ellipse at 50% 48%, #323b4d, #121925 75%)",
    boxSizing: "border-box",
    paddingBlock: "min(7cqh, 52px)",
    paddingInline: "5%",
    "@container screen (max-width:600px)": {
      paddingBlock: "2rem",
      paddingInline: "1rem",
    },
    "@container screen (min-width:601px) and (min-height:170px)": {
      paddingBlock: "56px",
    },
    border: "0",
    borderRadius: "0",
    flex: "1 1 0",
    minWidth: "0",
    minHeight: "0",
    overflow: "hidden",
  });
  export const arrangementContent = style({
    position: "relative",
    width: "100%",
    height: "100%",
    minWidth: "0",
    minHeight: "0",
  });
  export const displayChoices = style({
    backgroundColor: "#121925",
    alignContent: "start",
    "@container screen (max-width:600px)": { flexGrow: 1 },
    display: "grid",
    flexShrink: 0,
    overflow: "auto",
  });
  export const displayChoice = style({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    minHeight: "44px",
    width: "100%",
    padding: "8px",
    boxSizing: "border-box",
    textAlign: "left",
    overflowWrap: "anywhere",
    color: "#f6f8ff",
    paddingInline: "1rem",
    cursor: "pointer",
    selectors: {
      "&:hover": { backgroundColor: "rgb(255 255 255 / 8%)" },
      "&:focus-visible": {
        outline: "2px solid",
        outlineColor: theme.focus,
        outlineOffset: "-3px",
      },
      "&:disabled": { opacity: 0.6, cursor: "default" },
    },
  });
  export const choiceMetadata = style({
    color: "#bdc7da",
    fontSize: "12px",
  });
  export const cursorImage = style({ width: "100%", display: "block" });
  export const root = style({
    containerType: "size",
    containerName: "screen",
    fontSize: "13px",
    display: "flex",
    flexDirection: "column",
    minWidth: "0",
    minHeight: "0",
    height: "100%",
    overflow: "hidden",
    backgroundColor: "var(--workspace-screen-base, var(--rieul-bg-primary))",
    color: theme.textPrimary,
  });
  export const catalogStatus = style({
    position: "absolute",
    inset: "0",
    display: "grid",
    placeItems: "center",
    textAlign: "center",
    pointerEvents: "none",
    zIndex: 1,
    margin: "0",
    color: "#eef2fa",
    textShadow: "0 1px 3px #000",
    fontSize: "13px",
    lineHeight: 1.5,
  });
  export const viewports = style({
    position: "relative",
    backgroundColor: "#111825",
    display: "flex",
    flex: "1 1 0",
    minWidth: "0",
    minHeight: "0",
    overflow: "hidden",
  });
  export const viewport = style({
    display: "flex",
    flex: "1 1 0",
    minWidth: "0",
    minHeight: "0",
    overflow: "hidden",
  });
  export const frame = style({
    flex: "1 1 0",
    minWidth: "0",
    minHeight: "0",
    overflow: "hidden",
    position: "relative",
    backgroundColor: "transparent",
  });
  export const monitorBacking = style({
    position: "absolute",
    pointerEvents: "none",
    backgroundColor: "#000",
  });
  export const cursor = style({
    position: "absolute",
    pointerEvents: "none",
    color: "white",
    fontSize: "20px",
    lineHeight: 1,
    textShadow: "0 1px 2px black",
    selectors: { '&[data-visible="false"]': { display: "none" } },
  });
}

global({
  ".rieul-desktop-preview-canvas": {
    borderRadius: "5px",
    display: "block",
    width: "var(--preview-size)",
    height: "var(--preview-size)",
    objectFit: "contain",
    pointerEvents: "none",
  },
  ".rieul-desktop-canvas": {
    position: "relative",
    display: "block",
    width: "100%",
    height: "100%",
    objectFit: "contain",
    maxWidth: "100%",
    outlineOffset: "-2px",
    touchAction: "none",
    backgroundColor: "transparent",
  },
  ".rieul-desktop-canvas:focus-visible": {
    outline: "2px solid",
    outlineColor: theme.focus,
  },
  ".rieul-desktop-window": {
    margin: 0,
    minHeight: "100dvh",
    padding: "12px",
    backgroundColor: theme.bgPrimary,
    color: theme.textPrimary,
    fontFamily: theme.fontNative,
  },
  ".rieul-desktop-window > p": {
    margin: "0 0 12px",
    color: theme.textTertiary,
    fontSize: "12px",
    lineHeight: 1.5,
  },
});
