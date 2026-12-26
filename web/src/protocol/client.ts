import { decodeCbor, encodeCbor } from "./cbor.ts";
import type { ProcCodec } from "./generated/rpc.ts";
import {
  decodeRpcErrorPayloadValue,
  RpcErrorCode,
  RpcErrorKind,
} from "./generated/wire.ts";
import {
  decodeReqResMessageSequence,
  decodeReqResMessageSequencePrefix,
  encodePairedSecretCredential,
  encodeReqResMessageSequence,
  PAIRED_SECRET_AUTH_MECHANISM,
  type ReqResMessage,
  ReqResMessageKind,
  SessionAuthErrorCode,
} from "./wire.ts";
import { Machine, normalizeMachineUrl, normalizeClusterBaseUrl } from "../state/machines.ts";

const CONNECT_TIMEOUT_MS = 10_000;

export type RpcClientStream<T> = AsyncIterable<T> | Iterable<T>;

export class RpcError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "RpcError";
  }
}

export function isInvalidCredentialsError(err: unknown): boolean {
  return err instanceof RpcError && err.code === "invalidCredentials";
}

export async function openWebTransport(
  machine: Machine,
  path = "/rieul/rpc",
  signal?: AbortSignal,
  readyTimeoutMs = CONNECT_TIMEOUT_MS,
): Promise<WebTransport> {
  signal?.throwIfAborted();
  const transport = new WebTransport(
    `${machine.cluster || machine.detached ? normalizeClusterBaseUrl(machine.baseUrl) : normalizeMachineUrl(machine.baseUrl)}${path}`,
  );
  // Observe closure even before ready settles; failed openings must not leave an
  // unhandled closed rejection or wait for the full connection deadline.
  const ended = transport.closed.then(() => {
    throw new Error("WebTransport closed before becoming ready");
  });
  let onAbort: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(signal?.reason ?? new Error("WebTransport connection aborted"));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await withTimeout(
      Promise.race([transport.ready, ended, aborted]),
      readyTimeoutMs,
      "WebTransport connection",
    );
  } catch (err) {
    transport.close();
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort!);
  }
  return transport;
}

export function closeWebTransport(transport: WebTransport): void {
  transport.close();
}

export async function authenticateWebTransport(
  transport: WebTransport,
  clientId: string,
  clientSecret: string,
): Promise<void> {
  const stream = await transport.createBidirectionalStream();
  const request = encodeReqResMessageSequence([{
    kind: ReqResMessageKind.SessionAuthenticate,
    mechanism: PAIRED_SECRET_AUTH_MECHANISM,
    payload: encodePairedSecretCredential({
      credentialId: clientId,
      credentialSecret: clientSecret,
    }),
  }]);
  const writer = stream.writable.getWriter();
  await writer.write(request);
  await writer.close();

  const bytes = await readAll(stream.readable);
  const messages = decodeReqResMessageSequence(bytes);
  if (messages.length !== 1) {
    throw new Error("expected one session authentication response");
  }
  const response = messages[0]!;
  if (response.kind === ReqResMessageKind.SessionAuthError) {
    throw new RpcError(
      sessionAuthErrorCode(response.authErrorCode),
      response.message ?? "Session authentication failed",
    );
  }
  if (response.kind !== ReqResMessageKind.SessionAuthenticated) {
    throw new Error("expected session authentication response");
  }
}

export async function callUnary<Request, Response, ErrorPayload>(
  transport: WebTransport,
  proc: ProcCodec<Request, Response, ErrorPayload>,
  request: Request,
  signal?: AbortSignal,
): Promise<Response> {
  const payload = encodeRequest(proc, request);
  const response = await sendUnary(transport, proc, payload, signal);
  if (!response) return proc.decodeResponse(undefined as never);
  return proc.decodeResponse(decodeCbor(response));
}

export async function callClientStream<Request, Response, ErrorPayload>(
  transport: WebTransport,
  proc: ProcCodec<Request, Response, ErrorPayload>,
  requests: RpcClientStream<Request>,
): Promise<Response> {
  const response = await sendClientStream(
    transport,
    proc,
    encodeStreamRequests(
      proc,
      requests,
    ),
  );
  if (!response) return proc.decodeResponse(undefined as never);
  return proc.decodeResponse(decodeCbor(response));
}

export interface RpcBidiCall<Request, Response> {
  writable: WritableStream<Request>;
  readable: ReadableStream<Response>;
  abort(reason?: unknown): void;
}

// The first request selects the proc; neither direction waits for the other
// direction's EOF. Abort is call-wide, while close() is only a write FIN.
export async function callBidi<Request, Response, ErrorPayload>(
  transport: WebTransport,
  proc: ProcCodec<Request, Response, ErrorPayload>,
  first: Request,
): Promise<RpcBidiCall<Request, Response>> {
  if (proc.stream !== "bidi") throw new Error("expected bidi RPC proc");
  const start = encodeReqResMessageSequence([{
    kind: ReqResMessageKind.RequestStreamStart,
    procId: proc.id,
    payload: encodeRequest(proc, first),
  }]);
  const stream = await transport.createBidirectionalStream();
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  let requestDone = false;
  let responseDone = false;
  let stopped = false;
  let request: WritableStreamDefaultController;
  let response: ReadableStreamDefaultController<Response>;
  const abort = (reason: unknown = new Error("bidi RPC aborted")) => {
    if (stopped || (requestDone && responseDone)) return;
    stopped = true;
    if (!requestDone) {
      request?.error(reason);
      void writer.abort(reason).catch(() => {}).finally(() => writer.releaseLock());
    }
    if (!responseDone) {
      response?.error(reason);
      void reader.cancel(reason).catch(() => {}).finally(() => reader.releaseLock());
    }
  };

  try {
    await writer.write(start);
  } catch (error) {
    abort(error);
    throw error;
  }

  let buffered: Uint8Array<ArrayBufferLike> = new Uint8Array();
  let messages: ReqResMessage[] = [];
  let index = 0;
  let started = false;
  const readable = new ReadableStream<Response>({
    start(controller) {
      response = controller;
    },
    async pull(controller) {
      try {
        for (;;) {
          while (index === messages.length) {
            const { done, value } = await reader.read();
            if (stopped) return;
            if (done) {
              if (!started || buffered.length !== 0) {
                throw new Error("incomplete bidi RPC response");
              }
              responseDone = true;
              reader.releaseLock();
              controller.close();
              return;
            }
            buffered = concatBytes(buffered, value);
            const prefix = decodeReqResMessageSequencePrefix(buffered);
            messages = prefix.messages;
            index = 0;
            if (prefix.readBytes !== 0) buffered = buffered.subarray(prefix.readBytes);
          }

          const message = messages[index++]!;
          if (message.kind === ReqResMessageKind.ResponseStreamErrorEnd) {
            throwRpcError(proc, message);
          }
          if (message.kind !== (started
            ? ReqResMessageKind.ResponseStreamChunk
            : ReqResMessageKind.ResponseStreamStart)) {
            throw new Error("unexpected bidi RPC response message");
          }
          started = true;
          if (!message.payload) continue;
          controller.enqueue(proc.decodeResponse(decodeCbor(message.payload)));
          return;
        }
      } catch (error) {
        abort(error);
        throw error;
      }
    },
    cancel: abort,
  }, { highWaterMark: 0 });
  const writable = new WritableStream<Request>({
    start(controller) {
      request = controller;
    },
    async write(value) {
      try {
        await writer.write(encodeReqResMessageSequence([{
          kind: ReqResMessageKind.RequestStreamChunk,
          payload: encodeCbor(proc.encodeRequest(value)),
        }]));
      } catch (error) {
        abort(error);
        throw error;
      }
    },
    async close() {
      try {
        await writer.close();
        if (stopped) return;
        requestDone = true;
        writer.releaseLock();
      } catch (error) {
        abort(error);
        throw error;
      }
    },
    abort,
  });
  return { readable, writable, abort };
}

async function* encodeStreamRequests<Request, Response, ErrorPayload>(
  proc: ProcCodec<Request, Response, ErrorPayload>,
  requests: RpcClientStream<Request>,
): AsyncGenerator<Uint8Array> {
  for await (const request of requests) {
    yield encodeCbor(proc.encodeRequest(request));
  }
}

export async function* callServerStream<Request, Response, ErrorPayload>(
  transport: WebTransport,
  proc: ProcCodec<Request, Response, ErrorPayload>,
  request: Request,
  signal?: AbortSignal,
): AsyncGenerator<Response> {
  yield* streamServerEvents(
    transport,
    proc,
    encodeRequest(proc, request),
    signal,
  );
}

function encodeRequest<Request, Response, ErrorPayload>(
  proc: ProcCodec<Request, Response, ErrorPayload>,
  request: Request,
): Uint8Array | undefined {
  if (request === undefined) return undefined;
  return encodeCbor(proc.encodeRequest(request));
}

async function sendUnary<Request, Response, ErrorPayload>(
  transport: WebTransport,
  proc: ProcCodec<Request, Response, ErrorPayload>,
  payload?: Uint8Array,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  signal?.throwIfAborted();
  const stream = await transport.createBidirectionalStream();
  const request = encodeReqResMessageSequence([{
    kind: ReqResMessageKind.RequestUnary,
    procId: proc.id,
    payload,
  }]);
  const writer = stream.writable.getWriter();
  const abort = () => {
    void writer.abort(signal?.reason).catch(() => {});
    if (!stream.readable.locked) void stream.readable.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    signal?.throwIfAborted();
    await writer.write(request);
    signal?.throwIfAborted();
    const bytes = await readAll(stream.readable, writer, signal);
    return decodeUnaryResponse(proc, decodeReqResMessageSequence(bytes));
  } finally {
    signal?.removeEventListener("abort", abort);
    writer.releaseLock();
  }
}

async function sendClientStream<Request, Response, ErrorPayload>(
  transport: WebTransport,
  proc: ProcCodec<Request, Response, ErrorPayload>,
  payloads: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): Promise<Uint8Array | undefined> {
  const stream = await transport.createBidirectionalStream();
  const writer = stream.writable.getWriter();
  try {
    let started = false;
    for await (const payload of payloads) {
      if (!started) {
        started = true;
        await writer.write(encodeReqResMessageSequence([{
          kind: ReqResMessageKind.RequestStreamStart,
          procId: proc.id,
          payload,
        }]));
        continue;
      }
      await writer.write(encodeReqResMessageSequence([{
        kind: ReqResMessageKind.RequestStreamChunk,
        payload,
      }]));
    }
    if (!started) throw new Error("client stream request must not be empty");
    await writer.close();
  } finally {
    try {
      writer.releaseLock();
    } catch {
      // The writer may already be detached by stream shutdown.
    }
  }

  const bytes = await readAll(stream.readable);
  const messages = decodeReqResMessageSequence(bytes);
  return decodeUnaryResponse(proc, messages);
}

function decodeUnaryResponse<Request, Response, ErrorPayload>(
  proc: ProcCodec<Request, Response, ErrorPayload>,
  messages: ReqResMessage[],
): Uint8Array | undefined {
  if (messages.length !== 1) throw new Error("expected one response message");
  const response = messages[0]!;
  if (response.kind === ReqResMessageKind.ResponseUnaryError) {
    throwRpcError(proc, response);
  }
  if (response.kind !== ReqResMessageKind.ResponseUnaryOk) {
    throw new Error("expected unary response message");
  }
  return response.payload;
}

async function* streamServerEvents<Request, Response, ErrorPayload>(
  transport: WebTransport,
  proc: ProcCodec<Request, Response, ErrorPayload>,
  payload: Uint8Array | undefined,
  signal?: AbortSignal,
): AsyncGenerator<Response> {
  signal?.throwIfAborted();
  const stream = await transport.createBidirectionalStream();
  const request = encodeReqResMessageSequence([
    {
      kind: ReqResMessageKind.RequestUnary,
      procId: proc.id,
      payload,
    },
  ]);
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const abort = () => {
    void writer.abort(signal?.reason).catch(() => {});
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  let buffered: Uint8Array<ArrayBufferLike> = new Uint8Array();
  let completed = false;
  try {
    signal?.throwIfAborted();
    await writer.write(request);
    const read = finishRequest(writer, reader);
    while (true) {
      const { done, value } = await read();
      if (done) {
        completed = true;
        break;
      }
      buffered = concatBytes(buffered, value);

      const { messages, readBytes } =
        decodeReqResMessageSequencePrefix(buffered);
      if (readBytes > 0) buffered = buffered.slice(readBytes);

      for (const message of messages) {
        if (message.kind === ReqResMessageKind.ResponseStreamErrorEnd) {
          throwRpcError(proc, message);
        }
        if (
          message.kind !== ReqResMessageKind.ResponseStreamStart &&
          message.kind !== ReqResMessageKind.ResponseStreamChunk
        ) {
          throw new Error("expected stream response message");
        }
        if (!message.payload) {
          throw new Error("missing stream response payload");
        }
        yield proc.decodeResponse(decodeCbor(message.payload));
      }
    }

    if (buffered.length > 0) {
      throw new Error("incomplete stream response message");
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    try { writer.releaseLock(); } catch { /* Transport already closed. */ }
    if (!completed) {
      try {
        await reader.cancel();
      } catch {
        // The stream may already be closed by the server.
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be detached by stream shutdown.
    }
  }
}

function throwRpcError<Request, Response, ErrorPayload>(
  proc: ProcCodec<Request, Response, ErrorPayload>,
  response: ReqResMessage,
): never {
  if (!response.error || !response.errorKind) {
    throw new RpcError("rpc_error", "RPC error response");
  }
  if (response.errorKind === RpcErrorKind.Method) {
    const error = proc.decodeError(decodeCbor(response.error));
    throw new RpcError(errorCode(error), errorMessage(error));
  }
  const error = systemErrorPayload(response.error);
  throw new RpcError(error.code, error.message);
}

function systemErrorPayload(
  bytes: Uint8Array,
): { code: string; message: string } {
  const error = decodeRpcErrorPayloadValue(decodeCbor(bytes));
  return {
    code: rpcErrorCode(error.code),
    message: error.message,
  };
}

function errorCode(value: unknown): string {
  if (!value || typeof value !== "object" || !("type" in value)) {
    if (value && typeof value === "object" && "code" in value) {
      return String(value.code);
    }
    return "rpcError";
  }
  return String(value.type);
}

function errorMessage(value: unknown): string {
  if (!value || typeof value !== "object" || !("message" in value)) {
    return "RPC error response";
  }
  return String(value.message);
}

function sessionAuthErrorCode(value: SessionAuthErrorCode | undefined): string {
  if (value === undefined) return "SessionAuthError";
  switch (value) {
    case SessionAuthErrorCode.UnsupportedMechanism:
      return "unsupportedMechanism";
    case SessionAuthErrorCode.InvalidCredentials:
      return "invalidCredentials";
    case SessionAuthErrorCode.MalformedPayload:
      return "malformedPayload";
    case SessionAuthErrorCode.AlreadyAuthenticated:
      return "alreadyAuthenticated";
  }
}

export function rpcErrorCode(value: RpcErrorCode): string {
  switch (value) {
    case RpcErrorCode.BadMessage:
      return "badMessage";
    case RpcErrorCode.Unauthorized:
      return "unauthorized";
    case RpcErrorCode.MissingPayload:
      return "missingPayload";
    case RpcErrorCode.NotImplemented:
      return "notImplemented";
    case RpcErrorCode.PermissionDenied:
      return "permissionDenied";
    case RpcErrorCode.NotFound:
      return "notFound";
    case RpcErrorCode.OperationFailed:
      return "operationFailed";
    case RpcErrorCode.MalformedPayload:
      return "malformedPayload";
  }
}

// The daemon consumes the request FIN before dispatching a unary request.
// WebTransport can deliver the reply well before close() confirms the FIN.
// Start reading immediately, but wake a blocked read if sending fails.
function finishRequest(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  reader: ReadableStreamDefaultReader<Uint8Array>,
) {
  let failure: { cause: unknown } | undefined;
  void writer.close().catch((cause) => {
    failure = { cause };
    void reader.cancel(cause).catch(() => {});
  });
  return async () => {
    const chunk = await reader.read();
    if (failure) throw failure.cause;
    return chunk;
  };
}

async function readAll(
  readable: ReadableStream<Uint8Array>,
  request?: WritableStreamDefaultWriter<Uint8Array>,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const reader = readable.getReader();
  const abort = () => void reader.cancel(signal?.reason).catch(() => {});
  signal?.addEventListener("abort", abort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const read = request ? finishRequest(request, reader) : () => reader.read();
    while (true) {
      const { done, value } = await read();
      signal?.throwIfAborted();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.length === 0) return right;
  if (right.length === 0) return left;
  const out = new Uint8Array(left.length + right.length);
  out.set(left, 0);
  out.set(right, left.length);
  return out;
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeout !== undefined) clearTimeout(timeout);
  });
}
