import { expect, test } from "@playwright/test";

interface ClientDetailFixtureWindow extends Window {
  clientDetailFixture: {
    localSnapshot(): void;
    grant: string;
    opened: string[];
    revoked: string[];
  };
}

test("cluster and direct client details share a view without mixing terminal ownership", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/tests/fixtures/client-detail.html");
  await page.getByRole("button", { name: /Chrome on Windows/ }).click();
  await expect(
    page.getByRole("heading", { name: "Client information" }),
  ).toBeVisible();
  const info = page.locator("dl");
  await expect(info).toContainText("Cluster access");
  await expect(info).toContainText("Approved by");
  await expect(info).toContainText("Windows mini PC");
  await expect(info).toContainText("Access expires");
  await expect(info).toContainText("This client");
  await expect(info.getByText("Renew now")).toHaveCount(0);
  await expect(page.getByText("cluster-shell", { exact: true })).toBeVisible();
  await expect(
    page.getByText(/^(direct|wrong-daemon|wrong-grant)-shell$/),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Open", exact: true }).click();
  expect(
    await page.evaluate(
      () =>
        (window as unknown as ClientDetailFixtureWindow).clientDetailFixture
          .opened,
    ),
  ).toEqual(["cluster-shell"]);

  await page.evaluate(() =>
    (
      window as unknown as ClientDetailFixtureWindow
    ).clientDetailFixture.localSnapshot(),
  );
  await expect(page.getByText("cluster-shell", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Clients", exact: true }).click();
  await page
    .getByRole("button", { name: /Firefox/ })
    .first()
    .click();
  await expect(info).toContainText("Direct pairing");
  await expect(info).toContainText("Credential created");
  await expect(page.getByText("direct-shell", { exact: true })).toBeVisible();
  await expect(page.getByText("cluster-shell", { exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: "Clients", exact: true }).click();
  const row = page.getByRole("article", { name: "Chrome on Windows" });
  await row.getByRole("button", { name: /^Chrome on Windows/ }).click();
  await page.getByRole("button", { name: "Revoke cluster access" }).click();
  await expect(
    page.getByText(/Separate direct pairings are not removed/),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(
    await page.evaluate(
      () =>
        (window as unknown as ClientDetailFixtureWindow).clientDetailFixture
          .revoked,
    ),
  ).toEqual([]);
  await page.getByRole("button", { name: "Revoke cluster access" }).click();
  await page.getByRole("button", { name: "Revoke cluster access" }).click();
  await expect(
    page.getByRole("region", { name: "Clients", exact: true }),
  ).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Firefox" })).toBeVisible();
  expect(
    await page.evaluate(() => {
      const fixture = (window as unknown as ClientDetailFixtureWindow)
        .clientDetailFixture;
      return (
        fixture.revoked.length === 1 && fixture.revoked[0] === fixture.grant
      );
    }),
  ).toBe(true);
});
