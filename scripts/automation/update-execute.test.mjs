import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareVersions,
  noticeText,
  parseVersion,
  validateMetadata,
} from "./update-execute.mjs";

const version = "0.1.6-dev.120";
const sha = "a".repeat(40);
const integrity = `sha512-${"A".repeat(86)}==`;
const metadata = {
  name: "@disjukr/execute",
  version,
  executeSourceCommit: sha,
  repository: { url: "git+https://github.com/disjukr/execute.git" },
  dist: {
    integrity,
    tarball: `https://registry.npmjs.org/@disjukr/execute/-/execute-${version}.tgz`,
  },
};

test("dispatch accepts only an exact automated Execute prerelease", () => {
  assert.deepEqual(parseVersion(version, true), [0, 1, 6, 120]);
  for (const input of [
    "0.1.6",
    "next",
    "^0.1.6-dev.120",
    "0.1.6-dev.012",
    "0.1.6-dev.120+other",
    "0.1.6-dev.120\n",
    "0.1.6-dev.1; touch unsafe",
    "https://example.com/x",
    undefined,
  ]) {
    assert.throws(() => parseVersion(input, true), /exact Execute prerelease/);
  }
});

test("out-of-order dispatches cannot overtake a newer preview or stable pin", () => {
  assert.equal(compareVersions("0.1.6-dev.119", version), -1);
  assert.equal(compareVersions("0.1.6-dev.121", version), 1);
  assert.equal(compareVersions(version, version), 0);
  assert.equal(compareVersions(version, "0.1.6"), -1);
  assert.equal(compareVersions(version, "0.1.5"), 1);
  assert.equal(compareVersions("0.1.6-dev.1000", "0.1.7-dev.1"), -1);
});

test("metadata must identify the exact version, public tarball, digest and source commit", () => {
  assert.deepEqual(validateMetadata(version, metadata), { sha, integrity });
  for (const invalid of [
    { ...metadata, name: "execute" },
    { ...metadata, version: "0.1.6-dev.121" },
    { ...metadata, executeSourceCommit: "lib-v0.1.6" },
    {
      ...metadata,
      dist: { ...metadata.dist, tarball: "https://example.com/execute.tgz" },
    },
    { ...metadata, dist: { ...metadata.dist, integrity: "sha1-different" } },
    {
      ...metadata,
      repository: { url: "git+https://github.com/example/execute.git" },
    },
  ]) {
    assert.throws(() => validateMetadata(version, invalid), /source metadata/);
  }
});

test("nightly source notice fetches the commit and pinned submodules without inventing a tag", () => {
  const notice = noticeText(version, sha);
  assert.match(notice, /Version: @disjukr\/execute 0\.1\.6-dev\.120/);
  assert.ok(notice.includes(`https://github.com/disjukr/execute/tree/${sha}`));
  assert.ok(notice.includes(`git -C execute checkout --detach ${sha}`));
  assert.ok(
    notice.includes("git -C execute submodule update --init --recursive"),
  );
  assert.doesNotMatch(notice, /lib-v0\.1\.6/);
  assert.throws(() => noticeText(version, "main"), /full Execute commit SHA/);
});

test("prepare and publish update only the review branch, ignoring older versions and human changes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rieul-update-execute-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "checkout");
  const origin = join(dir, "origin.git");
  const bin = join(dir, "bin");
  const output = join(dir, "output");
  const ghLog = join(dir, "gh-log");
  const workflow = fileURLToPath(
    new URL("./update-execute.mjs", import.meta.url),
  );
  mkdirSync(join(repo, "web/public"), { recursive: true });
  mkdirSync(bin);
  const manifest = join(repo, "web/package.json");
  const review = "refs/heads/automation/execute-next";
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "--initial-branch=main");
  git("init", "--bare", origin);
  git("config", "user.name", "Test Human");
  git("config", "user.email", "human@example.invalid");
  git("remote", "add", "origin", origin);
  writeFileSync(
    manifest,
    JSON.stringify({ dependencies: { "@disjukr/execute": "0.1.5" } }),
  );
  writeFileSync(join(repo, "pnpm-lock.yaml"), "existing lock");
  writeFileSync(join(repo, "web/public/execute-source.txt"), "existing notice");
  git("add", ".");
  git("commit", "-m", "Fixture main");
  git("push", "origin", "HEAD:refs/heads/main");
  const base = git("rev-parse", "HEAD");

  const preload = join(dir, "registry.mjs");
  writeFileSync(
    preload,
    `import assert from "node:assert/strict";
    globalThis.fetch = async (url) => {
      assert.equal(url, ${JSON.stringify("https://registry.npmjs.org/%40disjukr%2Fexecute/" + version)});
      assert.equal(process.env.GH_TOKEN, undefined);
      return Response.json(${JSON.stringify(metadata)});
    };
  `,
  );
  writeFileSync(
    join(bin, "pnpm"),
    `#!${process.execPath}
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    assert.equal(process.env.GH_TOKEN, undefined);
    assert.deepEqual(process.argv.slice(2), [
      "--filter", "@rieul/web", "add", "--save-exact", "--lockfile-only", "--ignore-scripts",
      "--registry=https://registry.npmjs.org", "@disjukr/execute@${version}",
    ]);
    fs.writeFileSync("web/package.json", ${JSON.stringify(JSON.stringify({ dependencies: { "@disjukr/execute": version } }))});
    fs.writeFileSync("pnpm-lock.yaml", ${JSON.stringify(`packages:\n  '@disjukr/execute@${version}':\n    resolution: {integrity: ${integrity}}\n`)});
  `,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "gh"),
    `#!${process.execPath}
    const args = process.argv.slice(2);
    require("node:fs").appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(args) + String.fromCharCode(10));
    if (args[0] === "api" && args[1] === "user") console.log(JSON.stringify({login:"test-user",id:123}));
    else if (args[0] === "pr" && args[1] === "list") console.log("[]");
    else if (args[0] === "pr" && args[1] === "create") console.log("mock-review-pr");
    else process.exit(1);
  `,
    { mode: 0o755 },
  );

  function run(mode, requested = version) {
    const env = {
      ...process.env,
      PATH: bin + delimiter + process.env.PATH,
      EXECUTE_VERSION: requested,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: output,
    };
    delete env.GH_TOKEN;
    if (mode === "publish") env.GH_TOKEN = "fixture-only";
    return spawnSync(process.execPath, ["--import", preload, workflow, mode], {
      cwd: repo,
      env,
      encoding: "utf8",
    });
  }

  let result = run("prepare");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(output, "utf8"), "ready=true\n");
  assert.match(
    readFileSync(join(repo, "web/public/execute-source.txt"), "utf8"),
    new RegExp(sha),
  );
  result = run("publish");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /mock-review-pr/);
  const [reviewHead] = git("ls-remote", "--heads", "origin", review).split(
    /\s+/,
  );
  assert.equal(git("rev-parse", `${reviewHead}^`), base);
  assert.equal(
    git("ls-remote", "--heads", "origin", "refs/heads/main"),
    `${base}\trefs/heads/main`,
  );
  const calls = readFileSync(ghLog, "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(
    calls.some(
      (args) =>
        args[0] === "pr" &&
        args[1] === "create" &&
        args.includes("automation/execute-next"),
    ),
  );

  git("reset", "--hard", base);
  result = run("prepare", "0.1.6-dev.119");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already pins 0.1.6-dev.120/);
  assert.match(readFileSync(output, "utf8"), /ready=false/);

  git("switch", "--detach", reviewHead);
  writeFileSync(join(repo, "human.txt"), "Human changes");
  git("add", "human.txt");
  git("commit", "-m", "Human review fix");
  git("push", "origin", `HEAD:${review}`);
  git("switch", "main");
  result = run("prepare");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /contains non-automation changes/);
});
