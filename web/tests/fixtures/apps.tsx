import "../../src/theme.css";
import "../../src/solid/scopes.ts";
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { override } from "bunja";
import { decodeCbor, encodeCbor } from "../../src/protocol/cbor.ts";
import {
  ProcId,
  type AppEntry,
  decodeAddCustomAppReqValue,
  decodeRemoveCustomAppReqValue,
  encodeAppEntryValue,
  encodeAppsListValue,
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
import View from "../../src/view/index.tsx";
import { rpcSessionStub } from "../helpers/rpc-session.ts";
import { TestBunjaStoreProvider } from "./bunja-store.tsx";

const key = "fixture-custom-apps";
const custom: AppEntry[] = JSON.parse(localStorage.getItem(key) ?? "[]");
const system: AppEntry = {
  type: "system",
  id: "system:editor",
  name: "System editor",
  path: String.raw`C:\Program Files\Editor\editor.exe`,
  osAppId: "editor",
  extensions: [".txt"],
  iconPng: Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
    ),
    (byte) => byte.charCodeAt(0),
  ),
};
const sampleApps: AppEntry[] = new URLSearchParams(location.search).has("many")
  ? Array.from({ length: 48 }, (_, index) => ({
      type: "system",
      id: "system:sample-" + index,
      name: "Sample app " + (index + 1),
      extensions: [],
    }))
  : [];
const catalogBehavior = new URLSearchParams(location.search).get("catalog");
const methods: number[] = [];
const packaged: AppEntry = {
  type: "system",
  id: "system:packaged",
  name: "Packaged viewer",
  osAppId: "Example.Viewer_publisher",
  extensions: [],
};
Object.assign(window, { fixtureAppMethods: methods });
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
        async write(bytes) {
          const [request] = decodeReqResMessageSequence(bytes);
          const proc = request.procId;
          if (proc === undefined) throw new Error("Missing procedure ID");
          if (
            [ProcId.ListApps, ProcId.AddCustomApp, ProcId.RemoveCustomApp].some(
              (id) => id === proc,
            )
          ) {
            methods.push(proc);
          }
          let payload: Uint8Array | undefined;
          if (proc === ProcId.ListApps) {
            if (catalogBehavior === "changed") {
              await new Promise<void>((resolve) => {
                Object.assign(window, { fixtureCompleteCatalog: resolve });
              });
            }
            if (catalogBehavior === "failed") {
              reader.error(new Error("Catalog offline"));
              return;
            }
            const editor =
              catalogBehavior === "changed"
                ? { ...system, name: "Fresh editor" }
                : system;
            payload = encodeCbor(
              encodeAppsListValue({
                apps: [editor, packaged, ...sampleApps, ...custom],
              }),
            );
          } else if (proc === ProcId.AddCustomApp && request.payload) {
            const app: AppEntry = {
              type: "custom",
              id: "custom:test",
              ...decodeAddCustomAppReqValue(decodeCbor(request.payload)),
            };
            custom.push(app);
            localStorage.setItem(key, JSON.stringify(custom));
            payload = encodeCbor(encodeAppEntryValue(app));
          } else if (proc === ProcId.RemoveCustomApp && request.payload) {
            const { id } = decodeRemoveCustomAppReqValue(
              decodeCbor(request.payload),
            );
            const index = custom.findIndex((app) => app.id === id);
            if (index === -1) throw new Error("Unexpected custom app ID");
            custom.splice(index, 1);
            localStorage.setItem(key, JSON.stringify(custom));
          } else {
            throw new Error("Unexpected fixture procedure: " + proc);
          }
          reader.enqueue(
            encodeReqResMessageSequence([
              { kind: ReqResMessageKind.ResponseUnaryOk, payload },
            ]),
          );
          reader.close();
        },
      }),
    };
  },
} as unknown as WebTransport;
const old = new URLSearchParams(location.search).has("old");
const session = rpcSessionStub({
  daemonInfo: createSignal<DaemonInfoState>({
    phase: "ready",
    receivedAtMs: 0,
    daemonInfo: {
      instanceId: "fixture",
      version: "fixture",
      os: "windows",
      supportedProcIds: old
        ? []
        : [ProcId.ListApps, ProcId.AddCustomApp, ProcId.RemoveCustomApp],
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
localStorage.setItem("rieul.selected-machine-id.v1", "fixture");

render(
  () => (
    <TestBunjaStoreProvider
      overrides={[override(rpcSessionBunja, () => session)]}
    >
      <View />
    </TestBunjaStoreProvider>
  ),
  document.querySelector("#root")!,
);
