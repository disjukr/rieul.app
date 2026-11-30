import { decodeCbor, encodeCbor } from "../../../../protocol/cbor.ts";
import {
  decodeAppsListValue,
  encodeAppsListValue,
  type AppEntry,
} from "../../../../protocol/generated/rpc.ts";

const prefix = "rieul.apps-catalog.v1:";
const maxBytes = 2 * 1024 * 1024;

export function readCachedApps(scope: string): AppEntry[] | undefined {
  try {
    const value = sessionStorage.getItem(prefix + scope);
    if (!value || value.length > Math.ceil(maxBytes / 3) * 4) return;
    return decodeAppsListValue(
      decodeCbor(Uint8Array.from(atob(value), (char) => char.charCodeAt(0))),
    ).apps;
  } catch {
    // A blocked or outdated cache should not prevent discovery.
  }
}

export function writeCachedApps(scope: string, apps?: AppEntry[]) {
  try {
    if (apps) {
      const bytes = encodeCbor(encodeAppsListValue({ apps }));
      if (bytes.length <= maxBytes) {
        let binary = "";
        for (let start = 0; start < bytes.length; start += 8192) {
          binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
        }
        sessionStorage.setItem(prefix + scope, btoa(binary));
        return;
      }
    }
    sessionStorage.removeItem(prefix + scope);
  } catch {
    // Catalogs remain usable when the per-tab storage quota is exhausted.
  }
}
