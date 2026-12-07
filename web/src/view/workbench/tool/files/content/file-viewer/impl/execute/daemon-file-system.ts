import { memoryFileSystem, type ExecuteFileSystem } from "@disjukr/execute";
import {
  callServerStream,
  RpcError,
} from "../../../../../../../../protocol/client.ts";
import {
  FsEntryKind,
  subscribeDirectoryProc,
} from "../../../../../../../../protocol/generated/rpc.ts";
import { executableLimit, readDaemonFile } from "./read-executable.ts";

export const guestAppDirectory = "C:\\Rieul\\";
const cacheLimit = 2 * executableLimit;
const cacheEntries = 128;

export function daemonFileSystem({
  daemonPath,
  guestPath,
  file,
  webTransport,
  signal,
}: {
  daemonPath: string;
  guestPath: string;
  file: Blob;
  webTransport: () => Promise<WebTransport>;
  signal: AbortSignal;
}): ExecuteFileSystem {
  const overlay = memoryFileSystem({ [guestPath]: file });
  const parent = daemonParent(daemonPath);
  const pending = new Map<string, Promise<Blob | undefined>>();
  const cached = new Map<string, Blob>();
  let cachedBytes = 0;

  async function readRemote(parts: string[]): Promise<Blob | undefined> {
    if (!parent) return;
    const transport = await webTransport();
    let directory = parent;
    try {
      for (let index = 0; index < parts.length; index++) {
        signal.throwIfAborted();
        let entry;
        for await (const event of callServerStream(
          transport,
          subscribeDirectoryProc,
          { path: directory },
          signal,
        )) {
          if (event.type !== "snapshot")
            throw new Error(
              "The daemon could not list the executable’s folder.",
            );
          const folded = parts[index].toLowerCase();
          const matches = event.rows.filter(
            ({ name }) => name.toLowerCase() === folded,
          );
          if (matches.length === 1) entry = matches[0];
          break;
        }
        if (!entry) return;
        if (index === parts.length - 1) {
          if (entry.kind === FsEntryKind.File)
            return await readDaemonFile(
              transport,
              entry.path,
              entry.size,
              signal,
            );
          return;
        }
        if (entry.kind !== FsEntryKind.Directory) return;
        directory = entry.path;
      }
    } catch (error) {
      if (
        error instanceof RpcError &&
        (error.code === "notFound" ||
          error.code === "notFile" ||
          error.code === "notDirectory")
      )
        return;
      throw error;
    }
  }

  return {
    async readFile(path) {
      signal.throwIfAborted();
      const local = overlay.readFile(path);
      if (local !== undefined) return local;
      const normalized = path.replaceAll("/", "\\");
      if (!normalized.toLowerCase().startsWith(guestAppDirectory.toLowerCase()))
        return;
      const parts = normalized.slice(guestAppDirectory.length).split("\\");
      if (
        parts.some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            /[<>:"|?*\x00-\x1f]/.test(part),
        )
      )
        return;

      // Execute opens DLLs and reads ordinary files through this same adapter.
      const key = parts.join("\\").toLowerCase();
      const hit = cached.get(key);
      if (hit) {
        cached.delete(key);
        cached.set(key, hit);
        return hit;
      }
      let read = pending.get(key);
      if (!read) {
        read = readRemote(parts)
          .then((data) => {
            if (data && !signal.aborted) {
              cached.set(key, data);
              cachedBytes += data.size;
              while (cached.size > cacheEntries || cachedBytes > cacheLimit) {
                const [key, oldest] = cached.entries().next().value!;
                cached.delete(key);
                cachedBytes -= oldest.size;
              }
            }
            return data;
          })
          .finally(() => pending.delete(key));
        pending.set(key, read);
      }
      const remote = await read;
      signal.throwIfAborted();
      return overlay.readFile(path) ?? remote;
    },
    writeFile(path, contents) {
      signal.throwIfAborted();
      overlay.writeFile(path, contents);
    },
  };
}

function daemonParent(path: string): string | undefined {
  const drive = /^[A-Za-z]:[\\/]/.test(path);
  const windows = drive || path.startsWith("\\\\");
  const slash = windows
    ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
    : path.lastIndexOf("/");
  if (slash < 0) return;
  return path.slice(
    0,
    slash === 0 || (drive && slash === 2) ? slash + 1 : slash,
  );
}
