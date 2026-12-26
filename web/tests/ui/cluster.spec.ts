import type { ClusterRecord } from "../../src/cluster/storage.ts";
import type { ClusterHistory } from "../../src/protocol/generated/rpc.ts";
declare global {
  interface Window {
    expiryDecision: ClusterRecord;
    revokedHistory: ClusterHistory;
  }
}
import { test, expect } from "@playwright/test";
test("cluster creation names full trust before confirmation; unsupported enrollment exposes no action", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/tests/fixtures/cluster.html");
  const create = page.getByRole("button", { name: "Create cluster…" });
  await page.bringToFront();
  await create.focus();
  await expect(create).toBeFocused();
  await create.hover();
  await create.click();
  await expect(
    page.getByRole("region", { name: "Cluster", exact: true }),
  ).toContainText(
    "Clients paired with any member receive full access to all members",
  );
  await expect(
    page.getByRole("region", { name: "Cluster", exact: true }),
  ).toContainText("Existing local pairings will be adopted automatically");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Confirm", exact: true }),
  ).toHaveCount(0);
  await page.evaluate(() =>
    (
      window as unknown as { clusterFixture: { unsupported(): void } }
    ).clusterFixture.unsupported(),
  );
  await expect(
    page.getByRole("region", { name: "Cluster", exact: true }),
  ).toContainText("not supported");
  await expect(
    page
      .getByRole("region", { name: "Cluster", exact: true })
      .getByRole("button"),
  ).toHaveCount(0);
});

test("another tab's revocation fences automatic expired-grant renewal", async ({
  page,
  context,
}) => {
  await page.goto("/tests/fixtures/cluster.html");
  const data = await page.evaluate(async () => {
    const { fixture, id, concat } = (await import(
      String("/tests/helpers/cluster-history.ts")
    )) as typeof import("../helpers/cluster-history.ts");
    const storage = (await import(
      String("/src/cluster/storage.ts")
    )) as typeof import("../../src/cluster/storage.ts");
    const { hex } = (await import(
      String("/src/cluster/trust.ts")
    )) as typeof import("../../src/cluster/trust.ts");
    const f = await fixture();
    await f.admit();
    const expired = await f.adopt(1);
    const key = await storage.clusterKey(hex(expired.head.clusterId));
    // Install a controlled, already-expired historical browser record. Product
    // storeHistory correctly refuses selecting an expired grant anew.
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("rieul.cluster.v1", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction("clusters", "readwrite");
      tx.objectStore("clusters").put({
        ...key,
        publicKey: f.client.public,
        privateKey: f.client.private,
        history: expired,
        grantId: id(5),
      });
      tx.oncomplete = resolve;
      tx.onerror = reject;
    });
    db.close();
    window.expiryDecision = (await storage.readCluster(key.id))!;
    await f.append([4, id(5)], concat(new Uint8Array([4]), id(5)));
    window.revokedHistory = f.history;
    return { id: key.id };
  });
  const other = await context.newPage();
  await other.goto("/tests/fixtures/cluster.html");
  // Structured clone preserves Uint8Array through IndexedDB, unlike Playwright
  // argument serialization. A second tab reads and appends the signed suffix.
  const serialized = await page.evaluate(() =>
    JSON.stringify(window.revokedHistory, (_key, value) =>
      value instanceof Uint8Array ? { bytes: Array.from(value) } : value,
    ),
  );
  await other.evaluate(async (serialized) => {
    const { storeHistory } = (await import(
      String("/src/cluster/storage.ts")
    )) as typeof import("../../src/cluster/storage.ts");
    await storeHistory(
      JSON.parse(serialized, (_key, value) =>
        value?.bytes ? new Uint8Array(value.bytes) : value,
      ),
    );
  }, serialized);
  const result = await page.evaluate(async (id) => {
    const storage = (await import(
      String("/src/cluster/storage.ts")
    )) as typeof import("../../src/cluster/storage.ts");
    const reset = await storage.resetExpiredGrant(window.expiryDecision);
    const current = await storage.readCluster(id);
    const staleWrite = await storage.storeHistory(
      window.expiryDecision.history!,
    );
    const staleReset = await storage.resetExpiredGrant(staleWrite);
    return {
      reset,
      staleReset,
      retained: Boolean(current!.grantId),
      sequence: current!.history!.head.sequence,
    };
  }, data.id);
  expect(result).toEqual({
    reset: false,
    staleReset: false,
    retained: true,
    sequence: 3,
  });
  await other.close();
});

test("Clients combines direct and cluster access while keeping removal scoped", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/tests/fixtures/cluster.html");
  const region = page.getByRole("region", { name: "Cluster", exact: true });
  for (const [phase, message] of [
    ["active", "Primary · This daemon"],
    ["sealed", "Management sealed"],
    ["awaitingActivation", "Awaiting activation"],
    ["replica", "Replica · This daemon"],
  ] as const) {
    await page.evaluate(async (phase) => {
      await (
        window as unknown as {
          clusterFixture: { management(p: string): Promise<void> };
        }
      ).clusterFixture.management(phase);
    }, phase);
    await expect(region).toContainText(message);
    await expect(region).not.toContainText("(this browser)");
    await expect(
      region.getByRole("button", { name: "Revoke cluster approval…" }),
    ).toHaveCount(0);
  }
  const clients = page.getByRole("region", { name: "Clients", exact: true });
  await expect(
    page.getByRole("region", { name: "Cluster access", exact: true }),
  ).toHaveCount(0);
  const direct = clients.getByRole("article", { name: "Firefox" });
  const grant = clients.getByRole("article", { name: /Cluster client/ });
  await expect(
    direct.getByText("Direct pairing", { exact: true }),
  ).toBeVisible();
  await expect(direct.getByText("This daemon", { exact: true })).toHaveCount(0);
  await expect(
    grant.getByText("Cluster access", { exact: true }),
  ).toBeVisible();
  await expect(grant.getByText("Cluster", { exact: true })).toHaveCount(0);
  await expect(grant).toContainText("This client");
  const removeLocal = direct.getByRole("button", { name: "Remove Firefox" });
  const removeCluster = grant.getByRole("button", {
    name: /Remove Cluster client/,
  });
  await page.bringToFront();
  await removeCluster.focus();
  await expect(removeCluster).toBeFocused();
  await removeCluster.hover();
  await removeCluster.click();
  await expect(grant).toContainText("every member");
  await expect(grant).toContainText(
    "Separate direct pairings are not removed.",
  );
  await grant.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    grant.getByRole("button", { name: "Remove", exact: true }),
  ).toHaveCount(0);
  await removeLocal.click();
  await expect(direct).toContainText("this daemon only");
  await expect(direct).toContainText("Cluster access is not changed.");
  await direct.getByRole("button", { name: "Remove", exact: true }).click();
  expect(
    await page.evaluate(
      () =>
        (
          window as unknown as {
            clusterFixture: {
              localRemovals: string[];
              counters: { mutationAttempts: number };
            };
          }
        ).clusterFixture.localRemovals,
    ),
  ).toEqual(["direct"]);
  await removeCluster.click();
  await page.evaluate(() =>
    (
      window as unknown as {
        clusterFixture: { corruptMembership(): void };
      }
    ).clusterFixture.corruptMembership(),
  );
  await expect(grant).toHaveCount(0);
  await expect(direct).toBeVisible();
  expect(
    await clients.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await page.evaluate(() =>
    (
      window as unknown as { clusterFixture: { unresolved(): void } }
    ).clusterFixture.unresolved(),
  );
  await expect(region.getByRole("alert")).toContainText(
    "removed issuer cannot finish cancellation automatically",
  );
  await expect(grant).toHaveCount(0);
  await expect(clients.getByRole("alert")).toContainText(
    "Unresolved cancellation for approval",
  );
  expect(
    await region.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await page.screenshot({ path: "tmp/cluster-management-narrow.png" });
});

test("Clients uses the name supplied by an authenticated cluster client", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/cluster.html");
  await page.evaluate(async () => {
    const fixture = (
      window as unknown as {
        clusterFixture: {
          management(transition: "active", label: string): Promise<void>;
        };
      }
    ).clusterFixture;
    await fixture.management("active", "Chrome on Windows");
  });
  const clients = page.getByRole("region", { name: "Clients", exact: true });
  const row = clients.getByRole("article", {
    name: "Chrome on Windows",
    exact: true,
  });
  await expect(
    row.getByText("Chrome on Windows", { exact: true }),
  ).toBeVisible();
  await expect(row.getByText("Cluster access", { exact: true })).toBeVisible();
  await expect(
    row.getByRole("button", { name: "Remove Chrome on Windows" }),
  ).toBeVisible();
  await expect(
    clients.getByRole("article", { name: /Cluster client/ }),
  ).toHaveCount(0);
});
