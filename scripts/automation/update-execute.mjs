import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const name = "@disjukr/execute";
const registry = "https://registry.npmjs.org";
const source = "https://github.com/disjukr/execute";
const repo = "disjukr/rieul.app";
const branch = "automation/execute-next";
const branchRef = `refs/heads/${branch}`;
const manifest = "web/package.json";
const lockfile = "pnpm-lock.yaml";
const notice = "web/public/execute-source.txt";
const files = [manifest, lockfile, notice];
const numeric = "(0|[1-9][0-9]{0,9})";
const versionPattern = new RegExp(
  `^${numeric}\\.${numeric}\\.${numeric}(?:-dev\\.${numeric})?$`,
);
const shaPattern = /^[a-f0-9]{40}$/;
const integrityPattern = /^sha512-[A-Za-z0-9+/]{86}==$/;

export function parseVersion(input, requireDev = false) {
  const match = typeof input === "string" && versionPattern.exec(input);
  if (!match || match[0] !== input || (requireDev && match[4] === undefined)) {
    throw new Error(
      requireDev
        ? "Expected an exact Execute prerelease such as 0.1.6-dev.120."
        : "Expected an exact stable or dev.N Execute version.",
    );
  }
  return [
    ...match.slice(1, 4).map(Number),
    match[4] === undefined ? Infinity : Number(match[4]),
  ];
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

export function validateMetadata(version, metadata) {
  parseVersion(version, true);
  const expectedTarball = `${registry}/${name}/-/execute-${version}.tgz`;
  if (
    metadata?.name !== name ||
    metadata.version !== version ||
    !shaPattern.test(metadata.executeSourceCommit ?? "") ||
    !integrityPattern.test(metadata.dist?.integrity ?? "") ||
    metadata.dist?.tarball !== expectedTarball ||
    metadata.repository?.url !== `git+${source}.git`
  ) {
    throw new Error(
      "The exact npm package does not have valid Execute runtime and source metadata.",
    );
  }
  return {
    sha: metadata.executeSourceCommit,
    integrity: metadata.dist.integrity,
  };
}

export function noticeText(version, sha) {
  parseVersion(version, true);
  if (!shaPattern.test(sha))
    throw new Error("Expected a full Execute commit SHA.");
  return `Execute runtime in Rieul

Version: ${name} ${version} (unmodified)
Corresponding source and build scripts:
${source}/tree/${sha}

Fetch the source with its pinned submodules:
git clone --no-checkout ${source}.git
git -C execute checkout --detach ${sha}
git -C execute submodule update --init --recursive

Runtime notices and license texts are served under /execute-runtime/licenses/.
`;
}

const command = (file, args, options) =>
  execFileSync(file, args, { encoding: "utf8", ...options })?.trim() ?? "";
const git = (...args) => command("git", args);
const gh = (...args) => command("gh", args);
const recordedVersion = (json) => JSON.parse(json).dependencies?.[name];
const messageFor = (version) =>
  `chore: preview Execute ${version}\n\nRieul-Execute-Preview-Version: ${version}`;

async function metadataFor(version) {
  const url = `${registry}/${encodeURIComponent(name)}/${version}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return res.json();
    // A trusted-publisher dispatch can arrive just before registry propagation.
    if ((res.status !== 404 && res.status < 500) || attempt === 4) {
      throw new Error(
        `npm exact package lookup failed with status ${res.status}.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
  }
}

function existingReview() {
  const listing = git("ls-remote", "--heads", "origin", branchRef);
  if (!listing) return { head: null, version: null };
  const [head, ref, extra] = listing.split(/\s+/);
  if (extra || ref !== branchRef || !shaPattern.test(head)) {
    throw new Error("Unexpected review branch reference.");
  }
  git("fetch", "--no-tags", "origin", branchRef);
  if (git("rev-parse", "FETCH_HEAD") !== head) {
    throw new Error(
      "The review branch changed during fetch; refusing to overwrite it.",
    );
  }
  const version = recordedVersion(git("show", `${head}:${manifest}`));
  parseVersion(version, true);
  const [, parent, mergeParent] = git(
    "rev-list",
    "--parents",
    "-n",
    "1",
    head,
  ).split(" ");
  const changed = git(
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "-r",
    head,
  ).split("\n");
  if (
    !parent ||
    mergeParent ||
    changed.length !== files.length ||
    files.some((path) => !changed.includes(path)) ||
    git("show", "-s", "--format=%B", head) !== messageFor(version) ||
    git("merge-base", parent, "HEAD") !== parent
  ) {
    throw new Error(
      "The review branch contains non-automation changes; leaving it untouched.",
    );
  }
  return { head, version };
}

function ensureReview() {
  const prs = JSON.parse(
    gh(
      "pr",
      "list",
      "--repo",
      repo,
      "--base",
      "main",
      "--head",
      branch,
      "--state",
      "open",
      "--json",
      "number,isCrossRepository",
    ),
  );
  const pr = prs.find((entry) => !entry.isCrossRepository);
  if (pr) {
    // The branch update refreshes the existing PR. Leave human-edited prose alone.
    console.log(`Updated https://github.com/${repo}/pull/${pr.number}`);
  } else {
    console.log(
      gh(
        "pr",
        "create",
        "--repo",
        repo,
        "--base",
        "main",
        "--head",
        branch,
        "--title",
        "Test the latest Execute prerelease",
        "--body",
        [
          "The commit pins an exact Execute prerelease and publishes its source SHA in the runtime notice.",
          "",
          "Review the Vercel preview and checks before merging. This automation does not merge.",
        ].join("\n"),
      ),
    );
  }
}

export function hasLockedArtifact(lock, version, integrity) {
  const lines = lock.split("\n");
  const entry = lines.indexOf(`  '${name}@${version}':`);
  return entry !== -1 && lines[entry + 1]?.includes(`integrity: ${integrity}`);
}

export async function prepareUpdate(version, planFile) {
  parseVersion(version, true);
  if (git("status", "--porcelain"))
    throw new Error("Expected a clean checkout.");

  const current = recordedVersion(readFileSync(manifest, "utf8"));
  if (compareVersions(version, current) <= 0) {
    console.log(`Ignoring ${version}; main already pins ${current}.`);
    return false;
  }
  const review = existingReview();
  if (review.version && compareVersions(version, review.version) < 0) {
    console.log(
      `Ignoring ${version}; the review branch already pins ${review.version}.`,
    );
    return false;
  }
  const { sha, integrity } = validateMetadata(
    version,
    await metadataFor(version),
  );
  if (version !== review.version) {
    command(
      "pnpm",
      [
        "--filter",
        "@rieul/web",
        "add",
        "--save-exact",
        "--lockfile-only",
        "--ignore-scripts",
        `--registry=${registry}`,
        `${name}@${version}`,
      ],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    if (
      recordedVersion(readFileSync(manifest, "utf8")) !== version ||
      !hasLockedArtifact(readFileSync(lockfile, "utf8"), version, integrity)
    ) {
      throw new Error("pnpm did not lock the requested npm artifact.");
    }
    writeFileSync(notice, noticeText(version, sha));
    const changed = git("diff", "--name-only").split("\n");
    if (
      changed.length !== files.length ||
      files.some((path) => !changed.includes(path))
    ) {
      throw new Error(
        "The update changed files other than the dependency, lockfile, and source notice.",
      );
    }
  }
  writeFileSync(
    planFile,
    JSON.stringify({ version, review, base: git("rev-parse", "HEAD") }),
  );
  return true;
}

function publishUpdate(planFile) {
  const { version, review, base } = JSON.parse(readFileSync(planFile, "utf8"));
  parseVersion(version, true);
  if (
    base !== git("rev-parse", "HEAD") ||
    (review.head && !shaPattern.test(review.head))
  ) {
    throw new Error("The prepared review no longer matches this checkout.");
  }
  if (!process.env.GH_TOKEN) {
    throw new Error(
      "Configure RIEUL_EXECUTE_PR_TOKEN with Contents and Pull requests write access in disjukr/rieul.app.",
    );
  }
  if (version !== review.version) {
    const { login, id } = JSON.parse(gh("api", "user", "--jq", "{login,id}"));
    if (
      !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login) ||
      !Number.isSafeInteger(id) ||
      !id
    ) {
      throw new Error(
        "The review token must authenticate a GitHub user authorized for the Vercel project.",
      );
    }
    git("add", "--", ...files);
    git(
      "-c",
      `user.name=${login}`,
      "-c",
      `user.email=${id}+${login}@users.noreply.github.com`,
      "commit",
      "-m",
      messageFor(version),
    );
    git(
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "push",
      `--force-with-lease=${branchRef}:${review.head ?? ""}`,
      "origin",
      `HEAD:${branchRef}`,
    );
  } else {
    if (
      git("ls-remote", "--heads", "origin", branchRef) !==
      `${review.head}\t${branchRef}`
    ) {
      throw new Error(
        "The review branch changed after preparation; leaving it untouched.",
      );
    }
  }
  ensureReview();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const plan = join(process.env.RUNNER_TEMP, "rieul-execute-preview.json");
  const mode = process.argv[2];
  if (mode === "prepare") {
    const ready = await prepareUpdate(process.env.EXECUTE_VERSION, plan);
    appendFileSync(process.env.GITHUB_OUTPUT, `ready=${ready}\n`);
  } else if (mode === "publish") {
    publishUpdate(plan);
  } else {
    throw new Error("Expected prepare or publish.");
  }
}
