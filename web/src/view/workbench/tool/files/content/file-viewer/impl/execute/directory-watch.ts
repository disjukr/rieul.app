import type { DirectoryTableEvent } from "../../../../../../../../protocol/generated/rpc.ts";

export type DirectoryWatchOptions = {
  signal: AbortSignal;
  recursive?: true;
};

export type DirectoryWatchEvent = { kind: "rescan" };

/** Own exactly one already-authorized stream, including before iteration. */
export async function openDirectoryWatch(
  events: (signal: AbortSignal) => AsyncIterable<DirectoryTableEvent>,
  caller: AbortSignal,
  session: AbortSignal,
): Promise<AsyncIterable<DirectoryWatchEvent>> {
  const cancel = new AbortController();
  const signal = AbortSignal.any([caller, session, cancel.signal]);
  signal.throwIfAborted();

  type State =
    | { kind: "opening" | "live" | "stopped" }
    | { kind: "failed"; error: unknown };
  const watch: { state: State } = { state: { kind: "opening" } };
  let changed = false;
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
    changed = false;
    wake();
  }
  signal.addEventListener("abort", stop, { once: true });

  // Read ahead even if Execute has not begun iteration. A single rescan bit
  // suffices: it tells the guest to read the current directory, not replay diffs.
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
          watch.state = { kind: "live" };
          ready();
        } else {
          changed = true;
          wake();
        }
      }
      if (!signal.aborted)
        throw new Error("The directory watch ended unexpectedly.");
    } catch (error) {
      if (signal.aborted) return;
      if (watch.state.kind === "opening") rejectOpen(error);
      watch.state = { kind: "failed", error };
      changed = false;
      wake();
    } finally {
      signal.removeEventListener("abort", stop);
    }
  })();

  await opened;
  signal.throwIfAborted();
  const updates = (async function* (): AsyncGenerator<DirectoryWatchEvent> {
    while (!signal.aborted) {
      const { state } = watch;
      if (state.kind === "failed") throw state.error;
      if (state.kind !== "live") return;
      if (changed) {
        changed = false;
        yield { kind: "rescan" };
      } else {
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    }
  })();

  // Calling return on an async generator alone is queued behind any pending
  // next(). Abort the transport and wake next() first, then await release.
  const iterator: AsyncIterableIterator<DirectoryWatchEvent> = {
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
