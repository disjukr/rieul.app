import { useBunja } from "bunja/solid";
import { Monitor } from "../solid/icons.tsx";
import { daemonImagesBunja } from "../state/daemon-images.ts";
import {
  MachineBaseUrlScope,
  MachineIdScope,
} from "../state/machine-scopes.ts";
import type { Machine } from "../state/machines.ts";
import { style, theme } from "../zyzz.config.ts";

// Light, dark and over-photo variants of the same hue.
const palette = [
  ["#c63e65", "#ff8fb0", "#ff97b6"],
  ["#048678", "#4ed4c0", "#65e4cd"],
  ["#924bc1", "#ce94f5", "#d8a5f7"],
  ["#1374d7", "#65b2ff", "#76bbff"],
  ["#c45c12", "#ffa25d", "#ffb679"],
  ["#212429", "#edf0f4", "#edf0f4"],
  ["#907006", "#e4cc61", "#f3d963"],
  ["#4a42ac", "#a39bff", "#b9b3ff"],
  ["#488021", "#9cd661", "#a6ef76"],
  ["#af3528", "#ff8971", "#ff9a85"],
] as const;

function iconColor(slot: number, onPhoto = false) {
  const colors = palette[slot];
  if (colors)
    return onPhoto ? colors[2] : `light-dark(${colors[0]},${colors[1]})`;
  const n = slot - palette.length;
  const hue = (212 + n * 137.507764) % 360;
  const light = `oklch(${n % 2 ? 48 : 54}% .134 ${hue})`;
  const dark = `oklch(${n % 2 ? 74 : 81}% .136 ${hue})`;
  return onPhoto ? dark : `light-dark(${light},${dark})`;
}

export function MachineIcon(props: {
  machine?: Machine;
  size: number;
  onPhoto?: boolean;
}) {
  // A menu can list other machines inside the active machine's provider.
  const images = useBunja(daemonImagesBunja, () => [
    MachineIdScope.bind(props.machine?.id),
    MachineBaseUrlScope.bind(props.machine?.baseUrl),
  ]);
  const url = () => images().icon();
  const builtIn = () =>
    images().info()?.iconIsBuiltIn ?? !props.machine?.customIcon;
  return (
    <span
      {...styles.icon()}
      style={{ width: props.size + "px", height: props.size + "px" }}
      data-icon-source={
        url() ? (builtIn() ? "built-in" : "custom") : "placeholder"
      }
      data-icon-slot={builtIn() ? props.machine?.iconSlot : undefined}
      data-on-photo={props.onPhoto || undefined}
      aria-hidden="true"
    >
      {!url() ? (
        <Monitor size={props.size} />
      ) : builtIn() ? (
        <span
          {...styles.mask()}
          style={{
            "mask-image": `url("${url()}")`,
            "background-color": iconColor(
              props.machine?.iconSlot ?? 0,
              props.onPhoto,
            ),
          }}
        />
      ) : (
        <img {...styles.custom()} src={url()} alt="" draggable={false} />
      )}
    </span>
  );
}

namespace styles {
  export const icon = style({
    display: "inline-flex",
    flex: "0 0 auto",
    alignItems: "center",
    justifyContent: "center",
    color: theme.textTertiary,
    selectors: {
      "&[data-on-photo]": {
        color: "white",
        filter: "drop-shadow(0 1px 2px #0008)",
      },
      "& svg": { color: "inherit" },
    },
  });
  export const mask = style({
    width: "100%",
    height: "100%",
    maskRepeat: "no-repeat",
    maskPosition: "center",
    maskSize: "contain",
  });
  export const custom = style({
    width: "100%",
    height: "100%",
    objectFit: "contain",
  });
}
