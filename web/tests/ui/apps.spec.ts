import { expect, test } from "@playwright/test";

type AppsFixtureWindow = typeof window & {
  fixtureAppMethods: number[];
  fixtureAppsOnline(online: boolean): void;
  fixtureAppLaunches: string[];
  fixtureCompleteCatalog(): void;
};

test("launches Apps from the rail and manages custom metadata on a daemon without launch support", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/apps.html");
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  const catalog = page.getByRole("list", { name: "App catalog" });
  await expect(catalog.getByText("System editor")).toBeVisible();
  await expect(
    catalog.getByRole("button", { name: "Run System editor" }),
  ).toHaveCount(0);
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
  await form.getByLabel("Set custom launch options").check();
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

test("Apps retains the filtered catalog while offline and fetches a new snapshot on recovery", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/apps.html?launch");
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "Search apps" });
  const online = (value: boolean) =>
    page.evaluate(
      (value) => (window as AppsFixtureWindow).fixtureAppsOnline(value),
      value,
    );
  const catalog = page.getByRole("list", { name: "App catalog" });
  await expect(catalog.getByText("System editor")).toBeVisible();
  await search.fill("editor");
  await online(false);
  await expect(
    catalog.getByRole("button", { name: "Run System editor" }),
  ).toBeDisabled();
  await expect(catalog.getByText("System editor")).toBeVisible();
  await expect(search).toHaveValue("editor");
  await expect(
    page.getByRole("status").filter({ hasText: "Reconnecting…" }),
  ).toBeVisible();
  await online(true);
  await expect(
    catalog.getByRole("button", { name: "Run Recovered editor" }),
  ).toBeEnabled();
  await expect(search).toHaveValue("editor");
  await expect(
    page.getByRole("status").filter({ hasText: "Reconnecting…" }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as AppsFixtureWindow).fixtureAppMethods.length,
    ),
  ).toBe(2);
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
    await page.evaluate(() => (window as AppsFixtureWindow).fixtureAppMethods),
  ).toEqual([]);
});
test("keeps the Apps toolbar fixed as its responsive catalog scrolls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1500, height: 680 });
  await page.goto("/tests/fixtures/apps.html?many");
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  const catalog = page.getByRole("list", { name: "App catalog" });
  await expect(catalog.getByRole("listitem")).toHaveCount(50);
  const search = page.getByRole("searchbox", { name: "Search apps" });
  const heading = page.getByRole("heading", { name: "Apps", exact: true });
  for (const [width, columns] of [
    [1500, 3],
    [1000, 2],
    [420, 1],
  ]) {
    await page.setViewportSize({ width, height: 680 });
    expect(
      await catalog.evaluate(
        (node) => getComputedStyle(node).gridTemplateColumns.split(" ").length,
      ),
    ).toBe(columns);
  }
  await page.setViewportSize({ width: 1500, height: 680 });
  const before = await search.boundingBox();
  await catalog
    .getByText("Sample app 48", { exact: true })
    .scrollIntoViewIfNeeded();
  expect(
    await catalog.evaluate((node) => node.parentElement!.scrollTop),
  ).toBeGreaterThan(0);
  expect(await search.boundingBox()).toEqual(before);
  await expect(heading).toBeInViewport();
  await expect(
    page.getByRole("button", { name: "Refresh apps" }),
  ).toBeInViewport();
});
test("shows a cached catalog before revalidating and keeps it on failure", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/apps.html");
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  const catalog = page.getByRole("list", { name: "App catalog" });
  await expect(catalog.getByText("System editor")).toBeVisible();
  await page.goto("/tests/fixtures/apps.html?catalog=changed");
  await expect(catalog.getByText("System editor")).toBeVisible();
  await expect(catalog).toHaveAttribute("aria-busy", "true");
  await expect(catalog.getByText("Fresh editor")).toHaveCount(0);
  await page.waitForFunction(
    () =>
      typeof (window as AppsFixtureWindow).fixtureCompleteCatalog ===
      "function",
  );
  await page.evaluate(() =>
    (window as AppsFixtureWindow).fixtureCompleteCatalog(),
  );
  await expect(catalog.getByText("Fresh editor")).toBeVisible();
  await expect(catalog.getByText("System editor")).toHaveCount(0);

  await page.goto("/tests/fixtures/apps.html?catalog=failed");
  await expect(catalog.getByText("Fresh editor")).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Catalog offline");
  await expect(catalog.getByText("Fresh editor")).toBeVisible();
});

test("Apps tabs share an in-flight revalidation, but a later refresh makes a new request", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/apps.html?catalog=changed");
  const open = page.getByRole("button", { name: "Apps", exact: true });
  await open.click();
  await open.click();
  await open.click();

  const tabs = page.locator('[data-workbench-tool="apps"]');
  await expect(
    tabs.locator('button[title="Refresh apps"][disabled]'),
  ).toHaveCount(3);
  await page.waitForFunction(
    () =>
      typeof (window as AppsFixtureWindow).fixtureCompleteCatalog ===
      "function",
  );
  const calls = () =>
    page.evaluate(() => (window as AppsFixtureWindow).fixtureAppMethods.length);
  expect(await calls()).toBe(1);
  await page.evaluate(() =>
    (window as AppsFixtureWindow).fixtureCompleteCatalog(),
  );
  await expect(tabs.getByText("Fresh editor", { exact: true })).toHaveCount(3);

  await page.getByRole("button", { name: "Refresh apps", exact: true }).click();
  await expect.poll(calls).toBe(2);
  await page.evaluate(() =>
    (window as AppsFixtureWindow).fixtureCompleteCatalog(),
  );
  await expect(
    page.getByRole("button", { name: "Refresh apps", exact: true }),
  ).toBeEnabled();
});

test("returning to an Execute tab restores the live guest surface only when focus is free", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/apps.html?launch");
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  await page.getByRole("button", { name: "Run System editor" }).click();
  const viewer = page.getByRole("region", { name: "Execute viewer" });
  await expect(viewer.getByLabel("Program output")).toHaveText(
    "Hello from the Rieul Execute fixture!",
  );
  // The console fixture exits. Stand in for the canvas of a still-open
  // guest window to exercise real browser focus and hidden tab pages.
  await viewer.locator(".execute-desktop").evaluate((desktop) => {
    const canvas = document.createElement("canvas");
    canvas.tabIndex = -1;
    canvas.setAttribute("aria-label", "Guest window");
    desktop.append(canvas);
    canvas.focus();
  });
  const guest = viewer.getByLabel("Guest window");
  const apps = page.getByRole("tab", { name: "Apps", exact: true });
  const editor = page.getByRole("tab", { name: "System editor" });
  await expect(guest).toBeFocused();
  await apps.click();
  await expect(guest).toBeHidden();
  await editor.click();
  await expect(guest).toBeFocused();

  await apps.click();
  // Activating the tab without moving keyboard focus, for instance from
  // a command, must leave a focused toolbar control alone.
  const control = page.getByRole("button", { name: "New tab" });
  await control.focus();
  await editor.dispatchEvent("click");
  await expect(guest).toBeVisible();
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  await expect(control).toBeFocused();
});

test("resolves and runs a supported app in a new Execute tab", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/apps.html?launch");
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  const catalog = page.getByRole("list", { name: "App catalog" });
  const tabCount = await page.getByRole("tab").count();
  await catalog.getByRole("button", { name: "Run Packaged viewer" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "Packaged apps are not supported.",
  );
  await expect(page.getByRole("tab")).toHaveCount(tabCount);

  await catalog.getByRole("button", { name: "Run System editor" }).click();
  await expect(
    page.getByRole("tab", { name: "System editor" }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab")).toHaveCount(tabCount + 1);
  const viewer = page.getByRole("region", { name: "Execute viewer" });
  await expect(viewer).toBeVisible();
  await expect(viewer.getByLabel("Program output")).toHaveText(
    "Hello from the Rieul Execute fixture!",
  );
  const calls = () =>
    page.evaluate(() => (window as AppsFixtureWindow).fixtureAppLaunches);
  expect(await calls()).toEqual(["system:packaged", "system:editor"]);

  await page.reload();
  await expect(viewer.getByLabel("Program output")).toHaveText(
    "Hello from the Rieul Execute fixture!",
  );
  expect(await calls()).toEqual([]);
});

test("restores Apps launch package paths returned by ResolveAppLaunch", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/apps.html?launch&package");
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  await page.getByRole("button", { name: "Run Packaged viewer" }).click();
  const output = page.getByLabel("Program output");
  const packagePaths = () =>
    page.evaluate(() => {
      const stored = JSON.parse(localStorage.getItem("rieul.workbench.v2")!);
      return stored.panes.flatMap(
        (pane: { tabs: { executePackageSearchPaths?: string[] }[] }) =>
          pane.tabs.flatMap(
            ({ executePackageSearchPaths }) => executePackageSearchPaths ?? [],
          ),
      );
    });
  const expectedPaths = [
    String.raw`C:\Program Files\WindowsApps\Example.Viewer_1.0.0.0_x64__123456789abcd`,
    String.raw`C:\Program Files\WindowsApps\Example.Framework_2.0.0.0_x64__123456789abcd`,
  ];
  await expect(output).toHaveText("Hello from the Rieul Execute fixture!");
  expect(await packagePaths()).toEqual(expectedPaths);
  const desktop = await page.locator(".execute-desktop").elementHandle();
  if (!desktop) throw new Error("Missing Execute desktop");
  await page.getByRole("tab", { name: "Apps", exact: true }).click();
  await expect(output).toBeHidden();
  await page.getByRole("tab", { name: "Packaged viewer" }).click();
  await expect(output).toBeVisible();
  expect(await desktop.evaluate((node) => node.isConnected)).toBe(true);
  // Another window saves a new title and the same launch arguments.
  const updateTab = (change: { title?: string; executeArgs?: string[] }) =>
    page.evaluate((update) => {
      const key = "rieul.workbench.v2";
      const state = JSON.parse(localStorage.getItem(key)!);
      const tabs = state.panes.flatMap(
        (pane: { tabs: unknown[] }) => pane.tabs,
      );
      const app = tabs.find((tab: { tool: string }) => tab.tool === "execute");
      Object.assign(app, update);
      const value = JSON.stringify(state);
      localStorage.setItem(key, value);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key,
          newValue: value,
          storageArea: localStorage,
        }),
      );
    }, change);
  await updateTab({ title: "Renamed viewer" });
  await expect(page.getByRole("tab", { name: "Renamed viewer" })).toBeVisible();
  expect(await desktop.evaluate((node) => node.isConnected)).toBe(true);
  // A different command line still starts a fresh session.
  await updateTab({ executeArgs: ["other-document"] });
  await expect
    .poll(() => desktop.evaluate((node) => node.isConnected))
    .toBe(false);
  await expect(output).toHaveText("Hello from the Rieul Execute fixture!");
  await page.reload();
  await expect(output).toHaveText("Hello from the Rieul Execute fixture!");
  expect(await packagePaths()).toEqual(expectedPaths);
  expect(
    await page.evaluate(() => (window as AppsFixtureWindow).fixtureAppLaunches),
  ).toEqual([]);
});

test("rejects an undeclared helper in a registered Apps graph", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/apps.html?launch&package&unregistered");
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  await page.getByRole("button", { name: "Run Packaged viewer" }).click();
  await expect(
    page.getByLabel("Execute viewer").getByRole("alert"),
  ).toContainText("launch executable is not uniquely declared");
  await expect(page.getByLabel("Program output")).toHaveCount(0);
});

for (const nested of [false, true]) {
  test(`runs configured arguments and ${nested ? "nested" : "external"} cwd, even after reload`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem(
        "fixture-custom-apps",
        JSON.stringify([
          {
            type: "custom",
            id: "custom:args",
            name: "App with args",
            path: String.raw`C:\Apps\Launch\app.exe`,
            extensions: [],
          },
        ]),
      );
    });
    await page.goto(
      "/tests/fixtures/apps.html?launch" + (nested ? "&nested" : ""),
    );
    await page.getByRole("button", { name: "Apps", exact: true }).click();
    await page.getByRole("button", { name: "Run App with args" }).click();
    const viewer = page.getByRole("region", { name: "Execute viewer" });
    const output = viewer.getByLabel("Program output");
    const verify = async () => {
      await expect(output).toContainText(
        String.raw`C:\Apps\Launch\app.exe "" "two words" "a\"b"`,
      );
      // The fixture can find launch.txt only relative to the configured cwd.
      await expect(output).toContainText(
        "Read from configured working directory!",
      );
      await expect(viewer.getByRole("alert")).toHaveCount(0);
    };
    await verify();
    await page.reload();
    await verify();
  });
}
