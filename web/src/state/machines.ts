import type { MachineStorage } from "./machine-storage.ts";

export interface Machine {
  id: string;
  name: string;
  nameSource?: "daemon" | "client";
  baseUrl: string;
  icon?: MachineIconName;
  color?: MachineColor;
  cluster?: { id: string; admissionId: string };
  detached?: { id: string; admissionId: string; grantId: string };
  clientId?: string;
  clientSecret?: string;
  clientCredentialExpiresAtUnix?: number;
}

export const machineIconNames = [
  "monitor",
  "laptop",
  "server",
  "cpu",
  "hard-drive",
  "router",
  "circuit-board",
  "pc-case",
] as const;

export type MachineIconName = (typeof machineIconNames)[number];

export const machineColors = [
  "blue",
  "violet",
  "teal",
  "orange",
  "rose",
  "indigo",
] as const;
export type MachineColor = (typeof machineColors)[number];

export function nextMachineColor(machines: readonly Machine[]): MachineColor {
  const counts = new Map<MachineColor, number>();
  for (const { color } of machines) {
    if (!color) continue;
    counts.set(color, (counts.get(color) ?? 0) + 1);
  }
  return machineColors.reduce((best, color) =>
    (counts.get(color) ?? 0) < (counts.get(best) ?? 0) ? color : best,
  );
}

const STORAGE_KEY = "rieul.machines.v1";
const DEFAULT_MACHINE_PORT = "9012";

export function loadMachines(
  storage: MachineStorage = globalThis.localStorage,
): Machine[] {
  const raw = storage.getItem(STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const machines = parsed
      .map((item) => normalizeMachine(item))
      .filter((item): item is Machine => item !== undefined);
    // Reserve explicit choices before assigning the remaining palette. Keep
    // each color on its machine so sorting never changes the tab markers.
    for (const machine of machines)
      machine.color ??= nextMachineColor(machines);
    return machines;
  } catch {
    return [];
  }
}

export function saveMachines(
  machines: Machine[],
  storage: MachineStorage = globalThis.localStorage,
) {
  storage.setItem(
    STORAGE_KEY,
    JSON.stringify(machines.map(normalizeStoredMachine)),
  );
}

export function normalizeMachineUrl(raw: string): string {
  const trimmed = raw.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  const hasPort = hasExplicitPort(withScheme);
  const url = new URL(withScheme);
  if (url.protocol !== "https:") {
    throw new Error("Machine URL must use https");
  }
  if (!hasPort) url.port = DEFAULT_MACHINE_PORT;
  url.pathname = url.pathname.replace(/\/+$/, "");
  url.search = "";
  url.hash = "";
  const normalized = url.toString().replace(/\/$/, "");
  // URL elides HTTPS's default port; retain an explicitly entered 443 so
  // loading the saved address won't replace it with our convenience default.
  return hasPort && !url.port
    ? normalized.replace(/^(https:\/\/[^/]+)/, "$1:443")
    : normalized;
}

export function inferMachineNameFromUrl(raw: string): string {
  try {
    const hostname = new URL(normalizeMachineUrl(raw)).hostname;
    const firstLabel = hostname.split(".")[0] ?? "";
    if (
      hostname.includes(".") &&
      !hostname.startsWith("[") &&
      !/^\d+\.\d+\.\d+\.\d+$/.test(hostname)
    ) {
      return firstLabel;
    }
    return hostname;
  } catch {
    return "";
  }
}

function hasExplicitPort(rawUrl: string): boolean {
  const authority =
    rawUrl.slice(rawUrl.indexOf("://") + 3).split(/[/?#]/, 1)[0] ?? "";
  if (authority.startsWith("[")) {
    return /^\[[^\]]+\]:\d+$/.test(authority);
  }
  return /:\d+$/.test(authority);
}

function normalizeMachine(item: unknown): Machine | undefined {
  if (!item || typeof item !== "object") return undefined;
  const record = item as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.baseUrl !== "string") {
    return undefined;
  }
  try {
    const cluster = normalizeClusterBinding(record.cluster);
    const detached = normalizeDetachedBinding(record.detached);
    const baseUrl =
      cluster || detached
        ? normalizeClusterBaseUrl(record.baseUrl)
        : normalizeMachineUrl(record.baseUrl);
    return {
      id: record.id,
      name:
        typeof record.name === "string" && record.name.trim()
          ? record.name
          : new URL(baseUrl).hostname,
      baseUrl,
      nameSource:
        record.nameSource === "daemon" || record.nameSource === "client"
          ? record.nameSource
          : undefined,
      icon: normalizeMachineIcon(record.icon),
      color: machineColors.includes(record.color as MachineColor)
        ? (record.color as MachineColor)
        : undefined,
      cluster,
      detached,
      clientId:
        typeof record.clientId === "string" ? record.clientId : undefined,
      clientSecret:
        typeof record.clientSecret === "string"
          ? record.clientSecret
          : undefined,
      clientCredentialExpiresAtUnix:
        typeof record.clientCredentialExpiresAtUnix === "number" &&
        Number.isSafeInteger(record.clientCredentialExpiresAtUnix)
          ? record.clientCredentialExpiresAtUnix
          : undefined,
    };
  } catch {
    return undefined;
  }
}

function normalizeMachineIcon(value: unknown): MachineIconName | undefined {
  return typeof value === "string" &&
    machineIconNames.includes(value as MachineIconName)
    ? (value as MachineIconName)
    : undefined;
}

function normalizeStoredMachine(machine: Machine): Machine {
  return {
    ...machine,
    baseUrl:
      machine.cluster || machine.detached
        ? normalizeClusterBaseUrl(machine.baseUrl)
        : normalizeMachineUrl(machine.baseUrl),
  };
}

function normalizeDetachedBinding(value: unknown): Machine["detached"] {
  const binding = normalizeClusterBinding(value);
  if (!binding) return undefined;
  const grantId = (value as Record<string, unknown>).grantId;
  return typeof grantId === "string" && /^[a-f0-9]{64}$/.test(grantId)
    ? { ...binding, grantId }
    : undefined;
}

function normalizeClusterBinding(value: unknown): Machine["cluster"] {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  return typeof v.id === "string" &&
    typeof v.admissionId === "string" &&
    /^[a-f0-9]{64}$/.test(v.id) &&
    /^[a-f0-9]{64}$/.test(v.admissionId)
    ? { id: v.id, admissionId: v.admissionId }
    : undefined;
}

// Signed cluster endpoints already specify their effective port. Do not apply
// the manual-add convenience default (9012) to an advertised HTTPS/443 origin.
export function normalizeClusterBaseUrl(raw: string): string {
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Invalid cluster base URL");
  return url.origin;
}
