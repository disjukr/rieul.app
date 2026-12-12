import type { ExecuteRegistry, RegistryKey } from "@disjukr/execute";
import {
  callUnary,
  RpcError,
} from "../../../../../../../../protocol/client.ts";
import {
  readWindowsRegistryValueProc,
  WindowsRegistryHive,
  WindowsRegistryView,
} from "../../../../../../../../protocol/generated/rpc.ts";

import { localWindowsPath } from "./daemon-file-system.ts";

// Only WinRT class lookups reach the daemon registry. The guest profile
// comes from the Files home directory, never from a host user hive.
const classRoot = [
  "software",
  "microsoft",
  "windowsruntime",
  "activatableclassid",
];
const probeName = "DllPath";
const valueNames = new Set(["dllpath", "threading"]);

function classify({ hive, path }: RegistryKey) {
  if (
    hive === "HKEY_CURRENT_USER" &&
    path.toLowerCase() === "volatile environment"
  )
    return "profile";
  if (hive !== "HKEY_LOCAL_MACHINE") return;
  if (!path) return "ancestor";
  const parts = path.toLowerCase().split("\\");
  if (parts.length <= classRoot.length)
    return parts.every((part, i) => part === classRoot[i])
      ? "ancestor"
      : undefined;
  if (
    parts.length === classRoot.length + 1 &&
    classRoot.every((part, i) => part === parts[i]) &&
    /^[a-z_][a-z0-9_.]*$/.test(parts.at(-1)!)
  )
    return "class";
}

export function daemonRegistry(
  transport: WebTransport,
  viewerSignal: AbortSignal,
  homeDirectory?: () => Promise<string>,
  readClasses = true,
): ExecuteRegistry {
  // Shell32 derives LocalAppData and other default known folders from
  // USERPROFILE. Fetch it only on demand and keep it local to this viewer.
  let pending: Promise<string | undefined> | undefined;
  async function profile(signal: AbortSignal) {
    viewerSignal.throwIfAborted();
    signal.throwIfAborted();
    if (!homeDirectory) return;
    pending ??= homeDirectory()
      .then(localWindowsPath)
      .catch(() => undefined);
    const path = await pending;
    viewerSignal.throwIfAborted();
    signal.throwIfAborted();
    return path;
  }

  async function lookup(key: RegistryKey, name: string, signal: AbortSignal) {
    viewerSignal.throwIfAborted();
    signal.throwIfAborted();
    try {
      return await callUnary(transport, readWindowsRegistryValueProc, {
        hive: WindowsRegistryHive.LocalMachine,
        key: key.path,
        name,
        view:
          key.view === 32
            ? WindowsRegistryView.View32
            : WindowsRegistryView.View64,
      });
    } finally {
      viewerSignal.throwIfAborted();
      signal.throwIfAborted();
    }
  }

  return {
    async hasKey(key, signal) {
      const kind = classify(key);
      if (kind === "profile") return !!(await profile(signal));
      if (!readClasses || !kind) return false;
      if (kind === "ancestor") return true;
      try {
        await lookup(key, probeName, signal);
        return true;
      } catch (error) {
        if (error instanceof RpcError) {
          if (error.code === "missingValue") return true;
          if (error.code === "missingKey") return false;
        }
        throw error;
      }
    },
    async readValue(key, name, signal) {
      const kind = classify(key);
      if (kind === "profile" && name.toLowerCase() === "userprofile") {
        const path = await profile(signal);
        if (!path) return;
        const bytes = new Uint8Array((path.length + 1) * 2);
        const view = new DataView(bytes.buffer);
        for (let i = 0; i < path.length; i++)
          view.setUint16(2 * i, path.charCodeAt(i), true);
        return { type: 1, bytes };
      }
      if (
        !readClasses ||
        kind !== "class" ||
        !valueNames.has(name.toLowerCase())
      )
        return;
      try {
        return await lookup(key, name, signal);
      } catch (error) {
        if (
          error instanceof RpcError &&
          (error.code === "missingKey" || error.code === "missingValue")
        )
          return;
        throw error;
      }
    },
  };
}
