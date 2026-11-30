import { expect, test } from "@playwright/test";

async function addMachineFixture(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    const machineId = "backdrop";
    const key = `rieul.workbench.${machineId}.v1`;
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
    localStorage.setItem("rieul.selected-machine-id.v1", machineId);
    localStorage.setItem(
      key,
      JSON.stringify({
        activePaneId: "p1",
        panes: [
          {
            id: "p1",
            activeTabId: "t1",
            tabs: [{ id: "t1", tool: "daemon", title: "Daemon" }],
          },
          {
            id: "p2",
            activeTabId: "t2",
            tabs: [{ id: "t2", tool: "files", title: "Files" }],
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

test("one full-page wallpaper stays sharp beneath an empty workbench while the app rail stays frosted", async ({
  page,
  request,
}) => {
  await addMachineFixture(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");

  const art = page.locator(".app-wallpaper");
  const frost = page.locator(".workbench-backdrop");
  const rail = page.locator(".app-rail");
  await expect(art).toHaveCount(1);
  await expect(art).toHaveCSS("pointer-events", "none");
  await expect(art).toHaveCSS("background-image", /workbench-coast\.webp/);
  expect(
    (await request.get("/workbench-coast.webp")).headers()["content-type"],
  ).toContain("image/webp");
  await expect(frost).toHaveCount(1);
  await expect(frost).toHaveCSS("pointer-events", "none");
  await expect(frost).toHaveAttribute("data-frosted", "true");
  await expect(frost).toHaveCSS("backdrop-filter", /blur\(28px\)/);
  await expect(rail).toHaveCSS("backdrop-filter", /blur\(28px\)/);
  await expect(page.locator(".workbench-pane-surface").first()).toHaveCSS(
    "backdrop-filter",
    "none",
  );

  await page.locator('[data-tab-id="t1"] .tab-close').click();
  await expect(frost).toHaveAttribute("data-frosted", "true");
  await page.locator('[data-tab-id="t2"] .tab-close').click();
  await expect(frost).toHaveAttribute("data-frosted", "false");
  await expect(frost).toHaveCSS("backdrop-filter", /blur\(0px\)/);
  await expect(frost).toHaveCSS("transition-property", "none");
  await expect(rail).toHaveCSS("backdrop-filter", /blur\(28px\)/);
  await expect(art).toHaveCount(1);

  await rail.getByRole("button", { name: "Daemon", exact: true }).click();
  await expect(frost).toHaveAttribute("data-frosted", "true");
  await expect(
    page.getByRole("tab", { name: "Daemon", exact: true }),
  ).toBeVisible();
  await page.emulateMedia({ forcedColors: "active" });
  await expect(art).toBeHidden();
  await expect(rail).toHaveCSS("backdrop-filter", "none");
});

test("mobile workspace keeps the wallpaper fixed across the rail and workbench pages", async ({
  page,
}) => {
  await addMachineFixture(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const art = page.locator(".app-wallpaper");
  const rail = page.locator(".app-rail");
  const before = await art.boundingBox();
  expect(before).toMatchObject({ x: 0, width: 390, height: 844 });
  await rail.getByRole("button", { name: "Daemon", exact: true }).click();
  await expect
    .poll(() =>
      page.locator(".app-shell").evaluate((shell) => shell.scrollLeft),
    )
    .toBeGreaterThan(350);
  expect(await art.boundingBox()).toEqual(before);
  await expect(page.locator(".workbench")).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  await expect(
    page.getByRole("button", { name: "Back to app rail" }),
  ).toBeInViewport();
});

test("machine setup does not put wallpaper behind the form", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Add machine" }),
  ).toBeVisible();
  await expect(page.locator(".app-wallpaper, .workbench-backdrop")).toHaveCount(
    0,
  );
});
