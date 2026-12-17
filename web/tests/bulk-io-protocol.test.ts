import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeCbor, encodeCbor } from "../src/protocol/cbor.ts";
import {
  decodeReadFilesReqValue,
  decodeWriteWindowsRegistryValueReqValue,
  encodeReadWindowsRegistryValuesResValue,
  WindowsRegistryHive,
  WindowsRegistryView,
  encodeReadFilesEventValue,
  readFileRangesProc,
  readFilesProc,
  readWindowsRegistryValueProc,
  readWindowsRegistryValuesProc,
  writeWindowsRegistryValueProc,
} from "../src/protocol/generated/rpc.ts";

test("files and Windows registry RPC IDs and stream modes are additive", () => {
  assert.deepEqual(
    [
      readWindowsRegistryValueProc,
      writeWindowsRegistryValueProc,
      readWindowsRegistryValuesProc,
      readFilesProc,
      readFileRangesProc,
    ].map(({ id, stream }) => [id, stream]),
    [
      [126, "unary"],
      [127, "unary"],
      [128, "unary"],
      [129, "server"],
      [136, "bidi"],
    ],
  );
});

test("ReadFiles carries individual byte ranges and indexes chunks by request item", () => {
  const req = {
    items: [
      { path: "/var/example", offset: 0, length: 11 },
      { path: "C:\\Example\\demo.dll", offset: 4096, length: 3 },
    ],
  };
  const roundTrip = (value: ReturnType<typeof decodeCbor>) =>
    decodeCbor(encodeCbor(value));
  assert.deepEqual(
    decodeReadFilesReqValue(roundTrip(readFilesProc.encodeRequest(req))),
    req,
  );
  const event = {
    type: "chunk",
    index: 1,
    offset: 4096,
    bytes: Uint8Array.of(0, 255, 17),
  } as const;
  assert.deepEqual(
    readFilesProc.decodeResponse(roundTrip(encodeReadFilesEventValue(event))),
    event,
  );
});

test("Windows registry preserves the native view, unnamed value, raw bytes and per-item errors", () => {
  const value = { type: 4, bytes: Uint8Array.of(0x78, 0x56, 0x34, 0x12) };
  const request = {
    target: {
      hive: WindowsRegistryHive.CurrentUser,
      key: "Software\\RieulFixture",
      name: "",
      view: WindowsRegistryView.View32,
    },
    value,
  };
  const roundTrip = (data: ReturnType<typeof decodeCbor>) =>
    decodeCbor(encodeCbor(data));
  assert.deepEqual(
    decodeWriteWindowsRegistryValueReqValue(
      roundTrip(writeWindowsRegistryValueProc.encodeRequest(request)),
    ),
    request,
  );
  const response = {
    items: [
      { index: 0, result: { type: "found", value } },
      {
        index: 1,
        result: {
          type: "failed",
          error: { type: "missingKey", message: "Key missing" },
        },
      },
      {
        index: 2,
        result: {
          type: "failed",
          error: { type: "missingValue", message: "Value missing" },
        },
      },
    ],
  } as const;
  assert.deepEqual(
    readWindowsRegistryValuesProc.decodeResponse(
      roundTrip(
        encodeReadWindowsRegistryValuesResValue({ items: [...response.items] }),
      ),
    ),
    response,
  );
});
