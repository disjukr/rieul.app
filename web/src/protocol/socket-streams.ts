import { callBidi, type RpcBidiCall } from "./client.ts";
import { resolveHost } from "./generated/client.ts";
import {
  associateUdpSocketProc,
  socketProxyProc,
  UdpAddressFamily,
  type SocketProxyRequest,
  type SocketProxyResponse,
  type UdpAssociationRequest,
  type UdpAssociationResponse,
} from "./generated/rpc.ts";

type Endpoint = { ip: string; port: number };
type UdpPacket = { from: Endpoint; bytes: Uint8Array };
const TCP_FRAME = 64 * 1024;

function abortable<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    task.then(
      (value) => {
        signal.removeEventListener("abort", stop);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", stop);
        reject(error);
      },
    );
    if (signal.aborted) stop();
  });
}

async function open<Request, Response>(
  start: () => Promise<RpcBidiCall<Request, Response>>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const call = await abortable(
    start().then((rpc) => {
      if (signal.aborted) rpc.abort(signal.reason);
      return rpc;
    }),
    signal,
  );
  const reader = call.readable.getReader();
  const writer = call.writable.getWriter();
  let readDone = false;
  let writeDone = false;

  function dispose() {
    signal.removeEventListener("abort", stop);
    if (!readDone) reader.releaseLock();
    if (!writeDone) writer.releaseLock();
    readDone = writeDone = true;
  }
  function stop() {
    close(signal.reason);
  }
  function close(reason?: unknown) {
    call.abort(reason);
    dispose();
  }
  function finishReading() {
    if (!readDone) reader.releaseLock();
    readDone = true;
    if (writeDone) dispose();
  }
  function finishWriting() {
    if (!writeDone) writer.releaseLock();
    writeDone = true;
    if (readDone) dispose();
  }

  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();

  try {
    signal.throwIfAborted();
    const opening = await reader.read();
    if (opening.done) throw new Error("Socket closed before opening");
    return {
      initial: opening.value,
      reader,
      writer,
      close,
      finishReading,
      finishWriting,
    };
  } catch (error) {
    close(error);
    throw error;
  }
}

function receive<Request, Response, Value>(
  socket: Awaited<ReturnType<typeof open<Request, Response>>>,
  decode: (response: Response) => Value,
) {
  return new ReadableStream<Value>(
    {
      async pull(controller) {
        try {
          const result = await socket.reader.read();
          if (result.done) {
            socket.finishReading();
            controller.close();
          } else {
            controller.enqueue(decode(result.value));
          }
        } catch (error) {
          socket.close(error);
          throw error;
        }
      },
      cancel: socket.close,
    },
    { highWaterMark: 0 },
  );
}

export async function resolveAddresses(
  transport: WebTransport,
  host: string,
  family: 4 | 6 | undefined,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const response = await abortable(
    resolveHost(transport, { host, family }),
    signal,
  );
  return response.addresses;
}

export async function connectTcp(
  transport: WebTransport,
  peer: Endpoint,
  signal: AbortSignal,
) {
  const socket = await open<SocketProxyRequest, SocketProxyResponse>(
    () =>
      callBidi(transport, socketProxyProc, {
        type: "tcp",
        host: peer.ip,
        port: peer.port,
      }),
    signal,
  );
  if (socket.initial.type !== "opened") {
    socket.close();
    throw new Error("Invalid TCP opening response");
  }
  return {
    readable: receive(socket, (message) => {
      if (message.type !== "data") throw new Error("Expected TCP data");
      return message.bytes;
    }),
    writable: new WritableStream<Uint8Array>({
      async write(bytes) {
        try {
          for (let offset = 0; offset < bytes.length; offset += TCP_FRAME) {
            await socket.writer.write({
              type: "data",
              bytes: bytes.subarray(offset, offset + TCP_FRAME),
            });
          }
        } catch (error) {
          socket.close(error);
          throw error;
        }
      },
      async close() {
        try {
          await socket.writer.close();
          socket.finishWriting();
        } catch (error) {
          socket.close(error);
          throw error;
        }
      },
      abort: socket.close,
    }),
    close: () => socket.close(),
  };
}

export async function openUdp(
  transport: WebTransport,
  family: 4 | 6,
  signal: AbortSignal,
) {
  const socket = await open<UdpAssociationRequest, UdpAssociationResponse>(
    () =>
      callBidi(transport, associateUdpSocketProc, {
        type: "openStream",
        family: family === 4 ? UdpAddressFamily.Ipv4 : UdpAddressFamily.Ipv6,
      }),
    signal,
  );
  if (
    socket.initial.type !== "streamOpened" ||
    !Number.isInteger(socket.initial.maxPayload) ||
    socket.initial.maxPayload < 1 ||
    socket.initial.maxPayload > (family === 4 ? 65_507 : 65_527)
  ) {
    socket.close();
    throw new Error("Invalid UDP opening response");
  }
  const { maxPayload } = socket.initial;
  return {
    maxPayload,
    readable: receive<UdpAssociationRequest, UdpAssociationResponse, UdpPacket>(
      socket,
      (message) => {
        if (
          message.type !== "packet" ||
          message.packet.bytes.length > maxPayload
        )
          throw new Error("Invalid UDP packet");
        const { peerAddress, peerPort, bytes } = message.packet;
        return { from: { ip: peerAddress, port: peerPort }, bytes };
      },
    ),
    async send(to: Endpoint, bytes: Uint8Array) {
      if (bytes.length > maxPayload)
        throw new RangeError("UDP packet exceeds the negotiated payload limit");
      if (!Number.isSafeInteger(to.port) || to.port < 1 || to.port > 65535)
        throw new RangeError("UDP port is outside its valid range");
      try {
        await socket.writer.write({
          type: "packet",
          packet: { peerAddress: to.ip, peerPort: to.port, bytes },
        });
      } catch (error) {
        socket.close(error);
        throw error;
      }
    },
    close: () => socket.close(),
  };
}
