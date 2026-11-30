import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { encodeCbor } from "../src/protocol/cbor.ts";
import {
  type AppsList,
  encodeAppsListValue,
} from "../src/protocol/generated/rpc.ts";
import {
  encodeReqResMessageSequence,
  ReqResMessageKind,
} from "../src/protocol/wire.ts";
import { requestAppsCatalog } from "../src/view/workbench/tool/apps/catalog-request.ts";

test("waiting Apps panes adopt the post-mutation response even if the old RPC is still pending", async () => {
  const replies: ((apps: AppsList) => void)[] = [];
  const transport = {
    async createBidirectionalStream() {
      return {
        writable: new WritableStream<Uint8Array>(),
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            replies.push((result) => {
              controller.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseUnaryOk,
                    payload: encodeCbor(encodeAppsListValue(result)),
                  },
                ]),
              );
              controller.close();
            });
          },
        }),
      };
    },
  } as unknown as WebTransport;

  const old = requestAppsCatalog(transport, "machine");
  assert.equal(requestAppsCatalog(transport, "machine"), old);
  let waiting: AppsList | undefined;
  const waitingPane = old.then((result) => (waiting = result));
  const replacement = requestAppsCatalog(transport, "machine", true);
  assert.equal(requestAppsCatalog(transport, "machine"), replacement);
  assert.equal(replies.length, 2);

  const updated: AppsList = {
    apps: [{ type: "system", id: "app", name: "New app", extensions: [] }],
  };
  replies[1]!(updated);
  const fresh = await replacement;
  await setImmediate();
  try {
    assert.equal(fresh.apps[0]?.name, "New app");
    assert.deepEqual(waiting, fresh);
    assert.equal(waiting?.apps[0]?.name, "New app");
  } finally {
    replies[0]!({ apps: [] });
    await waitingPane;
  }
});
