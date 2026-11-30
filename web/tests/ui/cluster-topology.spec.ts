import { expect, test } from "@playwright/test";

interface TopologyWindow {
  clusterFixture: {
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
  const graph = page.getByRole("figure", { name: "Cluster topology" });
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
  await expect(graph).toContainText("not live network links");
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
  const transfer = page.getByRole("button", { name: /Transfer primary/ });
  await expect(transfer).toBeEnabled();
  await page.evaluate(() =>
    (window as unknown as TopologyWindow).clusterFixture.corruptMembership(),
  );
  await expect(graph).toHaveCount(0);
  await expect(transfer).toBeDisabled();
  await page.evaluate(() =>
    (window as unknown as TopologyWindow).clusterFixture.unresolved(),
  );
  await expect(graph).toHaveCount(0);
});
