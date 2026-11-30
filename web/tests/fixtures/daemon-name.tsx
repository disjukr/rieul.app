import "../../src/theme.css";
import "../../src/solid/scopes.ts";
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { override } from "bunja";
import { decodeCbor } from "../../src/protocol/cbor.ts";
import {
  ProcId,
  decodeSetDaemonNameReqValue,
} from "../../src/protocol/generated/rpc.ts";
import {
  ReqResMessageKind,
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
} from "../../src/protocol/wire.ts";
import { rpcSessionBunja } from "../../src/state/rpc-session.ts";
import { DaemonNameRow } from "../../src/view/workbench/tool/daemon/name.tsx";
import { PropertyList } from "../../src/view/ui/property-list.tsx";
import { TestBunjaStoreProvider } from "./bunja-store.tsx";
import { rpcSessionStub } from "../helpers/rpc-session.ts";

let persisted = localStorage.getItem("fixture-daemon-name") ?? "";
const [name, setName] = createSignal(persisted);
const transport = {
  async createBidirectionalStream() {
    let reader!: ReadableStreamDefaultController<Uint8Array>;
    return {
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          reader = controller;
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write(bytes) {
          const [request] = decodeReqResMessageSequence(bytes);
          if (request.procId !== ProcId.SetDaemonName || !request.payload)
            throw new Error("unexpected RPC");
          persisted = decodeSetDaemonNameReqValue(
            decodeCbor(request.payload),
          ).name;
          localStorage.setItem("fixture-daemon-name", persisted);
          reader.enqueue(
            encodeReqResMessageSequence([
              { kind: ReqResMessageKind.ResponseUnaryOk },
            ]),
          );
          reader.close();
        },
      }),
    };
  },
} as unknown as WebTransport;
const session = rpcSessionStub({
  webTransport: async () => transport,
  refreshDaemonInfo: async () => {
    setName(persisted);
  },
});

render(
  () => (
    <TestBunjaStoreProvider
      overrides={[override(rpcSessionBunja, () => session)]}
    >
      <PropertyList>
        <DaemonNameRow
          endpoint="https://studio.example.test"
          name={name()}
          editable={!new URLSearchParams(location.search).has("old")}
        />
      </PropertyList>
    </TestBunjaStoreProvider>
  ),
  document.querySelector("#root")!,
);
