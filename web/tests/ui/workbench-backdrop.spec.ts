import { expect, test } from "@playwright/test";
import sharp from "sharp";

// Playwright CI runs against local fixtures on machines without a GPU.
test.use({ launchOptions: { args: ["--enable-unsafe-swiftshader"] } });

async function addMachineFixture(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    const machineId = "backdrop";
    const key = "rieul.workbench.v2";
    if (localStorage.getItem(key)) return;
    localStorage.setItem(
      "rieul.machines.v1",
      JSON.stringify([
        {
          id: machineId,
          name: "Fixture",
          baseUrl: "https://fixture.invalid:9012",
        },
      ]),
    );
    localStorage.setItem(
      key,
      JSON.stringify({
        activePaneId: "p1",
        panes: [
          {
            id: "p1",
            activeTabId: "t1",
            tabs: [{ id: "t1", machineId, tool: "daemon", title: "Daemon" }],
          },
          {
            id: "p2",
            activeTabId: "t2",
            tabs: [{ id: "t2", machineId, tool: "files", title: "Files" }],
          },
        ],
        layout: {
          rootId: "split",
          nodes: {
            split: {
              type: "branch",
              id: "split",
              direction: "horizontal",
              children: ["n1", "n2"],
              ratios: [0.5, 0.5],
            },
            n1: { type: "leaf", id: "n1", paneId: "p1" },
            n2: { type: "leaf", id: "n2", paneId: "p2" },
          },
        },
      }),
    );
  });
}

test("one glass sheet opens a rounded window over the procedural scene only when all tabs are closed", async ({
  page,
}, testInfo) => {
  await addMachineFixture(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");

  const art = page.locator(".app-wallpaper");
  const glass = page.locator(".app-glass");
  const opening = page.locator(".workbench-opening");
  const rail = page.locator(".app-rail");
  await expect(art).toHaveCount(1);
  await expect(art).toHaveCSS("pointer-events", "none");
  await expect(art.locator("canvas")).toHaveAttribute("data-rendered", "true");
  await expect(glass).toHaveCount(1);
  await expect(glass).toHaveCSS("pointer-events", "none");
  await expect(glass).toHaveCSS(
    "backdrop-filter",
    /blur\(8px\) brightness\(1\.7\)/,
  );
  await expect(glass).toHaveCSS("clip-path", "none");
  await expect(rail).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(rail).toHaveCSS("backdrop-filter", "none");
  await expect(
    rail.getByRole("button", { name: "Apps", exact: true }),
  ).toHaveCSS("color", await rail.evaluate((el) => getComputedStyle(el).color));
  await expect(page.locator("[data-pane]").first()).toHaveCSS(
    "backdrop-filter",
    "none",
  );

  await page
    .locator('[role="tab"]:has([data-tab-id="t1"]) + [title^="Close "]')
    .click();
  await expect(opening).toHaveCount(0);
  await page
    .locator('[role="tab"]:has([data-tab-id="t2"]) + [title^="Close "]')
    .click();
  await expect(opening).toBeVisible();
  await expect(opening).toHaveCSS("border-radius", "14px");
  await expect(glass).toHaveCSS("clip-path", /shape\(evenodd/);
  await expect(glass).toHaveCSS(
    "backdrop-filter",
    /blur\(8px\) brightness\(1\.7\)/,
  );
  await expect(art).toHaveCount(1);

  // Compare the actual composited pixels to the scene-only pixels. Both
  // sides of the rail boundary and the outside of the rounded corner
  // must retain the glass, while the scene is sharp inside the opening.
  const box = (await opening.boundingBox())!;
  const stage = (await page
    .locator(".app-shell > [data-content]")
    .boundingBox())!;
  expect(box).toEqual(stage);
  expect(box.y).toBe(6);
  expect(page.viewportSize()!.width - box.x - box.width).toBe(6);
  expect(page.viewportSize()!.height - box.y - box.height).toBe(6);
  const composite = await page.screenshot();
  await testInfo.attach("workbench-cutout", {
    body: composite,
    contentType: "image/png",
  });
  await glass.evaluate((node) => node.style.setProperty("display", "none"));
  const bare = await page.screenshot();
  await glass.evaluate((node) => node.style.removeProperty("display"));
  async function pixel(png: Buffer, x: number, y: number) {
    return sharp(png)
      .extract({ left: Math.floor(x), top: Math.floor(y), width: 1, height: 1 })
      .raw()
      .toBuffer();
  }
  for (const [x, y] of [
    [box.x - 21, box.y + 7],
    [box.x - 5, box.y + 7],
    [box.x + 2, box.y + 2],
  ]) {
    expect(await pixel(composite, x, y)).not.toEqual(await pixel(bare, x, y));
  }
  expect(await pixel(composite, box.x + 25, box.y + 25)).toEqual(
    await pixel(bare, box.x + 25, box.y + 25),
  );

  await rail.getByRole("button", { name: "Daemon", exact: true }).click();
  await expect(opening).toHaveCount(0);
  await expect(glass).toHaveCSS("clip-path", "none");
  await expect(
    page.getByRole("tab", { name: "Daemon", exact: true }),
  ).toBeVisible();
  await page.emulateMedia({ forcedColors: "active" });
  await expect(art).toBeHidden();
  await expect(glass).toBeHidden();
});

test("DockLayout owns the glass sheets and Screen and Terminal reveal the scene", async ({
  page,
}, testInfo) => {
  await addMachineFixture(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const rail = page.locator(".app-rail");
  const light = "rgba(255, 255, 255, 0.76)";
  const transparent = "rgba(0, 0, 0, 0)";
  const pane = page.locator('[data-pane="p1"]');
  await expect(rail).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(pane).toHaveCSS("background-color", transparent);
  await expect(
    page.locator('[role=tabpanel]:has([data-pane-id="p1"]):visible'),
  ).toHaveCSS("background-color", light);
  await expect(
    page.locator('[role=tabpanel]:has([data-pane-id="p2"]):visible'),
  ).toHaveCSS("background-color", light);
  await expect(page.locator('[data-pane="p2"]')).toHaveCSS("opacity", "1");
  await page.locator('[role="tab"]:has([data-tab-id="t1"])').click();
  await rail.getByRole("button", { name: "Apps", exact: true }).click();
  await expect(
    page.locator('[data-pane-id="p1"] [data-workbench-tool="apps"]'),
  ).toBeVisible();
  await expect(pane).toHaveCSS("background-color", transparent);
  await expect(
    page.locator('[role=tabpanel]:has([data-pane-id="p1"]):visible'),
  ).toHaveCSS("background-color", light);
  await expect(pane).toHaveCSS("backdrop-filter", "none");
  const sample = async (x: number, y: number) => {
    const pixels = await sharp(
      await page.screenshot({ clip: { x, y, width: 20, height: 20 } }),
    )
      .greyscale()
      .raw()
      .toBuffer();
    return pixels.reduce((sum, value) => sum + value, 0) / pixels.length;
  };
  const box = (await pane.boundingBox())!;
  const y = Math.floor(box.y + box.height - 110);
  const body = await sample(Math.floor(box.x + 24), y);
  const frame = await sample(Math.floor(box.x - 30), y);
  expect(body - frame).toBeGreaterThan(10);
  await testInfo.attach("rail-and-raised-panels", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  const tabBar = pane.locator(":scope > div").first();
  const paneBody = page.locator(
    '.workbench-pane-body[data-pane-id="p1"]:visible',
  );
  await expect(paneBody).toHaveCSS("border-top-left-radius", "0px");
  await expect(paneBody).toHaveCSS("border-top-right-radius", "0px");
  expect((await paneBody.boundingBox())!.y).toBeCloseTo(
    (await tabBar.boundingBox())!.y + (await tabBar.boundingBox())!.height,
    1,
  );
  await expect(tabBar).toHaveCSS("background-color", transparent);
  for (const tool of ["Screen", "Terminal"]) {
    await rail.getByRole("button", { name: tool, exact: true }).click();
    await expect(pane).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(
      page.locator('[role=tabpanel]:has([data-pane-id="p1"]):visible'),
    ).toHaveCSS("background-color", transparent);
    await expect(tabBar).toHaveCSS("background-color", transparent);
  }
});

test("Screen respects the outer frame and leaves internal split corners square", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1800, height: 800 });
  await addMachineFixture(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await page
    .locator(".app-rail")
    .getByRole("button", { name: "Screen", exact: true })
    .click();

  const stage = page.locator(
    '[data-pane-id="p1"] [data-workbench-clear-scene]:visible',
  );
  const glass = page.locator(".app-glass");
  await expect(stage).toHaveCSS("background-color", "rgba(0, 0, 0, 0.79)");
  await expect(glass).toHaveCSS("clip-path", /path\(evenodd/);
  const box = (await stage.boundingBox())!;
  const composed = await page.screenshot();
  await glass.evaluate((node) => node.style.setProperty("clip-path", "none"));
  const uncut = await page.screenshot();
  const sample = (image: Buffer, x: number) =>
    sharp(image)
      .extract({
        left: Math.floor(x),
        top: Math.floor(box.y + box.height - 2),
        width: 1,
        height: 1,
      })
      .raw()
      .toBuffer();
  const channelDifference = async (x: number) => {
    const [withClip, withoutClip] = await Promise.all([
      sample(composed, x),
      sample(uncut, x),
    ]);
    return Math.max(
      ...Array.from(withClip, (channel, i) =>
        Math.abs(channel - withoutClip[i]),
      ),
    );
  };

  // SwiftShader can round filtered pixels differently when the mask is present.
  const roundingTolerance = 1;
  expect(await channelDifference(box.x + 1)).toBeLessThanOrEqual(
    roundingTolerance,
  );
  expect(await channelDifference(box.x + box.width - 2)).toBeGreaterThan(
    roundingTolerance,
  );
  const center = box.x + box.width / 2;
  expect(await channelDifference(center)).toBeGreaterThan(roundingTolerance);
});

test("the procedural scene animates and stops changing under reduced motion", async ({
  page,
}) => {
  await addMachineFixture(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const canvas = page.locator(".app-wallpaper canvas");
  await expect(canvas).toHaveAttribute("data-rendered", "true");
  const glassClip = { x: 20, y: 365, width: 152, height: 246 };
  const luminance = async (area: typeof glassClip) =>
    sharp(await page.screenshot({ clip: area }))
      .greyscale()
      .raw()
      .toBuffer();
  const initial = await luminance(glassClip);
  await expect
    .poll(
      async () => {
        const frame = await luminance(glassClip);
        return (
          frame.reduce(
            (sum, value, index) => sum + Math.abs(value - initial[index]!),
            0,
          ) / frame.length
        );
      },
      { timeout: 12000 },
    )
    .toBeGreaterThan(0.65);
  await page
    .locator('[role="tab"]:has([data-tab-id="t1"]) + [title^="Close "]')
    .click();
  await page
    .locator('[role="tab"]:has([data-tab-id="t2"]) + [title^="Close "]')
    .click();
  const clip = { x: 440, y: 100, width: 240, height: 460 };
  const before = await page.screenshot({ clip });
  await expect
    .poll(async () => (await page.screenshot({ clip })).equals(before))
    .toBe(false);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  const stopped = await page.screenshot({ clip });
  await page.waitForTimeout(200);
  expect(await page.screenshot({ clip })).toEqual(stopped);
});

test("terminal reveals a sharp tinted scene without clearing its neighbor or pane chrome", async ({
  page,
}, testInfo) => {
  await addMachineFixture(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await page.locator('[role="tab"]:has([data-tab-id="t1"])').click();
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  const glass = page.locator(".app-glass");
  const terminal = page.locator(
    '[data-pane-id="p1"] [data-workbench-clear-scene]:visible',
  );
  await expect(terminal).toBeVisible();
  await expect(terminal).toHaveCSS("background-color", "rgba(0, 0, 0, 0.79)");
  await expect(terminal).toHaveCSS("backdrop-filter", "none");
  await expect(glass).toHaveCSS("clip-path", /path\(evenodd/);
  await expect(page.locator(".app-wallpaper canvas")).toHaveAttribute(
    "data-rendered",
    "true",
  );
  const body = (await terminal.boundingBox())!;
  const neighbor = (await page
    .locator('.workbench-pane-body[data-pane-id="p2"]:visible')
    .boundingBox())!;
  const composite = await page.screenshot();
  await testInfo.attach("terminal-and-light-pane", {
    body: composite,
    contentType: "image/png",
  });
  // Removing the glass from layout makes its ResizeObserver clear the
  // terminal cutout and restores the pane backdrop during the comparison.
  await glass.evaluate((node) =>
    node.style.setProperty("visibility", "hidden"),
  );
  const bare = await page.screenshot();
  await glass.evaluate((node) => node.style.removeProperty("visibility"));
  const pixel = (image: Buffer, x: number, y: number) =>
    sharp(image)
      .extract({ left: Math.floor(x), top: Math.floor(y), width: 1, height: 1 })
      .raw()
      .toBuffer();
  const sample = async (x: number, y: number) => ({
    composite: await pixel(composite, x, y),
    bare: await pixel(bare, x, y),
  });
  const within = await sample(body.x + 30, body.y + 18);
  expect(within.composite).toEqual(within.bare);
  const corner = await sample(body.x + 2, body.y + body.height - 3);
  expect(corner.composite).not.toEqual(corner.bare);
  const chrome = await sample(body.x + body.width - 90, body.y - 8);
  expect(chrome.composite).not.toEqual(chrome.bare);
  const nextPane = await sample(neighbor.x + 30, neighbor.y + 18);
  expect(nextPane.composite).not.toEqual(nextPane.bare);
  await expect(
    page.locator('[role=tabpanel]:has([data-pane-id="p2"]):visible'),
  ).toHaveCSS("background-color", "rgba(255, 255, 255, 0.76)");
  const gutter = await sample(neighbor.x - 5, neighbor.y + 18);
  expect(gutter.composite).not.toEqual(gutter.bare);

  await page.locator('[role="tab"]:has([data-tab-id="t1"])').click();
  await expect(glass).toHaveCSS("clip-path", "none");

  await page.getByRole("button", { name: "Screen", exact: true }).click();
  const screenStage = page.getByRole("navigation", {
    name: "Displays",
    exact: true,
  });
  await expect(screenStage).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0.79)",
  );
  await expect(screenStage).toHaveCSS("backdrop-filter", "none");
  await expect(glass).toHaveCSS("clip-path", /path\(evenodd/);
});

test("mobile workspace keeps the wallpaper fixed across the rail and workbench pages", async ({
  page,
}) => {
  await addMachineFixture(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const art = page.locator(".app-wallpaper");
  const rail = page.locator(".app-rail");
  const shell = page.locator(".app-shell");
  const workbench = page.locator(".workbench");
  const before = await art.boundingBox();
  expect(before).toMatchObject({ x: 0, width: 390, height: 844 });
  await expect(rail).toBeInViewport({ ratio: 0.99 });
  await expect(workbench).not.toBeInViewport();
  // Freeze a mid-swipe position: the two pages should share a single edge,
  // even when the active tool shows the wallpaper through its background.
  await shell.evaluate((node) => {
    node.style.setProperty("scroll-snap-type", "none", "important");
    node.scrollLeft = node.clientWidth / 2;
  });
  const midRail = (await rail.boundingBox())!;
  const midWorkbench = (await workbench.boundingBox())!;
  expect(midRail.x).toBe(-195);
  expect(midRail.x + midRail.width).toBe(midWorkbench.x);
  expect(midWorkbench.x).toBe(195);
  expect(await art.boundingBox()).toEqual(before);
  await shell.evaluate((node) => {
    node.scrollLeft = 0;
    node.style.removeProperty("scroll-snap-type");
  });

  await rail.getByRole("button", { name: "Daemon", exact: true }).click();
  await expect.poll(() => shell.evaluate((node) => node.scrollLeft)).toBe(390);
  await expect(rail).not.toBeInViewport();
  await expect(workbench).toBeInViewport({ ratio: 0.99 });
  expect(await art.boundingBox()).toEqual(before);
  await expect(page.locator(".workbench")).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  await expect(
    page.getByRole("button", { name: "Back to app rail" }),
  ).toBeInViewport();
  // Leave the workbench empty while it is snapped into the viewport.
  await page.locator("[role=tab] + [title^=Close]").first().click();
  await page.locator("[role=tab] + [title^=Close]").first().click();
  await page.locator("[role=tab] + [title^=Close]").first().click();
  const opening = page.locator(".workbench-opening");
  await expect(opening).toBeInViewport();
  expect(await opening.boundingBox()).toMatchObject({
    x: 10,
    y: 10,
    width: 370,
  });
  expect((await page.locator(".app-glass").boundingBox())?.width).toBe(780);
  await page.getByRole("button", { name: "Back to app rail" }).click();
  await expect.poll(() => shell.evaluate((node) => node.scrollLeft)).toBe(0);
  await expect(rail).toBeInViewport({ ratio: 0.99 });
  await expect(workbench).not.toBeInViewport();
});

test("mobile Screen returns to the rail by swiping or tapping the Back button", async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });
  try {
    const page = await context.newPage();
    await addMachineFixture(page);
    await page.goto("/");
    const rail = page.locator(".app-rail");
    const back = page.getByRole("button", { name: "Back to app rail" });
    const scroll = () =>
      page.locator(".app-shell").evaluate((shell) => shell.scrollLeft);
    await rail.getByRole("button", { name: "Screen", exact: true }).tap();
    await expect.poll(scroll).toBe(390);
    await expect(
      page.locator('[data-workbench-tool="desktop"]:visible'),
    ).toHaveCount(1);

    const cdp = await context.newCDPSession(page);
    const bounds = (await back.boundingBox())!;
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    for (let i = 1; i <= 15; i++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: x + i * 20, y }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect.poll(scroll).toBe(0);
    await expect(
      rail.getByRole("button", { name: "Fixture", exact: true }),
    ).toBeFocused();
    expect((await page.locator(".app-wallpaper").boundingBox())?.x).toBe(0);

    await cdp.detach();
    await rail
      .getByRole("button", { name: "Screen", exact: true })
      .press("Enter");
    await expect.poll(scroll).toBe(390);
    await back.tap();
    await expect.poll(scroll).toBe(0);
  } finally {
    await context.close();
  }
});

test("mobile launch and Back move keyboard focus to the destination", async ({
  page,
}) => {
  await addMachineFixture(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const rail = page.locator(".app-rail");
  const back = page.getByRole("button", { name: "Back to app rail" });
  const shell = page.locator(".app-shell");
  const scroll = () => shell.evaluate((node) => node.scrollLeft);
  await rail
    .getByRole("button", { name: "Screen", exact: true })
    .press("Enter");
  await expect.poll(scroll).toBe(390);
  await expect(back).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator(".workbench :focus")).toBeInViewport();
  await expect.poll(scroll).toBe(390);

  await back.press("Enter");
  await expect.poll(scroll).toBe(0);
  await expect(
    rail.getByRole("button", { name: "Fixture", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(rail.locator(":focus")).toBeInViewport();
  await expect.poll(scroll).toBe(0);
});

test("machine setup does not put wallpaper behind the form", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Add machine" }),
  ).toBeVisible();
  await expect(
    page.locator(".app-wallpaper, .app-glass, .workbench-opening"),
  ).toHaveCount(0);
});

test.describe("high-density wallpaper", () => {
  test.use({ deviceScaleFactor: 2, viewport: { width: 1120, height: 700 } });

  test("uses physical pixels and resizes even with reduced motion", async ({
    page,
  }) => {
    await addMachineFixture(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");

    const canvas = page.locator(".app-wallpaper canvas");
    await expect(canvas).toHaveAttribute("data-rendered", "true");
    await expect(canvas).toHaveAttribute("width", "2240");
    await expect(canvas).toHaveAttribute("height", "1400");
    await page.setViewportSize({ width: 980, height: 640 });
    await expect(canvas).toHaveAttribute("width", "1960");
    await expect(canvas).toHaveAttribute("height", "1280");
  });
});
