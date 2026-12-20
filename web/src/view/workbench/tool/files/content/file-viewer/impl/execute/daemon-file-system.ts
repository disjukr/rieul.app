import type { ExecuteFileStat, ExecuteFileSystem } from "@disjukr/execute";
import {
  callClientStream,
  callServerStream,
  callUnary,
  RpcError,
} from "../../../../../../../../protocol/client.ts";
import {
  createWindowsDirectoryProc,
  mutateWindowsFileProc,
  type WindowsFileMutation,
  type FsEntry,
  FsEntryKind,
  queryWindowsFileInfoProc,
  readFileProc,
  renamePathsProc,
  subscribeDirectoryProc,
  WindowsFileQuery,
  writeFileProc,
  WriteFileMode,
  type WriteFileReq,
} from "../../../../../../../../protocol/generated/rpc.ts";
import { fileSnapshots } from "./file-snapshots.ts";
import { openDirectoryWatch } from "./directory-watch.ts";
import { readDaemonFile } from "./read-executable.ts";
import { joinFileRange } from "./file-range.ts";
import { shortRangeReader } from "./short-range-reader.ts";

// Execute requests this field for handle information only. A peer that
// predates the optional metadata keeps using the virtual drive identity.
type FileStat = ExecuteFileStat & { volumeSerialNumber?: number };
type StatFields = NonNullable<
  Parameters<NonNullable<ExecuteFileSystem["stat"]>>[1]
> & {
  volumeSerialNumber?: true;
};
type DaemonFileSystem = Omit<ExecuteFileSystem, "stat"> &
  Required<
    Pick<ExecuteFileSystem, "probeRead" | "readRange" | "watchDirectory">
  > & {
    stat(path: string, fields?: StatFields): Promise<FileStat | undefined>;
  };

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

// Only ResolveAppLaunch supplies a registered graph. Older Apps tabs may
// lack the owner ID. A single containing root then gives us a candidate.
// Execute still validates its identity and the exact manifest entry point.
export function registeredPackageGraph(
  exe: string,
  registeredName?: string,
  roots?: readonly string[],
) {
  const path = localWindowsPath(exe)?.toLowerCase();
  if (!path?.endsWith(".exe") || !roots?.length || roots.length > 129) return;
  const searchPaths: string[] = [];
  let fullName: string | undefined;
  for (const root of roots) {
    const directory = localWindowsPath(root);
    if (!directory || directory.length === 3) return;
    searchPaths.push(directory);
    if (!path.startsWith(directory.toLowerCase() + "\\")) continue;
    if (fullName) return;
    fullName = directory.slice(directory.lastIndexOf("\\") + 1);
  }
  if (
    !fullName ||
    (registeredName !== undefined &&
      registeredName.toLowerCase() !== fullName.toLowerCase())
  )
    return;
  return { fullName, searchPaths };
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
  canRename,
  canMutateFile,
  canQueryFileInfo,
  canReadFileRanges,
  canCreateDirectory,
  webTransport,
  signal,
}: {
  daemonPath: string;
  guestPath: string;
  workingDirectory?: string;
  file: Blob;
  canRename?: boolean;
  canMutateFile?: boolean;
  canQueryFileInfo?: boolean;
  canReadFileRanges?: boolean;
  canCreateDirectory?: boolean;
  webTransport: () => Promise<WebTransport>;
  signal: AbortSignal;
}): DaemonFileSystem {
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

  // Reuse the daemon's live table while a guest probes many system files.
  // A closed stream invalidates the table before another lookup can use it.
  const systemTables = new Map<string, Promise<readonly FsEntry[]>>();
  function systemSnapshot(transport: WebTransport, path: string) {
    const key = path.toLowerCase();
    const existing = systemTables.get(key);
    if (existing) return existing;
    const pending = new Promise<readonly FsEntry[]>((resolve, reject) => {
      void (async () => {
        const rows: FsEntry[] = [];
        try {
          for await (const event of callServerStream(
            transport,
            subscribeDirectoryProc,
            { path },
            signal,
          )) {
            if (event.type === "closed") break;
            if (event.type === "snapshot") {
              rows.length = 0;
              for (const row of event.rows) rows.push(row);
              resolve(rows);
            } else {
              const changed = new Set(
                [...event.removes, ...event.upserts].map((row) => row.name),
              );
              const kept = rows.filter((row) => !changed.has(row.name));
              rows.length = 0;
              for (const row of kept) rows.push(row);
              for (const row of event.upserts) rows.push(row);
            }
          }
          reject(
            new Error(
              "The system directory subscription ended before its snapshot.",
            ),
          );
        } catch (error) {
          reject(error);
        } finally {
          systemTables.delete(key);
        }
      })();
    });
    systemTables.set(key, pending);
    return pending;
  }

  async function directorySnapshot(
    transport: WebTransport,
    path: string,
    operationSignal: AbortSignal,
  ): Promise<readonly FsEntry[]> {
    if (
      native &&
      operationSignal === signal &&
      /^C:\\Windows\\(?:System32|Fonts)$/i.test(path)
    )
      return systemSnapshot(transport, path);
    let rows: readonly FsEntry[] | undefined;
    for await (const event of callServerStream(
      transport,
      subscribeDirectoryProc,
      { path },
      operationSignal,
    )) {
      if (event.type === "snapshot") rows = event.rows;
      break;
    }
    operationSignal.throwIfAborted();
    if (rows === undefined)
      throw new Error("The daemon did not provide a directory snapshot.");
    return rows;
  }

  function findEntry(rows: readonly FsEntry[], name: string) {
    const exact = rows.find((row) => row.name === name);
    if (exact) return exact;
    const matches = rows.filter(
      (row) => row.name.toLowerCase() === name.toLowerCase(),
    );
    if (matches.length > 1)
      throw new Error("The guest path matches multiple host paths.");
    return matches[0];
  }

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
      const rows = await directorySnapshot(
        transport,
        directory,
        operationSignal,
      );
      const row = findEntry(rows, parts[i]);
      if (!row) {
        if (last && create)
          return directory.replace(/\/$/, "") + "/" + parts[i];
        return;
      }
      if (last) return row.kind === kind ? row.path : undefined;
      if (row.kind !== FsEntryKind.Directory) return;
      directory = row.path;
    }
  }

  async function queryNativeFile(
    transport: WebTransport,
    path: string,
    query: WindowsFileQuery,
    {
      volumeSerialNumber,
      readRevision,
    }: { volumeSerialNumber?: true; readRevision?: true } = {},
  ): Promise<(FileStat & { readRevision?: string }) | undefined> {
    signal.throwIfAborted();
    let info;
    try {
      info = await callUnary(transport, queryWindowsFileInfoProc, {
        path,
        query,
        volumeSerialNumber,
        readRevision,
      });
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof RpcError &&
        (error.code === "notFound" ||
          error.code === "notDirectory" ||
          (error.code === "notFile" && query === WindowsFileQuery.Readable))
      )
        return;
      throw error;
    }
    signal.throwIfAborted();
    const result: FileStat = {
      kind: info.directory ? "directory" : "file",
    };
    if (volumeSerialNumber && info.volumeSerialNumber !== undefined) {
      if (info.volumeSerialNumber < 0 || info.volumeSerialNumber > 0xffffffff)
        throw Error("Invalid Windows volume serial number.");
      result.volumeSerialNumber = info.volumeSerialNumber;
    }
    if (info.attributes !== undefined) {
      if (
        info.attributes > 0xffffffff ||
        Boolean(info.attributes & 16) !== info.directory
      )
        throw Error("Invalid Windows file attributes.");
      result.attributes = info.attributes;
      result.temporary = Boolean(info.attributes & 0x100);
    }
    if (!info.directory && info.size !== undefined) result.size = info.size;
    if (
      query === WindowsFileQuery.Readable &&
      (info.directory || info.size === undefined)
    )
      throw Error("The daemon did not report the open file size.");
    if (query === WindowsFileQuery.DriveType) {
      const types = [
        undefined,
        undefined,
        "removable",
        "fixed",
        "network",
        "optical",
        "ramdisk",
      ] as const;
      const drive =
        info.driveType === undefined ? undefined : types[info.driveType];
      if (!info.directory || !drive)
        throw Error("The guest volume type could not be determined.");
      result.driveType = drive;
    }
    if (query === WindowsFileQuery.SecurityZone) {
      const zone = info.securityZone;
      if (
        info.directory ||
        !(zone === 0 || zone === 1 || zone === 2 || zone === 3 || zone === 4)
      )
        throw Error(
          "The daemon could not determine the Windows file security zone.",
        );
      result.securityZone = zone;
    }
    if (readRevision && info.readRevision)
      return { ...result, readRevision: info.readRevision };
    return result;
  }

  const snapshotCandidate = /\.(?:dll|pak|dat|ttf|ttc|otf)$/i;
  const probeSnapshot = (transport: WebTransport, path: string) =>
    queryNativeFile(transport, path, WindowsFileQuery.Readable, {
      readRevision: true,
    });
  const snapshots =
    native && canQueryFileInfo
      ? fileSnapshots(signal, probeSnapshot)
      : undefined;
  const readShort = canReadFileRanges ? shortRangeReader(signal) : undefined;
  const fs: DaemonFileSystem = {
    // Guest Shell32 verifies that the requested path is a directory before it
    // registers its watch. Older daemons use a directory snapshot.
    async stat(path, fields) {
      signal.throwIfAborted();
      const normalized = localWindowsPath(path);
      if (fields?.driveType && (!native || normalized?.length !== 3))
        throw new Error("The guest volume type could not be determined.");
      if (!normalized) return;
      if (native && canQueryFileInfo) {
        const query = fields?.driveType
          ? WindowsFileQuery.DriveType
          : fields?.securityZone
            ? WindowsFileQuery.SecurityZone
            : WindowsFileQuery.Attributes;
        return queryNativeFile(
          await webTransport(),
          normalized,
          query,
          query === WindowsFileQuery.Attributes
            ? { volumeSerialNumber: fields?.volumeSerialNumber }
            : undefined,
        );
      }
      const split = normalized.lastIndexOf("\\");
      const parent = normalized.slice(0, Math.max(3, split));
      const name = normalized.slice(split + 1);
      const atMountedRoot =
        !native &&
        mounts.some(
          ({ guest, daemon }) =>
            daemon &&
            guest.slice(0, -1).toLowerCase() === normalized.toLowerCase(),
        );
      if (
        !native &&
        !atMountedRoot &&
        !mounts.some(
          ({ guest, daemon }) =>
            daemon && normalized.toLowerCase().startsWith(guest.toLowerCase()),
        )
      )
        return;
      const transport = await webTransport();
      signal.throwIfAborted();
      try {
        if ((native && !name) || atMountedRoot) {
          const target = await resolvePath(
            transport,
            normalized,
            false,
            FsEntryKind.Directory,
          );
          if (!target) return;
          await directorySnapshot(transport, target, signal);
          return { kind: "directory" };
        }
        const target = await resolvePath(
          transport,
          parent,
          false,
          FsEntryKind.Directory,
        );
        if (!target) return;
        const row = findEntry(
          await directorySnapshot(transport, target, signal),
          name,
        );
        if (!row) return;
        if (native && row.name !== name) {
          // Case-sensitive Windows directories may include a differently
          // cased sibling. Confirm the requested spelling with the daemon.
          if (row.kind === FsEntryKind.File) {
            // Open the spelling requested by the guest. A bounded read also
            // verifies empty files without downloading the entire resource.
            for await (const _chunk of callServerStream(
              transport,
              readFileProc,
              { path: normalized, offset: 0, length: 1 },
              signal,
            )) {
              // Drain the response so a terminal RPC failure is observed.
            }
          } else if (row.kind === FsEntryKind.Directory) {
            await directorySnapshot(transport, normalized, signal);
          }
        }
        if (row.kind === FsEntryKind.File)
          return row.size === undefined
            ? { kind: "file" }
            : { kind: "file", size: row.size };
        if (row.kind === FsEntryKind.Directory) return { kind: "directory" };
        throw new Error("The daemon did not provide a file or directory kind.");
      } catch (error) {
        if (error instanceof RpcError && error.code === "notFound") return;
        if (
          !atMountedRoot &&
          name &&
          error instanceof RpcError &&
          error.code === "notDirectory"
        )
          return;
        throw error;
      }
    },
    async listDirectory(path) {
      signal.throwIfAborted();
      const normalized = localWindowsPath(path);
      if (!normalized) return;
      const transport = await webTransport();
      try {
        const target = await resolvePath(
          transport,
          normalized,
          false,
          FsEntryKind.Directory,
        );
        if (!target) return;
        const rows = await directorySnapshot(transport, target, signal);
        signal.throwIfAborted();
        return rows.map((row) => row.name).filter(isGuestPathPart);
      } catch (error) {
        if (
          error instanceof RpcError &&
          (error.code === "notFound" || error.code === "notDirectory")
        )
          return;
        throw error;
      }
    },
    async watchDirectory(path, options) {
      if (options.recursive)
        throw new Error("The daemon cannot watch guest directory subtrees.");
      const normalized = localWindowsPath(path);
      if (!normalized) throw new Error("Unsupported guest directory path.");
      const prefix = normalized.endsWith("\\") ? normalized : normalized + "\\";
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
        (name) => (isGuestPathPart(name) ? prefix + name : undefined),
        options.signal,
        signal,
      );
    },
    async probeRead(path) {
      if (native && canQueryFileInfo) {
        signal.throwIfAborted();
        const normalized = localWindowsPath(path);
        if (!normalized || normalized.length === 3) return;
        const writing = writes.get(normalized.toLowerCase());
        if (writing) await writing.catch(() => {});
        const transport = await webTransport();
        if (snapshots && snapshotCandidate.test(normalized)) {
          const info = await probeSnapshot(transport, normalized);
          snapshots.observe(transport, normalized, info);
          return info?.size;
        }
        return (
          await queryNativeFile(
            transport,
            normalized,
            WindowsFileQuery.Readable,
          )
        )?.size;
      }
      // Verify the open without downloading an entire framework assembly.
      // A user may have direct read access without listing the parent.
      if (native) {
        const info = await Promise.resolve(this.stat(path)).catch((error) => {
          if (error instanceof RpcError && error.code === "permissionDenied")
            return;
          throw error;
        });
        if (info?.kind === "directory") return;
        if (info?.size !== undefined)
          return (await this.readRange(path, 0, 1)) === undefined
            ? undefined
            : info.size;
      }
      const data = await this.readFile(path);
      return data instanceof Blob ? data.size : data?.byteLength;
    },
    async readRange(path, offset, count) {
      signal.throwIfAborted();
      const normalized = localWindowsPath(path);
      if (!normalized || normalized.length === 3) return;
      const writing = writes.get(normalized.toLowerCase());
      if (writing) await writing.catch(() => {});
      const transport = await webTransport();
      try {
        const hostPath = await resolvePath(transport, normalized, false);
        if (!hostPath) return;
        const download = async () => {
          const short = readShort?.(transport, {
            path: hostPath,
            offset,
            length: count,
          });
          if (short) return await short;
          const parts: Uint8Array[] = [];
          let total = 0;
          for await (const chunk of callServerStream(
            transport,
            readFileProc,
            { path: hostPath, offset, length: count },
            signal,
          )) {
            if (
              chunk.offset !== offset + total ||
              chunk.bytes.length > count - total
            )
              throw new Error("Invalid file range from the daemon.");
            total += chunk.bytes.length;
            parts.push(chunk.bytes);
          }
          signal.throwIfAborted();
          return joinFileRange(parts, total);
        };
        return snapshots && snapshotCandidate.test(hostPath)
          ? await snapshots.range(transport, hostPath, offset, count, download)
          : await download();
      } catch (error) {
        if (
          error instanceof RpcError &&
          ["notFound", "notFile", "notDirectory"].includes(error.code)
        )
          return;
        throw error;
      }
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
            if (!hostPath) return;
            const download = () => readDaemonFile(transport, hostPath, signal);
            return snapshots && snapshotCandidate.test(hostPath)
              ? await snapshots.read(transport, hostPath, download)
              : await download();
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
        snapshots?.forget(key);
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
  if (native && canCreateDirectory) {
    fs.createDirectory = async (path) => {
      signal.throwIfAborted();
      const normalized = localWindowsPath(path);
      if (!normalized) throw Error("Unsupported guest directory path.");
      if (normalized.length === 3) return "exists";
      const transport = await webTransport();
      signal.throwIfAborted();
      try {
        await callUnary(transport, createWindowsDirectoryProc, {
          path: normalized,
        });
        return "created";
      } catch (error) {
        if (error instanceof RpcError) {
          if (error.code === "alreadyExists") return "exists";
          if (error.code === "notFound" || error.code === "notDirectory")
            return "missingParent";
        }
        throw error;
      }
    };
  }
  if (native && canMutateFile) {
    // Keep mutations ordered with uploads to either endpoint. A successful
    // rename must invalidate both names and any cached launch snapshot.
    async function mutate(path: string, mutation: WindowsFileMutation) {
      signal.throwIfAborted();
      const keys = [path.toLowerCase()];
      if (mutation.type === "moveFile")
        keys.push(mutation.destination.toLowerCase());
      const pending = keys.map((key) => writes.get(key)?.catch(() => {}));
      const task = (async () => {
        await Promise.all(pending);
        signal.throwIfAborted();
        const transport = await webTransport();
        signal.throwIfAborted();
        await callUnary(transport, mutateWindowsFileProc, { path, mutation });
        for (const key of keys) {
          if (key === initialPath) initialFile = undefined;
          reads.delete(key);
          snapshots?.forget(key);
        }
      })();
      for (const key of keys) writes.set(key, task);
      try {
        await task;
        return "ok";
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof RpcError) return error.code;
        throw error;
      } finally {
        for (const key of keys)
          if (writes.get(key) === task) writes.delete(key);
      }
    }
    fs.setFileAttributes = async (path, attributes) => {
      const name = localWindowsPath(path);
      if (
        !name ||
        name.length === 3 ||
        !Number.isInteger(attributes) ||
        attributes < 0 ||
        attributes > 0x3127 ||
        attributes & ~0x3127
      )
        return "denied";
      const result = await mutate(name, { type: "setAttributes", attributes });
      return result === "ok"
        ? "updated"
        : result === "notFound"
          ? "missing"
          : "denied";
    };
    fs.deleteFile = async (path) => {
      const name = localWindowsPath(path);
      if (!name || name.length === 3) return "denied";
      // DeletePaths can remove a whole directory. Never use it for DeleteFile.
      const result = await mutate(name, { type: "deleteFile" });
      return result === "ok"
        ? "deleted"
        : result === "notFound"
          ? "missing"
          : "denied";
    };
    fs.moveFile = async (source, destination, replaceExisting) => {
      const from = localWindowsPath(source);
      const to = localWindowsPath(destination);
      if (!from || !to || from.length === 3 || to.length === 3) return "denied";
      if (from[0] !== to[0]) return "notSameDevice";
      const result = await mutate(from, {
        type: "moveFile",
        destination: to,
        replaceExisting,
      });
      switch (result) {
        case "ok":
          return "moved";
        case "alreadyExists":
          return "exists";
        case "notFound":
          return (await fs.stat(from)) ? "missingParent" : "missing";
        case "notDirectory":
          return "missingParent";
        default:
          return "denied";
      }
    };
  } else if (native && canRename) {
    // The Windows daemon uses fs::rename, which may replace a destination.
    // Only issue it when the guest explicitly asked for that behavior.
    fs.moveFile = async (source, destination, replaceExisting) => {
      signal.throwIfAborted();
      const from = localWindowsPath(source);
      const to = localWindowsPath(destination);
      if (!from || !to || from.length === 3 || to.length === 3) return "denied";
      if (from[0] !== to[0]) return "notSameDevice";
      if (!replaceExisting) return "denied";
      const keys = [from.toLowerCase(), to.toLowerCase()];
      await Promise.all(keys.map((key) => writes.get(key)?.catch(() => {})));
      const item = await fs.stat!(from);
      if (!item) return "missing";
      if (item.kind !== "file") return "denied";
      const transport = await webTransport();
      signal.throwIfAborted();
      const { results } = await callUnary(transport, renamePathsProc, {
        ops: [{ from, to }],
      });
      const result = results[0];
      if (results.length !== 1 || result?.index !== 0)
        throw Error("Unexpected daemon rename response.");
      if (result.type === "failed") {
        switch (result.error.type) {
          case "alreadyExists":
            return "exists";
          case "notFound":
            return (await fs.stat!(from)) ? "missingParent" : "missing";
          case "notDirectory":
            return "missingParent";
          default:
            return "denied";
        }
      }
      for (const key of keys) {
        if (key === initialPath) initialFile = undefined;
        reads.delete(key);
        snapshots?.forget(key);
      }
      return "moved";
    };
  }
  return fs;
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
