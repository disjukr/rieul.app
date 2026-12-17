import {
  callBidi,
  type RpcBidiCall,
  RpcError,
} from "../../../../../../../../protocol/client.ts";
import {
  readFileRangesProc,
  type ReadFileReq,
  type ReadFilesEvent,
} from "../../../../../../../../protocol/generated/rpc.ts";

const idleMs = 500;

interface Channel {
  transport: WebTransport;
  call: RpcBidiCall<ReadFileReq, ReadFilesEvent>;
  tx: WritableStreamDefaultWriter<ReadFileReq>;
  rx: ReadableStreamDefaultReader<ReadFilesEvent>;
  index: number;
  lastUsed: number;
}

// Keep just one short-read stream per viewer. Concurrent requests and large
// transfers keep independent streams so they do not queue behind this one.
// Every request carries its own path and reopens the file on the daemon.
export function shortRangeReader(signal: AbortSignal) {
  let channel: Channel | undefined;
  let busy = false;
  let idle: ReturnType<typeof setTimeout> | undefined;

  function discard() {
    clearTimeout(idle);
    channel?.call.abort();
    channel = undefined;
  }

  signal.addEventListener("abort", discard, { once: true });

  async function read(transport: WebTransport, request: Required<ReadFileReq>) {
    busy = true;
    clearTimeout(idle);
    try {
      signal.throwIfAborted();
      if (
        channel?.transport === transport &&
        performance.now() - channel.lastUsed < idleMs
      ) {
        await channel.tx.write(request);
      } else {
        discard();
        const call = await callBidi(transport, readFileRangesProc, request);
        const tx = call.writable.getWriter();
        const rx = call.readable.getReader();
        // An idle stream can be cancelled while no read or write is awaiting it.
        void tx.closed.catch(() => {});
        void rx.closed.catch(() => {});
        channel = { transport, call, tx, rx, index: 0, lastUsed: 0 };
      }
      signal.throwIfAborted();
      const index = channel.index++;
      const bytes = new Uint8Array(request.length);
      let received = 0;
      for (;;) {
        const { done, value } = await channel.rx.read();
        signal.throwIfAborted();
        if (done || value.index !== index) {
          throw new Error("Missing or out-of-order file range response.");
        }
        if (value.type === "failed") {
          if (value.error.type === "readError") {
            const failure = value.error.error;
            throw new RpcError(failure.type, failure.message);
          }
          throw new Error("Invalid file range.");
        }
        if (value.type === "complete") {
          // Release the call and the daemon's admission guard between bursts.
          channel.lastUsed = performance.now();
          idle = setTimeout(discard, idleMs);
          return received === bytes.length
            ? bytes.buffer
            : bytes.buffer.slice(0, received);
        }
        if (
          value.offset !== request.offset + received ||
          !value.bytes.length ||
          value.bytes.length > bytes.length - received
        ) {
          throw new Error("Invalid file range from the daemon.");
        }
        bytes.set(value.bytes, received);
        received += value.bytes.length;
      }
    } catch (error) {
      discard();
      throw error;
    } finally {
      busy = false;
    }
  }

  return (transport: WebTransport, request: Required<ReadFileReq>) => {
    if (!busy && request.length > 0 && request.length <= 64 * 1024)
      return read(transport, request);
  };
}
