import type {} from "../fixtures/cluster-lifetime.tsx";
import { expect, test, type Page } from "@playwright/test";
const key = "rieul.workbench.v2";
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "WebTransport", {
      configurable: true,
      value: class {
        constructor() {
          throw new Error("offline fixture");
        }
      },
    });
    // Reload checks must retain the state written by the app.
    if (localStorage.getItem("rieul.workbench.v2")) return;
    localStorage.setItem(
      "rieul.machines.v1",
      JSON.stringify([
        { id: "A", name: "Fixture A", baseUrl: "https://a.invalid:9012" },
      ]),
    );
    localStorage.setItem(
      "rieul.workbench.v2",
      JSON.stringify({
        activePaneId: "p1",
        panes: [
          {
            id: "p1",
            activeTabId: "t1",
            tabs: [
              { id: "t1", machineId: "A", tool: "files", title: "Root" },
              { id: "t2", machineId: "A", tool: "daemon", title: "Daemon" },
            ],
          },
          {
            id: "p2",
            activeTabId: "t3",
            tabs: [{ id: "t3", machineId: "A", tool: "files", title: "Root" }],
          },
        ],
        layout: {
          rootId: "root",
          nodes: {
            root: {
              type: "branch",
              id: "root",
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
});
async function state(page: Page) {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), key);
}
test("new tab button stays clear of the tab scroller and blends into the header", async ({
  page,
}) => {
  await page.goto("/");
  const pane = page.locator('[data-pane="p1"]');
  const button = pane.getByRole("button", { name: "New tab", exact: true });
  await expect(button).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(button.locator("..")).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  await button.click();
  await expect(
    page.getByRole("menuitem", { name: "New Daemon Tab" }),
  ).toBeVisible();
  await page.getByRole("menuitem", { name: "New Daemon Tab" }).click();
  await page.setViewportSize({ width: 980, height: 680 });
  for (let i = 0; i < 5; i++) {
    await page.getByRole("button", { name: "Daemon", exact: true }).click();
  }
  const strip = pane.getByRole("tablist").first();
  await expect
    .poll(() => strip.evaluate((node) => node.scrollWidth > node.clientWidth))
    .toBe(true);
  const tabsBox = (await strip.boundingBox())!;
  const buttonBox = (await button.boundingBox())!;
  expect(tabsBox.x + tabsBox.width).toBeLessThanOrEqual(buttonBox.x);
  await button.click();
  await expect(
    page.getByRole("menuitem", { name: "New Files Tab" }),
  ).toBeVisible();
});
test("closing every tab leaves a blank workbench after reload and the rail opens a new tab", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .locator('[role="tab"]:has([data-tab-id="t3"]) + [title^="Close "]')
    .click();
  await page
    .locator('[role="tab"]:has([data-tab-id="t2"]) + [title^="Close "]')
    .click();
  await page
    .locator('[role="tab"]:has([data-tab-id="t1"]) + [title^="Close "]')
    .click();
  const rail = page.getByRole("navigation", { name: "Workbench tools" });
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(page.locator("[data-pane]")).toBeHidden();
  expect((await state(page)).panes).toMatchObject([
    { id: "p1", tabs: [], activeTabId: "" },
  ]);

  await page.reload();
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(page.locator("[data-pane]")).toBeHidden();
  await rail.getByRole("button", { name: "Daemon", exact: true }).click();
  await expect(
    page.getByRole("tab", { name: "Daemon", exact: true }),
  ).toBeVisible();
});

test("rail tools and variants always open new tabs in the focused pane", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator('[role="tab"]:has([data-tab-id="t3"])').click();
  const rail = page.getByRole("navigation", { name: "Workbench tools" });
  for (let index = 0; index < 2; index++) {
    await rail.getByRole("button", { name: "Files menu" }).click();
    await page.getByRole("menuitem", { name: "Home", exact: true }).click();
  }
  for (const name of [
    "Daemon",
    "Daemon",
    "Apps",
    "Apps",
    "Files",
    "Files",
    "Screen",
    "Screen",
    "Terminal",
    "Terminal",
  ]) {
    await rail.getByRole("button", { name, exact: true }).click();
  }
  const saved = await state(page);
  expect(saved.activePaneId).toBe("p2");
  expect(saved.panes[0].tabs.map((tab: { id: string }) => tab.id)).toEqual([
    "t1",
    "t2",
  ]);
  expect(saved.panes[1].tabs.map((tab: { tool: string }) => tab.tool)).toEqual([
    "files",
    "files",
    "files",
    "daemon",
    "daemon",
    "apps",
    "apps",
    "files",
    "files",
    "desktop",
    "desktop",
    "terminal",
    "terminal",
  ]);
  expect(saved.panes[1].tabs.slice(1, 3)).toMatchObject([
    { filesView: "home" },
    { filesView: "home" },
  ]);
  const ids = saved.panes[1].tabs.map((tab: { id: string }) => tab.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(saved.panes[1].activeTabId).toBe(ids.at(-1));
});

test("pointer tab reorder and cross-pane drop use final pointer coordinates and preserve mounted tab DOM", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "warning" && m.text().includes("STRICT_"))
      errors.push(m.text());
  });
  await page.goto("/");
  const first = page.locator('[role="tab"]:has([data-tab-id="t1"])');
  const second = page.locator('[role="tab"]:has([data-tab-id="t2"])');
  await expect(first).toBeVisible();
  await first.evaluate(
    (el) => ((el as HTMLElement).dataset.identity = "retained"),
  );
  const a = (await first.boundingBox())!,
    b = (await second.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width - 2, b.y + b.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () =>
      (await state(page)).panes[0].tabs.map((t: { id: string }) => t.id),
    )
    .toEqual(["t2", "t1"]);
  await expect(first).toHaveAttribute("data-identity", "retained");
  const pageNode = page.locator('[data-page-id="t1"]');
  await pageNode.evaluate((el) => el.setAttribute("data-identity", "retained"));
  const target = page.locator('[role="tab"]:has([data-tab-id="t3"])');
  const c = (await first.boundingBox())!,
    d = (await target.boundingBox())!;
  await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2);
  await page.mouse.down();
  await page.mouse.move(d.x + 2, d.y + d.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () =>
      (await state(page)).panes[1].tabs.map((t: { id: string }) => t.id),
    )
    .toEqual(["t1", "t3"]);
  await expect(
    page.locator('[data-pane-id="p2"] [data-page-id="t1"]'),
  ).toHaveAttribute("data-identity", "retained");
  expect(errors).toEqual([]);
});
test("touch drag moves tabs and pointer plus keyboard resizing preserve layout ratios", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "warning" && m.text().includes("STRICT_"))
      errors.push(m.text());
  });
  await page.goto("/");
  const first = page.locator('[role="tab"]:has([data-tab-id="t1"])');
  const second = page.locator('[role="tab"]:has([data-tab-id="t2"])');
  await expect(first).toBeVisible();
  const a = (await first.boundingBox())!,
    b = (await second.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: a.x + 10, y: a.y + 10 }],
  });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: b.x + b.width - 2, y: b.y + b.height / 2 }],
  });
  await expect(
    page.locator(".workbench-pane-root [data-dragging]").first(),
  ).toBeVisible();
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await cdp.detach();
  await expect
    .poll(async () =>
      (await state(page)).panes[0].tabs.map((t: { id: string }) => t.id),
    )
    .toEqual(["t2", "t1"]);
  await expect(
    page.locator(".workbench-pane-root [data-dragging]"),
  ).toHaveCount(0);
  const divider = page.getByRole("separator", { name: /Workspace · Split/ });
  const r = (await divider.boundingBox())!;
  await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
  await page.mouse.down();
  await page.mouse.move(r.x + 45, r.y + r.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () => (await state(page)).layout.nodes.root.ratios[0])
    .toBeGreaterThan(0.5);
  const before = (await state(page)).layout.nodes.root.ratios[0];
  await divider.focus();
  await divider.press("ArrowLeft");
  await expect
    .poll(async () => (await state(page)).layout.nodes.root.ratios[0])
    .toBeLessThan(before);
  const ratios = (await state(page)).layout.nodes.root.ratios;
  expect(ratios[0] + ratios[1]).toBeCloseTo(1);
  expect(errors).toEqual([]);
});

test("body edge drops create a pane, whole pane movement preserves tabs, and Escape cancels pending drag", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  const tab = page.locator('[role="tab"]:has([data-tab-id="t1"])');
  await expect(tab).toBeVisible();
  const source = (await tab.boundingBox())!,
    pane = (await page.locator('[data-pane="p2"]').boundingBox())!;
  await page.mouse.move(source.x + 15, source.y + 10);
  await page.mouse.down();
  await page.mouse.move(pane.x + pane.width - 15, pane.y + pane.height / 2, {
    steps: 5,
  });
  await page.mouse.up();
  await expect.poll(async () => (await state(page)).panes.length).toBe(3);
  const newPane = (await state(page)).panes.find(
    (p: { tabs: { id: string }[] }) => p.tabs.some((t) => t.id === "t1"),
  );
  expect(newPane.id).not.toBe("p1");
  const moving = page.locator(
    `[data-pane="${newPane.id}"] button[aria-label$=" actions"]`,
  );
  const handle = (await moving.boundingBox())!;
  const destination = (await page.locator('[data-pane="p1"]').boundingBox())!;
  const previous = JSON.stringify((await state(page)).layout);
  await page.mouse.move(
    handle.x + handle.width / 2,
    handle.y + handle.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    destination.x + destination.width / 2,
    destination.y + destination.height - 20,
    { steps: 5 },
  );
  await page.mouse.up();
  await expect
    .poll(async () => JSON.stringify((await state(page)).layout))
    .not.toBe(previous);
  expect(
    (await state(page)).panes.find((p: { id: string }) => p.id === newPane.id)
      .tabs[0].id,
  ).toBe("t1");
  const updated = (await tab.boundingBox())!;
  const before = JSON.stringify((await state(page)).layout);
  await page.mouse.move(updated.x + 15, updated.y + 10);
  await page.mouse.down();
  await page.mouse.move(updated.x + 30, updated.y + 10);
  await expect(
    page.locator(".workbench-pane-root [data-dragging]").first(),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(
    page.locator(".workbench-pane-root [data-dragging]"),
  ).toHaveCount(0);
  expect(JSON.stringify((await state(page)).layout)).toBe(before);
  expect(errors).toEqual([]);
});

test("saved agent tabs remain readable and closable without agent entry points", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await page.evaluate(() => {
    const key = "rieul.workbench.v2";
    const saved = JSON.parse(localStorage.getItem(key)!);
    saved.panes[0].tabs[0] = {
      id: "t1",
      machineId: "A",
      tool: "agent",
      title: "Saved session",
      agentSessionId: "keep-session",
    };
    localStorage.setItem(key, JSON.stringify(saved));
  });
  await page.reload();
  await expect(
    page.getByText(
      "This saved tab is no longer available. Close it or open another tool.",
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Agent", exact: true }),
  ).toHaveCount(0);
  const saved = await state(page);
  expect(saved.panes[0].tabs[0].agentSessionId).toBe("keep-session");
  await page.getByTitle("Close Saved session", { exact: true }).click();
  await expect(
    page.getByText(
      "This saved tab is no longer available. Close it or open another tool.",
    ),
  ).toHaveCount(0);
  await page.reload();
  await expect(
    page.getByRole("tab", { name: "Daemon", exact: true }),
  ).toBeVisible();
  expect(
    (await state(page)).panes
      .flatMap((pane: { tabs: { id: string }[] }) => pane.tabs)
      .some((tab: { id: string }) => tab.id === "t1"),
  ).toBe(false);
  await expect(
    page.getByText(
      "This saved tab is no longer available. Close it or open another tool.",
    ),
  ).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("cluster refresh and machine metadata preserve selected workbench DOM and focus", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/cluster-lifetime.html");
  const tab = page.locator('[role="tab"]:has([data-tab-id="t1"])');
  await expect(tab).toBeVisible();
  await tab.evaluate(
    (el) => ((el as HTMLElement).dataset.identity = "retained"),
  );
  await page.bringToFront();
  await tab.focus();
  for (let i = 0; i < 3; i++) {
    await page.evaluate(async () => {
      await window.clusterFixture.poll();
      await new Promise(requestAnimationFrame);
    });
    await expect(tab).toHaveAttribute("data-identity", "retained");
    await expect(tab).toBeFocused();
  }
  const connections = page.locator("[data-machine-group] [data-phase]");
  await expect(connections).toHaveCount(2);
  await connections
    .first()
    .evaluate((el) => ((el as HTMLElement).dataset.identity = "connection"));
  // An unsubmitted path is component-local state, not restored from storage.
  const path = page.locator('[data-pane-id="p1"] div[aria-label="Path"]');
  await path.dispatchEvent("mousedown", { button: 0 });
  const draft = page.locator('[data-pane-id="p1"] input[aria-label="Path"]');
  await draft.fill("/unsubmitted-fixture-path");
  await page.evaluate(() => window.clusterFixture.rename());
  await expect(tab).toHaveAttribute("data-identity", "retained");
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue("/unsubmitted-fixture-path");
  await expect(connections.first()).toHaveAttribute(
    "data-identity",
    "connection",
  );
  await page.evaluate(async () => {
    await window.clusterFixture.removeMember();
    await window.clusterFixture.poll();
  });
  // The departed member keeps its own shortcut while local access is verified.
  await expect(connections).toHaveCount(2);
  const membership = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("rieul.machines.v1")!),
  );
  expect(
    membership.filter((m: { cluster?: unknown }) => m.cluster),
  ).toHaveLength(1);
  expect(
    membership.filter((m: { detached?: unknown }) => m.detached),
  ).toHaveLength(1);
  await expect(draft).toHaveValue("/unsubmitted-fixture-path");
  await expect(connections.first()).toHaveAttribute(
    "data-identity",
    "connection",
  );
  await expect(tab).toHaveAttribute("data-identity", "retained");
});

test("mobile device list keeps the direct pairing instead of its cluster duplicate", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/tests/fixtures/cluster-lifetime.html");
  const devices = page.getByRole("navigation", { name: "Machines" });
  const discovered = devices.getByRole("button", {
    name: "member",
    exact: true,
  });
  const fullName = devices.getByRole("button", {
    name: "member.test",
    exact: true,
  });
  await expect(devices).toBeVisible();
  await page.evaluate(() => window.clusterFixture.poll());
  await expect(discovered).toBeVisible();
  await expect(fullName).toHaveCount(0);
  await page.evaluate(async () => {
    window.clusterFixture.addExistingPairing();
    await window.clusterFixture.poll();
  });
  const direct = devices.getByRole("button", {
    name: "My Windows PC",
    exact: true,
  });
  await expect(direct).toBeVisible();
  await expect(discovered).toHaveCount(0);
  await expect(fullName).toHaveCount(0);
  await direct.click();
  await expect(direct).toHaveAttribute("aria-expanded", "false");
});

for (const mode of ["valid", "bad-key"] as const) {
  test(`mobile pairing recovery through the existing cluster: ${mode}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/tests/fixtures/cluster-lifetime.html?recovery=${mode}`);
    await page.getByRole("tab", { name: "Daemon", exact: true }).click();
    const rejected = page.getByText("Pairing expired or was revoked.");
    await expect(rejected).toBeVisible();
    await page.evaluate(() => window.clusterFixture.poll());
    await expect
      .poll(() =>
        page.evaluate(
          () => window.clusterFixture.recoveryMetrics()?.challenges,
        ),
      )
      .toBe(1);
    if (mode === "valid") {
      await expect(rejected).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: /Connection: Daemon ready/ }),
      ).toBeVisible();
    } else {
      await expect(rejected).toBeVisible();
    }
    expect(
      await page.evaluate(
        () => window.clusterFixture.recoveryMetrics()?.proofRequests,
      ),
    ).toBe(mode === "valid" ? 1 : 0);
    expect(
      await page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("rieul.workbench.v2")!).panes[0]
            .tabs[0].machineId,
      ),
    ).toBe("A");
    if (mode === "bad-key") {
      await page
        .getByRole("button", { name: "Pair again", exact: true })
        .click();
      await expect(
        page.getByRole("dialog", { name: "Pair machine" }),
      ).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(
            () => window.clusterFixture.recoveryMetrics()?.localPairings,
          ),
        )
        .toBe(1);
    }
  });
}

for (const mode of ["valid", "bad-key", "different-port"] as const) {
  test(`Add machine reuses a saved cluster route only at the signed origin: ${mode}`, async ({
    page,
  }) => {
    // A rejected server identity puts the new shortcut offline. Hold the
    // reconnect timer until we have observed the very first attempt.
    if (mode === "bad-key") {
      const now = Date.now();
      await page.clock.install({ time: now });
      await page.clock.pauseAt(now + 1000);
    }
    await page.goto(`/tests/fixtures/cluster-lifetime.html?recovery=${mode}`);
    await page.waitForFunction(() => !!window.clusterFixture);
    await page.evaluate(() => window.clusterFixture.removeSelectedShortcut());
    const url = page.getByRole("textbox", { name: "Machine URL" });
    await url.fill(
      mode === "different-port"
        ? "https://member.test:9012"
        : "https://member.test:443",
    );
    await page.getByRole("button", { name: "Continue", exact: true }).click();

    const pairing = page.getByRole("dialog", { name: "Pair machine" });
    if (mode === "different-port") {
      await expect(pairing).toBeVisible();
    } else {
      await expect
        .poll(() =>
          page.evaluate(
            () => window.clusterFixture.recoveryMetrics()?.challenges,
          ),
        )
        .toBe(1);
      await expect(pairing).toHaveCount(0);
      if (mode === "valid")
        await expect(
          page.getByRole("button", { name: /Connection: Daemon ready/ }),
        ).toBeVisible();
    }

    const result = await page.evaluate(() => {
      const id = JSON.parse(
        localStorage.getItem("rieul.expanded-machines.v1")!,
      ).at(-1);
      return {
        machine: JSON.parse(localStorage.getItem("rieul.machines.v1")!).find(
          (m: { id: string }) => m.id === id,
        ),
        counts: window.clusterFixture.recoveryMetrics(),
      };
    });
    expect(result.machine?.clientSecret).toBeUndefined();
    expect(result.machine?.cluster?.admissionId).toBe(
      mode === "different-port" ? undefined : "03".repeat(32),
    );
    expect(result.counts).toMatchObject({
      challenges: mode === "different-port" ? 0 : 1,
      proofRequests: mode === "valid" ? 1 : 0,
      localPairings: 0,
    });
    if (mode === "bad-key") {
      await expect(
        page.getByRole("button", { name: /Connection: Daemon unavailable/ }),
      ).toBeVisible();
      // New shortcuts have no open tab. Their first retry is in 1.5–3s.
      await page.clock.fastForward(1499);
      expect(
        await page.evaluate(
          () => window.clusterFixture.recoveryMetrics()?.challenges,
        ),
      ).toBe(1);
      await page.clock.fastForward(1501);
      await expect
        .poll(() =>
          page.evaluate(() => window.clusterFixture.recoveryMetrics()),
        )
        .toMatchObject({ challenges: 2, proofRequests: 0, localPairings: 0 });
      await expect(pairing).toHaveCount(0);
    }
  });
}

test("a signed detached daemon reconnects with its original browser key on the same shortcut", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/cluster-lifetime.html?recovery=detached");
  await page.getByRole("tab", { name: "Daemon", exact: true }).click();
  await expect(page.getByText("Pairing expired or was revoked.")).toBeVisible();
  await page.evaluate(() => window.clusterFixture.poll());
  await expect(
    page.getByRole("button", { name: /Connection: Daemon ready/ }),
  ).toBeVisible();
  const result = await page.evaluate(() => ({
    machines: JSON.parse(localStorage.getItem("rieul.machines.v1")!),
    counts: window.clusterFixture.recoveryMetrics(),
  }));
  const machine = result.machines.find((m: { id: string }) => m.id === "A");
  expect(machine.cluster).toBeUndefined();
  expect(machine.detached.admissionId).toBe("03".repeat(32));
  expect(result.counts?.detachedProofs).toBe(1);
  expect(result.counts?.localPairings).toBe(0);
});

test("daemon overview puts cluster beside basic info only when the pane is wide", async ({
  page,
}) => {
  await page.setViewportSize({ width: 2520, height: 900 });
  await page.goto("/tests/fixtures/cluster-lifetime.html?recovery=valid");
  await page.getByRole("tab", { name: "Daemon", exact: true }).click();
  await expect(page.getByText("Pairing expired or was revoked.")).toBeVisible();
  await page.evaluate(() => window.clusterFixture.poll());
  const cluster = page.getByRole("region", { name: "Cluster", exact: true });
  const info = page.getByRole("region", {
    name: "Daemon information",
    exact: true,
  });
  await expect(cluster).toBeVisible();
  await expect(info).toBeVisible();
  const surface = "rgba(251, 253, 255, 0.54)";
  await expect(info.locator("dl")).toHaveCSS("background-color", surface);
  await expect(info.locator("dl dd").first()).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  await expect
    .poll(async () => {
      const a = (await info.boundingBox())!,
        b = (await cluster.boundingBox())!;
      return b.x >= a.x + a.width && Math.abs(b.y - a.y) < 2;
    })
    .toBe(true);
  await page.setViewportSize({ width: 1180, height: 900 });
  await expect
    .poll(async () => {
      const a = (await info.boundingBox())!,
        b = (await cluster.boundingBox())!;
      return Math.abs(a.x - b.x) < 2 && b.y >= a.y + a.height;
    })
    .toBe(true);
});

test("the rail gap matches its left padding and the separator is centered", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 641 });
  await page.goto("/");
  const rail = page.locator(".app-rail");
  const logo = rail.locator('[aria-label="Rieul"] img');
  const pane = page.locator("[data-pane]").first();
  const separator = page.getByRole("separator", { name: "Resize app rail" });
  const spacing = async () => {
    const railBox = (await rail.boundingBox())!;
    const paneBox = (await pane.boundingBox())!;
    const leftPadding = await rail.evaluate((element) =>
      parseFloat(getComputedStyle(element).paddingLeft),
    );
    await expect(pane).toHaveCSS("border-left-width", "0px");
    for (const card of [
      rail.getByRole("navigation", { name: "Machines" }),
      rail.locator("[data-machine-group]").first(),
    ]) {
      const cardBox = (await card.boundingBox())!;
      expect(cardBox.x - railBox.x).toBe(leftPadding);
      expect(paneBox.x - cardBox.x - cardBox.width).toBe(leftPadding + 1);
    }
    return { railBox, paneBox };
  };

  await separator.hover();
  await expect(logo).toHaveCSS("width", "32px");
  const expandedLogo = (await logo.boundingBox())!;
  const { railBox, paneBox } = await spacing();
  const gapLeft = railBox.x + railBox.width - 12;
  const decorations = await separator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return ["::before", "::after"].map((pseudo) => {
      const style = getComputedStyle(element, pseudo);
      return {
        x:
          box.x +
          parseFloat(style.left) +
          parseFloat(style.marginLeft) +
          parseFloat(style.width) / 2,
        y:
          box.y +
          parseFloat(style.top) +
          parseFloat(style.marginTop) +
          parseFloat(style.height) / 2,
      };
    });
  });
  for (const { x, y } of decorations) {
    expect(x).toBeCloseTo((gapLeft + paneBox.x - 1) / 2, 1);
    expect(y).toBeCloseTo(railBox.y + railBox.height / 2, 1);
  }

  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(page.locator(".app-shell")).not.toHaveClass(
    /machine-panel-transitioning/,
  );
  const { railBox: compactRail, paneBox: compactPane } = await spacing();
  const expand = rail.getByRole("button", { name: "Expand sidebar" });
  const add = rail.getByRole("button", { name: "Add machine" });
  await expect(logo).toBeInViewport({ ratio: 1 });
  await expect(expand).toBeInViewport({ ratio: 1 });
  await expect(add).toBeInViewport({ ratio: 1 });
  const logoBox = (await logo.boundingBox())!;
  const expandBox = (await expand.boundingBox())!;
  const addBox = (await add.boundingBox())!;
  expect(logoBox.width).toBe(32);
  expect(logoBox.height).toBe(32);
  const center = compactRail.x + compactRail.width / 2;
  const logoY = logoBox.y + logoBox.height / 2;
  expect(logoBox.x + logoBox.width / 2).toBeCloseTo(center, 1);
  expect(logoBox).toEqual(expandedLogo);
  expect(addBox.x + addBox.width / 2).toBeCloseTo(center, 1);
  expect(addBox.y).toBeGreaterThan(logoBox.y + logoBox.height);
  expect(expandBox.y + expandBox.height / 2).toBeCloseTo(logoY, 1);
  // The rightmost stroke of the mark ends at x=85 in its 100-unit viewBox.
  const markRight = logoBox.x + logoBox.width * 0.85;
  expect(expandBox.x).toBeGreaterThanOrEqual(markRight);
  expect(expandBox.width).toBe(24);
  expect(expandBox.x + expandBox.width).toBeLessThanOrEqual(compactPane.x);
  await expand.focus();
  await page.keyboard.press("Tab");
  await expect(add).toBeFocused();
  await add.click();
  await expect(page.getByRole("dialog", { name: "Add machine" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expand.click();
  await expect(rail.getByText("Machines", { exact: true })).toBeVisible();
  const collapse = rail.getByRole("button", { name: "Collapse sidebar" });
  await collapse.focus();
  await page.keyboard.press("Tab");
  await expect(add).toBeFocused();
});

test("the rail shows the collapsed layout throughout the closing transition", async ({
  page,
}) => {
  await page.goto("/");
  const shell = page.locator(".app-shell");
  const rail = page.locator(".app-rail");
  const labels = rail.getByRole("navigation", { name: "Workbench tools" });
  const menu = rail.getByRole("button", { name: "Files menu", exact: true });
  await expect(labels.first()).toBeVisible();
  await expect(menu).toBeVisible();
  await shell.evaluate((element) => {
    element.style.transition = "--iu-sidebar-expanded 2s";
  });
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  const closing = await shell.evaluate((element) => {
    const transition = element
      .getAnimations()
      .find(
        (animation) =>
          animation instanceof CSSTransition &&
          animation.transitionProperty === "--iu-sidebar-expanded",
      )!;
    transition.pause();
    transition.currentTime = 1000;
    const rail = element.querySelector(".app-rail")!;
    const logo = rail
      .querySelector('[aria-label="Rieul"] img')!
      .getBoundingClientRect();
    const list = rail
      .querySelector('[aria-label="Machines"]')!
      .getBoundingClientRect();
    return {
      width: rail.getBoundingClientRect().width,
      compact: rail
        .querySelector("[data-machine-group]")!
        .hasAttribute("data-compact"),
      hasTools: Boolean(rail.querySelector('[aria-label="Workbench tools"]')),
      hasMenu: Boolean(rail.querySelector('[aria-label="Files menu"]')),
      machineListWidth: list.width,
      logoCenter: logo.x + logo.width / 2,
      machineCenter: list.x + list.width / 2,
    };
  });
  expect(closing.width).toBeGreaterThan(64);
  expect(closing.width).toBeLessThan(204);
  expect(closing.compact).toBe(true);
  expect(closing.hasTools).toBe(false);
  expect(closing.hasMenu).toBe(false);
  expect(closing.machineListWidth).toBe(52);
  expect(closing.logoCenter).toBe(closing.machineCenter);
});

test("the app rail separator stays centered in the gap as the rail expands", async ({
  page,
}) => {
  await page.goto("/");
  const shell = page.locator(".app-shell");
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(shell).not.toHaveClass(/machine-panel-transitioning/);

  // Pause the real grid transition halfway through so its geometry is stable.
  await shell.evaluate((element) => {
    element.style.transition = "--iu-sidebar-expanded 2s";
  });
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  const centers = await shell.evaluate((element) => {
    const transition = element
      .getAnimations()
      .find(
        (animation) =>
          animation instanceof CSSTransition &&
          animation.transitionProperty === "--iu-sidebar-expanded",
      )!;
    transition.pause();
    transition.currentTime = 1000;
    const rail = element.querySelector(".app-rail")!.getBoundingClientRect();
    const workbench = element
      .querySelector(".workbench")!
      .getBoundingClientRect();
    const separator = element
      .querySelector(".app-rail-resizer")!
      .getBoundingClientRect();
    return {
      gapCenter: (rail.right - 12 + workbench.left - 1) / 2,
      separatorCenter: (separator.left + separator.right) / 2,
    };
  });
  expect(centers.separatorCenter).toBeCloseTo(centers.gapCenter, 1);
});

test.describe("split decoration and resize targets use CSS-pixel widths", () => {
  test.use({ deviceScaleFactor: 2 });
  for (const direction of ["horizontal", "vertical"] as const) {
    test(`${direction} split follows dock focus and leaves a draggable divider gap`, async ({
      page,
    }) => {
      await page.goto("/");
      if (direction === "vertical") {
        await page.evaluate((key) => {
          const saved = JSON.parse(localStorage.getItem(key)!);
          saved.layout.nodes.root.direction = "vertical";
          localStorage.setItem(key, JSON.stringify(saved));
        }, key);
        await page.reload();
      }
      const first = page.locator('[data-pane="p1"]');
      const second = page.locator('[data-pane="p2"]');

      await expect(first).toHaveAttribute("data-focused");
      const active = "rgba(0, 0, 0, 0)";
      await expect(second).not.toHaveCSS("background-color", active);
      await second.getByRole("tab").click();
      await expect(second).toHaveAttribute("data-focused");
      await expect(second).toHaveCSS("background-color", active);
      await expect(first).not.toHaveCSS("background-color", active);
      const divider = page.getByRole("separator", {
        name: /Workspace · Split/,
      });
      await expect(divider).toHaveAttribute(
        "aria-orientation",
        direction === "horizontal" ? "vertical" : "horizontal",
      );
      const bounds = (await divider.boundingBox())!;
      const separatorSize =
        direction === "horizontal" ? bounds.width : bounds.height;
      expect(separatorSize).toBe(10);
      const firstBox = (await first.boundingBox())!;
      const secondBox = (await second.boundingBox())!;
      const workbenchBox = (await page.locator(".workbench").boundingBox())!;
      expect(firstBox.x).toBeCloseTo(workbenchBox.x, 1);
      expect(firstBox.y).toBeCloseTo(workbenchBox.y, 1);
      expect(secondBox.x + secondBox.width).toBeCloseTo(
        workbenchBox.x + workbenchBox.width,
        1,
      );
      expect(secondBox.y + secondBox.height).toBeCloseTo(
        workbenchBox.y + workbenchBox.height,
        1,
      );
      if (direction === "horizontal") {
        expect(firstBox.x + firstBox.width).toBeCloseTo(bounds.x, 1);
        expect(secondBox.x).toBeCloseTo(bounds.x + bounds.width, 1);
      } else {
        expect(firstBox.y + firstBox.height).toBeCloseTo(bounds.y, 1);
        expect(secondBox.y).toBeCloseTo(bounds.y + bounds.height, 1);
      }
      const railDivider = page.getByRole("separator", {
        name: "Resize app rail",
      });
      const railDividerBox = (await railDivider.boundingBox())!;
      const rail = page.locator(".app-rail");
      const railBox = (await rail.boundingBox())!;
      const railLeftPadding = await rail.evaluate((element) =>
        parseFloat(getComputedStyle(element).paddingLeft),
      );
      expect(railDividerBox.width).toBe(railLeftPadding);
      expect(railDividerBox.x).toBeCloseTo(
        railBox.x + railBox.width - railLeftPadding,
        1,
      );
      expect(workbenchBox.x).toBeCloseTo(
        railDividerBox.x + railDividerBox.width + 1,
        1,
      );
      const visual = (separator: typeof divider) =>
        separator.evaluate((element) =>
          ["::before", "::after"].map((pseudo) => {
            const style = getComputedStyle(element, pseudo);
            return {
              thickness:
                element.getAttribute("aria-orientation") === "vertical"
                  ? style.width
                  : style.height,
              color: style.backgroundColor,
              opacity: style.opacity,
            };
          }),
        );
      await railDivider.hover();
      const railVisual = await visual(railDivider);
      expect(railVisual.map(({ thickness }) => thickness)).toEqual([
        "2px",
        "4px",
      ]);
      expect(railVisual.map(({ opacity }) => opacity)).toEqual(["1", "0.55"]);
      await divider.hover();
      await expect(divider).toBeVisible();
      const before = (await state(page)).layout.nodes.root.ratios[0];
      const x =
        direction === "horizontal" ? bounds.x + 1 : bounds.x + bounds.width / 2;
      const y =
        direction === "vertical" ? bounds.y + 1 : bounds.y + bounds.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(
        x + (direction === "horizontal" ? 30 : 0),
        y + (direction === "vertical" ? 30 : 0),
        { steps: 4 },
      );
      await page.mouse.up();
      await expect
        .poll(async () => (await state(page)).layout.nodes.root.ratios[0])
        .toBeGreaterThan(before);
      const resized = (await state(page)).layout.nodes.root.ratios[0];
      await page.mouse.move(firstBox.x + 30, firstBox.y + 30);
      await divider.focus();
      await divider.press(direction === "horizontal" ? "ArrowLeft" : "ArrowUp");
      await expect
        .poll(async () => (await state(page)).layout.nodes.root.ratios[0])
        .toBeLessThan(resized);
      await expect(divider).toBeVisible();
    });
  }
});

test("DockLayout floats a live page, restores window geometry and docks it again", async ({
  page,
}) => {
  await page.goto("/");
  const original = page.locator('[data-page-id="t1"]');
  await original.evaluate((el) => el.setAttribute("data-retained", "true"));
  await page
    .locator('[data-pane="p1"] [role=tab][aria-selected=true]')
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Float tab", exact: true }).click();
  const windowPane = page.locator("[data-pane][data-floating]");
  await expect(windowPane.locator('[data-tab-id="t1"]')).toHaveCount(1);
  await expect(original).toHaveAttribute("data-retained", "true");
  await expect(
    windowPane.getByRole("button", { name: /Move floating pane/ }),
  ).toHaveCount(0);
  await expect(windowPane).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(windowPane).toHaveCSS("backdrop-filter", "none");
  const handle = windowPane.getByRole("group", { name: /Move floating pane/ });
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2;
  await page.mouse.move(x, box.y + 6);
  await page.mouse.down();
  await page.mouse.move(x + 56, box.y + 40, { steps: 5 });
  await page.mouse.up();
  const saved = (await state(page)).panes.find(
    (p: { bounds?: unknown }) => p.bounds,
  ).bounds;
  expect(saved.x).toBeGreaterThan(8);
  const frame = (await windowPane.boundingBox())!;
  const resize = page.getByRole("button", { name: /Resize floating pane/ });
  await expect(resize.locator("svg")).toHaveCount(0);
  const corner = (await resize.boundingBox())!;
  expect(Math.abs(corner.x - frame.x - frame.width)).toBeLessThan(1);
  expect(Math.abs(corner.y - frame.y - frame.height)).toBeLessThan(1);
  await page.mouse.move(corner.x + 4, corner.y + 4);
  await expect(resize).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(resize).toHaveCSS("cursor", "nwse-resize");
  await page.mouse.down();
  await page.mouse.move(corner.x - 36, corner.y - 26, { steps: 5 });
  await page.mouse.up();
  const geometry = (await windowPane.boundingBox())!;
  expect(geometry.width).toBeCloseTo(frame.width - 40, 0);
  expect(geometry.height).toBeCloseTo(frame.height - 30, 0);
  await page.reload();
  await expect(windowPane).toBeVisible();
  await expect.poll(() => windowPane.boundingBox()).toEqual(geometry);
  await original.evaluate((el) => el.setAttribute("data-retained", "true"));
  await windowPane.getByRole("button", { name: /Pane \d+ actions/ }).click();
  await page.getByRole("menuitem", { name: "Dock pane", exact: true }).click();
  await expect(windowPane).toHaveCount(0);
  await expect(original).toHaveAttribute("data-retained", "true");
  await expect(page.locator('[data-pane="p1"] [data-tab-id="t1"]')).toHaveCount(
    1,
  );
});

test("floating the last pane leaves the wallpaper clear until docking", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .locator('[role="tab"]:has([data-tab-id="t3"]) + [title^="Close "]')
    .click();
  await page.getByRole("button", { name: "Pane 1 actions" }).click();
  await page.getByRole("menuitem", { name: "Float pane", exact: true }).click();
  await expect(page.locator(".workbench-opening")).toBeVisible();
  await expect(page.locator("[data-pane][data-floating]")).toBeVisible();
  await page.reload();
  await expect(page.locator(".workbench-opening")).toBeVisible();
  await page.getByRole("button", { name: "Pane 1 actions" }).click();
  await page.getByRole("menuitem", { name: "Dock pane", exact: true }).click();
  await expect(page.locator(".workbench-opening")).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(2);
});
