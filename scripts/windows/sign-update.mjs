import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import path from "node:path";

const [version, msi] = process.argv.slice(2);
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version ?? "") || !msi) {
  throw new Error("Expected a stable Windows desktop version and the MSI path");
}
const key = createPrivateKey(process.env.RIEUL_WINDOWS_UPDATE_PRIVATE_KEY ?? "");
if (key.asymmetricKeyType !== "ed25519") {
  throw new Error("Windows update signing requires an Ed25519 private key");
}
const publicKey = createPublicKey(key).export({ format: "jwk" }).x;
const actual = Buffer.from(publicKey, "base64url").toString("hex");
if (actual !== process.env.RIEUL_WINDOWS_UPDATE_PUBLIC_KEY?.toLowerCase()) {
  throw new Error("Windows update signing key does not match the compiled public key");
}

const { size: length } = await stat(msi);
if (length < 1 || length > 256 * 1024 * 1024) {
  throw new Error("Windows update MSI is outside the supported size");
}
const hash = createHash("sha256");
for await (const chunk of createReadStream(msi)) hash.update(chunk);
const manifest = Buffer.from(JSON.stringify({
  schema: 1,
  version,
  length,
  sha256: hash.digest("hex"),
}) + "\n");
const directory = path.dirname(msi);
await writeFile(path.join(directory, "rieul-windows-update.json"), manifest);
await writeFile(
  path.join(directory, "rieul-windows-update.sig"),
  sign(null, manifest, key).toString("hex") + "\n",
);
