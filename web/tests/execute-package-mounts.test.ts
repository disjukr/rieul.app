import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeCbor, encodeCbor } from "../src/protocol/cbor.ts";
import {
  decodeReadFileReqValue,
  decodeSubscribeDirectoryReqValue,
  encodeDirectoryTableEventValue,
  encodeReadFileChunkValue,
  FsEntryKind,
  ProcId,
} from "../src/protocol/generated/rpc.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
  ReqResMessageKind,
} from "../src/protocol/wire.ts";
import {
  createPackageMounts,
  daemonFileSystem,
  packageDllSearch,
} from "../src/view/workbench/tool/files/content/file-viewer/impl/execute/daemon-file-system.ts";

const app = String.raw`C:\Program Files\WindowsApps\App.1\Program`;
const first = String.raw`C:\Program Files\WindowsApps\Framework.1`;
const second = String.raw`D:\WindowsApps\Framework.2`;

test("builds ordered guest candidates from distinct local Windows roots only", () => {
  const mounts = createPackageMounts([
    first,
    first.toLowerCase() + "\\",
    "C:\\",
    String.raw`\\other\share`,
    String.raw`C:\WindowsApps\..\secret`,
    second,
  ]);
  const search = packageDllSearch(mounts)!;
  assert.deepEqual(
    mounts.map(({ daemon }) => daemon),
    [first, second],
  );
  assert.deepEqual(search.packageCandidates({ name: "common.dll" }), [
    String.raw`C:\RieulPackages\0\common.dll`,
    String.raw`C:\RieulPackages\1\common.dll`,
  ]);
  for (const name of [
    String.raw`C:\common.dll`,
    String.raw`..\common.dll`,
    "sub/common.dll",
    "bad:stream.dll",
  ]) {
    assert.deepEqual(search.packageCandidates({ name }), []);
  }
  assert.equal(packageDllSearch(createPackageMounts()), undefined);
});

test("reads only selected package and executable files through the existing Files RPCs", async () => {
  const reads: string[] = [];
  const listed: string[] = [];
  const common = first + "\\Common.DLL";
  const data = app + "\\config.ini";
  const requestedFile = new Map([
    [common, "package"],
    [data, "app-data"],
  ]);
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
            const [{ procId, payload }] = decodeReqResMessageSequence(bytes);
            const request = decodeCbor(payload!);
            let result;
            if (procId === ProcId.SubscribeDirectory) {
              const { path } = decodeSubscribeDirectoryReqValue(request);
              listed.push(path);
              const rows = [...requestedFile].flatMap(([entry, contents]) =>
                entry.slice(0, entry.lastIndexOf("\\")) === path
                  ? [
                      {
                        name: entry.slice(entry.lastIndexOf("\\") + 1),
                        path: entry,
                        kind: FsEntryKind.File,
                        size: contents.length,
                        readonly: true,
                      },
                    ]
                  : [],
              );
              result = encodeDirectoryTableEventValue({
                type: "snapshot",
                rows,
              });
            } else {
              assert.equal(procId, ProcId.ReadFile);
              const { path } = decodeReadFileReqValue(request);
              reads.push(path);
              assert.ok(requestedFile.has(path));
              result = encodeReadFileChunkValue({
                offset: 0,
                bytes: new TextEncoder().encode(requestedFile.get(path)!),
              });
            }
            response.enqueue(
              encodeReqResMessageSequence([
                {
                  kind: ReqResMessageKind.ResponseStreamStart,
                  payload: encodeCbor(result),
                },
              ]),
            );
            response.close();
          },
        }),
      };
    },
  } as unknown as WebTransport;
  const mounts = createPackageMounts([first, second]);
  const guestPath = String.raw`C:\Rieul\app.exe`;
  const fs = daemonFileSystem({
    daemonPath: app + "\\app.exe",
    guestPath,
    packageMounts: mounts,
    file: new Blob(["executable"]),
    webTransport: async () => transport,
    signal: new AbortController().signal,
  });
  const [candidate, missing] = packageDllSearch(mounts)!.packageCandidates({
    name: "common.dll",
  });
  async function readText(path: string) {
    const contents = await fs.readFile(path);
    return contents instanceof Blob
      ? contents.text()
      : contents && new TextDecoder().decode(contents);
  }
  assert.equal(await readText(candidate), "package");
  assert.equal(await readText(candidate.toUpperCase()), "package");
  assert.equal(await fs.readFile(missing), undefined);
  assert.equal(await readText(String.raw`C:\Rieul\config.ini`), "app-data");
  assert.equal(
    await fs.readFile(String.raw`C:\RieulPackages\0\..\common.dll`),
    undefined,
  );
  assert.throws(
    () =>
      fs.writeFile!(
        "c:/rieulpackages/0/common.dll",
        new TextEncoder().encode("replacement"),
      ),
    /read-only/,
  );
  fs.writeFile!(
    String.raw`C:\Rieul\config.ini`,
    new TextEncoder().encode("overlay"),
  );
  assert.equal(await readText(String.raw`C:\Rieul\config.ini`), "overlay");
  assert.deepEqual(listed, [first, second, app]);
  assert.deepEqual(reads, [common, data]);
});
