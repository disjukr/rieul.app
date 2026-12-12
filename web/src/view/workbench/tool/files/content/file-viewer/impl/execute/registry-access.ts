import type {
  ExecuteRegistry,
  RegistryHive,
  RegistryKey,
} from "@disjukr/execute";
import { RpcError } from "../../../../../../../../protocol/client.ts";
import {
  mutateWindowsRegistryKey,
  queryWindowsRegistryKey,
  readWindowsRegistryValue,
  writeWindowsRegistryValue,
} from "../../../../../../../../protocol/generated/client.ts";
import {
  WindowsRegistryHive,
  WindowsRegistryView,
  type WindowsRegistryQuery,
} from "../../../../../../../../protocol/generated/rpc.ts";

const roots: Record<RegistryHive, WindowsRegistryHive> = {
  HKEY_CLASSES_ROOT: WindowsRegistryHive.ClassesRoot,
  HKEY_CURRENT_USER: WindowsRegistryHive.CurrentUser,
  HKEY_LOCAL_MACHINE: WindowsRegistryHive.LocalMachine,
  HKEY_USERS: WindowsRegistryHive.Users,
  HKEY_CURRENT_CONFIG: WindowsRegistryHive.CurrentConfig,
};

function target(key: RegistryKey) {
  return {
    hive: roots[key.hive],
    key: key.path,
    view:
      key.view === 32 ? WindowsRegistryView.View32 : WindowsRegistryView.View64,
  };
}

function fileTime({
  timeHigh,
  timeLow,
}: {
  timeHigh: number;
  timeLow: number;
}) {
  return (BigInt(timeHigh) << 32n) | BigInt(timeLow);
}

// Each lookup uses the active user's view. No registry contents are cached.
export function hostRegistry(
  transport: WebTransport,
  viewer: AbortSignal,
  capabilities: { write: boolean; mutate: boolean },
  rpc = {
    mutateWindowsRegistryKey,
    queryWindowsRegistryKey,
    readWindowsRegistryValue,
    writeWindowsRegistryValue,
  },
): ExecuteRegistry {
  async function request<T>(
    signal: AbortSignal,
    operation: () => Promise<T>,
    allowMissing = true,
  ) {
    viewer.throwIfAborted();
    signal.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      if (
        allowMissing &&
        error instanceof RpcError &&
        (error.code === "missingKey" || error.code === "missingValue")
      )
        return;
      throw error;
    } finally {
      viewer.throwIfAborted();
      signal.throwIfAborted();
    }
  }

  function entry(
    key: RegistryKey,
    query: WindowsRegistryQuery,
    signal: AbortSignal,
  ) {
    return request(signal, () =>
      rpc.queryWindowsRegistryKey(transport, { ...target(key), query }),
    );
  }

  async function info(key: RegistryKey, signal: AbortSignal) {
    const item = await entry(key, { type: "info" }, signal);
    if (!item) return;
    if (item.type !== "info")
      throw Error("Unexpected registry metadata response");
    return {
      className: item.className,
      subkeyCount: item.subkeyCount,
      maxSubkeyNameLength: item.maxSubkeyNameLength,
      maxSubkeyClassLength: item.maxSubkeyClassLength,
      valueCount: item.valueCount,
      maxValueNameLength: item.maxValueNameLength,
      maxValueDataLength: item.maxValueDataLength,
      lastWriteTime: fileTime(item),
    };
  }

  const registry: ExecuteRegistry = {
    async hasKey(key, signal) {
      return !!(await info(key, signal));
    },
    queryKeyInfo: info,
    readValue(key, name, signal) {
      return request(signal, () =>
        rpc.readWindowsRegistryValue(transport, { ...target(key), name }),
      );
    },
    async enumerateKey(key, index, signal) {
      const item = await entry(key, { type: "subkey", index }, signal);
      if (!item || item.type === "end") return;
      if (item.type !== "subkey")
        throw Error("Unexpected registry subkey response");
      return {
        name: item.name,
        className: item.className,
        lastWriteTime: fileTime(item),
      };
    },
    async enumerateValue(key, index, signal) {
      const item = await entry(key, { type: "value", index }, signal);
      if (!item || item.type === "end") return;
      if (item.type !== "value")
        throw Error("Unexpected registry value response");
      return { name: item.name, ...item.value };
    },
  };
  if (capabilities.write) {
    registry.writeValue = async (key, name, value, signal) => {
      await request(
        signal,
        () =>
          rpc.writeWindowsRegistryValue(transport, {
            target: { ...target(key), name },
            value,
          }),
        false,
      );
    };
  }
  if (capabilities.mutate) {
    registry.createKey = async (key, signal) => {
      const result = await request(
        signal,
        () =>
          rpc.mutateWindowsRegistryKey(transport, {
            ...target(key),
            mutation: { type: "createKey" },
          }),
        false,
      );
      if (result?.type === "created") return true;
      if (result?.type === "opened") return false;
      throw Error("Unexpected registry creation response");
    };
    registry.deleteKey = async (key, signal) => {
      const result = await request(signal, () =>
        rpc.mutateWindowsRegistryKey(transport, {
          ...target(key),
          mutation: { type: "deleteKey" },
        }),
      );
      if (!result) return "missing";
      if (result.type === "deleted" || result.type === "hasSubkeys")
        return result.type;
      throw Error("Unexpected registry key deletion response");
    };
    registry.deleteValue = async (key, name, signal) => {
      const result = await request(signal, () =>
        rpc.mutateWindowsRegistryKey(transport, {
          ...target(key),
          mutation: { type: "deleteValue", name },
        }),
      );
      if (!result) return false;
      if (result.type === "deleted") return true;
      throw Error("Unexpected registry value deletion response");
    };
  }
  return registry;
}
