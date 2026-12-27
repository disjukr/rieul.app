// Only invoked by the ignored Rust test: synthetic fixture keys, fresh Chrome profile.
import { chromium, expect } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
const fixture = JSON.parse(await readFile(process.argv[2], "utf8"));
const port = 5191,
  url = `http://127.0.0.1:${port}`;
const vite = spawn(
  "pnpm",
  [
    "--dir",
    "web",
    "exec",
    "vite",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--strictPort",
  ],
  {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    stdio: "ignore",
    detached: true,
  },
);
let browser;
try {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  browser = await chromium.launch({
    executablePath:
      process.env.RIEUL_TEST_CHROME ??
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
  });
  const context = await browser.newContext();
  context.setDefaultTimeout(15000);
  await context.addInitScript(
    ({ urls, hashes }) => {
      const Native = window.WebTransport;
      const live = urls.map(() => new Set());
      const blocked = new Set();
      const failures = urls.map(() => 0);
      window.fixtureNetwork = { live, blocked, failures };
      window.WebTransport = class extends Native {
        constructor(url, options = {}) {
          const index = urls.indexOf(String(url));
          if (index < 0)
            throw new Error("Transport outside isolated fixture denied");
          if (blocked.has(index)) {
            failures[index]++;
            throw new Error("Simulated machine outage");
          }
          const value = Uint8Array.from(hashes[index].match(/../g), (h) =>
            parseInt(h, 16),
          );
          super(url, {
            ...options,
            serverCertificateHashes: [{ algorithm: "sha-256", value }],
          });
          live[index].add(this);
          const release = () => live[index].delete(this);
          this.closed.then(release, release);
        }
      };
    },
    { urls: [fixture.a, fixture.b], hashes: fixture.certificateHashes },
  );
  const page = await context.newPage();
  page.on("pageerror", (error) =>
    console.error("browser error:", error.message),
  );
  await page.goto(url);
  async function pairReplica(clientLabel) {
    const machine = {
      id: "fixture",
      name: "Fixture member",
      baseUrl: fixture.b.replace("/rieul/rpc", ""),
    };
    await page.evaluate(
      async ({ machine, clientLabel }) => {
        const protocol = await import("/src/protocol/client.ts"),
          rpc = await import("/src/protocol/generated/client.ts");
        window.fixtureTransport = await protocol.openWebTransport(machine);
        await rpc.startPairing(window.fixtureTransport, {
          confirmationCode: "42",
          clientLabel,
        });
      },
      { machine, clientLabel },
    );
    const credentials = await page.evaluate(
      async (code) => {
        const rpc = await import("/src/protocol/generated/client.ts");
        try {
          return await rpc.completePairing(window.fixtureTransport, { code });
        } finally {
          window.fixtureTransport.close();
        }
      },
      await readFile(fixture.codeFile, "utf8"),
    );
    return { ...machine, ...credentials };
  }
  const paired = await pairReplica("isolated cluster browser");
  await page.evaluate((machine) => {
    localStorage.setItem("rieul.machines.v1", JSON.stringify([machine]));
  }, paired);
  await page.reload();
  try {
    await page.waitForFunction(
      () =>
        JSON.parse(localStorage.getItem("rieul.machines.v1") ?? "[]").some(
          (m) => m.cluster,
        ),
      null,
      { timeout: 25000 },
    );
  } catch (error) {
    console.error(
      "UI state:",
      (await page.locator("body").innerText()).slice(0, 2000),
    );
    console.error(
      "Direct sync:",
      await page.evaluate(async () => {
        const m = JSON.parse(localStorage.getItem("rieul.machines.v1"))[0];
        const p = await import("/src/protocol/client.ts"),
          r = await import("/src/protocol/generated/client.ts"),
          c = await import("/src/cluster/connection.ts");
        let t;
        try {
          t = await p.openWebTransport(m);
          await p.authenticateWebTransport(t, m.clientId, m.clientSecret);
          const info = await r.getDaemonInfo(t);
          return (await c.synchronizeCluster(t, m, info.supportedProcIds))
            .message;
        } catch (e) {
          return e.message;
        } finally {
          t?.close();
        }
      }),
    );
    throw error;
  }
  const outcome = await page.evaluate(async (a) => {
    const machines = JSON.parse(localStorage.getItem("rieul.machines.v1"));
    const machine = machines.find(
      (m) => m.cluster && m.baseUrl === a.replace("/rieul/rpc", ""),
    );
    if (!machine) throw new Error("primary was not automatically discovered");
    const protocol = await import("/src/protocol/client.ts"),
      connection = await import("/src/cluster/connection.ts"),
      rpc = await import("/src/protocol/generated/client.ts");
    const transport = await protocol.openWebTransport(machine);
    const record = await connection.authenticateCluster(transport, machine);
    const environment = await rpc.getDaemonEnvironment(transport);
    let exported = false;
    try {
      await crypto.subtle.exportKey("pkcs8", record.privateKey);
      exported = true;
    } catch {}
    transport.close();
    return {
      discovered: machines.filter((m) => m.cluster).length,
      home: environment.homeDirectory,
      exported,
      cluster: record.id,
      public: Array.from(record.publicKey),
    };
  }, fixture.a);
  assert.equal(outcome.exported, false);
  assert.ok(outcome.discovered >= 2);
  assert.ok(outcome.home);
  // The two daemons share a layout, but must never share a tab's connection.
  const replica = page.locator('[data-machine-group="fixture"]');
  const primary = page.locator('[data-machine-group^="cluster:"]');
  const ready = page.getByRole("button", { name: /Connection: Daemon ready/ });
  await expect(ready).toHaveCount(2, { timeout: 20000 });
  await expect(page.getByRole("tab")).toHaveCount(0);
  await primary.locator("[data-machine-id]").click();
  await replica.getByRole("button", { name: "Daemon", exact: true }).click();
  await page.getByRole("button", { name: "Split right" }).click();
  await primary.getByRole("button", { name: "Daemon", exact: true }).click();
  const panes = page.locator(".workbench-pane:visible");
  const localNode = '[data-local="true"]:visible';
  async function expectBothMachines() {
    await expect(panes).toHaveCount(2);
    await expect(panes.first().locator(localNode)).toContainText("Replica", {
      timeout: 15000,
    });
    await expect(panes.last().locator(localNode)).toContainText("Primary", {
      timeout: 15000,
    });
    await expect(panes.first().locator(localNode)).toHaveAttribute(
      "title",
      new URL(fixture.b).origin,
    );
    await expect(panes.last().locator(localNode)).toHaveAttribute(
      "title",
      new URL(fixture.a).origin,
    );
    await expect(page.getByRole("tab")).toHaveCount(3);
  }
  await expectBothMachines();
  // Actual server-process restart with persisted certificate/key/database.
  await writeFile(fixture.restartRequest, "restart");
  let restarted;
  for (let i = 0; i < 200; i++) {
    try {
      const next = JSON.parse(await readFile(fixture.readyFile, "utf8"));
      if (next.pid !== fixture.pid) {
        restarted = next;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(restarted, "synthetic server process did not restart");
  assert.deepEqual(restarted.certificateHashes, fixture.certificateHashes);
  assert.equal(restarted.a, fixture.a);
  assert.equal(restarted.b, fixture.b);
  await expect
    .poll(
      async () =>
        page.evaluate(async (a) => {
          const machine = JSON.parse(
            localStorage.getItem("rieul.machines.v1"),
          ).find((m) => m.cluster && m.baseUrl === a.replace("/rieul/rpc", ""));
          const p = await import("/src/protocol/client.ts"),
            c = await import("/src/cluster/connection.ts"),
            r = await import("/src/protocol/generated/client.ts");
          let transport;
          try {
            transport = await p.openWebTransport(machine);
            const record = await c.authenticateCluster(transport, machine);
            await r.getDaemonEnvironment(transport);
            return Array.from(record.publicKey);
          } catch {
            return null;
          } finally {
            transport?.close();
          }
        }, fixture.a),
      { timeout: 20000 },
    )
    .toEqual(outcome.public);
  await expect(ready).toHaveCount(2, { timeout: 20000 });
  await expectBothMachines();
  await page.reload();
  await expectBothMachines();
  // Promotion retires the original direct pairing. Use a separate local
  // pairing for operations that intentionally leave and rejoin this cluster.
  await page.waitForFunction(() =>
    JSON.parse(localStorage.getItem("rieul.machines.v1")).every(
      (m) => !m.clientSecret,
    ),
  );
  // Disconnect only B. A must keep the very same QUIC session and active
  // tab, even as B goes through failed attempts and resumes subscriptions.
  await page.waitForFunction(() =>
    window.fixtureNetwork.live.every((sessions) => sessions.size === 1),
  );
  const selectedTabs = () =>
    panes
      .getByRole("tab", { selected: true })
      .evaluateAll((tabs) =>
        tabs.map((tab) => tab.closest("[data-tab-id]").dataset.tabId),
      );
  const beforeOutage = await selectedTabs();
  assert.equal(beforeOutage.length, 2);
  await page.evaluate(() => {
    const network = window.fixtureNetwork;
    network.primary = [...network.live[0]][0];
    network.blocked.add(1);
    for (const session of network.live[1]) session.close();
  });
  await expect(
    replica.getByRole("button", { name: /Reconnecting/ }),
  ).toBeVisible();
  await expect(
    panes.first().getByRole("status").filter({ hasText: "Reconnecting…" }),
  ).toBeVisible();
  await page.waitForFunction(() => window.fixtureNetwork.failures[1] >= 2);
  // B remains reachable from A via signed history sync, even though this
  // browser cannot open B. A hint must never mark the browser session ready.
  await replica.getByRole("button", { name: /Reconnecting/ }).click();
  const details = page.getByRole("dialog", { name: / connection$/ });
  await expect(details.getByText("Seen by", { exact: true })).toBeVisible({
    timeout: 10000,
  });
  await expect(details).toContainText("s ago");
  await page.keyboard.press("Escape");
  await expect(ready).toHaveCount(1);
  await expect(panes.first().locator(localNode)).toContainText("Replica");
  await expect(panes.first()).toContainText(
    "Update status will refresh when reconnected.",
  );
  await expect(panes.first()).not.toContainText("Uptime Unknown");
  await expect(panes.last().locator(localNode)).toContainText("Primary");
  assert.deepEqual(await selectedTabs(), beforeOutage);
  await page.screenshot({
    path: fileURLToPath(
      new URL("../../tmp/recovery-disconnected.png", import.meta.url),
    ),
  });
  await page.evaluate(() => window.fixtureNetwork.blocked.delete(1));
  await expect(ready).toHaveCount(2, { timeout: 15000 });
  await expectBothMachines();
  assert.ok(
    await page.evaluate(() => {
      const network = window.fixtureNetwork;
      return network.live[0].has(network.primary) && network.live[1].size === 1;
    }),
    "the primary connection must survive replica recovery",
  );
  // A changed table row must reach the already-open UI via the restored
  // client stream, without relying on a reload or another info request.
  const localPair = await pairReplica("isolated direct client");
  await expect(
    panes.first().getByRole("region", { name: "Clients", exact: true }),
  ).toContainText("isolated direct client");
  await expect(
    panes.last().getByRole("region", { name: "Clients", exact: true }),
  ).not.toContainText("isolated direct client");
  assert.deepEqual(await selectedTabs(), beforeOutage);
  await page.screenshot({
    path: fileURLToPath(
      new URL("../../tmp/recovery-restored.png", import.meta.url),
    ),
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expectBothMachines();
  // On mobile the rail and workspace occupy adjacent snap pages. Viewing
  // connection details above left focus on the rail.
  await page
    .locator(".workbench")
    .evaluate((node) =>
      node.scrollIntoView({ inline: "start", behavior: "instant" }),
    );
  await expect(panes.first()).toBeInViewport({ ratio: 0.99 });
  await expect(panes.last()).toBeInViewport({ ratio: 0.99 });
  await expect(page.getByRole("combobox", { name: "Switch pane" })).toHaveCount(
    0,
  );
  await page.setViewportSize({ width: 1280, height: 900 });
  await panes.last().getByRole("button", { name: "Pane actions" }).click();
  await page.getByRole("menuitem", { name: "Close pane" }).click();
  await expect(panes).toHaveCount(1);
  const region = page.getByRole("region", { name: "Cluster", exact: true });
  await region
    .getByRole("button", { name: "Leave cluster", exact: true })
    .click();
  const leave = page.getByRole("dialog", { name: "Leave cluster" });
  await expect(leave).toContainText("primary must transfer its role");
  await leave.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await region.screenshot({
    path: new URL("../../tmp/cluster-browser-narrow.png", import.meta.url)
      .pathname,
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  const endpoints = { a: fixture.a, local: localPair };
  const second = await context.newPage();
  await second.goto(url);
  const keys = await Promise.all(
    [page, second].map((p) =>
      p.evaluate(async () => {
        const { clusterKey } = await import("/src/cluster/storage.ts");
        const record = await clusterKey("ab".repeat(32));
        return Array.from(record.publicKey);
      }),
    ),
  );
  assert.deepEqual(keys[0], keys[1]);
  const storageFailure = await second.evaluate(async (m) => {
    const p = await import("/src/protocol/client.ts"),
      r = await import("/src/protocol/generated/client.ts"),
      c = await import("/src/cluster/connection.ts");
    const t = await p.openWebTransport(m);
    await p.authenticateWebTransport(t, m.clientId, m.clientSecret);
    const info = await r.getDaemonInfo(t);
    Object.defineProperty(window, "indexedDB", {
      configurable: true,
      value: {
        open() {
          throw new Error("fixture storage failure");
        },
      },
    });
    let failed = false;
    try {
      await c.synchronizeCluster(t, m, info.supportedProcIds);
    } catch {
      failed = true;
    }
    const environment = await r.getDaemonEnvironment(t);
    t.close();
    return { failed, localStillWorks: Boolean(environment.homeDirectory) };
  }, localPair);
  assert.deepEqual(storageFailure, { failed: true, localStillWorks: true });
  await second.close();
  await page.reload();
  const saved = await page.evaluate(async (id) => {
    const { readCluster } = await import("/src/cluster/storage.ts");
    return Array.from((await readCluster(id)).publicKey);
  }, outcome.cluster);
  assert.deepEqual(saved, outcome.public);
  await page.evaluate(async ({ a, local }) => {
    const list = JSON.parse(localStorage.getItem("rieul.machines.v1"));
    const source = list.find(
      (m) => m.cluster && m.baseUrl === a.replace("/rieul/rpc", ""),
    );
    const protocol = await import("/src/protocol/client.ts"),
      rpc = await import("/src/protocol/generated/client.ts"),
      manage = await import("/src/cluster/manage.ts"),
      storage = await import("/src/cluster/storage.ts");
    const target = await protocol.openWebTransport(local);
    try {
      await protocol.authenticateWebTransport(
        target,
        local.clientId,
        local.clientSecret,
      );
      const before = await rpc.getClusterState(target);
      await manage.leaveCluster(target);
      for (let i = 0; i < 100; i++) {
        if ((await rpc.getClusterState(target)).type === "removed") break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if ((await rpc.getClusterState(target)).type !== "removed")
        throw new Error("leave did not complete");
      const saved = await storage.readCluster(source.cluster.id);
      const canceled = await rpc.prepareClusterJoin(target, {
        operationId: crypto.getRandomValues(new Uint8Array(32)),
        genesis: saved.history.genesis,
        confirmed: true,
      });
      await manage.cancelJoin(target, source);
      if ((await rpc.getClusterState(target)).type !== "removed")
        throw new Error("cancel cleanup did not complete");
      const joined = await manage.joinCluster(target, source);
      if (
        joined.type !== "member" ||
        String(joined.localAdmissionId) === String(before.localAdmissionId) ||
        String(joined.localAdmissionId) === String(canceled.admissionId)
      )
        throw new Error("rejoin reused old incarnation");
      let staleAccepted = false;
      try {
        await rpc.finishClusterJoin(target, {
          operationId: canceled.operationId,
          history: (await storage.readCluster(source.cluster.id)).history,
        });
        staleAccepted = true;
      } catch {}
      if (staleAccepted) throw new Error("canceled join was resurrected");
    } finally {
      target.close();
    }
  }, endpoints);
  // Move management to B through the product helper, then exercise the actual
  // B UI to transfer it back to A. Ordinary member access remains independent.
  await page.evaluate(async ({ a, local }) => {
    const list = JSON.parse(localStorage.getItem("rieul.machines.v1"));
    const source = list.find((m) => m.baseUrl === a.replace("/rieul/rpc", ""));
    const p = await import("/src/protocol/client.ts"),
      c = await import("/src/cluster/connection.ts"),
      r = await import("/src/protocol/generated/client.ts"),
      manage = await import("/src/cluster/manage.ts"),
      trust = await import("/src/cluster/trust.ts");
    const target = await p.openWebTransport(local);
    await p.authenticateWebTransport(
      target,
      local.clientId,
      local.clientSecret,
    );
    const state = await r.getClusterState(target);
    target.close();
    local.cluster = {
      id: trust.hex(state.head.clusterId),
      admissionId: trust.hex(state.localAdmissionId),
    };
    const transport = await p.openWebTransport(source);
    try {
      await c.authenticateCluster(transport, source);
      await manage.transferPrimary(transport, local);
    } finally {
      transport.close();
    }
  }, endpoints);
  // A new admission is a different machine from the detached shortcut.
  // The original tab must stay with its old identity. Open the new one
  // explicitly, even though both point to the same address.
  const rejoined = await page.waitForFunction(
    (baseUrl) =>
      JSON.parse(localStorage.getItem("rieul.machines.v1")).find(
        (m) => m.baseUrl === baseUrl && m.cluster,
      )?.id,
    localPair.baseUrl,
    { timeout: 20000 },
  );
  const rejoinedId = await rejoined.jsonValue();
  await expect(page.locator("[data-tab-machine]")).toHaveAttribute(
    "data-tab-machine",
    "fixture",
  );
  const member = page.locator(`[data-machine-group="${rejoinedId}"]`);
  const disclosure = member.locator("[data-machine-id]");
  if ((await disclosure.getAttribute("aria-expanded")) !== "true")
    await disclosure.click();
  await member.getByRole("button", { name: "Daemon", exact: true }).click();
  await expect(region).toContainText("Primary · This daemon", {
    timeout: 15000,
  });
  const transfer = region.getByRole("button", {
    name: /^Transfer primary to /,
  });
  await transfer.click();
  const confirmation = page.getByRole("dialog", { name: "Transfer primary" });
  await expect(confirmation).toContainText("Once sealed");
  await confirmation
    .getByRole("button", { name: "Confirm", exact: true })
    .click();
  await expect(confirmation).toHaveCount(0, { timeout: 15000 });
  await expect(region).toContainText("Management sealed");
  const clients = page.getByRole("region", { name: "Clients", exact: true });
  await expect(clients).toContainText("Direct pairing");
  // Approve a disposable synthetic key via the direct pairing and revoke it
  // using the existing cluster grant on a fresh B connection.
  await page.evaluate(async (direct) => {
    const member = JSON.parse(localStorage.getItem("rieul.machines.v1")).find(
      (m) => m.baseUrl === direct.baseUrl && m.cluster,
    );
    const local = { ...direct, cluster: member.cluster };
    const p = await import("/src/protocol/client.ts"),
      r = await import("/src/protocol/generated/client.ts"),
      c = await import("/src/cluster/connection.ts"),
      trust = await import("/src/cluster/trust.ts");
    const paired = await p.openWebTransport(local);
    let granted;
    try {
      await p.authenticateWebTransport(
        paired,
        local.clientId,
        local.clientSecret,
      );
      const key = await crypto.subtle.generateKey("Ed25519", false, [
        "sign",
        "verify",
      ]);
      const publicKey = new Uint8Array(
        await crypto.subtle.exportKey("raw", key.publicKey),
      );
      const challenge = await r.beginClusterClientAdoption(paired, {
        clientPublicKey: publicKey,
      });
      await r.completeClusterClientAdoption(paired, {
        grantId: challenge.grantId,
        clientProof: await trust.sign(
          key.privateKey,
          trust.adoptionBody(challenge),
        ),
      });
      let accepted = false;
      for (let i = 0; i < 100; i++) {
        const adoption = await r.getClusterClientAdoption(paired, {
          grantId: challenge.grantId,
        });
        if (adoption.type === "accepted") {
          accepted = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!accepted)
        throw new Error("disposable fixture grant was not adopted");
      granted = await p.openWebTransport(local);
      // This explicitly uses grant proof, never the local credential on paired.
      await c.authenticateCluster(granted, local);
      const state = await r.getClusterState(granted);
      if (state.primaryTransition.type === "active")
        throw new Error("forwarding fixture must be replica");
      await r.revokeClusterClientGrant(granted, {
        operationId: crypto.getRandomValues(new Uint8Array(32)),
        expectedManagementEpoch: state.head.managementEpoch,
        grantId: challenge.grantId,
      });
      let revoked = false;
      for (let i = 0; i < 100; i++) {
        const history = await r.readClusterHistory(paired, {
          clusterId: state.head.clusterId,
        });
        const verified = await trust.verifyHistory(history);
        if (
          history.entries.some(
            (entry) =>
              entry.mutation[0] === 4 &&
              trust.same(entry.mutation.slice(1), challenge.grantId),
          )
        ) {
          if (verified.grants.has(trust.hex(challenge.grantId)))
            throw new Error("revoked fixture grant remained active");
          revoked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!revoked)
        throw new Error("primary revocation did not synchronize to replica");
    } finally {
      granted?.close();
      paired.close();
    }
  }, localPair);
  await region
    .getByRole("button", { name: "Refresh cluster status", exact: true })
    .click();
  const grant = clients.getByRole("button", { name: /Cluster access/ });
  await expect(grant).toHaveCount(1);
  // Stay on B: the replica must forward this request to A.
  await expect(region).toContainText("Management sealed");
  await grant.click();
  const revoke = page.getByRole("button", {
    name: "Revoke cluster access",
    exact: true,
  });
  await revoke.click();
  await expect(
    page.getByText("Separate direct pairings are not removed."),
  ).toBeVisible();
  await revoke.click();
  // Revoking this browser disconnects its grant-authenticated sessions.
  // Observe the signed removal over the independent direct pairing, then
  // restore that pairing on the same shortcut to test local access recovery.
  await page.evaluate(
    async ({ direct, id, rejoinedId }) => {
      const protocol = await import("/src/protocol/client.ts"),
        rpc = await import("/src/protocol/generated/client.ts"),
        storage = await import("/src/cluster/storage.ts"),
        trust = await import("/src/cluster/trust.ts");
      const record = await storage.readCluster(id);
      const transport = await protocol.openWebTransport(direct);
      try {
        await protocol.authenticateWebTransport(
          transport,
          direct.clientId,
          direct.clientSecret,
        );
        for (let i = 0; i < 100; i++) {
          const history = await rpc.readClusterHistory(transport, {
            clusterId: record.history.head.clusterId,
          });
          const verified = await trust.verifyHistory(history, record.history);
          if (!verified.grants.has(trust.hex(record.grantId))) {
            const key = "rieul.machines.v1";
            const machines = JSON.parse(localStorage.getItem(key));
            const shortcut = machines.find(
              (machine) => machine.id === rejoinedId,
            );
            if (shortcut?.baseUrl !== direct.baseUrl)
              throw new Error("Rejoined daemon shortcut changed address");
            shortcut.clientId = direct.clientId;
            shortcut.clientSecret = direct.clientSecret;
            localStorage.setItem(key, JSON.stringify(machines));
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error("The UI did not revoke this browser's grant");
      } finally {
        transport.close();
      }
    },
    { direct: localPair, id: outcome.cluster, rejoinedId },
  );
  await page.reload();
  await expect(clients).toContainText("Direct pairing", { timeout: 15000 });
  try {
    await page.waitForFunction(
      () =>
        !JSON.parse(localStorage.getItem("rieul.machines.v1")).some(
          (m) => m.cluster && !m.clientSecret,
        ),
      null,
      { timeout: 15000 },
    );
  } catch (error) {
    console.error(
      "post-revoke UI:",
      (await page.locator("body").innerText()).slice(-6000),
    );
    console.error(
      "post-revoke state:",
      await page.evaluate(async (id) => {
        const s = await import("/src/cluster/storage.ts"),
          t = await import("/src/cluster/trust.ts");
        const record = await s.readCluster(id),
          verified = await t.verifyHistory(record.history);
        return {
          grant: t.hex(record.grantId),
          grants: Array.from(verified.grants.keys()),
          head: verified.head.sequence,
          machines: JSON.parse(localStorage.getItem("rieul.machines.v1")).map(
            (m) => ({
              id: m.id,
              cluster: m.cluster,
              local: Boolean(m.clientSecret),
            }),
          ),
        };
      }, outcome.cluster),
    );
    throw error;
  }
  await page.waitForTimeout(5500);
  assert.equal(
    await page.evaluate(
      () =>
        JSON.parse(localStorage.getItem("rieul.machines.v1")).filter(
          (m) => m.cluster && !m.clientSecret,
        ).length,
    ),
    0,
  );
  console.log(
    "PASS: browser pairing → automatic adoption/discovery → second-node RPC; nonextractable key, concurrent tabs, reload, actual synthetic process restart, narrow UI, storage failure, leave, cancel/rejoin, primary transfer UI, shared panes on two machines, single-machine recovery and live subscription update, replica → primary TLS approval revocation without automatic re-adoption",
  );
} finally {
  await browser?.close();
  try {
    process.kill(-vite.pid, "SIGTERM");
  } catch {}
}
