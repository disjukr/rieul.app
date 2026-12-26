import { callServerStream, RpcError } from "../protocol/client.ts";
import type { ProcCodec } from "../protocol/generated/rpc.ts";
import type { RpcConnection } from "./rpc-session.ts";

export interface SubscriptionSession {
  waitForConnection(signal: AbortSignal): Promise<RpcConnection>;
}

// Heartbeats only cover the transport. A subscription can still stall when
// the daemon opens its stream. Bound the first response, then let an idle
// subscription remain silent for as long as it needs to.
export async function* snapshotStream<Request, Response, ErrorPayload>(
  transport: WebTransport,
  proc: ProcCodec<Request, Response, ErrorPayload>,
  request: Request,
  signal: AbortSignal,
): AsyncGenerator<Response> {
  const timeout = new AbortController();
  const live = AbortSignal.any([signal, timeout.signal]);
  const stream = callServerStream(transport, proc, request, live);
  const deadline = setTimeout(
    () => timeout.abort(new Error("Subscription did not respond")),
    30_000,
  );
  try {
    let event = await untilAborted(stream.next(), live);
    clearTimeout(deadline);
    live.throwIfAborted();
    while (!event.done && !live.aborted) {
      yield event.value;
      event = await stream.next();
    }
  } finally {
    clearTimeout(deadline);
    // An aborted RPC is already cancelled by the protocol. An explicit
    // closed/exited event must also release its reader on early return.
    if (!live.aborted) await stream.return(undefined);
  }
}

// Only for live, snapshot-first subscriptions. Finite reads, commands and
// input must never be replayed. Consumers return on explicit closed/exited
// events; a bare EOF is a lost subscription even when pongs are still arriving.
export async function* subscribeRpc<Request, Response, ErrorPayload>(
  rpc: SubscriptionSession,
  proc: ProcCodec<Request, Response, ErrorPayload>,
  request: Request,
  signal: AbortSignal,
  onRetry?: (error: unknown) => void,
): AsyncGenerator<Response> {
  let failures = 0;
  let generation: number | undefined;
  while (!signal.aborted) {
    const connection = await rpc.waitForConnection(signal);
    if (signal.aborted) return;
    if (generation !== connection.generation) failures = 0;
    generation = connection.generation;
    const live = AbortSignal.any([signal, connection.signal]);
    const started = Date.now();
    try {
      for await (const event of snapshotStream(
        connection.transport,
        proc,
        request,
        live,
      )) {
        if (live.aborted) break;
        yield event;
      }
      if (signal.aborted) return;
      if (connection.signal.aborted) continue;
      onRetry?.(new Error("Subscription ended"));
    } catch (error) {
      if (signal.aborted) return;
      if (connection.signal.aborted) continue;
      // Explicit RPC rejections (permissions, missing resources, etc.) need
      // user action. A stream error cannot revoke the machine's credentials.
      if (error instanceof RpcError) throw error;
      onRetry?.(error);
    }
    if (Date.now() - started >= 5000) failures = 0;
    const delay = Math.min(10000, 500 * 2 ** Math.min(failures++, 5));
    // Session replacement wakes this delay immediately. The next iteration
    // waits for the controller's own backoff and new snapshot.
    await retryAfter(delay * (0.75 + Math.random() * 0.25), live).catch(
      () => {},
    );
  }
}

export function retryAfter(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

// Abandon only this caller's wait. The connection is shared and may still
// have other consumers, even if an underlying WebTransport promise hangs.
export function untilAborted<T>(
  pending: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void pending
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}
