import { expect, test } from "@playwright/test";

interface TopologyWindow {
  clusterFixture: {
    counters: { refreshCount: number; mutationAttempts: number };
    management(transition: string): Promise<void>;
    repeatMembership(): void;
    corruptMembership(): void;
    unresolved(): void;
  };
  setTopologyMachine(): void;
}

test("daemon cluster topology draws signed primary-to-replica relationships on mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 350, height: 800 });
  await page.goto("/tests/fixtures/cluster.html");
  const graph = page.locator('figure[aria-label="Cluster topology"]');
  await expect(graph).toHaveCount(0);
  await page.evaluate(async () => {
    const fixture = window as unknown as TopologyWindow;
    await fixture.clusterFixture.management("active");
    fixture.setTopologyMachine();
  });
  await expect(graph).toBeVisible();
  await expect(graph.getByText("root", { exact: true })).toBeVisible();
  await expect(graph.getByText("Primary · This daemon")).toBeVisible();
  await expect(graph.getByText("2 daemons")).toBeVisible();
  await expect(graph).not.toContainText("Arrows show");
  await expect(
    page.getByText("Cluster access is ready.", { exact: true }),
  ).toHaveCount(0);
  const replica = graph.getByText("Windows lab", { exact: true });
  await expect(replica).toBeVisible();
  await replica.evaluate((node) =>
    node.setAttribute("data-poll-identity", "retained"),
  );
  await page.evaluate(() =>
    (window as unknown as TopologyWindow).clusterFixture.repeatMembership(),
  );
  await expect(replica).toHaveAttribute("data-poll-identity", "retained");
  expect(
    await graph.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  const local = graph.locator('[data-local="true"]');
  const primary = graph.locator('[data-role="Primary"] > :first-child');
  const replicaGroup = graph.locator('[data-role="Replica"]');
  const replicaCard = replicaGroup.locator(":scope > :first-child");
  const transfer = replicaGroup.getByRole("button", {
    name: "Transfer primary to Windows lab",
  });
  await expect(transfer).toBeEnabled();
  await expect(
    local.getByRole("button", { name: "Leave cluster" }),
  ).toBeDisabled();
  const refresh = graph
    .locator("figcaption")
    .getByRole("button", { name: "Refresh cluster status" });
  await refresh.click();
  const getCounts = () =>
    page.evaluate(
      () => (window as unknown as TopologyWindow).clusterFixture.counters,
    );
  expect(await getCounts()).toEqual({ refreshCount: 1, mutationAttempts: 0 });
  const workbench = () =>
    page.evaluate(() => localStorage.getItem("rieul.workbench.v2"));
  const before = await workbench();
  await transfer.click();
  expect(await workbench()).toBe(before);
  const confirm = page.getByRole("dialog", { name: "Transfer primary" });
  await expect(confirm).toContainText("Windows lab");
  await expect(confirm.getByRole("combobox")).toHaveCount(0);
  expect((await getCounts()).mutationAttempts).toBe(0);
  await page.evaluate(() =>
    (window as unknown as TopologyWindow).clusterFixture.corruptMembership(),
  );
  await expect(graph).toHaveCount(0);
  await expect(transfer).toHaveCount(0);
  await expect(confirm.getByRole("button", { name: "Confirm" })).toBeDisabled();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await page.evaluate(() =>
    (window as unknown as TopologyWindow).clusterFixture.management("replica"),
  );
  await expect(replicaGroup).toHaveAttribute("data-local", "true");
  expect(
    await replicaCard.evaluate(
      (card) => getComputedStyle(card).backgroundColor,
    ),
  ).toBe(
    await primary.evaluate((card) => getComputedStyle(card).backgroundColor),
  );
  await expect(replicaCard).toHaveAttribute("aria-current", "true");
  await expect(replicaCard).toContainText("Replica · This daemon");
  await expect(primary).not.toHaveAttribute("aria-current", "true");
  for (const card of [primary, replicaCard]) {
    await expect(card).toHaveCSS("backdrop-filter", /blur/);
  }
  await expect(
    graph.getByRole("button", { name: /Transfer primary/ }),
  ).toHaveCount(0);
  const leave = replicaGroup.getByRole("button", { name: "Leave cluster" });
  await leave.click();
  expect(await workbench()).toBe(before);
  const leaveDialog = page.getByRole("dialog", { name: "Leave cluster" });
  await expect(leaveDialog).toContainText(
    "Removal must be confirmed by the primary",
  );
  expect((await getCounts()).mutationAttempts).toBe(0);
  await leaveDialog.getByRole("button", { name: "Cancel" }).click();
  await page.evaluate(() =>
    (window as unknown as TopologyWindow).clusterFixture.unresolved(),
  );
  await expect(graph).toHaveCount(0);
});
