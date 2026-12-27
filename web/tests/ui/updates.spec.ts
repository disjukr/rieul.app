import { test, expect } from "@playwright/test";
test("daemon update menu displays deferral and requires explicit confirmation", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/updates.html");
  await expect(
    page.getByRole("region", { name: "Daemon updates" }).getByRole("status"),
  ).toHaveText("Waiting");
  await expect(
    page.getByText("Connected clients postpone automatic installation."),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Install update…", exact: true })
    .click();
  await expect(page.getByRole("alertdialog")).toContainText(
    "disconnects all clients",
  );
  await expect(page.getByRole("alertdialog")).toContainText(
    "will not be forcibly terminated",
  );
  await expect(page.getByLabel("Install calls")).toHaveText("0");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Install update…", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Confirm and install", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "Daemon updates" }).getByRole("status"),
  ).toHaveText("Installing");
  await expect(page.getByLabel("Install calls")).toHaveText("1");
  await expect(
    page.getByRole("button", { name: "Check for updates", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Install update…", exact: true }),
  ).toBeDisabled();
  await expect(page.getByText(/^Update target:/)).toBeVisible();
});
test("replacement daemon invalidates the displayed installation confirmation", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/updates.html");
  await page
    .getByRole("button", { name: "Install update…", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Replace daemon", exact: true })
    .click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByLabel("Install calls")).toHaveText("0");
});

test("software update page fits wide and narrow panes", async ({
  page,
}, testInfo) => {
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/tests/fixtures/updates.html");
    const row = page.getByRole("region", { name: "Software update" });
    await expect(row.locator("code")).toHaveText("0.6.13");
    await expect(
      row.getByRole("region", { name: "Daemon updates" }),
    ).toBeVisible();
    const install = row.getByRole("button", {
      name: "Install update…",
      exact: true,
    });
    await page.bringToFront();
    await install.focus();
    await expect(install).toBeFocused();
    await install.hover();
    await page.keyboard.press("Enter");
    const dialog = row.getByRole("alertdialog", {
      name: "Confirm server update",
    });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Confirm and install", exact: true }),
    ).toBeEnabled();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    for (const button of await row.getByRole("button").all()) {
      const box = await button.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    }
    await page.screenshot({
      path: testInfo.outputPath(`daemon-version-${width}.png`),
      fullPage: true,
    });
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByLabel("Install calls")).toHaveText("0");
  }
});

test("software update page preserves error feedback and unavailable update gating", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/updates.html");
  const region = page.getByRole("region", { name: "Daemon updates" });
  await page
    .getByRole("button", { name: "Fail update request", exact: true })
    .click();
  await expect(region.getByRole("alert")).toHaveText(
    "Update request failed. Try again.",
  );
  await page
    .getByRole("button", { name: "Unavailable updates", exact: true })
    .click();
  await expect(region.getByRole("button")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Unsupported updates", exact: true })
    .click();
  await expect(region.getByRole("status")).toHaveText(
    "This daemon does not support update management.",
  );
  await expect(region.getByRole("button")).toHaveCount(0);
  await expect(page.getByLabel("Install calls")).toHaveText("0");
});

test("software update has its own restorable page in the current daemon tab", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/windows.html?daemon");
  await page
    .getByRole("navigation", { name: "Workbench tools" })
    .getByRole("button", { name: "Daemon", exact: true })
    .click();
  const overview = page.getByLabel("Daemon overview");
  const detail = page.getByRole("region", {
    name: "Software update",
    exact: true,
  });
  const tabs = await page.getByRole("tab").count();
  const location = page.getByRole("navigation", { name: "Daemon location" });
  const current = location.locator('[aria-current="page"]');
  await expect(current).toHaveText("Overview");
  const url = page.url();
  await expect(
    overview.getByRole("region", { name: "Daemon updates" }),
  ).toHaveCount(0);
  await overview.getByRole("button", { name: "Software update" }).click();
  await expect(detail).toBeVisible();
  await expect(overview).toHaveCount(0);
  await page.reload();
  await expect(detail).toBeVisible();
  await expect(page.getByRole("tab")).toHaveCount(tabs);
  await expect(current).toHaveText("Software update");
  await location
    .getByRole("button", { name: "Back to Daemon", exact: true })
    .press("Enter");
  await expect(current).toHaveText("Overview");
  await expect(page).toHaveURL(url);
  await expect(overview).toBeVisible();
});
