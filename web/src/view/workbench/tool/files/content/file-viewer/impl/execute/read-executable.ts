import { callServerStream } from "../../../../../../../../protocol/client.ts";
import { readFileProc } from "../../../../../../../../protocol/generated/rpc.ts";

export const peMachineI386 = 0x14c;
export const peMachineAmd64 = 0x8664;
// Electron links Chromium and Node into one large PE. Keep the same bound
// for launches from Files (known size) and Apps (streamed without metadata).
export const executableLimit = 384 * 1024 * 1024;
const blobPartSize = 4 * 1024 * 1024;

export async function readDaemonFile(
  transport: WebTransport,
  path: string,
  size: number | undefined,
  signal: AbortSignal,
  limit: number | null = executableLimit,
): Promise<Blob> {
  const sizeError = `Execute can open Windows executables up to ${(limit ?? executableLimit) / 1024 / 1024} MiB.`;
  if (limit !== null && size !== undefined && size > limit)
    throw new Error(sizeError);

  signal.throwIfAborted();
  // Hand batches to immutable Blob storage as we go. Otherwise making one
  // Blob at EOF retains a full second copy of the program on the JS heap.
  const parts: Blob[] = [];
  const batch: Uint8Array<ArrayBuffer>[] = [];
  let batched = 0;
  let total = 0;
  for await (const { offset, bytes } of callServerStream(
    transport,
    readFileProc,
    { path, offset: 0, length: limit === null ? undefined : limit + 1 },
    signal,
  )) {
    if (offset !== total)
      throw new Error("The executable download was incomplete.");
    total += bytes.length;
    if (limit !== null && total > limit) throw new Error(sizeError);
    if (!bytes.length) continue;
    batch.push(new Uint8Array(bytes));
    batched += bytes.length;
    if (batched >= blobPartSize) {
      parts.push(new Blob(batch));
      batch.length = 0;
      batched = 0;
    }
  }

  signal.throwIfAborted();
  if (!parts.length) return new Blob(batch);
  if (batched) parts.push(new Blob(batch));
  return new Blob(parts);
}

export async function readExecutable(
  transport: WebTransport,
  path: string,
  size: number | undefined,
  signal: AbortSignal,
): Promise<{ file: Blob; machine: number }> {
  const file = await readDaemonFile(transport, path, size, signal);

  const header = new DataView(await file.slice(0, 64).arrayBuffer());
  if (header.byteLength === 64 && header.getUint16(0, true) === 0x5a4d) {
    const peOffset = header.getUint32(60, true);
    if (peOffset >= 64 && peOffset + 6 <= file.size) {
      const pe = new DataView(
        await file.slice(peOffset, peOffset + 6).arrayBuffer(),
      );
      if (pe.getUint32(0, true) === 0x4550) {
        const machine = pe.getUint16(4, true);
        if (machine === peMachineI386 || machine === peMachineAmd64)
          return { file, machine };
        throw new Error("Execute supports x86 and x86-64 Windows executables.");
      }
    }
  }
  throw new Error("This file is not a Windows PE executable.");
}
