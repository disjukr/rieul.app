import { expect, test } from "@playwright/test";

test("launches Apps from the rail and manages custom metadata without running apps", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/apps.html");
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  const catalog = page.getByRole("list", { name: "App catalog" });
  await expect(catalog.getByText("System editor")).toBeVisible();
  await expect(
    catalog.getByText(String.raw`C:\Program Files\Editor\editor.exe`),
  ).toBeVisible();
  await expect(catalog.getByText("Opens .txt")).toBeVisible();
  const search = page.getByRole("searchbox", { name: "Search apps" });
  await search.fill("Packaged viewer");
  const packaged = catalog.getByRole("listitem");
  await expect(packaged).toHaveCount(1);
  await expect(packaged).toContainText("Packaged viewer");
  await expect(packaged.locator("code")).toHaveCount(0);
  await search.clear();
  await expect(
    catalog.getByRole("button", { name: "Remove System editor" }),
  ).toHaveCount(0);
  await expect(catalog.locator("img")).toHaveCount(1);
  await page.getByRole("button", { name: "Add custom app" }).click();
  const form = page.getByRole("form", { name: "Add custom app" });
  await form.getByLabel("Name").fill("Portable app");
  await form.getByLabel("App path").fill(String.raw`C:\Portable\App`);
  await form.getByLabel("File extensions").fill("txt, .MD, .txt");
  await form.getByLabel("Save launch settings for later").check();
  await form
    .getByLabel("Executable path")
    .fill(String.raw`C:\Portable\App\app.exe`);
  await form.getByLabel("Working directory").fill(String.raw`C:\Portable\App`);
  await form.getByRole("button", { name: "Add argument" }).click();
  await form.getByLabel("Argument 1", { exact: true }).fill("--with spaces");
  await form.getByRole("button", { name: "Add file placeholder" }).click();
  await form.getByRole("button", { name: "Add app", exact: true }).click();

  await expect(catalog.getByText("Portable app")).toBeVisible();
  await expect(catalog.getByText("Opens .txt, .md")).toBeVisible();
  expect(
    JSON.parse(
      await page.evaluate(() => localStorage.getItem("fixture-custom-apps")!),
    ),
  ).toEqual([
    {
      type: "custom",
      id: "custom:test",
      name: "Portable app",
      path: String.raw`C:\Portable\App`,
      extensions: [".txt", ".md"],
      launch: {
        executablePath: String.raw`C:\Portable\App\app.exe`,
        workingDirectory: String.raw`C:\Portable\App`,
        args: [
          { type: "literal", value: "--with spaces" },
          { type: "inputFile" },
        ],
      },
    },
  ]);
  await page.reload();
  await expect(catalog.getByText("Portable app")).toBeVisible();
  await catalog.getByText("Launch settings", { exact: true }).click();
  await expect(
    catalog.getByText('"--with spaces"', { exact: true }),
  ).toBeVisible();
  await expect(
    catalog.getByText("Selected file", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Remove Portable app" }).click();
  const confirm = page.getByRole("group", { name: "Remove custom app" });
  await expect(confirm).toContainText("Its files will not be deleted.");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(catalog.getByText("Portable app")).toBeVisible();
  await page.getByRole("button", { name: "Remove Portable app" }).click();
  await confirm.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(catalog.getByText("Portable app")).toHaveCount(0);
  await expect(catalog.getByText("System editor")).toBeVisible();
});

test("opens the Apps tab on an older daemon without invoking unsupported RPCs", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/apps.html?old");
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "This daemon does not support Apps" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Add custom app" }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(
      () =>
        (window as Window & { fixtureAppMethods?: number[] }).fixtureAppMethods,
    ),
  ).toEqual([]);
});
