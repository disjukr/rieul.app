import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));

test("Rust bidi handlers dispatch with streaming output, not unary output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rieul-rust-bidi-"));
  try {
    await writeFile(join(directory, "bdl.yaml"), "paths:\n  fixture: .\n");
    const schema = join(directory, "bidi.bdl");
    await writeFile(
      schema,
      "# standard - rieul-rpc\n@ id - 1\n@ stream - bidi\nproc Exchange = Frame -> Frame throws void\nstruct Frame {\n  @ id - 1\n  value: string\n}\n",
    );
    const output = join(directory, "rpc.rs");
    await exec(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        join(root, "scripts/codegen/rust/main.ts"),
        "--schema",
        "bidi.bdl",
        "--out",
        output,
      ],
      { cwd: directory },
    );
    const generated = await readFile(output, "utf8");
    assert.match(generated, /exchange: Option<RpcHandlerFn<H, Frame, SO>>/);
    assert.match(
      generated,
      /pub async fn dispatch_bidi\(&self, handler: &mut H, request: RpcRequest\) -> Option<SO>/,
    );
    const dispatcher = generated.slice(
      generated.indexOf("pub async fn dispatch_bidi"),
    );
    assert.match(dispatcher, /RpcRequest::Exchange\(request\) =>/);
    assert.match(dispatcher, /Some\(handler_fn\(handler, request\).await\)/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
