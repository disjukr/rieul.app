import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeCbor, encodeCbor } from "../src/protocol/cbor.ts";
import {
  decodeCreateWindowsDirectoryReqValue,
  decodeMutateWindowsFileReqValue,
  type MutateWindowsFileReq,
  decodeQueryWindowsFileInfoReqValue,
  encodeWindowsFileInfoValue,
  encodeWindowsFileErrorValue,
  type WindowsFileError,
  type WindowsFileInfo,
  WindowsFileQuery,
  decodeReadFileReqValue,
  decodeRenamePathsReqValue,
  decodeSubscribeDirectoryReqValue,
  encodeBulkMutationResValue,
  encodeDirectoryTableEventValue,
  FsEntryKind,
  decodeWriteFileReqValue,
  encodeReadFileChunkValue,
  encodeReadFileErrorValue,
  encodeWriteFileResultValue,
  ProcId,
  WriteFileMode,
} from "../src/protocol/generated/rpc.ts";
import { RpcErrorKind } from "../src/protocol/generated/wire.ts";
import {
  decodeReqResMessageSequence,
  encodeReqResMessageSequence,
  ReqResMessageKind,
} from "../src/protocol/wire.ts";
import {
  registeredPackageGraph,
  daemonFileSystem,
  executeGuestPath,
  localWindowsPath,
  mapWorkingDirectory,
  packageDllSearch,
} from "../src/view/workbench/tool/files/content/file-viewer/impl/execute/daemon-file-system.ts";

const app = String.raw`C:\Program Files\WindowsApps\App.1\Program`;
const first = String.raw`C:\Program Files\WindowsApps\Framework.1`;
const second = String.raw`D:\WindowsApps\Framework.2`;

test("uses the host EXE, cwd and ordered package paths verbatim on Windows", () => {
  const exe = app + "\\app.exe";
  assert.equal(executeGuestPath(exe, "display-name.exe"), exe);
  assert.equal(mapWorkingDirectory(exe, second), second);
  assert.equal(executeGuestPath("/home/a.exe", "a.exe"), "C:\\Rieul\\a.exe");
  const search = packageDllSearch([
    first,
    first.toLowerCase() + "\\",
    "C:\\",
    "\\\\server\\share",
    "C:\\WindowsApps\\..\\secret",
    second,
  ])!;
  assert.deepEqual(search.packageCandidates({ name: "common.dll" }), [
    first + "\\common.dll",
    second + "\\common.dll",
  ]);
  for (const name of [
    "C:\\common.dll",
    "..\\common.dll",
    "sub/common.dll",
    "bad:stream.dll",
  ])
    assert.deepEqual(search.packageCandidates({ name }), []);
  assert.equal(packageDllSearch(), undefined);
  for (const path of [
    "C:",
    "C:\\..\\a",
    "C:\\temp\\NUL.txt",
    "\\\\.\\NUL",
    "\\\\server\\share",
    "C:\\temp\\test:stream",
  ])
    assert.equal(localWindowsPath(path), undefined);
});

test("reads native System32 and writes the original path through Files, without an overlay", async () => {
  const reads: string[] = [];
  const ranges: (number | undefined)[] = [];
  const chunks: number[] = [];
  const moves: { from: string; to: string }[] = [];
  const windowsDll = "C:\\Windows\\System32\\combase.dll";
  const data = "D:\\Data\\new.bin";
  const exe = app + "\\app.exe";
  const encoder = new TextEncoder();
  const disk = new Map([
    [windowsDll.toLowerCase(), encoder.encode("runtime")],
    [exe.toLowerCase(), encoder.encode("live-executable")],
  ]);
  const transport = {
    async createBidirectionalStream() {
      let response!: ReadableStreamDefaultController<Uint8Array>;
      let writePath: string | undefined,
        expected = 0;
      const pending: Uint8Array[] = [];
      function finish(
        message: Parameters<typeof encodeReqResMessageSequence>[0][number],
      ) {
        response.enqueue(encodeReqResMessageSequence([message]));
        response.close();
      }
      return {
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            response = controller;
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(bytes) {
            const [{ kind, procId, payload }] =
              decodeReqResMessageSequence(bytes);
            const request = decodeCbor(payload!);
            if (procId === ProcId.RenamePaths) {
              const { ops } = decodeRenamePathsReqValue(request);
              moves.push(...ops);
              finish({
                kind: ReqResMessageKind.ResponseUnaryOk,
                payload: encodeCbor(
                  encodeBulkMutationResValue({
                    results: [{ type: "ok", index: 0 }],
                  }),
                ),
              });
              return;
            }
            if (procId === ProcId.SubscribeDirectory) {
              const { path } = decodeSubscribeDirectoryReqValue(request);
              finish({
                kind: ReqResMessageKind.ResponseStreamStart,
                payload: encodeCbor(
                  encodeDirectoryTableEventValue({
                    type: "snapshot",
                    rows:
                      path === "D:\\Data"
                        ? [
                            {
                              name: "new.bin",
                              path: data,
                              kind: FsEntryKind.File,
                              readonly: false,
                              size: 11,
                            },
                          ]
                        : [
                            {
                              name: "combase.dll",
                              path: windowsDll,
                              kind: FsEntryKind.File,
                              readonly: true,
                              size: 7,
                            },
                          ],
                  }),
                ),
              });
              return;
            }
            if (procId === ProcId.ReadFile) {
              const {
                path,
                offset = 0,
                length,
              } = decodeReadFileReqValue(request);
              if (length !== undefined)
                assert.deepEqual(
                  [offset, length],
                  path === windowsDll ? [2, 3] : [0, 1],
                );
              reads.push(path);
              ranges.push(length);
              const content = disk.get(path.toLowerCase());
              if (!content) {
                finish({
                  kind: ReqResMessageKind.ResponseStreamErrorEnd,
                  errorKind: RpcErrorKind.Method,
                  error: encodeCbor(
                    encodeReadFileErrorValue({
                      type: "notFound",
                      message: "missing",
                    }),
                  ),
                });
              } else {
                finish({
                  kind: ReqResMessageKind.ResponseStreamStart,
                  payload: encodeCbor(
                    encodeReadFileChunkValue({
                      offset,
                      bytes:
                        length === undefined
                          ? content
                          : content.slice(offset, offset + length),
                    }),
                  ),
                });
              }
            } else {
              assert.ok(
                procId === ProcId.WriteFile ||
                  kind === ReqResMessageKind.RequestStreamChunk,
              );
              const message = decodeWriteFileReqValue(request);
              if (message.type === "writeFileStart") {
                writePath = message.path;
                assert.equal(writePath, data);
                assert.equal(message.mode, WriteFileMode.Replace);
                expected = message.expectedResultSize!;
              } else {
                chunks.push(message.bytes.length);
                pending.push(message.bytes);
              }
            }
          },
          close() {
            if (!writePath) return;
            const contents = Buffer.concat(pending);
            assert.equal(contents.length, expected);
            disk.set(writePath.toLowerCase(), contents);
            finish({
              kind: ReqResMessageKind.ResponseUnaryOk,
              payload: encodeCbor(
                encodeWriteFileResultValue({
                  bytesWritten: expected,
                  resultSize: expected,
                }),
              ),
            });
          },
        }),
      };
    },
  } as unknown as WebTransport;
  const fs = daemonFileSystem({
    daemonPath: exe,
    guestPath: exe,
    canRename: true,
    file: new Blob(["initial-executable"]),
    webTransport: async () => transport,
    signal: new AbortController().signal,
  });
  async function readText(path: string) {
    const content = await fs.readFile(path);
    return content instanceof Blob
      ? content.text()
      : content && new TextDecoder().decode(content);
  }
  assert.equal(await readText(exe), "initial-executable");
  assert.deepEqual(await fs.listDirectory!("D:\\Data"), ["new.bin"]);
  assert.equal(await fs.listDirectory!("relative"), undefined);
  assert.equal(await readText(exe), "live-executable");
  assert.equal(await readText(windowsDll), "runtime");
  assert.equal(await fs.readFile(data), undefined);
  const contents = new Uint8Array(65_537).fill(87);
  await fs.writeFile!(data, contents);
  assert.deepEqual(chunks, [65_536, 1]);
  assert.equal(disk.get(data.toLowerCase())?.length, contents.length);
  disk.set(data.toLowerCase(), encoder.encode("host-edited"));
  assert.equal(await readText(data), "host-edited");
  assert.equal(await fs.readFile("C:\\temp\\AUX"), undefined);
  await assert.rejects(
    async () => fs.writeFile!("C:\\temp\\AUX", contents),
    /Unsupported/,
  );
  assert.deepEqual(reads, [exe, windowsDll, data, data]);
  // The XAML resource loader uses a different filename case than the directory entry.
  const spelling = windowsDll.replace("combase", "ComBase");
  assert.deepEqual(await fs.stat!(spelling), { kind: "file", size: 7 });
  assert.equal(reads.at(-1), spelling);
  disk.delete(windowsDll.toLowerCase());
  assert.equal(await fs.stat!(spelling), undefined);
  disk.set(windowsDll.toLowerCase(), encoder.encode("runtime"));
  assert.equal(
    new TextDecoder().decode(await fs.readRange!(windowsDll, 2, 3)),
    "nti",
  );
  assert.equal(await fs.probeRead!(data), 11);
  assert.equal(reads.at(-1), data);
  assert.equal(ranges.at(-1), 1);
  disk.delete(data.toLowerCase());
  assert.equal(await fs.probeRead!(data), undefined);
  disk.set(data.toLowerCase(), encoder.encode("host-edited"));
  const to = "D:\\Data\\settings.json";
  assert.equal(await fs.moveFile!(data, to, false), "denied");
  assert.equal(await fs.moveFile!(data, windowsDll, true), "notSameDevice");
  assert.equal(await fs.moveFile!(data, "D:\\..\\target", true), "denied");
  assert.equal(await fs.moveFile!(to, data, true), "missing");
  assert.deepEqual(moves, []);
  assert.equal(await fs.moveFile!(data, to, true), "moved");
  assert.deepEqual(moves, [{ from: data, to }]);
});

test("locates any registered package owner and preserves the graph order", () => {
  for (const [name, entry] of [
    ["Example.Viewer_1.2.3.4_x64__123456789abcd", "Tools\\Viewer\\Edit.exe"],
    ["Studio.Tools_8.0.2.0_x86__abcdefghijklm", "Read.exe"],
    [
      "Microsoft.WindowsNotepad_11.2609.11.0_x64__8wekyb3d8bbwe",
      "Notepad\\Notepad.exe",
    ],
  ]) {
    const root = "D:\\WindowsApps\\" + name;
    const exe = root + "\\" + entry;
    const paths = [first, root + "\\", second];
    const expected = { fullName: name, searchPaths: [first, root, second] };
    assert.deepEqual(
      registeredPackageGraph(exe, name.toUpperCase(), paths),
      expected,
    );
    assert.deepEqual(
      registeredPackageGraph(exe.toLowerCase(), undefined, paths),
      expected,
    );
    assert.deepEqual(
      registeredPackageGraph(
        exe,
        name,
        paths.map((p) => p.replaceAll("\\", "/")),
      ),
      expected,
    );
  }
});

test("never infers package data for Files or accepts an unrelated or ambiguous graph", () => {
  const name = "Example.Reader_1.2.3.4_x64__123456789abcd";
  const root = "D:\\WindowsApps\\" + name;
  const exe = root + "\\bin\\Read.exe";
  assert.equal(registeredPackageGraph(exe), undefined);
  assert.equal(registeredPackageGraph(exe, name, []), undefined);
  assert.equal(registeredPackageGraph(exe, "Other", [root]), undefined);
  assert.equal(registeredPackageGraph(exe, name, [first]), undefined);
  for (const paths of [
    [root, root + "\\bin"],
    [root, "D:\\"],
    [root, ".."],
  ])
    assert.equal(registeredPackageGraph(exe, undefined, paths), undefined);
  for (const path of [
    root + ".other\\bin\\Read.exe",
    root + "\\..\\Read.exe",
    root + "\\bin\\Read.dll",
    root + "\\bin\\Read.exe:stream",
    "C:\\Windows\\System32\\notepad.exe",
  ])
    assert.equal(registeredPackageGraph(path, name, [root]), undefined);
});

test("Windows metadata, read probes and single-entry operations use native RPCs", async () => {
  const asked: WindowsFileQuery[] = [];
  const resource = app + "\\resources.pak";
  const size = 1024 * 1024;
  let revision: string | undefined = "v1";
  let downloads = 0,
    denied = false;
  const mutations: MutateWindowsFileReq[] = [];
  const created: string[] = [];
  const exe = app + "\\app.exe";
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
            const value = decodeCbor(payload!);
            const ok = (info?: WindowsFileInfo) =>
              response.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseUnaryOk,
                    payload: info
                      ? encodeCbor(encodeWindowsFileInfoValue(info))
                      : undefined,
                  },
                ]),
              );
            const fail = (type: WindowsFileError["type"]) =>
              response.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseUnaryError,
                    errorKind: RpcErrorKind.Method,
                    error: encodeCbor(
                      encodeWindowsFileErrorValue({ type, message: type }),
                    ),
                  },
                ]),
              );
            if (procId === ProcId.QueryWindowsFileInfo) {
              const { path, query, volumeSerialNumber, readRevision } =
                decodeQueryWindowsFileInfoReqValue(value);
              asked.push(query);
              assert.equal(readRevision, path === resource ? true : undefined);
              if (path === resource) {
                assert.equal(query, WindowsFileQuery.Readable);
                if (denied) fail("permissionDenied");
                else ok({ directory: false, size, readRevision: revision });
              } else if (path.endsWith("gone")) fail("notFound");
              else if (path.endsWith("private")) fail("permissionDenied");
              else if (query === WindowsFileQuery.DriveType)
                ok({ directory: true, driveType: 3 });
              else if (query === WindowsFileQuery.SecurityZone)
                ok({
                  directory: false,
                  securityZone: path.endsWith("invalid") ? 5 : 3,
                });
              else if (volumeSerialNumber && !path.endsWith("legacy"))
                ok({
                  directory: path.length === 3,
                  volumeSerialNumber: path.endsWith("invalid")
                    ? 0x100000000
                    : path.length === 3
                      ? 0
                      : 0xfedcba98,
                });
              else ok({ directory: false, size: 0, attributes: 256 });
            } else if (procId === ProcId.ReadFile) {
              const {
                path,
                offset = 0,
                length = size,
              } = decodeReadFileReqValue(value);
              assert.equal(path, resource);
              assert.ok(!denied);
              const bytes = new Uint8Array(length).fill(++downloads);
              response.enqueue(
                encodeReqResMessageSequence([
                  {
                    kind: ReqResMessageKind.ResponseStreamStart,
                    payload: encodeCbor(
                      encodeReadFileChunkValue({ offset, bytes }),
                    ),
                  },
                ]),
              );
            } else if (procId === ProcId.MutateWindowsFile) {
              const req = decodeMutateWindowsFileReqValue(value);
              mutations.push(req);
              const { path, mutation } = req;
              if (path.endsWith("gone")) fail("notFound");
              else if (path.endsWith("private")) fail("permissionDenied");
              else if (
                mutation.type === "moveFile" &&
                mutation.destination.endsWith("occupied") &&
                !mutation.replaceExisting
              )
                fail("alreadyExists");
              else ok();
            } else {
              assert.equal(procId, ProcId.CreateWindowsDirectory);
              const { path } = decodeCreateWindowsDirectoryReqValue(value);
              if (path.endsWith("missing")) fail("notFound");
              else if (path.endsWith("private")) fail("permissionDenied");
              else if (created.includes(path)) fail("alreadyExists");
              else {
                created.push(path);
                ok();
              }
            }
            response.close();
          },
        }),
      };
    },
  } as unknown as WebTransport;
  const options = {
    daemonPath: exe,
    guestPath: exe,
    file: new Blob(["app"]),
    webTransport: async () => transport,
    signal: new AbortController().signal,
  };
  assert.equal(daemonFileSystem(options).createDirectory, undefined);
  const fs = daemonFileSystem({
    ...options,
    canQueryFileInfo: true,
    canCreateDirectory: true,
  });
  assert.deepEqual(await fs.stat!("C:\\", { driveType: true }), {
    kind: "directory",
    driveType: "fixed",
  });
  assert.deepEqual(await fs.stat!(exe, { securityZone: true }), {
    kind: "file",
    securityZone: 3,
  });
  assert.deepEqual(await fs.stat!(exe), {
    kind: "file",
    size: 0,
    attributes: 256,
    temporary: true,
  });
  assert.equal(await fs.probeRead!(exe), 0);
  assert.deepEqual(asked, [
    WindowsFileQuery.DriveType,
    WindowsFileQuery.SecurityZone,
    WindowsFileQuery.Attributes,
    WindowsFileQuery.Readable,
  ]);

  // Exercise native RPC encoding, including fallback to a pre-revision daemon.
  const firstByte = async () => {
    const chunk = await fs.readRange!(resource, 1, 1);
    assert.ok(chunk);
    return new Uint8Array(chunk)[0];
  };
  assert.equal(await fs.probeRead!(resource), size);
  assert.equal((await fs.readRange!(resource, 0, size))?.byteLength, size);
  const contents = await fs.readFile(resource);
  assert.ok(contents instanceof Blob);
  assert.equal(contents.size, size);
  assert.equal(await firstByte(), 1);
  assert.equal(downloads, 1);
  denied = true;
  await assert.rejects(firstByte(), { code: "permissionDenied" });
  denied = false;
  revision = "v2";
  assert.equal(await firstByte(), 2);
  revision = undefined;
  assert.equal(await fs.probeRead!(resource), size);
  assert.equal((await fs.readRange!(resource, 0, size))?.byteLength, size);
  assert.equal(await firstByte(), 4);
  assert.equal(await fs.stat!("C:\\gone"), undefined);
  assert.equal(await fs.probeRead!("C:\\gone"), undefined);
  const handleFields = { temporary: true, volumeSerialNumber: true } as const;
  assert.deepEqual(await fs.stat("C:\\", handleFields), {
    kind: "directory",
    volumeSerialNumber: 0,
  });
  assert.deepEqual(await fs.stat(exe, handleFields), {
    kind: "file",
    volumeSerialNumber: 0xfedcba98,
  });
  assert.deepEqual(await fs.stat("C:\\legacy", handleFields), {
    kind: "file",
    size: 0,
    attributes: 256,
    temporary: true,
  });
  await assert.rejects(
    fs.stat("C:\\invalid", handleFields),
    /Invalid Windows volume serial number/,
  );
  await assert.rejects(fs.stat("C:\\private", handleFields), {
    code: "permissionDenied",
  });
  await assert.rejects(async () => fs.probeRead!("C:\\private"), {
    code: "permissionDenied",
  });
  await assert.rejects(
    async () => fs.stat!("C:\\invalid", { securityZone: true }),
    /security zone/,
  );
  assert.equal(await fs.createDirectory!("D:\\History"), "created");
  assert.equal(await fs.createDirectory!("D:\\History"), "exists");
  assert.equal(await fs.createDirectory!("D:\\missing"), "missingParent");
  await assert.rejects(async () => fs.createDirectory!("D:\\private"), {
    code: "permissionDenied",
  });
  await assert.rejects(
    async () => fs.createDirectory!("C:\\..\\unsafe"),
    /Unsupported/,
  );
  assert.deepEqual(created, ["D:\\History"]);
  const files = daemonFileSystem({
    ...options,
    canQueryFileInfo: true,
    canMutateFile: true,
  });
  assert.equal(
    await files.setFileAttributes!("C:/data/desktop.ini", 6),
    "updated",
  );
  assert.equal(
    await files.moveFile!("c:/data/first", "C:/data/second", false),
    "moved",
  );
  assert.equal(
    await files.moveFile!("c:/data/first", "C:/data/occupied", false),
    "exists",
  );
  assert.equal(
    await files.moveFile!("c:/data/first", "C:/data/occupied", true),
    "moved",
  );
  assert.equal(await files.deleteFile!("C:/data/second"), "deleted");
  assert.deepEqual(mutations, [
    {
      path: "C:\\data\\desktop.ini",
      mutation: { type: "setAttributes", attributes: 6 },
    },
    {
      path: "C:\\data\\first",
      mutation: {
        type: "moveFile",
        destination: "C:\\data\\second",
        replaceExisting: false,
      },
    },
    {
      path: "C:\\data\\first",
      mutation: {
        type: "moveFile",
        destination: "C:\\data\\occupied",
        replaceExisting: false,
      },
    },
    {
      path: "C:\\data\\first",
      mutation: {
        type: "moveFile",
        destination: "C:\\data\\occupied",
        replaceExisting: true,
      },
    },
    { path: "C:\\data\\second", mutation: { type: "deleteFile" } },
  ]);
  assert.equal(await files.deleteFile!("C:/data/gone"), "missing");
  assert.equal(await files.deleteFile!("C:/data/private"), "denied");
  assert.equal(await files.setFileAttributes!("C:/data/private", 1), "denied");
  const sent = mutations.length;
  assert.equal(await files.setFileAttributes!("C:/data/item", 0x10), "denied");
  assert.equal(
    await files.setFileAttributes!("C:/data/item", 0x1_0000_0001),
    "denied",
  );
  assert.equal(
    await files.moveFile!("C:/data/first", "D:/other", false),
    "notSameDevice",
  );
  assert.equal(
    await files.moveFile!("C:/data/first", "C:/../other", true),
    "denied",
  );
  for (const path of [
    "C:\\",
    "\\\\server\\share\\item",
    "C:\\nul",
    "C:\\..\\item",
    "C:/data/item:stream",
  ])
    assert.equal(await files.deleteFile!(path), "denied");
  assert.equal(mutations.length, sent);
  assert.equal(fs.deleteFile, undefined);
  assert.equal(fs.setFileAttributes, undefined);
  const unix = daemonFileSystem({
    ...options,
    daemonPath: "/opt/app.exe",
    canMutateFile: true,
    canQueryFileInfo: true,
    canCreateDirectory: true,
  });
  assert.equal(unix.createDirectory, undefined);
  assert.equal(unix.deleteFile, undefined);
  assert.equal(unix.moveFile, undefined);
  assert.equal(unix.setFileAttributes, undefined);
  assert.equal(await unix.stat!("C:\\outside"), undefined);
});
