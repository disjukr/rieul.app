import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeCbor, encodeCbor } from "../src/protocol/cbor.ts";
import {
  decodeReadFileReqValue,
  encodeReadFileChunkValue,
  ProcId,
} from "../src/protocol/generated/rpc.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessage,
  ReqResMessageKind,
} from "../src/protocol/wire.ts";
import {
  executableLimit,
  peMachineAmd64,
  readDaemonFile,
  readExecutable,
} from "../src/view/workbench/tool/files/content/file-viewer/impl/execute/read-executable.ts";

const signal = new AbortController().signal;
const path = "C:\\Apps\\Editor.exe";

function transportFor(chunks: Uint8Array[], limit = executableLimit) {
  return {
    async createBidirectionalStream() {
      let input!: ReadableStreamDefaultController<Uint8Array>;
      return {
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            input = controller;
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(data) {
            const [request] = decodeReqResMessageSequence(data);
            assert.equal(request.procId, ProcId.ReadFile);
            const req = decodeReadFileReqValue(decodeCbor(request.payload!));
            assert.equal(req.length, limit + 1);
            let offset = 0;
            for (const [i, bytes] of chunks.entries()) {
              input.enqueue(
                encodeReqResMessage({
                  kind: i
                    ? ReqResMessageKind.ResponseStreamChunk
                    : ReqResMessageKind.ResponseStreamStart,
                  payload: encodeCbor(
                    encodeReadFileChunkValue({ offset, bytes }),
                  ),
                }),
              );
              offset += bytes.length;
            }
            input.close();
          },
        }),
      };
    },
  } as unknown as WebTransport;
}

test("Apps reads a PE across Blob batches without a size hint", async () => {
  assert(executableLimit >= 256 * 1024 * 1024);
  const block = 64 * 1024;
  const parts = Array.from({ length: 65 }, (_, i) =>
    new Uint8Array(block).fill(i),
  );
  const header = new DataView(parts[0].buffer);
  header.setUint16(0, 0x5a4d, true);
  header.setUint32(60, 4 * 1024 * 1024 - 2, true);
  parts[63].set([80, 69], block - 2);
  parts[64].set([0, 0, 0x64, 0x86]);
  const { file, machine } = await readExecutable(
    transportFor(parts),
    path,
    undefined,
    signal,
  );
  assert.equal(machine, peMachineAmd64);
  assert.equal(file.size, 65 * block);
  for (const [i, expected] of parts.entries()) {
    const bytes = await file.slice(i * block, (i + 1) * block).arrayBuffer();
    assert.deepEqual(new Uint8Array(bytes), expected);
  }
});

test("Files rejects oversized metadata and Apps enforces the limit as bytes arrive", async () => {
  await assert.rejects(
    readExecutable({} as WebTransport, path, executableLimit + 1, signal),
    /up to 384 MiB/,
  );
  const stream = (n: number) =>
    transportFor([new Uint8Array(8), new Uint8Array(n)], 12);
  const file = await readDaemonFile(stream(4), path, undefined, signal, 12);
  assert.equal(file.size, 12);
  await assert.rejects(
    readDaemonFile(stream(5), path, undefined, signal, 12),
    /executable/,
  );
});
