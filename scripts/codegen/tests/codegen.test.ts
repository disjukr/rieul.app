import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  findBdlConfigPath,
  getResolveModuleFileFn,
  loadBdlConfig,
} from "../bdl-config.ts";
const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));
async function temporary(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "rieul-codegen-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
async function generate(language: string, args: string[], cwd = root) {
  await exec(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), join(root, `scripts/codegen/${language}/main.ts`), ...args],
    { cwd },
  );
}

test("Node TypeScript codegen matches the checked-in wire/RPC/client byte for byte", async () =>
  temporary(async (directory) => {
    const wire = join(directory, "wire.ts"),
      rpc = join(directory, "rpc.ts"),
      client = join(directory, "client.ts");
    await generate("typescript", [
      "--standard",
      "wire",
      "--schema",
      "protocol/schemas/wire",
      "--out",
      wire,
      "--cbor-import",
      "../cbor.ts",
    ]);
    await generate("typescript", [
      "--standard",
      "rpc",
      "--schema",
      "protocol/schemas/rpc",
      "--out",
      rpc,
      "--rpc-client-out",
      client,
      "--cbor-import",
      "../cbor.ts",
      "--generated-import",
      "./rpc.ts",
      "--rpc-runtime-import",
      "../client.ts",
    ]);
    for (const file of ["wire.ts", "rpc.ts", "client.ts"])
      assert.deepEqual(
        await readFile(join(directory, file)),
        await readFile(join(root, "web/src/protocol/generated", file)),
      );
  }));

test("TypeScript codegen exposes bidi calls with separate readable and writable directions", async () =>
  temporary(async (directory) => {
    const schema = join(directory, "bidi.bdl");
    const client = join(directory, "client.ts");
    await writeFile(join(directory, "bdl.yaml"), "paths:\n  fixture: .\n");
    await writeFile(
      schema,
      "# standard - rieul-rpc\n@ id - 1\n@ stream - bidi\nproc Exchange = string -> string throws void\n",
    );
    await generate("typescript", [
      "--standard",
      "rpc",
      "--schema",
      "bidi.bdl",
      "--out",
      join(directory, "rpc.ts"),
      "--rpc-client-out",
      client,
    ], directory);
    const generated = await readFile(client, "utf8");
    assert.match(generated, /type RpcBidiCall,/);
    assert.match(generated, /Promise<RpcBidiCall<string, string>>/);
    assert.match(generated, /return callBidi\(transport, exchangeProc, first\);/);
  }));

// Captured from unmodified 50827d2 using its original 0.8.3 codegen on Windows.
// Keep these compatibility goldens independent from the Node generator under test.
const rustBaseline = {
  wire: "5a260bee4dbf954e9bbcd474778e5aaeae43526e36402b66726ae0e6d250bf4f",
  "socket-wire":
    "72af8be28ae16e56d51180ab97c92e6884d7f25a810570e02e7bacf8b3b61109",
  // Additive display inventory, bidi dispatcher, and socket proxy associations; existing tags unchanged.
  // Additive cluster client display-label procedure at ID 119.
  // Additive Apps catalog procedures at IDs 120–122.
  // Additive Apps launch resolver at ID 124 and verified system launcher metadata.
  // Additive ResolveHost at ID 125 and full-size UDP packet stream mode.
  // Additive Windows registry access and streaming file range batches.
  // Additive Windows API Set schema read at ID 130.
  // Windows registry metadata, enumeration and mutation at IDs 131 and 132.
  // Windows file metadata and directory creation at IDs 133 and 134.
  // Optional count at request field 5 and page replies at tags 5 and 6 on ID 131.
  // Single-file mutations under the active Windows user at ID 135.
  // Bidirectional file range reads using the existing item replies at ID 136.
  // Optional volume number at request tag 3 and reply tag 6 on ID 133.
  // Optional read revision at request tag 4 and reply tag 7 on ID 133.
  // Per-daemon icon and photo procedures at IDs 137 through 139.
  // Authenticated cluster peer activity stream at ID 140.
  rpc: "05043721cdd35b0132c7a5ed24d984bc2eed8de42db3a2024c7743ce097040b3",
  // Additive user-session Recycle Bin and Apps procedures at IDs 16 and 17.
  // Additive active-user Windows registry operation at ID 18.
  // User-session registry key queries and mutations.
  // Extend Windows file IPC at ID 19 with a mutation request and response.
  // Optional Windows shortcut arguments at ReadUserAppsRes.Items tag 3.
  ipc: "34643f68c2f6ea5908c5ce22e788cf7417eedd35428ddd9106fdbda97b02aa00",
};
for (const [schema, hash] of Object.entries(rustBaseline))
  test(`Node Rust codegen preserves ${schema} baseline and is deterministic`, async () =>
    temporary(async (directory) => {
      const output = join(directory, `${schema}.rs`);
      const args = [
        "--schema",
        `protocol/schemas/${schema}`,
        "--out",
        output,
        ...(["wire", "socket-wire"].includes(schema)
          ? ["--no-byte-codec"]
          : []),
      ];
      await generate("rust", args);
      const first = await readFile(output);
      assert.equal(createHash("sha256").update(first).digest("hex"), hash);
      await generate("rust", args);
      assert.deepEqual(await readFile(output), first);
    }));

test("Node BDL loader preserves ancestor and yml precedence plus encoded file URLs", async () =>
  temporary(async (directory) => {
    const nested = join(directory, "nested", "child");
    await mkdir(nested, { recursive: true });
    await writeFile(
      join(directory, "bdl.yaml"),
      "paths:\n  example: ./schemas\n",
    );
    assert.equal(await findBdlConfigPath(nested), join(directory, "bdl.yaml"));
    await writeFile(
      join(dirname(nested), "bdl.yaml"),
      "paths:\n  example: ./wrong\n",
    );
    await writeFile(
      join(dirname(nested), "bdl.yml"),
      "paths:\n  example: './schemas # space'\n",
    );
    const configPath = await findBdlConfigPath(nested);
    assert.equal(configPath, join(dirname(nested), "bdl.yml"));
    const { bdlConfig, configDirectory } = await loadBdlConfig(configPath);
    const source = join(configDirectory, "schemas # space", "message.bdl");
    await mkdir(dirname(source), { recursive: true });
    await writeFile(source, "struct Message {}\n");
    const resolved = await getResolveModuleFileFn(
      bdlConfig,
      configDirectory,
    )("example.message");
    assert.equal(resolved?.fileUrl, pathToFileURL(source).href);
    assert.equal(resolved?.text, "struct Message {}\n");
  }));
