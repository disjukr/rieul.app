import { render } from "@solidjs/web";
import { createMemo, createSignal } from "solid-js";
import { bunja, override } from "bunja";
import "../../src/solid/scopes.ts";
import "../../src/theme.css";
import View from "../../src/view/index.tsx";
import {
  MachineIdScope,
  MachineBaseUrlScope,
} from "../../src/state/machine-scopes.ts";
import { rpcSessionBunja } from "../../src/state/rpc-session.ts";
import { terminalShellsBunja } from "../../src/state/terminal-shells.ts";
import { decodeCbor } from "../../src/protocol/cbor.ts";
import {
  decodeCloseTerminalSessionReqValue,
  ProcId,
  type AvailableShellInfo,
} from "../../src/protocol/generated/rpc.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
  ReqResMessageKind,
} from "../../src/protocol/wire.ts";
import { TestBunjaStoreProvider } from "./bunja-store.tsx";
import { rpcSessionStub } from "../helpers/rpc-session.ts";

const calls: string[] = [];
Object.assign(window, { workbenchRequests: calls });

// Bind the actual machine scopes and decode real close requests. This fixture
// cannot reach a host, even when two hosts advertise the same session ID.
const sessions = override(rpcSessionBunja, () => {
  const id = bunja.use(MachineIdScope);
  const endpoint = bunja.use(MachineBaseUrlScope);
  const transport = {
    async createBidirectionalStream() {
      let response!: ReadableStreamDefaultController<Uint8Array>;
      return {
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            response = controller;
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(bytes) {
            const request = decodeReqResMessageSequence(bytes)[0];
            if (
              request.kind !== ReqResMessageKind.RequestUnary ||
              request.procId !== ProcId.CloseTerminalSession ||
              !request.payload
            )
              throw new Error("Unexpected procedure");
            const { terminalSessionId } = decodeCloseTerminalSessionReqValue(
              decodeCbor(request.payload),
            );
            calls.push([id, endpoint, "close", terminalSessionId].join(" "));
            response.enqueue(
              encodeReqResMessageSequence([
                { kind: ReqResMessageKind.ResponseUnaryOk },
              ]),
            );
            response.close();
          },
        }),
      };
    },
  } as unknown as WebTransport;
  return rpcSessionStub({
    webTransport: async () => transport,
    reconnect: async () => {
      calls.push(id + " reconnect");
    },
    startPairingSession: async () => {
      calls.push([id, endpoint, "pair"].join(" "));
      return { pairingCodeExpiresAtUnix: Math.floor(Date.now() / 1000) + 60 };
    },
  });
});
const shells = override(terminalShellsBunja, () => {
  const id = bunja.use(MachineIdScope);
  const available: AvailableShellInfo[] = [
    {
      shellId: id ?? "",
      name: "Shell " + id,
      command: "/bin/" + id,
      args: [],
      isDefault: true,
    },
  ];
  const deferred = id === "A" && location.search === "?defer-shell";
  const [terminalShells, setShells] = createSignal(deferred ? [] : available);
  bunja.effect(() => {
    if (!deferred) return;
    const publish = () => setShells(available);
    window.addEventListener("publish-shell", publish);
    return () => window.removeEventListener("publish-shell", publish);
  });
  return {
    terminalShells,
    defaultShell: createMemo(() => terminalShells()[0]),
  };
});
render(
  () => (
    <TestBunjaStoreProvider overrides={[sessions, shells]}>
      <View />
    </TestBunjaStoreProvider>
  ),
  document.getElementById("root")!,
);
