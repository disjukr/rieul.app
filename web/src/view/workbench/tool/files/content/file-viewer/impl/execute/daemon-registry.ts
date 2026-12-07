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

// This is an app compatibility adapter, not a general Windows registry mount.
// Never expose per-user hives, arbitrary values, enumeration, or host writes.
const classRoot = [
  "software",
  "microsoft",
  "windowsruntime",
  "activatableclassid",
];
const probeName = "DllPath";
const valueNames = new Set(["dllpath", "threading"]);

function classify({ hive, path }: RegistryKey) {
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
): ExecuteRegistry {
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
      if (!kind) return false;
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
      if (classify(key) !== "class" || !valueNames.has(name.toLowerCase()))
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
