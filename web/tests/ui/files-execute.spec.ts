import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const fixture = "/tests/fixtures/files-browser.html?execute";

test("Files runs the selected PE in the same tab and reruns it on reload", async ({
  page,
  context,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const wasm: string[] = [];
  page.on("request", (request) => {
    if (
      request.url().endsWith(".wasm") &&
      request.url().includes("/execute-runtime/")
    )
      wasm.push(request.url());
  });

  await page.goto(fixture);
  await page.getByRole("row", { name: /HELLO\.EXE/ }).dblclick();
  await expect(page.getByRole("combobox", { name: "File viewer" })).toHaveValue(
    "execute",
  );
  const viewer = page.getByRole("region", { name: "Execute viewer" });
  const shortcut = viewer.getByRole("button", { name: "HELLO.EXE" });
  await expect(shortcut).toBeVisible();
  expect(context.pages()).toEqual([page]);
  await expect(page.getByRole("tab")).toHaveCount(1);

  const output = viewer.getByLabel("Program output");
  await expect(output).toHaveText("Hello from the Rieul Execute fixture!");
  expect(wasm.some((url) => url.endsWith("/process.wasm"))).toBe(true);
  await expect(viewer.getByRole("alert")).toHaveCount(0);
  expect(errors).toEqual([]);

  await page.reload();
  await expect(shortcut).toBeVisible();
  await expect(output).toHaveText("Hello from the Rieul Execute fixture!");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("grid", { name: "Files" })).toBeVisible();
});

test("Splitting and resizing a pane preserves its running Execute desktop", async ({
  page,
}) => {
  await page.goto(fixture + "&glass");
  await page.getByRole("row", { name: /HELLO\.EXE/ }).dblclick();
  const original = page.locator('[data-pane-id="pane"]:visible');
  const output = original.getByLabel("Program output");
  await expect(output).toHaveText("Hello from the Rieul Execute fixture!");
  const desktop = await original.locator(".execute-desktop").elementHandle();
  if (!desktop) throw Error("Missing Execute desktop");
  const width = () => desktop.evaluate((element) => element.clientWidth);
  const initial = await width();

  await page.getByRole("button", { name: "Split right" }).click();
  const divider = page.getByRole("separator", { name: /Workspace · Split/ });
  await expect(divider).toBeVisible();
  expect(await desktop.evaluate((element) => element.isConnected)).toBe(true);
  const split = await width();
  expect(split).toBeLessThan(initial);
  await divider.press("ArrowRight");
  await expect.poll(width).toBeGreaterThan(split);

  await page
    .getByRole("button", { name: /Pane \d+ actions/ })
    .last()
    .click();
  await page.getByRole("menuitem", { name: "Close pane" }).click();
  await expect(divider).toHaveCount(0);
  await expect.poll(width).toBe(initial);
  await expect(output).toHaveText("Hello from the Rieul Execute fixture!");
});

test("Files explains why invalid.exe cannot run", async ({ page }) => {
  await page.goto(fixture);
  await page.getByRole("row", { name: "invalid.exe" }).press("Enter");
  await expect(page.getByRole("combobox", { name: "File viewer" })).toHaveValue(
    "execute",
  );
  await expect(
    page.getByRole("region", { name: "Execute viewer" }).getByRole("alert"),
  ).toHaveText("This file is not a Windows PE executable.");
});

test("Files reads to EOF even when the directory advertised a much larger image", async ({
  page,
}) => {
  await page.goto(fixture);
  await page.getByRole("row", { name: "resized.exe" }).press("Enter");
  const viewer = page.getByRole("region", { name: "Execute viewer" });
  await expect(viewer.getByLabel("Program output")).toHaveText(
    "Hello from the Rieul Execute fixture!",
  );
  await expect(viewer.getByRole("alert")).toHaveCount(0);
});

test("the production build is isolated and serves Execute WASM, workers, and notices", async ({
  page,
  request,
}) => {
  const base = "http://127.0.0.1:5186";
  await page.goto(base);
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
  const wasm = await request.get(`${base}/execute-runtime/process.wasm`);
  expect(wasm.ok()).toBe(true);
  expect(wasm.headers()["content-type"]).toContain("application/wasm");
  expect(Array.from((await wasm.body()).subarray(0, 4))).toEqual([
    0, 97, 115, 109,
  ]);
  for (const script of ["process-worker.js", "pcm-loop.js"]) {
    const response = await request.get(`${base}/execute-runtime/${script}`);
    expect(response.ok()).toBe(true);
    expect(response.headers()["content-type"]).toMatch(/javascript/);
  }
  const notice = await request.get(`${base}/execute-runtime/licenses/LICENSE`);
  expect(notice.ok()).toBe(true);
  expect(await notice.text()).toContain("MIT License");
  const source = await request.get(`${base}/execute-source.txt`);
  const { dependencies } = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  );
  const version = dependencies["@disjukr/execute"];
  const text = await source.text();
  if (version.startsWith("file:")) {
    expect(text).toContain("@disjukr/execute (local workspace)");
    expect(text).toContain("web/package.json");
    expect(text).toContain("/execute-runtime/licenses/");
    expect(text).not.toContain("(unmodified)");
    expect(text).not.toContain(version);
    const dev = await request.get("/execute-source.txt");
    expect(await dev.text()).toBe(text);
    return;
  }
  expect(text).toContain(`Version: @disjukr/execute ${version} (unmodified)`);
  const tree = "https://github.com/disjukr/execute/tree/";
  if (version.includes("-")) {
    const sha = text
      .split("\n")
      .find((line) => line.startsWith(tree))
      ?.slice(tree.length);
    expect(sha).toMatch(/^[a-f0-9]{40}$/);
    expect(text).toContain(`git -C execute checkout --detach ${sha}`);
  } else {
    expect(text).toContain(`${tree}lib-v${version}`);
  }
});

test.describe("touch layout", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });

  test("Execute auto-runs on a touch-sized viewport", async ({ page }) => {
    await page.goto(fixture);
    await page.getByRole("row", { name: /HELLO\.EXE/ }).press("Enter");
    await expect(page.getByLabel("Program output")).toContainText(
      "Hello from the Rieul Execute fixture!",
    );
  });
});

for (const platform of ["macOS", "Windows"]) {
  test(`Execute loads DLLs and nested data from ${platform} paths and saves writes to the daemon`, async ({
    page,
  }) => {
    await page.goto(platform === "Windows" ? fixture + "&windows" : fixture);
    await page.getByRole("row", { name: /sidecar\.exe/ }).dblclick();
    const viewer = page.getByRole("region", { name: "Execute viewer" });
    const shortcut = viewer.getByRole("button", {
      name: "sidecar.exe",
      exact: true,
    });
    await expect(shortcut).toBeVisible();
    await expect(viewer.getByLabel("Program output")).toContainText(
      "Sidecar DLL returned 42!",
    );
    await expect(viewer.getByLabel("Program output")).toContainText(
      "Daemon data read, mount confined, and temporary write verified!",
    );
    await expect(viewer.getByRole("alert")).toHaveCount(0);
    expect(
      await page.evaluate(
        () =>
          (window as Window & { executeFixtureReads?: string[] })
            .executeFixtureReads,
      ),
    ).toEqual(
      expect.arrayContaining([
        "sidecar.exe",
        "Fixture-Helper.DLL",
        "Data/Config.INI",
        "temporary.bin",
      ]),
    );
    const writes = await page.evaluate(
      () =>
        (window as Window & { executeFixtureWrites?: string[] })
          .executeFixtureWrites,
    );
    const expectedPath =
      platform === "Windows"
        ? "C:\\Users\\fixture\\another-long-directory\\temporary.bin"
        : "/Users/fixture/deeply-nested-project-directory/another-long-directory/temporary.bin";
    expect(writes?.length).toBeGreaterThan(0);
    expect([...new Set(writes)]).toEqual([expectedPath]);
    const savedSize = await page.evaluate(
      (filePath) =>
        (
          window as Window & {
            executeFixtureEntries?: { path: string; size?: number }[];
          }
        ).executeFixtureEntries?.find(({ path }) => path === filePath)?.size,
      expectedPath,
    );
    expect(savedSize).toBe(1);
  });
}

test("Execute shows the sharp wallpaper inside the Files pane without a banner", async ({
  page,
}) => {
  await page.goto(fixture + "&glass");
  const pane = page.getByRole("tabpanel");
  const glass = page.locator(".app-glass");
  await expect(pane).toHaveCSS("background-color", "rgba(255, 255, 255, 0.76)");

  await page.getByRole("row", { name: /HELLO\.EXE/ }).dblclick();
  const viewer = page.getByRole("region", { name: "Execute viewer" });
  await expect(
    viewer.getByRole("button", { name: "HELLO.EXE", exact: true }),
  ).toBeVisible();
  await expect(
    viewer.getByText("Double-click the shortcut", { exact: false }),
  ).toHaveCount(0);
  await expect(pane).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(viewer).toHaveCSS("background-color", "rgba(0, 0, 0, 0.79)");
  await expect(viewer.locator(".execute-desktop")).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  await expect(glass).toHaveCSS("clip-path", /path\(evenodd/);

  const picker = page.getByRole("combobox", { name: "File viewer" });
  const footer = picker.locator("xpath=../..");
  await expect(footer).toHaveCSS("background-color", "rgb(251, 252, 254)");

  await picker.selectOption("hex");
  await expect(footer).toHaveCSS("background-color", "rgb(251, 252, 254)");
  await expect(viewer).toHaveCount(0);
  await expect(pane).toHaveCSS("background-color", "rgba(255, 255, 255, 0.76)");
  await expect(glass).toHaveCSS("clip-path", "none");
});

test("Execute reads only Windows Runtime class mappings on initial launch", async ({
  page,
}) => {
  await page.goto(fixture + "&windows&registry");
  await page.getByRole("row", { name: /registry\.exe/ }).dblclick();
  const viewer = page.getByRole("region", { name: "Execute viewer" });

  await expect(viewer.getByLabel("Program output")).toContainText(
    "Scoped registry connected",
  );
  await expect(viewer.getByRole("alert")).toHaveCount(0);
  await expect(
    viewer.getByRole("button", { name: /restart.*registry/i }),
  ).toHaveCount(0);

  const target = {
    hive: 3,
    key: "Software\\Microsoft\\WindowsRuntime\\ActivatableClassId\\Rieul.Fixture",
    view: 32,
  };
  expect(await registryRequests(page)).toEqual({
    queries: 1,
    reads: [
      { ...target, name: "DllPath" },
      { ...target, name: "Threading" },
    ],
  });
});

test("Execute runs with its bundled registry DLL on a daemon without registry RPCs", async ({
  page,
}) => {
  await page.goto(fixture + "&windows&registry&without-registry-support");
  await page.getByRole("row", { name: /registry\.exe/ }).dblclick();
  const viewer = page.getByRole("region", { name: "Execute viewer" });
  await expect(viewer.getByLabel("Program output")).toHaveText(
    "Registry not shared",
  );
  await expect(viewer.getByRole("alert")).toHaveCount(0);
  await expect(
    viewer.getByRole("button", { name: /restart.*registry/i }),
  ).toHaveCount(0);
  expect(await registryRequests(page)).toEqual({ queries: 1, reads: [] });

  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("row", { name: /HELLO\.EXE/ }).dblclick();
  await expect(viewer.getByLabel("Program output")).toContainText(
    "Hello from the Rieul Execute fixture!",
  );
  expect(await registryRequests(page)).toEqual({ queries: 2, reads: [] });
});

test("Execute still runs if the capability query fails", async ({ page }) => {
  await page.goto(fixture + "&windows&registry&without-daemon-info");
  await page.getByRole("row", { name: /HELLO\.EXE/ }).dblclick();
  await expect(page.getByLabel("Program output")).toContainText(
    "Hello from the Rieul Execute fixture!",
  );
  expect(await registryRequests(page)).toEqual({ queries: 1, reads: [] });
});

function registryRequests(page: Page) {
  return page.evaluate(() => {
    const fixture = window as Window & {
      executeDaemonInfoQueries?: number[];
      executeRegistryReads?: unknown[];
    };
    return {
      queries: fixture.executeDaemonInfoQueries?.length,
      reads: fixture.executeRegistryReads,
    };
  });
}

test("Execute reads the native API Set once per connection and again after reload", async ({
  page,
}) => {
  await page.goto(fixture + "&windows&api-set");
  const output = page.getByLabel("Program output");
  await page.getByRole("row", { name: /HELLO\.EXE/ }).dblclick();
  await expect(output).toHaveText("Hello from the Rieul Execute fixture!");
  expect(await apiSetRequestCount(page)).toBe(1);

  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("row", { name: /HELLO\.EXE/ }).dblclick();
  await expect(output).toHaveText("Hello from the Rieul Execute fixture!");
  expect(await apiSetRequestCount(page)).toBe(1);

  await page.reload();
  await expect(output).toHaveText("Hello from the Rieul Execute fixture!");
  expect(await apiSetRequestCount(page)).toBe(1);
});

for (const [suffix, requests] of [
  ["&windows&api-set&without-api-set-support", 0],
  ["&api-set", 0],
  ["&windows&api-set=unavailable", 1],
  ["&windows&api-set=slow", 1],
  ["&windows&api-set=malformed", 1],
] as const) {
  test(`Execute launches using its defaults when native API Set is not available (${suffix})`, async ({
    page,
  }) => {
    await page.goto(fixture + suffix);
    await page.getByRole("row", { name: /HELLO\.EXE/ }).dblclick();
    await expect(page.getByLabel("Program output")).toHaveText(
      "Hello from the Rieul Execute fixture!",
      { timeout: 15_000 },
    );
    expect(await apiSetRequestCount(page)).toBe(requests);
  });
}

function apiSetRequestCount(page: Page) {
  return page.evaluate(
    () =>
      (window as Window & { executeApiSetQueries?: number[] })
        .executeApiSetQueries?.length,
  );
}

test("the Files EXE viewer bridges an actual guest watch and cancels it on close", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(fixture + "&watch");
  await page.getByRole("row", { name: /watch\.exe/ }).dblclick();
  const viewer = page.getByRole("region", { name: "Execute viewer" });
  const output = viewer.getByLabel("Program output");
  await expect
    .poll(() => page.evaluate(() => window.executeWatchFixture.opened))
    .toBe(1);
  await expect(output).toHaveCount(0);
  await page.evaluate(() => window.executeWatchFixture.emitSnapshot());
  await expect(output).toContainText("Guest directory watch ready");
  await expect(output).not.toContainText("Guest received directory rescan");

  const desktop = await viewer.locator(".execute-desktop").elementHandle();
  if (!desktop) throw new Error("Missing Execute desktop");
  await page.evaluate(() => window.executeWatchFixture.refreshFile());
  // A name-only viewer refresh needs no new connection to the daemon.
  await page.evaluate(() => {
    window.executeWatchFixture.offline = true;
    window.executeWatchFixture.refreshFile(917);
  });
  await expect(page.getByText("917 B", { exact: true })).toBeVisible();
  expect(await desktop.evaluate((element) => element.isConnected)).toBe(true);
  expect(await page.evaluate(() => window.executeWatchFixture.opened)).toBe(1);
  expect(await page.evaluate(() => window.executeWatchFixture.canceled)).toBe(
    0,
  );

  await page.evaluate(() => {
    window.executeWatchFixture.offline = false;
    window.executeWatchFixture.emitPatch();
  });
  await expect(output).toContainText("Guest received file creation");
  await expect(output).not.toContainText("Guest received directory rescan");
  await page.evaluate(() => window.executeWatchFixture.emitSnapshot(true));
  await expect(output).toContainText("Guest received directory rescan");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(viewer).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.executeWatchFixture.canceled))
    .toBe(1);
  expect(errors).toEqual([]);
});
