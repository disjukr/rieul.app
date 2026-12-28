import { test, expect } from "@playwright/test";

test("Windows renews lost subscriptions but respects removed windows", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 670 });
  await page.goto("/tests/fixtures/windows.html", { waitUntil: "networkidle" });

  const pidLabel = page.getByText("Untitled window (PID 4125)", {
    exact: true,
  });
  await expect(pidLabel).toBeVisible();
  await expect(
    page.getByText("Untitled window", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Fixture editor", { exact: true })).toBeVisible();
  const row = page.getByRole("row").filter({ has: pidLabel });
  await row.hover();
  await expect(row).toHaveCSS("cursor", "pointer");
  await pidLabel.dblclick();
  await expect(page.getByLabel("Tab title")).toHaveText(
    "Untitled window (PID 4125)",
  );
  await expect(page.getByLabel("Cancelled list count")).toHaveText("1");
  for (const [name, count] of [
    ["Window information", 3],
    ["Window state", 4],
    ["Position and size", 4],
  ] as const) {
    const section = page
      .getByRole("heading", { name, exact: true })
      .locator("..");
    await expect(section.locator("dd code")).toHaveCount(count);
  }
  const property = (label: string) =>
    page
      .locator("dl > div")
      .filter({ has: page.getByText(label, { exact: true }) })
      .locator("dd");
  await expect(property("Title")).toHaveText("Unknown");
  await expect(property("Focused")).toHaveText("Unknown");
  await expect(property("Visible")).toHaveText("Yes");
  await expect(property("Minimized")).toHaveText("Unknown");
  await expect(property("Maximized")).toHaveText("Unknown");
  await expect(property("X")).toHaveText("-132");

  await page.getByRole("button", { name: "End detail stream" }).click();
  await expect(property("X")).toHaveText("81");
  await expect(page.getByText("Window closed")).toHaveCount(0);

  const rootCrumb = page.getByRole("button", { name: "Windows", exact: true });
  await rootCrumb.focus();
  await expect(rootCrumb).toBeFocused();
  await rootCrumb.press("Enter");
  await pidLabel.dblclick();
  await expect(property("Visible")).toHaveText("Yes");
  await page.getByRole("button", { name: "Remove window" }).click();
  await expect(
    page.getByRole("heading", { name: "Window detail unavailable" }),
  ).toBeVisible();

  await rootCrumb.click();
  await page.getByText("Stale entry", { exact: true }).dblclick();
  await expect(
    page.getByRole("heading", { name: "Window detail unavailable" }),
  ).toBeVisible();
  await rootCrumb.click();
  await expect(pidLabel).toBeVisible();
  await page.getByRole("button", { name: "End list stream" }).click();
  await expect(
    page.getByText("Recovered editor", { exact: true }),
  ).toBeVisible();
  await expect(pidLabel).toBeVisible();
});

test("Windows and Processes are pages within the same Daemon tab", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/windows.html?daemon");
  const tools = page.getByRole("navigation", { name: "Workbench tools" });
  await expect(
    tools.getByRole("button", { name: "Windows", exact: true }),
  ).toHaveCount(0);
  await expect(
    tools.getByRole("button", { name: "Processes", exact: true }),
  ).toHaveCount(0);
  await tools.getByRole("button", { name: "Daemon", exact: true }).click();

  const daemonTab = page.getByRole("tab", { name: "Daemon", exact: true });
  await expect(daemonTab).toBeVisible();
  const tabCount = await page.getByRole("tab").count();
  const management = page.getByRole("navigation", {
    name: "Daemon management",
  });
  await expect(management).toContainText("4 windows");
  await expect(management).toContainText("1 process");
  const previews = management.locator("img");
  await expect(previews).toHaveCount(2);
  await expect
    .poll(() =>
      previews.evaluateAll((images) =>
        images.every((image) => (image as HTMLImageElement).naturalWidth > 0),
      ),
    )
    .toBe(true);
  await page.evaluate(() =>
    (
      window as unknown as { daemonCountsFixture: { patch(): void } }
    ).daemonCountsFixture.patch(),
  );
  await expect(management).toContainText("3 windows");
  await expect(management).toContainText("2 processes");
  await management
    .getByRole("button", { name: "Windows", exact: true })
    .click();
  const windows = page.getByRole("navigation", { name: "Window location" });
  await expect(windows).toContainText("Windows");
  await expect(
    page
      .getByRole("row")
      .filter({ hasText: "Untitled window (PID 4125)" })
      .locator("img"),
  ).toHaveCount(1);
  await page
    .getByText("Untitled window (PID 4125)", { exact: true })
    .dblclick();
  await expect(windows).toContainText("Details");
  await expect(page.getByRole("tab")).toHaveCount(tabCount);

  await page.reload();
  await expect(windows).toContainText("Details");
  await page.getByTitle("Open process 4125").click();
  const processes = page.getByRole("navigation", { name: "Process location" });
  await expect(processes).toContainText("PID 4125");
  await page.reload();
  await processes
    .getByRole("button", { name: "Back to window details" })
    .click();
  await expect(windows).toContainText("Details");
  await expect(
    page.locator("dd code").filter({ hasText: "opaque-epoch-fixture-a" }),
  ).toBeVisible();
  await page.getByTitle("Open process 4125").click();
  await processes
    .getByRole("button", { name: "Processes", exact: true })
    .click();
  const processGrid = page.getByRole("grid", { name: "Processes" });
  await expect(processGrid).toContainText("Fixture process");
  await expect(
    processGrid
      .getByRole("row")
      .filter({ hasText: "Fixture process" })
      .locator("img"),
  ).toHaveCount(1);
  await processes.getByRole("button", { name: "Daemon", exact: true }).click();
  await management
    .getByRole("button", { name: "Processes", exact: true })
    .click();
  await page.getByText("Fixture process", { exact: true }).dblclick();
  await expect(processes).toContainText("PID 4125");
  await processes.getByRole("button", { name: "Back to Processes" }).click();
  await expect(processGrid).toBeVisible();
  await expect(daemonTab).toBeVisible();
  await expect(page.getByRole("tab")).toHaveCount(tabCount);
});

test("Daemon overview counts remain available without the icon RPC", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/windows.html?daemon&legacy");
  await page
    .getByRole("navigation", { name: "Workbench tools" })
    .getByRole("button", { name: "Daemon", exact: true })
    .click();
  const management = page.getByRole("navigation", {
    name: "Daemon management",
  });
  await expect(management).toContainText("4 windows");
  await expect(management).toContainText("1 process");
  await expect(management.locator("img")).toHaveCount(0);
});

test("Daemon overview uses equal headings and two independently packed columns", async ({
  page,
}) => {
  await page.setViewportSize({ width: 2400, height: 1000 });
  await page.goto("/tests/fixtures/windows.html?daemon");
  await page
    .getByRole("navigation", { name: "Workbench tools" })
    .getByRole("button", { name: "Daemon", exact: true })
    .click();
  const names = [
    "Daemon information",
    "Cluster",
    "Clients",
    "Windows and processes",
    "RPC support",
  ];
  const regions = names.map((name) =>
    page.getByRole("region", { name, exact: true }),
  );
  const style = await Promise.all(
    regions.map((region) =>
      region.getByRole("heading", { level: 2 }).evaluate((node) => {
        const s = getComputedStyle(node);
        return [s.fontSize, s.fontWeight, s.lineHeight, s.color];
      }),
    ),
  );
  expect(style.every((values) => values.join() === style[0]!.join())).toBe(
    true,
  );
  const boxes = () =>
    Promise.all(regions.map(async (region) => (await region.boundingBox())!));
  await expect
    .poll(async () => {
      const [info, cluster, ...next] = await boxes();
      if (!info || !cluster || next.some((rect) => !rect)) return false;
      const columns = new Set(
        [info, cluster, ...next].map((rect) => Math.round(rect.x)),
      );
      return (
        columns.size === 2 &&
        Math.abs(info.y - cluster.y) < 2 &&
        next.some(
          (rect) =>
            rect.y < Math.max(info.y + info.height, cluster.y + cluster.height),
        )
      );
    })
    .toBe(true);
  await page.setViewportSize({ width: 950, height: 1000 });
  await expect
    .poll(async () => {
      const rects = await boxes();
      return rects.every(
        (rect, index) =>
          Math.abs(rect.x - rects[0]!.x) < 2 &&
          (index === 0 ||
            rect.y >= rects[index - 1]!.y + rects[index - 1]!.height),
      );
    })
    .toBe(true);
  const overview = page.getByLabel("Daemon overview");
  for (const [width, height] of [
    [390, 740],
    [1450, 520],
  ]) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(() =>
        overview.evaluate((node) => {
          const scroll = node.parentElement!;
          scroll.scrollTop = scroll.scrollHeight;
          const last = Math.max(
            ...Array.from(
              node.children,
              (child) => child.getBoundingClientRect().bottom,
            ),
          );
          const gap = scroll.getBoundingClientRect().bottom - last;
          return Math.abs(gap - scroll.parentElement!.clientHeight * 0.3);
        }),
      )
      .toBeLessThan(1);
  }
});

test("daemon tables retain compact heights and keyboard navigation on a narrow pane", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto("/tests/fixtures/windows.html?daemon&process-pages");
  await page
    .getByRole("navigation", { name: "Workbench tools" })
    .getByRole("button", { name: "Daemon", exact: true })
    .click();
  await page
    .getByRole("navigation", { name: "Daemon management" })
    .getByRole("button", { name: "Processes", exact: true })
    .click();
  const grid = page.getByRole("grid", { name: "Processes" });
  const row = grid.getByRole("row").filter({ hasText: "Fixture process" });
  await expect(row).toBeVisible();
  const toolbar = page.getByRole("toolbar", { name: "Daemon", exact: true });
  for (const item of [
    toolbar,
    grid.locator("thead"),
    row,
    toolbar.locator("..").locator("footer"),
  ]) {
    await expect(item).toHaveCSS("height", "28px");
  }
  await row.press("Enter");
  const actions = page.getByRole("toolbar", { name: "Process actions" });
  const original = page.getByRole("tab", { name: "Daemon", exact: true });
  const tabs = page.getByRole("tab");
  let count = await tabs.count();
  const labels = actions.locator("button > span");
  const tree = actions.getByRole("button", {
    name: "Process tree",
    exact: true,
  });
  await expect(labels).toHaveCount(5);
  await expect(tree).toHaveAttribute("title", /Process tree/);
  await tree.focus();
  for (const width of [390, 1320, 390]) {
    await page.setViewportSize({ width, height: 760 });
    await expect(actions).toHaveCSS("height", "28px");
    await expect(actions.locator("button > span:visible")).toHaveCount(
      width === 390 ? 0 : 5,
    );
    await expect(actions.locator("button > svg:visible")).toHaveCount(5);
    await expect(tree).toBeFocused();
  }
  expect(
    await actions.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight,
    ),
  ).toBe(true);
  await expect(
    toolbar.getByRole("button", { name: "Process tree" }),
  ).toHaveCount(0);
  for (const [action, label, content] of [
    ["Process tree", "Child process tree", "Fixture child"],
    ["Resources in use", "Process resources in use", "Output pipe"],
    ["Sockets in use", "Process sockets in use", "127.0.0.1:9000"],
    ["Modules", "Process modules", "fixture.dylib"],
  ]) {
    const command = actions.getByRole("button", { name: action, exact: true });
    await expect(command).toHaveText(action);
    await command.click();
    await expect(tabs).toHaveCount(++count);
    await expect(
      page.getByRole("tab", { name: action + " · PID 4125", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    const table = page.getByRole("grid", { name: label });
    await expect(table).toContainText(content);
    if (action === "Resources in use") {
      const resource = table.getByRole("row").filter({ hasText: content });
      await resource.press("Space");
      await expect(resource).toHaveAttribute("aria-selected", "true");
      await page.getByRole("button", { name: "Close resource detail" }).click();
      await expect(resource).toHaveAttribute("aria-selected", "false");
    }
    await original.click();
    await expect(toolbar).toContainText("PID 4125");
    await expect(actions).toBeVisible();
  }
  await expect(
    page.getByRole("button", { name: "Kill process" }),
  ).toBeDisabled();
});

test("process detail keeps long code values readable and copies their exact text", async ({
  page,
}) => {
  const copied: string[] = [];
  await page.exposeFunction("recordCopy", (text: string) => {
    copied.push(text);
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: (
          window as unknown as { recordCopy: (text: string) => Promise<void> }
        ).recordCopy,
      },
    });
  });
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto("/tests/fixtures/windows.html?daemon&process-pages");
  await page
    .getByRole("navigation", { name: "Workbench tools" })
    .getByRole("button", { name: "Daemon", exact: true })
    .click();
  await page
    .getByRole("navigation", { name: "Daemon management" })
    .getByRole("button", { name: "Processes", exact: true })
    .click();
  await page
    .getByRole("row")
    .filter({ hasText: "Fixture process" })
    .press("Enter");
  const detail = page
    .getByRole("toolbar", { name: "Daemon", exact: true })
    .locator("..");
  await expect(detail.getByRole("separator")).toBeVisible();
  for (const [name, count] of [
    ["Process information", 8],
    ["Resource usage", 4],
  ] as const) {
    const section = detail
      .locator("section")
      .filter({ has: page.getByRole("heading", { name, exact: true }) });
    await expect(section.locator("dd code")).toHaveCount(count);
  }
  for (const [label, text] of [
    ["Copy command", "node --title=Fixture  process src/server.js"],
    ["Copy executable path", "/opt/runtime/bin/node"],
    [
      "Copy CWD",
      "/Users/fixture/Projects/a-long-working-directory-with-no-spaces-to-check-wrapping",
    ],
  ]) {
    const button = page.getByRole("button", { name: label, exact: true });
    const cell = detail.locator("dd").filter({ has: button });
    const code = cell.locator("code");
    expect(await code.textContent()).toBe(text);
    expect(await code.evaluate((el) => el.getClientRects().length)).toBe(1);
    if (label === "Copy CWD") {
      expect(
        await code.evaluate(
          (el) =>
            el.clientHeight > parseFloat(getComputedStyle(el).lineHeight) * 2,
        ),
      ).toBe(true);
    }
    expect(await cell.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    await button.click();
    await expect.poll(() => copied.at(-1)).toBe(text);
  }
});

for (const name of ["Overview", "Windows", "Processes"]) {
  test(`${name} preserves visible data through patches and daemon refresh`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 980, height: 540 });
    await page.goto("/tests/fixtures/windows.html?daemon&long-lists&legacy");
    await page
      .getByRole("navigation", { name: "Workbench tools" })
      .getByRole("button", { name: "Daemon", exact: true })
      .click();
    const cards = page.locator('[aria-label="Daemon management"]');
    await expect(cards).toContainText("100 processes");
    const overview = name === "Overview";
    const grid = page.getByRole("grid", { name });
    const viewport = grid.locator("..");
    async function checkRows(patched: boolean) {
      const windows = patched ? 103 : 104;
      const processes = patched ? 101 : 100;
      if (overview) {
        await expect(cards).toBeVisible();
        await expect(cards).toContainText(windows + " windows");
        await expect(cards).toContainText(processes + " processes");
      } else {
        await expect(grid.locator("tbody tr")).toHaveCount(
          name === "Windows" ? windows : processes,
        );
        expect(await viewport.evaluate((node) => node.scrollTop)).toBe(760);
      }
    }
    if (!overview) {
      await cards.getByRole("button", { name, exact: true }).click();
      await expect(grid.locator("tbody tr")).toHaveCount(
        name === "Windows" ? 104 : 100,
      );
      const gapError = await grid.evaluate((table) => {
        const scroll = table.parentElement!;
        scroll.scrollTop = scroll.scrollHeight;
        const gap =
          scroll.getBoundingClientRect().bottom -
          table.getBoundingClientRect().bottom;
        return Math.abs(gap - table.closest("section")!.clientHeight * 0.3);
      });
      expect(gapError).toBeLessThan(1);
      await viewport.evaluate((node) => (node.scrollTop = 760));
    }
    await page.evaluate(() =>
      (
        window as unknown as { daemonCountsFixture: { patch(): void } }
      ).daemonCountsFixture.patch(),
    );
    await checkRows(true);
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-ready")));
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
    await checkRows(true);
    await page.evaluate(() =>
      window.dispatchEvent(new Event("fixture-loading")),
    );
    if (overview)
      await expect(
        page.locator('[inert] [aria-label="Daemon management"]'),
      ).toBeVisible();
    else await expect(page.getByText(/Last snapshot/)).toBeVisible();
    await checkRows(true);
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-ready")));
    await checkRows(false);
  });
}

for (const name of ["Windows", "Processes"]) {
  test(`${name} detail retains scroll while live values change`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 400 });
    await page.goto("/tests/fixtures/windows.html?daemon&process-pages");
    await page
      .getByRole("navigation", { name: "Workbench tools" })
      .getByRole("button", { name: "Daemon", exact: true })
      .click();
    await page
      .getByRole("navigation", { name: "Daemon management" })
      .getByRole("button", { name, exact: true })
      .click();
    const windows = name === "Windows";
    await page
      .getByRole("row")
      .filter({
        hasText: windows ? "Untitled window (PID 4125)" : "Fixture process",
      })
      .press("Enter");
    const value = page
      .locator("dl > div")
      .filter({ has: page.getByText(windows ? "X" : "CPU", { exact: true }) })
      .locator("dd code");
    const scroll = page
      .getByRole("heading", {
        name: windows ? "Position and size" : "Resource usage",
      })
      .locator("../../..");
    const initial = windows ? "-132" : "0.00%";
    await expect(value).toHaveText(initial);
    await scroll.evaluate((node) => (node.scrollTop = 120));
    expect(await scroll.evaluate((node) => node.scrollTop)).toBe(120);
    for (const next of [34, 56]) {
      await page.evaluate(
        (n) =>
          (
            window as unknown as {
              daemonCountsFixture: { updateDetail(value: number): void };
            }
          ).daemonCountsFixture.updateDetail(n),
        next,
      );
      await expect(value).toHaveText(
        windows ? String(next) : next.toFixed(2) + "%",
      );
      expect(await scroll.evaluate((node) => node.scrollTop)).toBe(120);
    }
    await page.evaluate(() =>
      (
        window as unknown as {
          daemonCountsFixture: { endDetailStream(): void };
        }
      ).daemonCountsFixture.endDetailStream(),
    );
    await expect(value).toHaveText(initial);
    expect(await scroll.evaluate((node) => node.scrollTop)).toBe(120);
  });
}
