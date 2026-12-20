import type { ExecuteDirectoryWatchEvent } from "@disjukr/execute";
import {
  type DirectoryTableEvent,
  type FsEntry,
  FsEntryKind,
} from "../../../../../../../../protocol/generated/rpc.ts";

// The daemon diffs tables by exact name. For a Windows consumer the full
// path belongs to the guest mount, even if the daemon is running on POSIX.
function directoryChanges(pathForName: (name: string) => string | undefined) {
  const rows = new Map<string, FsEntry>();
  return (event: Exclude<DirectoryTableEvent, { type: "closed" }>) => {
    if (event.type === "snapshot") {
      rows.clear();
      for (const row of event.rows) rows.set(row.name, row);
      return [{ kind: "rescan" } as const];
    }
    const changes: ExecuteDirectoryWatchEvent[] = [];
    let ambiguous = false;
    for (const { name } of event.removes) {
      const row = rows.get(name);
      rows.delete(name);
      const path = pathForName(name);
      if (path && row)
        changes.push({ kind: "removed", path, entryKind: entryKind(row) });
      else ambiguous = true;
    }
    for (const row of event.upserts) {
      const old = rows.get(row.name);
      rows.set(row.name, row);
      const path = pathForName(row.name);
      if (!path || (old && old.kind !== row.kind)) {
        ambiguous = true;
      } else if (!old) {
        changes.push({ kind: "added", path, entryKind: entryKind(row) });
      } else {
        // FILE_NOTIFY_CHANGE_ATTRIBUTES, SIZE and LAST_WRITE.
        const mask =
          (row.readonly !== old.readonly ? 4 : 0) |
          (row.size !== old.size ? 8 : 0) |
          (row.modifiedAtMs !== old.modifiedAtMs ? 16 : 0);
        changes.push({
          kind: "changed",
          path,
          entryKind: entryKind(row),
          changes: mask || undefined,
        });
      }
    }
    // A removal and an addition do not establish a rename without file IDs.
    return ambiguous ? [{ kind: "rescan" } as const] : changes;
  };
}

function entryKind(row: FsEntry) {
  if (row.kind === FsEntryKind.File) return "file";
  if (row.kind === FsEntryKind.Directory) return "directory";
  return undefined;
}

/** Own exactly one already-authorized stream, including before iteration. */
export async function openDirectoryWatch(
  events: (signal: AbortSignal) => AsyncIterable<DirectoryTableEvent>,
  pathForName: (name: string) => string | undefined,
  caller: AbortSignal,
  session: AbortSignal,
): Promise<AsyncIterable<ExecuteDirectoryWatchEvent>> {
  const cancel = new AbortController();
  const signal = AbortSignal.any([caller, session, cancel.signal]);
  signal.throwIfAborted();

  type State =
    | { kind: "opening" | "live" | "stopped" }
    | { kind: "failed"; error: unknown };
  const watch: { state: State } = { state: { kind: "opening" } };
  const apply = directoryChanges(pathForName);
  let pending: ExecuteDirectoryWatchEvent[] | undefined;
  let notify: (() => void) | undefined;
  function wake() {
    const resolve = notify;
    notify = undefined;
    resolve?.();
  }
  let ready!: () => void;
  let rejectOpen!: (error: unknown) => void;
  const opened = new Promise<void>((resolve, reject) => {
    ready = resolve;
    rejectOpen = reject;
  });
  function stop() {
    if (watch.state.kind === "opening") rejectOpen(signal.reason);
    watch.state = { kind: "stopped" };
    pending = undefined;
    wake();
  }
  signal.addEventListener("abort", stop, { once: true });

  // Keep the table current without building a backlog while the guest is
  // busy. Coalesce missed patches into one notification to rescan.
  const pump = (async () => {
    try {
      for await (const event of events(signal)) {
        signal.throwIfAborted();
        if (event.type === "closed")
          throw new Error(
            `The watched directory closed (${event.reason.type}).`,
          );
        if (watch.state.kind === "opening") {
          if (event.type !== "snapshot")
            throw new Error(
              "The directory watch did not start with a snapshot.",
            );
          apply(event);
          watch.state = { kind: "live" };
          ready();
        } else {
          const changes = apply(event);
          if (!changes.length) continue;
          pending = pending ? [{ kind: "rescan" }] : changes;
          wake();
        }
      }
      if (!signal.aborted)
        throw new Error("The directory watch ended unexpectedly.");
    } catch (error) {
      if (signal.aborted) return;
      if (watch.state.kind === "opening") rejectOpen(error);
      watch.state = { kind: "failed", error };
      pending = undefined;
      wake();
    } finally {
      signal.removeEventListener("abort", stop);
    }
  })();

  await opened;
  signal.throwIfAborted();
  const updates =
    (async function* (): AsyncGenerator<ExecuteDirectoryWatchEvent> {
      while (!signal.aborted) {
        const { state } = watch;
        if (state.kind === "failed") throw state.error;
        if (state.kind !== "live") return;
        if (pending) {
          const changes = pending;
          pending = undefined;
          for (const change of changes) {
            if (signal.aborted) return;
            if (watch.state.kind === "failed") throw watch.state.error;
            yield change;
          }
        } else {
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
      }
    })();

  // Calling return on an async generator alone is queued behind any pending
  // next(). Abort the transport and wake next() first, then await release.
  const iterator: AsyncIterableIterator<ExecuteDirectoryWatchEvent> = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next: () => updates.next(),
    async return() {
      cancel.abort();
      const result = await updates.return(undefined);
      await pump;
      return result;
    },
  };
  return iterator;
}
