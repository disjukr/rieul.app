import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeCbor, encodeCbor } from "../src/protocol/cbor.ts";
import {
  type AppsList,
  addCustomAppProc,
  decodeAddCustomAppReqValue,
  encodeAppsListValue,
  listAppsProc,
  removeCustomAppProc,
} from "../src/protocol/generated/rpc.ts";

test("Apps snapshots preserve system and custom metadata across CBOR", () => {
  const snapshot: AppsList = {
    apps: [
      {
        type: "system",
        id: "system-editor",
        name: "System Editor",
        path: "/Applications/Editor.app",
        osAppId: "org.example.editor",
        iconPng: Uint8Array.of(0x89, 0x50, 0x4e, 0x47),
        extensions: [".txt"],
      },
      {
        type: "custom",
        id: "custom-editor",
        name: "Portable Editor",
        path: "C:\\Tools\\Portable Editor",
        iconPng: undefined,
        extensions: [".md", ".txt"],
        launch: {
          executablePath: "C:\\Tools\\Portable Editor\\editor.exe",
          workingDirectory: "C:\\Tools\\Portable Editor",
          args: [
            { type: "literal", value: "--readonly" },
            { type: "literal", value: "two words" },
            { type: "inputFile" },
          ],
        },
      },
      {
        type: "system",
        id: "system-packaged-editor",
        name: "Packaged Editor",
        path: undefined,
        iconPng: undefined,
        osAppId: "Example.Editor_publisher",
        extensions: [],
      },
    ],
  };
  assert.deepEqual(
    listAppsProc.decodeResponse(
      decodeCbor(encodeCbor(encodeAppsListValue(snapshot))),
    ),
    snapshot,
  );
  const custom = snapshot.apps[1]!;
  assert.equal(custom.type, "custom");
  if (custom.type !== "custom") throw new Error("expected a custom app");
  const request = {
    name: custom.name,
    path: custom.path,
    extensions: custom.extensions,
    launch: custom.launch,
  };
  assert.deepEqual(
    decodeAddCustomAppReqValue(
      decodeCbor(encodeCbor(addCustomAppProc.encodeRequest(request))),
    ),
    request,
  );
});

test("Apps reserves three additive unary procedure IDs", () => {
  assert.deepEqual(
    [listAppsProc, addCustomAppProc, removeCustomAppProc].map((proc) => [
      proc.id,
      proc.stream,
    ]),
    [
      [120, "unary"],
      [121, "unary"],
      [122, "unary"],
    ],
  );
});
