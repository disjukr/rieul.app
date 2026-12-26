import { expect, test, type Locator, type Page } from "@playwright/test";

const names = ["Mac Studio", "Windows PC", "Linux"];
const key = "rieul.machines.v1";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ({ key, names }) => {
      if (!localStorage.getItem(key)) {
        localStorage.setItem(
          key,
          JSON.stringify(
            names.map((name, i) => ({
              id: String(i),
              name,
              baseUrl: `https://m${i}.invalid:9012`,
            })),
          ),
        );
      }
      Object.defineProperty(window, "WebTransport", {
        value: class {
          constructor() {
            throw new Error("offline fixture");
          }
        },
        configurable: true,
      });
    },
    { key, names },
  );
});

function machines(page: Page) {
  return page.getByRole("navigation", { name: "Machines" });
}
function ordered(page: Page) {
  return machines(page)
    .locator("[data-machine-id]")
    .evaluateAll((entries) =>
      entries.map((entry) => entry.getAttribute("aria-label")),
    );
}
async function center(locator: Locator) {
  const bounds = (await locator.boundingBox())!;
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
}

test("mouse hold reorders without toggling a machine; keyboard and context menu remain usable", async ({
  page,
}) => {
  await page.goto("/");
  const mac = machines(page).getByRole("button", {
    name: names[0],
    exact: true,
  });
  const win = machines(page).getByRole("button", {
    name: names[1],
    exact: true,
  });
  const linux = machines(page).getByRole("button", {
    name: names[2],
    exact: true,
  });
  await expect(mac).toHaveAttribute("aria-expanded", "true");
  const from = await center(win);
  const to = await center(linux);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await expect(win).toHaveAttribute("data-machine-dragging", "");
  await page.mouse.move(to.x, to.y);
  await expect(linux).toHaveAttribute("data-machine-drop-target", "");
  await page.mouse.up();
  await expect
    .poll(() => ordered(page))
    .toEqual([names[0], names[2], names[1]]);
  await expect(mac).toHaveAttribute("aria-expanded", "true");
  await page.reload();
  await expect
    .poll(() => ordered(page))
    .toEqual([names[0], names[2], names[1]]);
  await win.focus();
  await win.press("Alt+ArrowLeft");
  await expect.poll(() => ordered(page)).toEqual(names);
  await expect(win).toBeFocused();
  await win.click({ button: "right" });
  await expect(page.getByText("Reconnect", { exact: true })).toBeVisible();
});

test.describe("touch device", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  test("real touch holds reorder but quick swipes and taps do not", async ({
    page,
    context,
  }) => {
    await page.goto("/");
    const mac = machines(page).getByRole("button", {
      name: names[0],
      exact: true,
    });
    const win = machines(page).getByRole("button", {
      name: names[1],
      exact: true,
    });
    const linux = machines(page).getByRole("button", {
      name: names[2],
      exact: true,
    });
    await expect(mac).toBeVisible();
    const cdp = await context.newCDPSession(page);
    await win.tap();
    await expect(win).toHaveAttribute("aria-expanded", "true");
    const original = await center(linux);
    const target = await center(mac);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [original],
    });
    await expect(linux).toHaveAttribute("data-machine-dragging", "");
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [target],
    });
    await expect(mac).toHaveAttribute("data-machine-drop-target", "");
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect
      .poll(() => ordered(page))
      .toEqual([names[2], names[0], names[1]]);
    await expect(win).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("Reconnect", { exact: true })).toHaveCount(0);
    const from = await center(win);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [from],
    });
    for (const dx of [24, 52, 92, 124]) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: from.x - dx, y: from.y }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect
      .poll(() => ordered(page))
      .toEqual([names[2], names[0], names[1]]);
    await expect
      .poll(() => page.locator(".app-shell").evaluate((el) => el.scrollLeft))
      .toBeGreaterThan(0);
  });
});
