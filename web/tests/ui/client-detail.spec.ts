import { expect, test } from "@playwright/test";

interface ClientDetailFixtureWindow extends Window {
  clientDetailFixture: {
    localSnapshot(count?: number): void;
    grant: string;
    opened: string[];
    revoked: string[];
  };
}

test.afterEach(async ({ page }) => {
  expect(await page.pageErrors()).toEqual([]);
  const errors = (await page.consoleMessages())
    .filter((message) => message.type() === "error")
    .map((message) => message.text());
  expect(errors).toEqual([]);
});

test("cluster and direct client details share a view without mixing terminal ownership", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/tests/fixtures/client-detail.html");
  await page.getByRole("button", { name: /Chrome on Windows/ }).click();
  await expect(
    page.getByRole("heading", { name: "Client information" }),
  ).toBeVisible();
  const location = page.getByRole("navigation", { name: "Daemon location" });
  const current = location.locator('[aria-current="page"]');
  await expect(current).toHaveAttribute("title", "Chrome on Windows");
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
  await location
    .getByRole("button", { name: "Clients", exact: true })
    .press("Space");
  await page
    .getByRole("button", { name: /Firefox/ })
    .first()
    .click();
  await expect(current).toHaveAttribute("title", "Firefox");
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

test("Daemon overview shows all five clients inline and links to the list when it grows", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/client-detail.html");
  const overview = page.getByLabel("Daemon overview");
  const clients = overview.getByRole("region", {
    name: "Clients",
    exact: true,
  });
  await expect(
    clients.getByRole("button", { name: /Chrome on Windows/ }),
  ).toBeVisible();
  await expect(clients.getByRole("button", { name: /Firefox/ })).toBeVisible();
  const setDirect = async (count: number) => {
    await page.evaluate(
      (n) =>
        (
          window as unknown as ClientDetailFixtureWindow
        ).clientDetailFixture.localSnapshot(n),
      count,
    );
  };
  await setDirect(4); // Plus one signed cluster client.
  await expect(clients.getByRole("listitem")).toHaveCount(5);
  await expect(clients.getByRole("button", { name: /View all/ })).toHaveCount(
    0,
  );
  await setDirect(5);
  await expect(clients.getByRole("listitem")).toHaveCount(0);
  await clients.getByRole("button", { name: "View all 6 clients" }).click();
  const list = page.getByRole("region", { name: "Clients", exact: true });
  await expect(list.getByRole("article")).toHaveCount(6);
});
