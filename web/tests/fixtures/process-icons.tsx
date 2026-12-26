import { MachineProvider } from "../../src/state/machine.tsx";
import "../../src/theme.css";
import "../../src/solid/scopes.ts";
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { override } from "bunja";
import { decodeCbor, encodeCbor } from "../../src/protocol/cbor.ts";
import {
  ProcId,
  decodeGetProcessIconsReqValue,
  encodeProcessIconsValue,
} from "../../src/protocol/generated/rpc.ts";
import {
  ReqResMessageKind,
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
} from "../../src/protocol/wire.ts";
import {
  rpcSessionBunja,
  type DaemonInfoState,
} from "../../src/state/rpc-session.ts";
import type { ConnectionState } from "../../src/state/types.ts";
import {
  ProcessIcon,
  useProcessIcons,
} from "../../src/view/workbench/tool/process-icons.tsx";
import { rpcSessionStub } from "../helpers/rpc-session.ts";
import { TestBunjaStoreProvider } from "./bunja-store.tsx";

const newPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
const oldPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+bGo4AAAAASUVORK5CYII=";
const holdFirst = new URLSearchParams(location.search).has("stale");
const [connection, setConnection] = createSignal<ConnectionState>({
  phase: "reachable",
});
const calls: number[][] = [];
let releaseOld: (() => void) | undefined;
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
          if (request.procId !== ProcId.GetProcessIcons || !request.payload)
            throw new Error("Unexpected fixture request");
          const { pids } = decodeGetProcessIconsReqValue(
            decodeCbor(request.payload),
          );
          calls.push(pids);
          const respond = (png: string) => {
            const iconPng = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
            const reply = encodeProcessIconsValue({
              icons: pids
                .filter((pid) => pid !== 2)
                .map((pid) => ({ pid, iconPng })),
            });
            reader.enqueue(
              encodeReqResMessageSequence([
                {
                  kind: ReqResMessageKind.ResponseUnaryOk,
                  payload: encodeCbor(reply),
                },
              ]),
            );
            reader.close();
          };
          if (holdFirst && calls.length === 1)
            releaseOld = () => respond(oldPng);
          else respond(newPng);
        },
      }),
    };
  },
} as unknown as WebTransport;
const session = rpcSessionStub({
  connection,
  daemonInfo: createSignal<DaemonInfoState>({
    phase: "ready",
    receivedAtMs: 0,
    daemonInfo: {
      instanceId: "fixture",
      version: "fixture",
      os: "windows",
      supportedProcIds: [ProcId.GetProcessIcons],
      startedAtMs: 0,
      serverTimeMs: 0,
    },
  })[0],
  webTransport: async () => transport,
});
localStorage.setItem(
  "rieul.machines.v1",
  JSON.stringify([
    {
      id: "fixture",
      name: "Fixture",
      baseUrl: "https://fixture.invalid",
      clientId: "fixture-client",
      clientSecret: "fixture-secret",
    },
  ]),
);
Object.assign(window, { fixtureCalls: calls, fixturePng: newPng });

function Fixture() {
  const icons = useProcessIcons();
  return (
    <>
      <button type="button" onClick={() => setConnection({ phase: "offline" })}>
        Disconnect
      </button>
      <button
        type="button"
        onClick={() => setConnection({ phase: "reachable" })}
      >
        Reconnect
      </button>
      <button type="button" onClick={() => releaseOld?.()}>
        Release old response
      </button>
      <button
        type="button"
        onClick={() =>
          icons.queue(Array.from({ length: 72 }, (_, i) => i + 100))
        }
      >
        Request 72 icons
      </button>
      <div id="viewport" style={{ height: "120px", overflow: "auto" }}>
        <p data-testid="pid-1">
          <ProcessIcon icons={icons} pid={1} />
          Visible process
        </p>
        <p data-testid="pid-2">
          <ProcessIcon icons={icons} pid={2} />
          Process without icon
        </p>
        <div style={{ height: "500px" }} />
        <p data-testid="pid-3">
          <ProcessIcon icons={icons} pid={3} />
          Offscreen process
        </p>
      </div>
    </>
  );
}
render(
  () => (
    <TestBunjaStoreProvider
      overrides={[override(rpcSessionBunja, () => session)]}
    >
      <MachineProvider id="fixture">
        <Fixture />
      </MachineProvider>
    </TestBunjaStoreProvider>
  ),
  document.querySelector("#root")!,
);
