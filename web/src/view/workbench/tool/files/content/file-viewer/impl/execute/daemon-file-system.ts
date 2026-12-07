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
export const guestWorkingDirectory = "C:\\RieulCwd\\";
const guestPackageDirectory = "C:\\RieulPackages\\";
const cacheLimit = 2 * executableLimit;
const cacheEntries = 128;

type PackageMount = { guest: string; daemon: string };

export function createPackageMounts(
  searchPaths?: readonly string[],
): PackageMount[] {
  const mounts: PackageMount[] = [];
  const seen = new Set<string>();
  for (const path of Array.isArray(searchPaths) ? searchPaths : []) {
    if (typeof path !== "string") continue;
    const daemon = path.replaceAll("/", "\\").replace(/\\+$/, "");
    if (!/^[A-Za-z]:\\/.test(daemon)) continue;
    if (!daemon.slice(3).split("\\").every(isGuestPathPart)) continue;
    const key = daemon.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    mounts.push({
      guest: guestPackageDirectory + mounts.length + "\\",
      daemon,
    });
  }
  return mounts;
}

export function packageDllSearch(mounts: readonly PackageMount[]) {
  return mounts.length
    ? {
        packageCandidates({ name }: { name: string }): readonly string[] {
          if (!isGuestPathPart(name) || /[\\/]/.test(name)) return [];
          return mounts.map(({ guest }) => guest + name);
        },
      }
    : undefined;
}

export function daemonFileSystem({
  daemonPath,
  guestPath,
  workingDirectory,
  packageMounts = [],
  file,
  webTransport,
  signal,
}: {
  daemonPath: string;
  guestPath: string;
  workingDirectory?: string;
  packageMounts?: readonly PackageMount[];
  file: Blob;
  webTransport: () => Promise<WebTransport>;
  signal: AbortSignal;
}): ExecuteFileSystem {
  const overlay = memoryFileSystem({ [guestPath]: file });
  const mounts = [
    { guest: guestAppDirectory, daemon: daemonParent(daemonPath) },
    { guest: guestWorkingDirectory, daemon: workingDirectory },
    ...packageMounts,
  ];
  const pending = new Map<string, Promise<Blob | undefined>>();
  const cached = new Map<string, Blob>();
  let cachedBytes = 0;

  async function readRemote(
    root: string,
    parts: string[],
  ): Promise<Blob | undefined> {
    const transport = await webTransport();
    let directory = root;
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
      const key = normalized.toLowerCase();
      const mount = mounts.find(({ guest }) =>
        key.startsWith(guest.toLowerCase()),
      );
      if (!mount?.daemon) return;
      const parts = normalized.slice(mount.guest.length).split("\\");
      if (parts.some((part) => !isGuestPathPart(part))) return;

      // Execute opens DLLs and reads ordinary files through this same adapter.
      const hit = cached.get(key);
      if (hit) {
        cached.delete(key);
        cached.set(key, hit);
        return hit;
      }
      let read = pending.get(key);
      if (!read) {
        read = readRemote(mount.daemon, parts)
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
      if (
        packageMounts.length &&
        path
          .replaceAll("/", "\\")
          .toLowerCase()
          .startsWith(guestPackageDirectory.toLowerCase())
      ) {
        throw new Error("The package file system is read-only.");
      }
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

function isGuestPathPart(part: string): boolean {
  return (
    !!part && part !== "." && part !== ".." && !/[<>:"|?*\x00-\x1f]/.test(part)
  );
}

export function mapWorkingDirectory(
  daemonPath: string,
  cwd: string | undefined,
): string | undefined {
  if (cwd === undefined) return;
  // ResolveAppLaunch returns native Windows paths. Preserve one guest view when
  // cwd already lies inside the executable's directory.
  const parent = daemonParent(daemonPath);
  if (parent) {
    const root = parent.replaceAll("/", "\\").replace(/\\+$/, "") + "\\";
    const dir = cwd.replaceAll("/", "\\").replace(/\\+$/, "") + "\\";
    if (dir.toLowerCase().startsWith(root.toLowerCase())) {
      const relative = dir.slice(root.length, -1);
      if (!relative || relative.split("\\").every(isGuestPathPart))
        return guestAppDirectory + relative;
    }
  }
  return guestWorkingDirectory;
}
