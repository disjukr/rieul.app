import { expect, test } from "@playwright/test";

interface HealthFixture {
  calls: { membership: number; health: number };
  enable(): void;
  result(type: "reachable" | "unreachable" | "unverified"): void;
  pause(): void;
  resume(): void;
  wrongReporter(): void;
}

test("cluster health refresh reports outbound peer status from the selected daemon", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/tests/fixtures/cluster-health.html");
  const graph = page.getByRole("figure", { name: "Cluster topology" });
  const replica = graph.getByRole("list", { name: "Replicas" });
  const refresh = graph.getByRole("button", { name: "Refresh cluster status" });
  await expect(replica).toBeVisible();
  await expect(graph.locator('[data-icon-slot="2"]')).toHaveCount(1);
  await expect(replica.locator('[data-icon-slot="5"]')).toHaveCount(1);
  await expect(
    graph.getByText(
      /^(Unsupported|Unknown|Checking|Reachable|Unreachable|Identity not verified)$/,
    ),
  ).toHaveCount(0);
  await expect(graph).not.toContainText("Checked from this daemon.");
  await expect(refresh).toBeEnabled();
  await refresh.click();
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { healthFixture: HealthFixture }).healthFixture
          .calls,
    ),
  ).toEqual({ membership: 1, health: 0 });
  await page.evaluate(() =>
    (
      window as unknown as { healthFixture: HealthFixture }
    ).healthFixture.enable(),
  );
  await expect(replica.getByText("Reachable", { exact: true })).toBeVisible();
  await expect(graph).not.toContainText("Checked from this daemon.");
  let previous = "Reachable";
  for (const [type, label, tone] of [
    ["unreachable", "Unreachable", "danger"],
    ["unverified", "Identity not verified", "warning"],
  ] as const) {
    await page.evaluate(
      (type) =>
        (
          window as unknown as { healthFixture: HealthFixture }
        ).healthFixture.result(type),
      type,
    );
    await page.evaluate(() =>
      (
        window as unknown as { healthFixture: HealthFixture }
      ).healthFixture.pause(),
    );
    await refresh.click();
    await expect(refresh).toBeDisabled();
    await expect(replica.getByText(previous, { exact: true })).toBeVisible();
    await page.evaluate(() =>
      (
        window as unknown as { healthFixture: HealthFixture }
      ).healthFixture.resume(),
    );
    const status = replica.getByText(label, { exact: true });
    await expect(status).toBeVisible();
    await expect(status.locator("[data-tone]")).toHaveAttribute(
      "data-tone",
      tone,
    );
    previous = label;
  }
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { healthFixture: HealthFixture }).healthFixture
          .calls,
    ),
  ).toEqual({ membership: 3, health: 3 });
  await page.evaluate(() =>
    (
      window as unknown as { healthFixture: HealthFixture }
    ).healthFixture.wrongReporter(),
  );
  await refresh.click();
  await expect(replica.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(graph).toContainText("Health check did not complete.");
});

test("cluster cards open a new daemon tab for the selected machine", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/cluster-health.html");
  const graph = page.getByRole("figure", { name: "Cluster topology" });
  const activeTabs = () =>
    page.evaluate(() => {
      const state = JSON.parse(localStorage.getItem("rieul.workbench.v2")!);
      const pane = state.panes.find(
        (item: { id: string }) => item.id === state.activePaneId,
      );
      return pane.tabs.map(
        (tab: { tool: string; machineId: string; id: string }) => [
          tab.tool,
          tab.machineId,
          tab.id === pane.activeTabId,
        ],
      );
    });
  const peer = graph.getByRole("button", {
    name: "Open Replica server daemon in a new tab",
  });
  await peer.focus();
  await peer.press("Enter");
  await expect.poll(activeTabs).toEqual([["daemon", "health-peer", true]]);
  await graph
    .locator('[data-role="Primary"]')
    .click({ position: { x: 6, y: 8 } });
  await expect.poll(activeTabs).toEqual([
    ["daemon", "health-peer", false],
    ["daemon", "health-local", true],
  ]);
  await graph.getByText("Replica server", { exact: true }).click();
  await expect.poll(activeTabs).toEqual([
    ["daemon", "health-peer", false],
    ["daemon", "health-local", false],
    ["daemon", "health-peer", true],
  ]);
});
