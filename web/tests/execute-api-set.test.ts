import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeCbor } from "../src/protocol/cbor.ts";
import {
  type DaemonInfo,
  encodeGetWindowsApiSetSchemaResValue,
  ProcId,
} from "../src/protocol/generated/rpc.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessage,
  ReqResMessageKind,
} from "../src/protocol/wire.ts";
import { daemonApiSetSchema } from "../src/view/workbench/tool/files/content/file-viewer/impl/execute/daemon-api-set.ts";

test("PE32 and PE32+ share the API set namespace for one Windows connection", async () => {
  // Real Windows API sets can exceed the JS argument limit. Exercise both
  // the schema bytes and the CBOR envelope using a nonzero buffer offset.
  const schema = new Uint8Array(new ArrayBuffer(262156), 8, 262144);
  schema[0] = 6;
  new DataView(schema.buffer, schema.byteOffset).setUint32(
    4,
    schema.length,
    true,
  );
  schema[schema.length - 1] = 42;
  schema[12] = 1;
  const requests: number[] = [];
  const transport = {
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
            assert(request.procId !== undefined);
            requests.push(request.procId);
            input.enqueue(
              encodeReqResMessage({
                kind: ReqResMessageKind.ResponseUnaryOk,
                payload: encodeCbor(
                  encodeGetWindowsApiSetSchemaResValue({ schema }),
                ),
              }),
            );
            input.close();
          },
        }),
      };
    },
  } as unknown as WebTransport;
  const info = {
    supportedProcIds: [ProcId.GetWindowsApiSetSchema],
  } as DaemonInfo;
  assert.equal(
    await daemonApiSetSchema(transport, undefined, 0x14c),
    undefined,
  );
  assert.deepEqual(requests, []);
  const [x86, amd64] = await Promise.all([
    daemonApiSetSchema(transport, info, 0x14c),
    daemonApiSetSchema(transport, info, 0x8664),
  ]);
  assert.equal(x86?.length, schema.length);
  assert.ok(x86?.every((byte, index) => byte === schema[index]));
  assert.equal(amd64, x86);
  assert.deepEqual(requests, [ProcId.GetWindowsApiSetSchema]);
});
