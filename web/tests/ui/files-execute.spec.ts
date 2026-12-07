import { expect, test } from "@playwright/test";

const fixture = "/tests/fixtures/files-browser.html?execute";

test("Files runs the selected PE in the same tab only when the shortcut is launched", async ({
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
  expect(wasm).toEqual([]);
  expect(context.pages()).toEqual([page]);
  await expect(page.getByRole("tab")).toHaveCount(1);

  await shortcut.press("Enter");
  await expect(viewer.getByLabel("Program output")).toContainText(
    "Hello from the Rieul Execute fixture!",
  );
  expect(wasm.some((url) => url.endsWith("/process.wasm"))).toBe(true);
  await expect(viewer.getByRole("alert")).toHaveCount(0);
  expect(errors).toEqual([]);

  await page.reload();
  await expect(shortcut).toBeVisible();
  await expect(viewer.getByLabel("Program output")).toHaveCount(0);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("grid", { name: "Files" })).toBeVisible();
});

for (const [name, message] of [
  ["invalid.exe", "This file is not a Windows PE executable."],
  ["oversized.exe", "Execute can open Windows executables up to 64 MiB."],
] as const) {
  test(`Files explains why ${name} cannot run`, async ({ page }) => {
    await page.goto(fixture);
    await page.getByRole("row", { name: new RegExp(name) }).press("Enter");
    await expect(
      page.getByRole("combobox", { name: "File viewer" }),
    ).toHaveValue("execute");
    await expect(
      page.getByRole("region", { name: "Execute viewer" }).getByRole("alert"),
    ).toHaveText(message);
  });
}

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
  const worker = await request.get(`${base}/execute-runtime/process-worker.js`);
  expect(worker.headers()["content-type"]).toMatch(/javascript/);
  const notice = await request.get(`${base}/execute-runtime/licenses/LICENSE`);
  expect(notice.ok()).toBe(true);
  expect(await notice.text()).toContain("MIT License");
});

test.describe("touch layout", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });

  test("a double tap on the Execute shortcut launches the file", async ({
    page,
  }) => {
    await page.goto(fixture);
    // Open with keyboard to isolate touch behavior inside the executable viewer.
    await page.getByRole("row", { name: /HELLO\.EXE/ }).press("Enter");
    const shortcut = page
      .getByRole("region", { name: "Execute viewer" })
      .getByRole("button", { name: "HELLO.EXE", exact: true });
    await shortcut.tap();
    await shortcut.tap();
    await expect(page.getByLabel("Program output")).toContainText(
      "Hello from the Rieul Execute fixture!",
    );
  });
});

for (const platform of ["macOS", "Windows"]) {
  test(`Execute loads DLLs and nested data from ${platform} paths without daemon writes`, async ({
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
    await shortcut.press("Enter");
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
    ).toEqual(["sidecar.exe", "Fixture-Helper.DLL", "Data/Config.INI"]);
  });
}

test("Execute shows the sharp wallpaper inside the Files pane without a banner", async ({
  page,
}) => {
  await page.goto(fixture + "&glass");
  const pane = page.locator(".workbench-pane-body");
  const glass = page.locator(".app-glass");
  await expect(pane).toHaveCSS("background-color", "rgb(248, 250, 252)");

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
  await expect(pane).toHaveCSS("background-color", "rgb(248, 250, 252)");
  await expect(glass).toHaveCSS("clip-path", "none");
});
