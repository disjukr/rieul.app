import {
  test as base,
  expect,
  type Page,
  type Locator,
} from "@playwright/test";

const fixture = "/tests/fixtures/shared-workbench.html";
const test = base.extend<{ diagnostics: string[] }>({
  diagnostics: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (
          message.text().includes("STRICT_") ||
          message.text().includes("REACTIVITY_HALTED")
        )
          errors.push(message.text().split("\n")[0]);
      });
      await use(errors);
      expect(errors).toEqual([]);
    },
    { auto: true },
  ],
});
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (localStorage.getItem("rieul.machines.v1")) return;
    localStorage.setItem(
      "rieul.machines.v1",
      JSON.stringify([
        {
          id: "A",
          name: "Studio",
          icon: "laptop",
          color: "blue",
          baseUrl: "https://a.invalid:9012",
          ...(location.search === "?defer-shell"
            ? { clientId: "fixture", clientSecret: "fixture" }
            : {}),
        },
        {
          id: "B",
          name: "Build",
          icon: "server",
          color: "teal",
          baseUrl: "https://b.invalid:9012",
        },
      ]),
    );
    localStorage.setItem(
      "rieul.expanded-machines.v1",
      JSON.stringify(["A", "B"]),
    );
  });
});

const button = (scope: Locator | Page, name: string) =>
  name === "Pane actions" || name === "Move pane"
    ? scope.getByRole("button", { name: /Pane \d+ actions/ })
    : name.startsWith("Close ")
      ? scope.getByTitle(name, { exact: true })
      : scope.getByRole("button", { name, exact: true });
const group = (page: Page, id: string) =>
  page.locator('[data-machine-group="' + id + '"]');
const item = (page: Page, name: string) =>
  page.getByRole("menuitem", {
    name: name.startsWith("Move to pane")
      ? new RegExp("^Move tab to pane " + name.slice(-1) + " · ")
      : name,
    exact: true,
  });
const activePane = (page: Page) => page.locator("[data-pane][data-focused]");
const calls = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { workbenchRequests: string[] }).workbenchRequests,
  );
const state = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("rieul.workbench.v2")!));

test("machine disclosures and metadata never replace a page, tool launches follow pane focus and persist together", async ({
  page,
}) => {
  await page.goto(fixture);
  const studio = group(page, "A"),
    build = group(page, "B");
  await expect(page.getByRole("tab")).toHaveCount(0);
  await button(studio, "Files menu").click();
  await item(page, "Trash").click();
  const trash = page.getByRole("tab", { name: "Trash" });
  await expect(trash).toHaveAttribute("title", "Studio · Trash");
  const firstPage = page.locator(
    `[data-page-id="${await trash.locator("[data-tab-id]").getAttribute("data-tab-id")}"]`,
  );
  await firstPage.evaluate((el) =>
    el.setAttribute("data-identity", "retained"),
  );
  await button(studio, "Studio").click();
  await expect(button(studio, "Files")).toHaveCount(0);
  await expect(button(build, "Files")).toBeVisible();
  await expect(trash).toHaveAttribute("aria-selected", "true");
  await button(build, "Daemon").click();
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect(
    page.getByRole("tab", { name: "Daemon" }),
  ).toHaveAccessibleDescription("Build");
  await button(studio, "Machine actions").click();
  await expect(item(page, "orange")).toHaveCount(0);
  await expect(
    page.getByRole("group", { name: "Icon", exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(trash.locator('[data-icon-source="placeholder"]')).toHaveCount(
    1,
  );
  await expect(firstPage).toHaveAttribute("data-identity", "retained");
  await button(page, "Split right").click();
  await expect(page.locator("[data-pane]")).toHaveCount(2);
  await button(activePane(page), "New tab").click();
  await item(page, "Change machine: Build").click();
  await item(page, "Studio").click();
  await item(page, "New Terminal Tab").click();
  await expect(
    activePane(page).getByRole("tab", { name: "Shell A" }),
  ).toBeVisible();
  await trash.click();
  await button(build, "Terminal menu").click();
  await item(page, "Shell B Default").click();
  const saved = await state(page);
  expect(saved.activePaneId).toBe(saved.panes[0].id);
  expect(saved.panes[0].tabs).toMatchObject([
    { machineId: "A", tool: "files", filesView: "trash" },
    { machineId: "B", tool: "daemon" },
    { machineId: "B", tool: "terminal", terminalLaunch: { command: "/bin/B" } },
  ]);
  expect(saved.panes[1].tabs).toMatchObject([
    { machineId: "B", tool: "daemon" },
    { machineId: "A", tool: "terminal", terminalLaunch: { command: "/bin/A" } },
  ]);
  await page.reload();
  await expect(page.getByRole("tab")).toHaveCount(5);
  await expect(trash.locator('[data-icon-source="placeholder"]')).toHaveCount(
    1,
  );
  await expect(button(studio, "Studio")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(
    activePane(page).getByRole("tab", { name: "Shell B" }),
  ).toHaveAttribute("aria-selected", "true");
});

test("add, pair and reconnect operate on their target without opening a tab or stealing pane focus", async ({
  page,
}) => {
  await page.goto(fixture);
  await button(group(page, "A"), "Daemon").click();
  const previous = await state(page);
  await button(page, "Add machine").click();
  await page.getByRole("textbox", { name: "Machine name" }).fill("Lab");
  await page.getByRole("textbox", { name: "Machine URL" }).fill("lab.invalid");
  await button(page, "Continue").click();
  const lab = button(page, "Lab");
  await expect(
    page.getByRole("dialog", { name: "Pair machine" }),
  ).toBeVisible();
  await button(page, "Skip").click();
  await expect(lab).toHaveAttribute("aria-expanded", "true");
  const id = await lab.getAttribute("data-machine-id");
  await button(group(page, "B"), "Machine actions").click();
  await item(page, "Reconnect").click();
  await button(group(page, "B"), "Machine actions").click();
  await item(page, "Pair").click();
  await expect
    .poll(() => calls(page))
    .toEqual([
      id + " https://lab.invalid:9012 pair",
      "B reconnect",
      "B https://b.invalid:9012 pair",
    ]);
  await button(page, "Skip").click();
  expect(await state(page)).toEqual(previous);
  await expect(page.getByRole("tab")).toHaveCount(1);
  await expect(
    group(page, "A").locator('[aria-current="page"]'),
  ).toHaveAttribute("aria-label", "Daemon");
});

test("the expand button follows rail hover and keyboard focus without shifting the logo or Add button", async ({
  page,
}) => {
  await page.goto(fixture);
  const collapse = button(page, "Collapse sidebar");
  const expand = button(page, "Expand sidebar");
  const add = button(page, "Add machine");
  const logo = page.locator('.app-rail [aria-label="Rieul"] img');
  const workbench = page.locator(".workbench");
  await collapse.click();
  await workbench.hover();
  await expect(expand).toHaveCSS("opacity", "0");
  // The controls already have their final size while the grid edge is still moving.
  await expect(page.locator(".app-shell")).not.toHaveClass(
    /machine-panel-transitioning/,
  );
  const initialLogo = await logo.boundingBox();
  const initialAdd = await add.boundingBox();
  await expect(add).toBeVisible();

  await button(page, "Studio").hover();
  await expect(expand).not.toHaveCSS("opacity", "0");
  const edge = (await workbench.boundingBox())!.x;
  await page.mouse.move(edge - 4, 330);
  await expect(expand).not.toHaveCSS("opacity", "0");
  await expand.hover();
  await expect(expand).toHaveCSS("opacity", "1");
  expect(await logo.boundingBox()).toEqual(initialLogo);
  expect(await add.boundingBox()).toEqual(initialAdd);

  await workbench.hover();
  await expect(expand).toHaveCSS("opacity", "0");
  await add.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(expand).toBeFocused();
  await expect(expand).not.toHaveCSS("opacity", "0");
  await page.keyboard.press("Enter");
  await expect(collapse).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(collapse).not.toHaveCSS("opacity", "0");
});

test.describe("touch sidebar", () => {
  test.use({ hasTouch: true });

  test("a tablet can expand the rail without hovering", async ({ page }) => {
    await page.goto(fixture);
    await button(page, "Collapse sidebar").tap();
    const expand = button(page, "Expand sidebar");
    await expect(expand).not.toHaveCSS("opacity", "0");
    await expand.tap();
    await expect(button(page, "Collapse sidebar")).toBeVisible();
  });
});

test("the compact rail opens a tool chooser without changing which machines are expanded", async ({
  page,
}) => {
  await page.goto(fixture);
  await button(page, "Build").click();
  await button(page, "Collapse sidebar").click();
  await button(page, "Build").click();
  const tools = page.getByRole("dialog", { name: "Build tools" });
  await button(tools, "Files menu").click();
  await item(page, "Root").click();
  await expect(tools).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveAttribute("title", /^Build · /);
  await button(page, "Expand sidebar").click();
  await expect(button(page, "Build")).toHaveAttribute("aria-expanded", "false");
  await expect(button(page, "Studio")).toHaveAttribute("aria-expanded", "true");
});

test("a late default shell only fills the requesting machine's surviving terminal", async ({
  page,
}) => {
  await page.goto(fixture + "?defer-shell");
  await button(page, "Collapse sidebar").click();
  const launch = async (machine: string, tool: string) => {
    await button(page, machine).click();
    const tools = page.getByRole("dialog", { name: machine + " tools" });
    await button(tools, tool).click();
  };
  await launch("Studio", "Terminal");
  await expect(page.getByText("Waiting for a shell on Studio…")).toBeVisible();
  await launch("Studio", "Terminal");
  await button(page, "Close Terminal").first().click();
  await launch("Build", "Daemon");
  await page.evaluate(() => window.dispatchEvent(new Event("publish-shell")));
  await expect(page.getByRole("tab", { name: "Shell A" })).toHaveCount(1);
  await expect(page.getByRole("tab", { name: "Daemon" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect((await state(page)).panes[0].tabs).toMatchObject([
    { machineId: "A", terminalLaunch: { command: "/bin/A" } },
    { machineId: "B", tool: "daemon" },
  ]);
  expect(await calls(page)).toEqual([]);
});

async function withSessions(page: Page) {
  await page.addInitScript(() => {
    const terminal = (id: string, machineId: string, session = "same") => ({
      id,
      machineId,
      tool: "terminal",
      title: id,
      terminalSessionId: session,
    });
    localStorage.setItem(
      "rieul.workbench.v2",
      JSON.stringify({
        activePaneId: "left",
        panes: [
          {
            id: "left",
            activeTabId: "a1",
            tabs: [
              terminal("a1", "A"),
              terminal("b1", "B"),
              terminal("a2", "A", "other"),
            ],
          },
          {
            id: "right",
            activeTabId: "a3",
            tabs: [
              terminal("a3", "A"),
              { id: "keep", machineId: "B", tool: "daemon", title: "Daemon" },
            ],
          },
        ],
        layout: {
          rootId: "root",
          nodes: {
            root: {
              type: "branch",
              id: "root",
              direction: "horizontal",
              children: ["l", "r"],
              ratios: [0.5, 0.5],
            },
            l: { type: "leaf", id: "l", paneId: "left" },
            r: { type: "leaf", id: "r", paneId: "right" },
          },
        },
      }),
    );
  });
  await page.goto(fixture);
  await expect(page.getByRole("tab")).toHaveCount(5);
}
test("Close sends one request per machine and session, preserving other views. Detach never closes the host session", async ({
  page,
}) => {
  await withSessions(page);
  await button(page, "Close b1").click();
  await expect
    .poll(() => calls(page))
    .toEqual(["B https://b.invalid:9012 close same"]);
  await button(page, "Close a1").click();
  await page
    .getByRole("tab", { name: "a2", exact: true })
    .click({ button: "right" });
  await item(page, "Detach").click();
  await expect(page.locator("[data-pane]")).toHaveCount(1);
  await button(page, "Close a3").click();
  await expect
    .poll(() => calls(page))
    .toEqual([
      "B https://b.invalid:9012 close same",
      "A https://a.invalid:9012 close same",
    ]);
  await button(page, "Close Daemon").click();
  await expect(page.locator(".workbench")).toHaveAttribute(
    "data-empty-workspace",
    "",
  );
  await expect(page.getByRole("tab")).toHaveCount(0);
});
test("closing a mixed pane routes each final terminal to its own daemon", async ({
  page,
}) => {
  await withSessions(page);
  await button(activePane(page), "Pane actions").click();
  await item(page, "Close pane").click();
  await expect
    .poll(async () => (await calls(page)).sort())
    .toEqual([
      "A https://a.invalid:9012 close other",
      "B https://b.invalid:9012 close same",
    ]);
  await expect(page.locator("[data-pane]")).toHaveCount(1);
  await expect(
    page.getByRole("tab", { name: "a3", exact: true }),
  ).toBeVisible();
});
test("removing a machine names the target, warns about unsaved work and detaches only its own tabs", async ({
  page,
}) => {
  await withSessions(page);
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("rieul.workbench.v2")!);
    saved.panes[0].tabs.push({
      id: "draft",
      tool: "files",
      title: "Draft",
      machineId: "A",
      dirty: true,
    });
    const key = "rieul.workbench.v2";
    localStorage.setItem(key, JSON.stringify(saved));
    dispatchEvent(
      new StorageEvent("storage", { key, storageArea: localStorage }),
    );
  });
  const before = await state(page);
  await button(group(page, "A"), "Machine actions").click();
  await item(page, "Delete").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Studio");
  await expect(dialog).toContainText("4 open tabs");
  await expect(dialog).toContainText("Unsaved changes in 1 tab");
  await button(dialog, "Cancel").click();
  expect(await state(page)).toEqual(before);
  await button(group(page, "A"), "Machine actions").click();
  await item(page, "Delete").click();
  await button(dialog, "Delete").click();
  await expect(group(page, "A")).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(2);
  expect((await state(page)).panes).toMatchObject([
    { tabs: [{ id: "b1" }] },
    { tabs: [{ id: "keep" }] },
  ]);
  expect(await calls(page)).toEqual([]);
});

test("a phone can split vertically and focus either visible pane without a picker", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(fixture);
  await button(group(page, "A"), "Daemon").click();
  await button(page, "Pane actions").click();
  await item(page, "Duplicate below").click();
  await button(page, "Back to app rail").click();
  await button(group(page, "B"), "Apps").click();
  const panes = page.locator("[data-pane]");
  await expect(page.getByRole("combobox", { name: "Switch pane" })).toHaveCount(
    0,
  );
  await expect(panes).toHaveCount(2);
  await expect(panes.first()).toBeInViewport({ ratio: 0.99 });
  await expect(panes.last()).toBeInViewport({ ratio: 0.99 });
  const top = (await panes.first().boundingBox())!;
  const bottom = (await panes.last().boundingBox())!;
  expect(top.width).toBe(390);
  expect(bottom.width).toBe(390);
  expect(top.y + top.height).toBeLessThan(bottom.y);
  const divider = page.getByRole("separator", { name: /Workspace · Split/ });
  await expect(divider).toHaveAttribute("aria-orientation", "horizontal");
  await divider.press("ArrowDown");
  await expect
    .poll(async () => (await panes.first().boundingBox())!.height)
    .toBeGreaterThan(top.height);
  const previous = await state(page);
  expect(top.y).toBe(0);
  const back = (await button(page, "Back to app rail").boundingBox())!;
  const handle = (await panes
    .first()
    .locator('button[aria-label$=" actions"]')
    .boundingBox())!;
  expect(handle.x).toBeGreaterThanOrEqual(back.x + back.width);
  await expect(panes.last()).toHaveAttribute("data-focused");
  await panes.first().getByRole("tab", { name: "Daemon" }).click();
  await expect(panes.first()).toHaveAttribute("data-focused");
  await expect(page.getByRole("tab", { name: "Apps" })).toBeInViewport();
  await button(panes.first(), "Pane actions").click();
  await expect(item(page, "Move to pane 2")).toHaveAccessibleName(/ · Apps$/);
  await expect(item(page, "Duplicate right")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1160, height: 750 });
  await expect(page.locator("[data-pane]:visible")).toHaveCount(2);
  expect((await state(page)).layout).toEqual(previous.layout);
});

test.describe("phone touch controls", () => {
  test.use({ isMobile: true, hasTouch: true });

  async function touchDrag(
    page: Page,
    handle: Locator,
    destination: { x: number; y: number },
    action: "move" | "resize",
  ) {
    const bounds = (await handle.boundingBox())!;
    const x = bounds.x + bounds.width / 2,
      y = bounds.y + bounds.height / 2;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });

    for (let step = 1; step <= 5; step++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          {
            x: x + ((destination.x - x) * step) / 5,
            y: y + ((destination.y - y) * step) / 5,
          },
        ],
      });
    }
    if (action === "resize") {
      // Keep the finger down until the divider has followed the final move.
      // Its last position also determines the compact header layout.
      await expect
        .poll(() =>
          handle.evaluate((element, { x, y }) => {
            const rect = element.getBoundingClientRect();
            return (
              rect.left <= x &&
              x < rect.right &&
              rect.top <= y &&
              y < rect.bottom
            );
          }, destination),
        )
        .toBe(true);
      // Lift at rest. Chromium 141 clears fling velocity after 80 ms of
      // stationary contact. A fling can consume the next tap on Linux.
      await page.waitForTimeout(100);
    }
    if (action === "move")
      await expect(
        page.locator(".workbench-pane-root [data-dragging]").first(),
      ).toBeVisible();
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await cdp.detach();
  }

  test("a phone can drag a column below its neighbor and open the menu on the first tap", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await withSessions(page);
    await page.locator(".workbench").scrollIntoViewIfNeeded();
    const left = page.locator('[data-pane="left"]');
    const right = page.locator('[data-pane="right"]');
    await expect(left).toBeInViewport({ ratio: 0.99 });
    const before = (await left.boundingBox())!;
    await touchDrag(
      page,
      button(right, "Move pane"),
      { x: before.x + before.width / 2, y: before.y + before.height - 24 },
      "move",
    );
    await expect(
      page.getByRole("separator", { name: /Workspace · Split/ }),
    ).toHaveAttribute("aria-orientation", "horizontal");
    const top = (await left.boundingBox())!;
    expect(top.y + top.height).toBeLessThan((await right.boundingBox())!.y);
    await button(right, "Pane actions").tap();
    await expect(item(page, "Move to pane 1")).toBeVisible();
    expect(await calls(page)).toEqual([]);
  });

  test("splitting a narrow phone column keeps the rightmost pane controls reachable", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await withSessions(page);
    await page.locator(".workbench").scrollIntoViewIfNeeded();
    const panes = page.locator("[data-pane]");
    const right = panes.last();
    await button(right, "Pane actions").tap();
    await item(page, "Duplicate right").tap();
    await expect(panes).toHaveCount(3);
    for (const name of ["Move pane", "New tab", "Split down", "Pane actions"]) {
      const control = button(right, name);
      await expect(control).toBeInViewport({ ratio: 0.99 });
      await control.tap({ trial: true });
    }
    await button(right, "Pane actions").tap();
    await expect(item(page, "Close pane")).toBeVisible();
  });

  test("restored columns keep their selected tabs, resize by touch and support moves", async ({
    page,
  }) => {
    await withSessions(page);
    const panes = page.locator("[data-pane]");
    const left = panes.first(),
      right = panes.last();
    const tab = page.getByRole("tab", { name: "a2", exact: true });
    await tab.tap();
    await right.getByRole("tab", { name: "Daemon" }).tap();
    const saved = await state(page);
    const original = page.locator('[data-page-id="a2"]');
    await original.evaluate((node) => node.setAttribute("data-retained", ""));
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(left).toBeInViewport({ ratio: 0.99 });
    await expect(right).toBeInViewport({ ratio: 0.99 });
    await expect(tab).toBeInViewport({ ratio: 0.98 });
    await expect(right.getByRole("tab", { name: "Daemon" })).toBeInViewport({
      ratio: 0.98,
    });
    await expect(button(page, "Move pane")).toHaveCount(2);
    const divider = page.getByRole("separator", { name: /Workspace · Split/ });
    await expect(divider).toHaveAttribute("aria-orientation", "vertical");
    const bounds = (await divider.boundingBox())!;
    const before = (await left.boundingBox())!;
    expect(before.x + before.width).toBeCloseTo(bounds.x, 1);
    expect((await right.boundingBox())!.x).toBeCloseTo(
      bounds.x + bounds.width,
      1,
    );
    expect((await state(page)).layout).toEqual(saved.layout);

    await touchDrag(
      page,
      divider,
      {
        x: bounds.x + bounds.width / 2 + 45,
        y: bounds.y + bounds.height / 2,
      },
      "resize",
    );
    await expect
      .poll(async () => (await left.boundingBox())!.width)
      .toBeGreaterThan(before.width + 30);
    await expect(tab).toBeInViewport({ ratio: 0.98 });
    const resized = await state(page);
    const actions = button(left, "Pane actions");
    await expect(actions).toBeInViewport({ ratio: 0.99 });
    await actions.tap();
    await expect(actions).toHaveAttribute("aria-expanded", "true");
    await item(page, "Move to pane 2").tap();
    await expect(
      page.locator('[data-pane-id="right"] [data-page-id="a2"]'),
    ).toHaveAttribute("data-retained", "");
    await expect(tab).toBeInViewport({ ratio: 0.98 });
    await expect(right.locator('[data-tab-id="a2"]')).toHaveAttribute(
      "data-tab-machine",
      "A",
    );
    await page.setViewportSize({ width: 1160, height: 750 });
    await expect(
      right.getByRole("tab", { name: "a2", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    expect((await state(page)).layout).toEqual(resized.layout);
    expect(await calls(page)).toEqual([]);

    await button(group(page, "A"), "Studio").focus();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator(".app-rail")).toBeInViewport({ ratio: 0.99 });
  });
});

test("menu moves keep the source page alive without cloning or closing its terminal", async ({
  page,
}) => {
  await withSessions(page);
  const original = page.locator('[data-page-id="a1"]');
  await original.evaluate((node) => {
    node.setAttribute("data-session", "still-mounted");
    node.firstElementChild!.setAttribute("data-original-tool", "");
  });
  await button(activePane(page), "Pane actions").click();
  await expect(item(page, "Move to pane 2")).toHaveAccessibleName(/ · a3$/);
  await item(page, "Move to pane 2").click();
  await expect(page.locator('[data-page-id="a1"]:visible')).toHaveAttribute(
    "data-session",
    "still-mounted",
  );
  await expect(activePane(page)).toHaveAttribute("data-pane", "right");
  await button(activePane(page), "Pane actions").click();
  await item(page, "Split right").click();
  await expect(page.locator("[data-pane]")).toHaveCount(3);
  await expect(page.locator('[data-page-id="a1"]:visible')).toHaveAttribute(
    "data-session",
    "still-mounted",
  );
  await expect(page.locator('[data-tab-id="a1"]')).toHaveAttribute(
    "data-tab-machine",
    "A",
  );
  await button(activePane(page), "Pane actions").click();
  await item(page, "Move to pane 1").click();
  await expect(page.locator("[data-pane]")).toHaveCount(2);
  await expect(activePane(page)).toHaveAttribute("data-pane", "left");
  await expect(page.locator('[data-page-id="a1"]:visible')).toHaveAttribute(
    "data-session",
    "still-mounted",
  );
  await expect(original.locator("[data-original-tool]")).toHaveCount(1);
  expect(await calls(page)).toEqual([]);
});

test("a missing machine stays unavailable without routing to a surviving host", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "rieul.workbench.v2",
      JSON.stringify({
        activePaneId: "only",
        panes: [
          {
            id: "only",
            activeTabId: "gone",
            tabs: [
              {
                id: "gone",
                machineId: "removed",
                tool: "terminal",
                title: "Detached",
                terminalSessionId: "same",
              },
            ],
          },
        ],
        layout: {
          rootId: "root",
          nodes: { root: { type: "leaf", id: "root", paneId: "only" } },
        },
      }),
    );
  });
  await page.goto(fixture);
  await expect(
    page.getByText(/Machine unavailable\. Close this tab/),
  ).toBeVisible();
  await button(page, "New tab").click();
  await expect(
    page.getByRole("menu", { name: "Choose machine" }),
  ).toBeVisible();
  await item(page, "Build").click();
  await item(page, "New Files Tab").click();
  await expect(page.locator('[data-tab-machine="B"]')).toHaveCount(1);
  await button(page, "Close Detached").click();
  expect(await calls(page)).toEqual([]);
});

test("keyboard users can launch a tool from the collapsed machine chooser", async ({
  page,
}) => {
  await page.goto(fixture);
  await button(page, "Collapse sidebar").click();
  const build = button(page, "Build");
  await build.focus();
  await page.keyboard.press("Enter");
  const tools = page.getByRole("dialog", { name: "Build tools" });
  await expect(tools).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(button(tools, "Machine actions")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(button(tools, "Daemon")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("tab", { name: "Daemon" }),
  ).toHaveAccessibleDescription("Build");
});

for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? "touch shell" : "mouse shell", () => {
    test.use({ hasTouch });
    test("compact controls align from the machine list to the active pane", async ({
      page,
    }) => {
      await page.setViewportSize({ width: hasTouch ? 390 : 1190, height: 800 });
      await page.goto(fixture);
      const studio = group(page, "A");
      const daemon = button(studio, "Daemon");
      const height = hasTouch ? "40px" : "28px";
      const shell = page.locator(".app-shell");
      await expect(shell).toHaveCSS("font-size", "14px");
      await expect(shell).toHaveCSS("font-weight", "400");
      for (const control of [
        button(studio, "Studio"),
        daemon,
        button(studio, "Files menu"),
        button(page, "Add machine"),
      ]) {
        await expect(control).toHaveCSS("height", height);
      }
      await daemon.focus();
      await page.keyboard.press("Enter");
      const pane = activePane(page);
      await expect(
        pane.locator("[role=presentation][data-selected]"),
      ).toHaveCSS("height", height);
      await expect(pane.locator(":scope > div").first()).toHaveCSS(
        "height",
        height,
      );
      await expect(pane.getByRole("tab", { selected: true })).toHaveCSS(
        "height",
        height,
      );
      await expect(pane.locator("[role=tab] + [title^=Close]")).toHaveCSS(
        "width",
        hasTouch ? "32px" : "22px",
      );
      await expect(button(pane, "New tab")).toHaveCSS("height", height);
      await expect(button(pane, "Pane actions")).toHaveCSS("height", height);
      expect(
        await page
          .locator(".workbench-pane-body")
          .evaluate((el) =>
            getComputedStyle(el).getPropertyValue("--iu-row-height"),
          ),
      ).toBe(
        await pane.evaluate((el) =>
          getComputedStyle(el).getPropertyValue("--iu-row-height"),
        ),
      );
      if (!hasTouch) {
        await button(page, "Collapse sidebar").click();
        await button(studio, "Studio").click();
        const tools = page.getByRole("dialog", { name: "Studio tools" });
        await expect(button(tools, "Machine actions")).toHaveCSS(
          "height",
          height,
        );
        await expect(button(tools, "Files")).toHaveCSS("height", height);
      }
    });
  });
}
