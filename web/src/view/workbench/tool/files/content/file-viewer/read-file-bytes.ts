import {
  callServerStream,
  RpcError,
} from "../../../../../../protocol/client.ts";
import { readFileProc } from "../../../../../../protocol/generated/rpc.ts";
import {
  retryAfter,
  untilAborted,
  type SubscriptionSession,
} from "../../../../../../state/rpc-recovery.ts";
import type {
  ReadFileChunk,
  ReadFileReq,
} from "../../../../../../protocol/generated/rpc.ts";

// A read can restart on a new connection, but chunks from two reads may
// describe different versions of the file. Discard partial bytes on loss.
export async function readFileSnapshot(
  rpc: SubscriptionSession,
  path: string,
  signal: AbortSignal,
  options: Omit<ReadFileReq, "path"> = {},
): Promise<Uint8Array> {
  let retried: WebTransport | undefined;
  for (;;) {
    signal.throwIfAborted();
    const connection = await rpc.waitForConnection(signal);
    const live = AbortSignal.any([signal, connection.signal]);
    try {
      const bytes = await untilAborted(
        readFileBytes(connection.transport, path, live, options),
        live,
      );
      live.throwIfAborted();
      return bytes;
    } catch (error) {
      signal.throwIfAborted();
      if (connection.signal.aborted) continue;
      // A reset stream may fail before transport.closed settles. Give the
      // controller time to observe loss, or retry one isolated read failure.
      if (error instanceof RpcError || retried === connection.transport)
        throw error;
      retried = connection.transport;
      await retryAfter(500, live).catch(() => {});
    }
  }
}

export async function readFileBytes(
  transport: WebTransport,
  path: string,
  signal: AbortSignal,
  options: Omit<ReadFileReq, "path"> = {},
): Promise<Uint8Array> {
  const chunks: ReadFileChunk[] = [];
  for await (const chunk of callServerStream(
    transport,
    readFileProc,
    { path, ...options },
    signal,
  )) {
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  return assembleReadFileChunks(chunks, options.offset ?? 0);
}

function assembleReadFileChunks(
  chunks: ReadFileChunk[],
  fallbackOffset: number,
): Uint8Array {
  if (chunks.length === 0) return new Uint8Array();
  const baseOffset = chunks[0]?.offset ?? fallbackOffset;
  const total = chunks.reduce((max, chunk) => {
    const end = chunk.offset - baseOffset + chunk.bytes.length;
    return Math.max(max, end);
  }, 0);
  const out = new Uint8Array(total);
  for (const chunk of chunks) {
    out.set(chunk.bytes, chunk.offset - baseOffset);
  }
  return out;
}
