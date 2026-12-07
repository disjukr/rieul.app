import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeCbor, encodeCbor } from "../src/protocol/cbor.ts";
import {
  type AppLaunchResult,
  type AppsList,
  addCustomAppProc,
  decodeAddCustomAppReqValue,
  decodeResolveAppLaunchReqValue,
  encodeAppLaunchResultValue,
  encodeAppsListValue,
  listAppsProc,
  removeCustomAppProc,
  resolveAppLaunchProc,
} from "../src/protocol/generated/rpc.ts";

const roundTrip = (value: ReturnType<typeof decodeCbor>) =>
  decodeCbor(encodeCbor(value));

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
        windowsExecutablePath: undefined,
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
        windowsExecutablePath: String.raw`C:\Program Files\WindowsApps\Editor\Editor.exe`,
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

test("Apps uses additive unary procedure IDs", () => {
  assert.deepEqual(
    [
      listAppsProc,
      addCustomAppProc,
      removeCustomAppProc,
      resolveAppLaunchProc,
    ].map((proc) => [proc.id, proc.stream]),
    [
      [120, "unary"],
      [121, "unary"],
      [122, "unary"],
      [124, "unary"],
    ],
  );
});

test("ResolveAppLaunch carries native paths and distinct argv elements", () => {
  const request = {
    appId: "custom:editor",
    openFiles: [String.raw`C:\Doc Files\draft.txt`],
  };
  assert.deepEqual(
    decodeResolveAppLaunchReqValue(
      roundTrip(resolveAppLaunchProc.encodeRequest(request)),
    ),
    request,
  );
  const responses: AppLaunchResult[] = [
    {
      type: "windowsPe",
      exe: String.raw`C:\Tools\Editor\editor.exe`,
      args: ["--read-only", request.openFiles[0]!],
      cwd: String.raw`C:\Tools\Editor`,
      packageContext: undefined,
    },
    { type: "unsupported", reason: "No Windows PE launcher." },
  ];
  for (const result of responses) {
    assert.deepEqual(
      resolveAppLaunchProc.decodeResponse(
        roundTrip(encodeAppLaunchResultValue(result)),
      ),
      result,
    );
  }
});

test("Windows package launch round-trips the registered order as optional metadata", () => {
  const bare = {
    type: "windowsPe" as const,
    exe: String.raw`C:\Installed\app\nested\app.exe`,
    args: [],
    cwd: undefined,
  };
  const packaged = {
    ...bare,
    packageContext: {
      packageFullName: "Example.App_1.0.0.0_x64__abcdefghijkl0",
      searchPaths: [
        "C:\\Installed\\app",
        "D:\\Frameworks\\version-2",
        "C:\\Frameworks\\version-1",
      ],
    },
  };
  assert.deepEqual(
    resolveAppLaunchProc.decodeResponse(
      roundTrip(encodeAppLaunchResultValue(packaged)),
    ),
    packaged,
  );
  assert.deepEqual(
    resolveAppLaunchProc.decodeResponse(
      roundTrip(encodeAppLaunchResultValue(bare)),
    ),
    { ...bare, packageContext: undefined },
  );
});
