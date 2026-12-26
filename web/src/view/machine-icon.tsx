import { Dynamic } from "@solidjs/web";
import { style } from "../zyzz.config.ts";
import {
  CircuitBoard,
  Cpu,
  HardDrive,
  Laptop,
  Monitor,
  PcCase,
  Router,
  Server,
} from "../solid/icons.tsx";
import type {
  Machine,
  MachineColor,
  MachineIconName,
} from "../state/machines.ts";

export const machineIconOptions: {
  icon: typeof Monitor;
  label: string;
  name: MachineIconName;
}[] = [
  { icon: Monitor, label: "Monitor", name: "monitor" },
  { icon: Laptop, label: "Laptop", name: "laptop" },
  { icon: Server, label: "Server", name: "server" },
  { icon: Cpu, label: "CPU", name: "cpu" },
  { icon: HardDrive, label: "Drive", name: "hard-drive" },
  { icon: Router, label: "Router", name: "router" },
  { icon: CircuitBoard, label: "Board", name: "circuit-board" },
  { icon: PcCase, label: "PC case", name: "pc-case" },
];

export function MachineIcon(props: { machine?: Machine; size: number }) {
  const icon = () =>
    machineIconOptions.find((item) => item.name === props.machine?.icon)
      ?.icon ?? Monitor;
  return (
    <span
      {...styles.icon()}
      data-color={props.machine?.color}
      aria-hidden="true"
    >
      <Dynamic component={icon()} size={props.size} />
    </span>
  );
}

export function ColorSwatch(props: { color: MachineColor }) {
  return (
    <span {...styles.icon()} data-color={props.color} aria-hidden="true">
      <span {...styles.swatch()} />
    </span>
  );
}

namespace styles {
  export const icon = style({
    display: "inline-flex",
    flex: "0 0 auto",
    alignItems: "center",
    justifyContent: "center",
    selectors: {
      '&[data-color="blue"]': { color: "#2563c7" },
      '&[data-color="violet"]': { color: "#8a44ba" },
      '&[data-color="teal"]': { color: "#047f76" },
      '&[data-color="orange"]': { color: "#bd550d" },
      '&[data-color="rose"]': { color: "#bf3561" },
      '&[data-color="indigo"]': { color: "#5146bd" },
      "& svg": { color: "inherit" },
    },
  });
  export const swatch = style({
    display: "block",
    width: "15px",
    height: "15px",
    borderRadius: "50%",
    backgroundColor: "currentColor",
  });
}
