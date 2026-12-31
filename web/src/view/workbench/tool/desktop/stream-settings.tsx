import { useBunja } from "bunja/solid";
import { createSignal, untrack } from "solid-js";
import {
  Button,
  Checkbox,
  Dialog,
  NumberField,
  Select,
  Stack,
  type PresenceBindings,
} from "iu";
import { managedDesktopBunja } from "../../../../state/desktop.ts";
import {
  DesktopQualityVerification,
  type DesktopQualitySupport,
} from "../../../../protocol/generated/rpc.ts";

export function StreamSettings(props: {
  bindings: PresenceBindings;
  close: () => void;
}) {
  const desktop = useBunja(managedDesktopBunja);
  const initial = untrack(() => desktop().configuration());
  const [height, setHeight] = createSignal(
    untrack(() => desktop().outputHeight()),
  );
  const [auto, setAuto] = createSignal(
    untrack(() => desktop().qualityPolicy()?.type === "auto"),
  );
  const [fps, setFps] = createSignal<number | null>(
    initial?.tracks[0]?.viewport.fps || 60,
  );
  const [mbps, setMbps] = createSignal<number | null>(
    initial && initial.totalBitrate >= 100_000
      ? initial.totalBitrate / 1_000_000
      : 20,
  );
  const [index, setIndex] = createSignal(0);
  const [checked, setChecked] = createSignal<DesktopQualitySupport>();
  // A layout or session change invalidates the host’s previous verification.
  const support = () =>
    checked() === desktop().qualitySupport() ? checked() : undefined;
  const candidate = () => support()?.candidates[index()];
  const resizing = () =>
    !desktop().serverOwnsGeometry() && height() !== desktop().outputHeight();
  const quality = () => desktop().qualitySupported() && !resizing();
  const busy = () =>
    desktop().qualityBusy() ||
    desktop().busy() ||
    desktop().phase() !== "viewing";
  const valid = () =>
    Number.isInteger(fps()) &&
    fps()! >= 1 &&
    fps()! <= 120 &&
    mbps() != null &&
    mbps()! >= 0.1 &&
    mbps()! <= 100;
  function canApply() {
    if (busy()) return false;
    if (resizing()) return true;
    if (!quality()) return false;
    if (auto()) return support()?.automaticAvailable !== false;
    return candidate()?.verification === DesktopQualityVerification.Verified;
  }
  async function check() {
    const model = desktop();
    setChecked(undefined);
    await model.queryQuality(
      auto()
        ? undefined
        : { fps: fps()!, totalBitrate: Math.round(mbps()! * 1_000_000) },
    );
    const result = model.qualitySupport();
    setIndex(
      Math.max(
        0,
        result?.candidates.findIndex(
          (c) => c.verification === DesktopQualityVerification.Verified,
        ) ?? 0,
      ),
    );
    setChecked(result);
  }
  async function apply() {
    const model = desktop();
    if (resizing()) {
      await model.resize(height());
      props.close();
      return;
    }
    if (!quality()) return;
    if (auto()) {
      if (!support()) await check();
      if (!support()?.automaticAvailable || !props.bindings.open) return;
      await model.applyQuality({ type: "auto" });
    } else {
      const item = candidate();
      if (item?.verification !== DesktopQualityVerification.Verified) return;
      await model.applyQuality({ type: "manual", target: item.target });
    }
    if (!model.qualityMessage()) props.close();
  }
  return (
    <Dialog
      title="Stream settings"
      {...props.bindings}
      onOpenChange={(open) => {
        if (!open) props.close();
      }}
      actions={() => (
        <>
          <Button variant="ghost" onClick={props.close}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!canApply()}
            onClick={() => void apply()}
          >
            Apply
          </Button>
        </>
      )}
    >
      <Stack gap="1em">
        {!desktop().serverOwnsGeometry() && (
          <Select
            native
            label="Maximum video size"
            disabled={busy()}
            value={String(height())}
            options={[720, 1080, 2160].map((h) => ({
              value: String(h),
              label: (h * 16) / 9 + " × " + h,
            }))}
            onValueChange={(v) => {
              setHeight(Number(v));
              setChecked(undefined);
            }}
          />
        )}
        {resizing() && (
          <p>Changes the stream size only. Held inputs will be released.</p>
        )}
        {quality() && (
          <>
            <Checkbox
              label="Automatic quality"
              disabled={busy()}
              checked={auto()}
              onChange={(e) => {
                setAuto(e.currentTarget.checked);
                setChecked(undefined);
              }}
            />
            <NumberField
              label="Target FPS"
              min={1}
              max={120}
              steppers
              value={fps()}
              disabled={busy() || auto()}
              onValueChange={(n) => {
                setFps(n);
                setChecked(undefined);
              }}
            />
            <NumberField
              label="Shared bitrate target (Mbps)"
              min={0.1}
              max={100}
              step={0.1}
              steppers
              value={mbps()}
              disabled={busy() || auto()}
              onValueChange={(n) => {
                setMbps(n);
                setChecked(undefined);
              }}
            />
            {!auto() && (
              <>
                {!valid() && (
                  <p role="alert">Use 1–120 FPS and 0.1–100 Mbps.</p>
                )}
                <Button
                  disabled={busy() || !valid()}
                  onClick={() => void check()}
                >
                  Check quality support
                </Button>
                {support() && (
                  <>
                    <Select
                      native
                      label="Verified video quality target"
                      value={String(index())}
                      disabled={busy()}
                      onValueChange={(v) => setIndex(Number(v))}
                      options={support()!.candidates.map((c, i) => ({
                        value: String(i),
                        label:
                          c.target.fps +
                          " FPS · " +
                          c.target.totalBitrate / 1_000_000 +
                          " Mbps",
                        disabled:
                          c.verification !==
                          DesktopQualityVerification.Verified,
                      }))}
                    />
                    {candidate()?.reason && <p>{candidate()?.reason}</p>}
                    {!candidate() && (
                      <p role="status">No verified targets available.</p>
                    )}
                  </>
                )}
              </>
            )}
            {auto() && support()?.automaticAvailable === false && (
              <p role="alert">Automatic quality is unavailable.</p>
            )}
          </>
        )}
        {desktop().qualityBusy() && (
          <p role="status">Updating stream settings…</p>
        )}
        {desktop().qualityMessage() && (
          <p role="alert">{desktop().qualityMessage()}</p>
        )}
      </Stack>
    </Dialog>
  );
}
