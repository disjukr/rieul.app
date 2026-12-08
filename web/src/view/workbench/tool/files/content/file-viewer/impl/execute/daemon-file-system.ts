import type { ExecuteFileSystem } from "@disjukr/execute";
import {
  callClientStream,
  callServerStream,
  RpcError,
} from "../../../../../../../../protocol/client.ts";
import {
  FsEntryKind,
  subscribeDirectoryProc,
  writeFileProc,
  WriteFileMode,
  type WriteFileReq,
} from "../../../../../../../../protocol/generated/rpc.ts";
import {
  type DirectoryWatchEvent,
  type DirectoryWatchOptions,
  openDirectoryWatch,
} from "./directory-watch.ts";
import { readDaemonFile } from "./read-executable.ts";

const guestAppDirectory = "C:\\Rieul\\";
const guestWorkingDirectory = "C:\\RieulCwd\\";
const writeChunkSize = 64 * 1024;

function isGuestPathPart(part: string): boolean {
  return (
    !!part &&
    !/[<>:"|?*\\/\x00-\x1f]/.test(part) &&
    !/[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]*\.|[ .]*$)/i.test(
      part,
    )
  );
}

export function localWindowsPath(path: string): string | undefined {
  const normalized = path.replaceAll("/", "\\");
  if (!/^[A-Za-z]:\\/.test(normalized)) return;
  const parts = normalized.slice(3).replace(/\\+$/, "");
  if (parts && !parts.split("\\").every(isGuestPathPart)) return;
  return normalized[0].toUpperCase() + ":\\" + parts;
}

export function executeGuestPath(daemonPath: string, name: string): string {
  return (
    localWindowsPath(daemonPath) ??
    guestAppDirectory + name.replace(/[<>:"|?*\\/\x00-\x1f]/g, "_")
  );
}

export function packageDllSearch(searchPaths?: readonly string[]) {
  const roots = new Map<string, string>();
  for (const path of searchPaths ?? []) {
    const root = localWindowsPath(path);
    if (root && root.length > 3 && !roots.has(root.toLowerCase()))
      roots.set(root.toLowerCase(), root);
  }
  return roots.size
    ? {
        packageCandidates({ name }: { name: string }): readonly string[] {
          if (!isGuestPathPart(name)) return [];
          return [...roots.values()].map((root) => root + "\\" + name);
        },
      }
    : undefined;
}

export function daemonFileSystem({
  daemonPath,
  guestPath,
  workingDirectory,
  file,
  webTransport,
  signal,
}: {
  daemonPath: string;
  guestPath: string;
  workingDirectory?: string;
  file: Blob;
  webTransport: () => Promise<WebTransport>;
  signal: AbortSignal;
}): ExecuteFileSystem & {
  watchDirectory(
    path: string,
    options: DirectoryWatchOptions,
  ): Promise<AsyncIterable<DirectoryWatchEvent>>;
} {
  const native = localWindowsPath(daemonPath) !== undefined;
  const mounts = [
    { guest: guestAppDirectory, daemon: daemonParent(daemonPath) },
    { guest: guestWorkingDirectory, daemon: workingDirectory },
  ];
  const reads = new Map<string, Promise<Blob | undefined>>();
  const writes = new Map<string, Promise<void>>();
  // Reuse the already downloaded EXE for its first open, not for later I/O
  // against a file that may have changed on the host.
  let initialFile: Blob | undefined = file;
  const initialPath = guestPath.toLowerCase();

  async function resolvePath(
    transport: WebTransport,
    path: string,
    create: boolean,
    kind = FsEntryKind.File,
    operationSignal = signal,
  ): Promise<string | undefined> {
    if (native)
      return kind === FsEntryKind.Directory || path.length > 3
        ? path
        : undefined;
    // Non-Windows daemons cannot share drive paths verbatim. Retain the
    // app/cwd views, resolving case-insensitive guest names on their host.
    const mount = mounts.find(
      ({ guest }) =>
        path.toLowerCase() === guest.slice(0, -1).toLowerCase() ||
        path.toLowerCase().startsWith(guest.toLowerCase()),
    );
    if (!mount?.daemon) return;
    let directory = mount.daemon;
    if (path.length < mount.guest.length)
      return kind === FsEntryKind.Directory ? directory : undefined;
    const parts = path.slice(mount.guest.length).split("\\");
    for (let i = 0; i < parts.length; ++i) {
      const last = i === parts.length - 1;
      for await (const event of callServerStream(
        transport,
        subscribeDirectoryProc,
        { path: directory },
        operationSignal,
      )) {
        if (event.type !== "snapshot")
          throw new Error("Could not list the guest file’s host directory.");
        const exact = event.rows.find(({ name }) => name === parts[i]);
        const matches = event.rows.filter(
          ({ name }) => name.toLowerCase() === parts[i].toLowerCase(),
        );
        const row = exact ?? (matches.length === 1 ? matches[0] : undefined);
        if (!row) {
          if (create && last && !matches.length)
            return directory.replace(/\/$/, "") + "/" + parts[i];
          return;
        }
        if (last) return row.kind === kind ? row.path : undefined;
        if (row.kind !== FsEntryKind.Directory) return;
        directory = row.path;
        break;
      }
    }
  }

  return {
    async watchDirectory(path, options) {
      if (options.recursive)
        throw new Error("The daemon cannot watch guest directory subtrees.");
      const normalized = localWindowsPath(path);
      if (!normalized) throw new Error("Unsupported guest directory path.");
      return openDirectoryWatch(
        async function* (watchSignal) {
          const transport = await webTransport();
          watchSignal.throwIfAborted();
          const hostPath = await resolvePath(
            transport,
            normalized,
            false,
            FsEntryKind.Directory,
            watchSignal,
          );
          if (!hostPath)
            throw new Error(
              "Guest directory path is not connected to the host.",
            );
          yield* callServerStream(
            transport,
            subscribeDirectoryProc,
            { path: hostPath },
            watchSignal,
          );
        },
        options.signal,
        signal,
      );
    },
    async readFile(path) {
      signal.throwIfAborted();
      const normalized = localWindowsPath(path);
      if (!normalized || normalized.length === 3) return;
      const key = normalized.toLowerCase();
      const writing = writes.get(key);
      if (writing) await writing.catch(() => {});
      signal.throwIfAborted();
      if (key === initialPath && initialFile) {
        const contents = initialFile;
        initialFile = undefined;
        return contents;
      }
      let read = reads.get(key);
      if (!read) {
        const request = (async () => {
          try {
            const transport = await webTransport();
            signal.throwIfAborted();
            const hostPath = await resolvePath(transport, normalized, false);
            return hostPath
              ? await readDaemonFile(
                  transport,
                  hostPath,
                  undefined,
                  signal,
                  null,
                )
              : undefined;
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
        })();
        reads.set(key, request);
        read = request.finally(() => {
          if (reads.get(key) === request) reads.delete(key);
        });
      }
      return await read;
    },
    async writeFile(path, contents) {
      signal.throwIfAborted();
      const normalized = localWindowsPath(path);
      if (!normalized || normalized.length === 3)
        throw new Error("Unsupported guest file path.");
      const key = normalized.toLowerCase();
      const predecessor = writes.get(key);
      const write = (async () => {
        if (predecessor) await predecessor.catch(() => {});
        signal.throwIfAborted();
        // Clear the launch snapshot even if writing fails; the daemon may
        // already have opened the file for replacement.
        if (key === initialPath) initialFile = undefined;
        reads.delete(key);
        const transport = await webTransport();
        const hostPath = await resolvePath(transport, normalized, true);
        if (!hostPath)
          throw new Error("Guest file path is not connected to the host.");
        signal.throwIfAborted();
        function* requests(): IterableIterator<WriteFileReq> {
          yield {
            type: "writeFileStart",
            path: hostPath!,
            mode: WriteFileMode.Replace,
            expectedResultSize: contents.byteLength,
          };
          for (
            let offset = 0;
            offset < contents.byteLength;
            offset += writeChunkSize
          )
            yield {
              type: "writeFileChunk",
              bytes: contents.subarray(offset, offset + writeChunkSize),
            };
        }
        // Once started, finish sending the replacement even if the tab closes.
        const result = await callClientStream(
          transport,
          writeFileProc,
          requests(),
        );
        if (
          result.bytesWritten !== contents.byteLength ||
          result.resultSize !== contents.byteLength
        )
          throw new Error("The daemon did not save the complete guest file.");
      })();
      writes.set(key, write);
      try {
        await write;
      } finally {
        if (writes.get(key) === write) writes.delete(key);
      }
    },
  };
}

function daemonParent(path: string): string | undefined {
  const slash = path.lastIndexOf("/");
  if (slash < 0) return;
  return path.slice(0, slash || 1);
}

export function mapWorkingDirectory(
  daemonPath: string,
  cwd: string | undefined,
): string | undefined {
  if (cwd === undefined) return;
  if (localWindowsPath(daemonPath)) return localWindowsPath(cwd);
  return guestWorkingDirectory;
}
