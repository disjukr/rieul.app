import { test, expect } from "@playwright/test";
import { rpcCategories, rpcCategoryById } from "../../src/protocol/rpc-support";
import { procs } from "../../src/protocol/generated/rpc.ts";

const filesTotal = Object.values(rpcCategoryById).filter(
  (category) => category === "files",
).length;

const screenTotal = Object.values(rpcCategoryById).filter(
  (category) => category === "screen",
).length;
const screenSupported = new Set([66, 66, 67, 68]).size;
const screenUnsupported = screenTotal - screenSupported;

test("category pages expose counts, support status, and typed RPC signatures", async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.text().includes("STRICT_")) errors.push(m.text());
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/tests/fixtures/rpc-support.html");
    const index = page.getByRole("region", {
      name: "RPC support",
      exact: true,
    });
    const back = page.getByRole("button", { name: "Back to RPC support" });
    await expect(index.locator("[data-accordion]")).toHaveCount(
      rpcCategories.length,
    );
    await expect(index.getByRole("table")).toHaveCount(0);
    const search = index.getByRole("searchbox", { name: "Search methods" });
    await search.fill("socketproxyerror");
    await expect(index.getByRole("row")).toHaveCount(1);
    await expect(index.getByRole("row")).toContainText("SocketProxy");
    const signatures = index.getByRole("button", { name: "View Sockets RPCs" });
    await expect(signatures).toBeVisible();
    expect(
      await signatures.evaluate(
        (button) =>
          button.scrollHeight <= button.clientHeight &&
          button.scrollWidth <= button.clientWidth,
      ),
    ).toBe(true);
    await search.fill("no-such-method");
    await expect(index.getByText("No matching methods")).toBeVisible();
    await search.fill("");
    await expect(index.getByRole("table")).toHaveCount(0);
    await index.getByRole("button", { name: /^Sockets ·/ }).click();
    const unknown = page.getByText("Other advertised RPCs (2)", {
      exact: true,
    });
    await unknown.click();
    await expect(page.getByText("RPC 999", { exact: true })).toBeVisible();

    await index.getByRole("button", { name: "View Sockets RPCs" }).click();
    const sockets = page.getByRole("region", { name: "Sockets RPC support" });
    await expect(index).toHaveCount(0);
    await expect(sockets.getByRole("listitem")).toHaveCount(3);
    const socket = sockets.getByRole("listitem").filter({
      has: page.getByRole("heading", { name: "SocketProxy", exact: true }),
    });
    await expect(socket).toContainText("Bidirectional stream");
    await expect(socket).toContainText(
      "SocketProxy(stream<SocketProxyRequest>) → stream<SocketProxyResponse>",
    );
    await expect(socket).toContainText("SocketProxyError");
    const filter = sockets.getByRole("searchbox", { name: "Filter RPCs" });
    await filter.fill("socketproxyerror");
    await expect(sockets.getByRole("listitem")).toHaveCount(1);
    await expect(socket).toBeVisible();
    await filter.fill("not-an-rpc");
    await expect(sockets.getByText("No matching RPCs")).toBeVisible();
    await filter.fill("");
    await expect(sockets.getByRole("listitem")).toHaveCount(3);
    await expect(
      sockets.getByRole("heading", { name: "AssociateUdpSocket" }),
    ).toBeVisible();
    await expect(
      sockets.getByText("ResolveHost(ResolveHostReq) → ResolveHostRes", {
        exact: true,
      }),
    ).toBeVisible();
    await back.click();

    await index
      .getByRole("button", {
        name: "Screen · " + screenSupported + " / " + screenTotal,
        exact: true,
      })
      .click();
    const screen = index.getByRole("table", { name: "Screen methods" });
    await expect(screen.getByRole("row")).toHaveCount(screenTotal);
    const filterUnsupported = index.getByRole("checkbox", {
      name: "Unsupported only",
    });
    await filterUnsupported.check();
    await expect(screen.getByRole("row")).toHaveCount(screenUnsupported);
    await expect(screen.locator('[data-tone="neutral"]')).toHaveCount(
      screenUnsupported,
    );
    await filterUnsupported.uncheck();
    await expect(screen.getByRole("row")).toHaveCount(screenTotal);
    await index
      .getByRole("button", { name: "Files · 8 / " + filesTotal, exact: true })
      .click();
    await index.getByRole("button", { name: "View Files RPCs" }).click();
    const fileDetail = page.getByRole("region", { name: "Files RPC support" });
    const batch = fileDetail.getByRole("listitem").filter({
      has: page.getByRole("heading", { name: "ReadFiles", exact: true }),
    });
    await expect(batch).toContainText("Server stream");
    await expect(batch).toContainText("Not supported");
    await expect(
      fileDetail.getByText("ReadFile(ReadFileReq) → stream<ReadFileChunk>", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      fileDetail.getByText(
        "WriteFile(stream<WriteFileReq>) → WriteFileResult",
        { exact: true },
      ),
    ).toBeVisible();
    await back.click();

    await index.getByRole("button", { name: /^Windows registry ·/ }).click();
    await index
      .getByRole("button", { name: "View Windows registry RPCs" })
      .click();
    const registry = page.getByRole("region", {
      name: "Windows registry RPC support",
    });
    await expect(registry.getByRole("listitem")).toHaveCount(5);
    for (const name of [
      "QueryWindowsRegistryKey",
      "MutateWindowsRegistryKey",
    ]) {
      await expect(
        registry.getByRole("heading", { name, exact: true }),
      ).toBeVisible();
    }
    await expect(
      registry.getByRole("heading", {
        name: "ReadWindowsRegistryValue",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      registry.getByRole("heading", {
        name: "ReadWindowsRegistryValues",
        exact: true,
      }),
    ).toBeVisible();
    const write = registry.getByRole("listitem").filter({
      has: page.getByRole("heading", {
        name: "WriteWindowsRegistryValue",
        exact: true,
      }),
    });
    await expect(write).toContainText("Not supported");
    await back.click();

    const openScreen = index.getByRole("button", { name: "View Screen RPCs" });
    await openScreen.focus();
    await expect(openScreen).toBeFocused();
    await openScreen.press("Enter");
    const detail = page.getByRole("region", { name: "Screen RPC support" });
    const procedures = detail.getByRole("listitem");
    await expect(procedures).toHaveCount(screenTotal);
    const procedureColumns = await procedures
      .first()
      .evaluate(
        (card) =>
          getComputedStyle(card.parentElement!).gridTemplateColumns.split(" ")
            .length,
      );
    expect(procedureColumns).toBe(width > 640 ? 2 : 1);
    const unavailable = detail.locator("li[data-unsupported]");
    await expect(unavailable).toHaveCount(screenUnsupported);
    const supportedCard = procedures.first().locator(":scope > div");
    const unsupportedCard = unavailable.first().locator(":scope > div");
    await expect(supportedCard).toHaveCSS("backdrop-filter", /blur/);
    await expect(supportedCard).not.toHaveCSS("box-shadow", "none");
    await expect(unsupportedCard).toHaveCSS(
      "backdrop-filter",
      /blur.*saturate\(0\./,
    );
    await expect(unsupportedCard).toHaveCSS("box-shadow", "none");
    await expect(unsupportedCard).toHaveCSS("border-top-width", "0px");
    await expect(detail.locator('[data-tone="neutral"]')).toHaveCount(
      screenUnsupported,
    );
    await expect(detail.locator('[data-tone="success"]')).toHaveCount(
      screenSupported,
    );
    await expect(unavailable.first().locator("h3 > code")).toBeVisible();
    await expect(detail.getByText("Supported", { exact: true })).toHaveCount(
      screenSupported,
    );
    await expect(
      detail.getByText("Not supported", { exact: true }),
    ).toHaveCount(screenUnsupported);
    const viewports = detail.getByRole("listitem").filter({
      has: page.getByRole("heading", {
        name: "ConfigureDesktopViewports",
        exact: true,
      }),
    });
    await expect(viewports).toContainText("RPC 68");
    await expect(viewports).toContainText("Unary");
    await expect(viewports).toContainText(
      "ConfigureDesktopViewports(ConfigureDesktopViewportsReq) → DesktopConfiguration",
    );
    await expect(viewports).toContainText("DesktopError");
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath(`rpc-support-category-${width}.png`),
      fullPage: true,
    });
  }
  expect(errors).toEqual([]);
});

test("unknown, zero and full support stay distinct in an open category", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/rpc-support.html");
  await page.getByRole("button", { name: /^Screen ·/ }).click();
  await page.getByRole("button", { name: "View Screen RPCs" }).click();
  const screen = page.getByRole("region", {
    name: "Screen RPC support",
    exact: true,
  });
  await page.getByRole("button", { name: "Information unavailable" }).click();
  await expect(screen.getByRole("status")).toContainText("not available yet");
  await expect(screen.locator("li[data-unsupported]")).toHaveCount(0);
  await expect(screen.locator('[data-tone="neutral"]')).toHaveCount(
    screenTotal,
  );
  const firstCard = screen
    .getByRole("listitem")
    .first()
    .locator(":scope > div");
  await expect(firstCard).not.toHaveCSS("box-shadow", "none");
  await expect(screen.getByText("Unknown", { exact: true })).toHaveCount(
    screenTotal,
  );
  await expect(screen.getByText("0% supported", { exact: true })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "None supported" }).click();
  await expect(firstCard).toHaveCSS("box-shadow", "none");
  await expect(firstCard.locator('[data-tone="neutral"]')).toBeVisible();
  await expect(
    screen.getByText(`0 of ${screenTotal} RPCs supported`),
  ).toBeVisible();
  await expect(screen.getByText("Not supported", { exact: true })).toHaveCount(
    screenTotal,
  );
  await page.getByRole("button", { name: "All supported" }).click();
  await expect(firstCard).not.toHaveCSS("box-shadow", "none");
  await expect(firstCard.locator('[data-tone="success"]')).toBeVisible();
  await expect(
    screen.getByText(`${screenTotal} of ${screenTotal} RPCs supported`),
  ).toBeVisible();
  await expect(screen.getByText("Supported", { exact: true })).toHaveCount(
    screenTotal,
  );
});

test("Daemon overview shows one aggregate donut and links to per-RPC details", async ({
  page,
}) => {
  const fixture = "/tests/fixtures/windows.html?daemon&rpc=";
  await page.goto(fixture + "advertised");
  await page
    .getByRole("navigation", { name: "Workbench tools" })
    .getByRole("button", { name: "Daemon", exact: true })
    .click();
  const overview = page.getByLabel("Daemon overview");
  const toolbar = page.getByRole("toolbar", { name: "Daemon", exact: true });
  await expect(toolbar).toHaveCSS("height", "28px");
  await expect(
    overview.getByRole("button", { name: "Copy instance ID" }),
  ).toBeVisible();
  const card = overview.getByRole("region", { name: "RPC support" });
  const total = Object.keys(procs).length;
  const donut = card.locator('[role="progressbar"]');
  await expect(donut).toHaveCount(1);
  await expect(card).toContainText("5 of " + total + " RPCs supported");
  await expect(card).toContainText(Math.round((5 / total) * 100) + "%");
  await expect(card.getByRole("article")).toHaveCount(0);

  const openDetails = card.getByRole("button", { name: "View RPC details" });
  await openDetails.press("Enter");
  await expect(overview).toHaveCount(0);
  const location = page.getByRole("navigation", { name: "Daemon location" });
  await expect(location).toContainText("RPC support");
  const details = page.getByRole("region", {
    name: "RPC support",
    exact: true,
  });
  await expect(details.locator("[data-accordion]")).toHaveCount(
    rpcCategories.length,
  );
  await expect(details.getByText("Other advertised RPCs (1)")).toBeVisible();
  const tabCount = await page.getByRole("tab").count();
  const openProcesses = details.getByRole("button", {
    name: "View Processes & windows RPCs",
    exact: true,
  });
  await details.getByRole("button", { name: /^Processes & windows ·/ }).click();
  await openProcesses.click();
  const category = page.getByRole("region", {
    name: "Processes & windows RPC support",
    exact: true,
  });
  await expect(details).toHaveCount(0);
  await expect(location).toContainText("Processes & windows");
  await expect(
    location.getByRole("button", { name: "RPC support", exact: true }),
  ).toBeVisible();
  await expect(
    category.getByText("SubscribeWindows(void) → stream<WindowsTableEvent>", {
      exact: true,
    }),
  ).toBeVisible();
  await page.reload();
  await expect(category).toBeVisible();
  await expect(page.getByRole("tab")).toHaveCount(tabCount);
  await location
    .getByRole("button", { name: "RPC support", exact: true })
    .click();
  await expect(
    details.getByRole("button", { name: /^Processes & windows ·/ }),
  ).toBeVisible();
  await expect(openProcesses).toBeVisible();
  await location
    .getByRole("button", { name: "Back to Daemon", exact: true })
    .click();
  await expect(donut).toHaveCount(1);
  await page.goto(fixture + "empty");
  await expect(card).toContainText("0 of " + total + " RPCs supported");
  await expect(card).toContainText("0%");
  await openDetails.click();
  await page.goto(fixture + "unknown");
  await expect(location).toContainText("RPC support");
  await expect(details.getByRole("status")).toContainText("not available yet");
  await expect(details.getByText("0% supported")).toHaveCount(0);
});
