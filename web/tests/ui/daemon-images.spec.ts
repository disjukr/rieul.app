import { expect, test, type Page } from "@playwright/test";

const fixture = "/tests/fixtures/daemon-name.html";
const machine = (page: Page, id = "studio") =>
  page.locator(`[data-machine-group="${id}"]`);
const tab = (page: Page, id: string) =>
  page.locator(`[role="tab"]:has([data-tab-machine="${id}"])`);
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const requests = (page: Page) =>
  page.evaluate(
    () =>
      (window as Window & typeof globalThis & { imageRequests: string[] })
        .imageRequests,
  );
const icon = (page: Page, id = "studio") =>
  machine(page, id).locator("[data-icon-source]");
const notify = (page: Page, id: string, action: string, data?: number[]) =>
  page.evaluate(
    (detail) =>
      window.dispatchEvent(new CustomEvent("fixture-images", { detail })),
    { id, action, data },
  );

async function openEditor(page: Page) {
  const edit = button(page, "Edit appearance");
  await page.locator("header").filter({ has: edit }).hover();
  await edit.click();
}

async function choose(
  page: Page,
  label: string,
  name: string,
  mimeType: string,
  buffer: Buffer,
) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    button(page, label).click(),
  ]);
  await chooser.setFiles({ name, mimeType, buffer });
}

async function photo(page: Page) {
  return page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 2048;
    canvas.height = 1024;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#1f3d7a";
    context.fillRect(0, 0, 2048, 1024);
    return Array.from(atob(canvas.toDataURL("image/jpeg").split(",")[1]), (c) =>
      c.charCodeAt(0),
    );
  });
}

const svg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="orange"/></svg>',
);

test("all machine views share built-ins, stable distinct colors, and a single subscription per pairing", async ({
  page,
}) => {
  await page.goto(fixture);
  for (const id of ["studio", "mini", "build"]) {
    await expect(icon(page, id)).toHaveAttribute(
      "data-icon-source",
      "built-in",
    );
  }
  const color = (id: string) =>
    icon(page, id)
      .locator("span")
      .evaluate((el) => getComputedStyle(el).backgroundColor);
  const colors = await Promise.all(["studio", "mini", "build"].map(color));
  expect(new Set(colors).size).toBe(3);
  expect(
    await tab(page, "studio")
      .locator("[data-icon-source] span")
      .evaluate((el) => getComputedStyle(el).backgroundColor),
  ).toBe(colors[0]);
  expect(
    (await requests(page)).filter((call) => call.endsWith(" subscribe")).sort(),
  ).toEqual(["build subscribe", "mini subscribe", "studio subscribe"]);
  await notify(page, "studio", "offline");
  await expect(button(page, "Edit appearance")).toHaveCount(0);
  await expect(icon(page)).toHaveAttribute("data-icon-source", "built-in");
  await notify(page, "studio", "online");
  await expect
    .poll(
      async () =>
        (await requests(page)).filter((c) => c === "studio subscribe").length,
    )
    .toBe(2);
  expect(
    (await requests(page)).filter((c) => c.startsWith("studio icon ")),
  ).toHaveLength(1);
  expect(await color("studio")).toBe(colors[0]);
  await notify(page, "studio", "end");
  await expect
    .poll(
      async () =>
        (await requests(page)).filter((c) => c === "studio subscribe").length,
    )
    .toBe(3);
  await notify(page, "studio", "revoked");
  await expect(icon(page)).toHaveAttribute("data-icon-source", "placeholder");
  await expect(
    tab(page, "studio").locator("[data-icon-source]"),
  ).toHaveAttribute("data-icon-source", "placeholder");
  expect(await color("mini")).toBe(colors[1]);
});

test("only a visible overview or editor reads the latest photo and shares the cached revision", async ({
  page,
}) => {
  await page.goto(fixture);
  await expect(icon(page, "build")).toHaveAttribute(
    "data-icon-source",
    "built-in",
  );
  const jpeg = await photo(page);
  await notify(page, "build", "photo", jpeg);
  await notify(page, "build", "photo", jpeg);
  await notify(page, "mini", "photo", jpeg);
  await expect(button(page, "Add photo")).toBeVisible();
  const reads = async () =>
    (await requests(page)).filter((r) => r.includes(" photo "));
  expect(await reads()).toEqual([]);
  await tab(page, "build").click();
  await expect(button(page, "View machine photo")).toBeVisible();
  expect(await reads()).toEqual(["build photo 2"]);
  await openEditor(page);
  await expect(page.getByAltText("Photo preview")).toBeVisible();
  await button(page, "Cancel").click();
  await tab(page, "studio").click();
  await tab(page, "build").click();
  await expect(button(page, "View machine photo")).toBeVisible();
  expect(await reads()).toEqual(["build photo 2"]);
  await notify(page, "build", "photo", jpeg);
  await expect.poll(reads).toEqual(["build photo 2", "build photo 3"]);
  await button(page, "View machine photo").click();
  await expect(page.getByAltText("Photo of Build PC")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("the sidebar editor stages artwork without a tab and cancel never uploads a preview", async ({
  page,
}) => {
  await page.goto(fixture + "?list");
  await expect(icon(page)).toHaveAttribute("data-icon-source", "built-in");
  await machine(page).getByRole("button", { name: "Machine actions" }).click();
  await page.getByRole("menuitem", { name: "Edit appearance…" }).click();
  await choose(page, "Change icon", "demo.svg", "image/svg+xml", svg);
  await expect(page.getByAltText("Icon preview")).toBeVisible();
  await expect(icon(page)).toHaveAttribute("data-icon-source", "built-in");
  await button(page, "Cancel").click();
  await expect(page.getByRole("tab")).toHaveCount(0);
  expect((await requests(page)).filter((r) => r.includes(" save "))).toEqual(
    [],
  );
});

test("responsive editor, SVG and resized photo, clear and undo", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 735 });
  await page.goto(fixture);
  await choose(
    page,
    "Add photo",
    "camera.jpeg",
    "image/jpeg",
    Buffer.from(await photo(page)),
  );
  const dialog = page.getByRole("dialog", { name: "Edit appearance" });
  await expect(dialog.getByAltText("Photo preview")).toBeVisible();
  await choose(page, "Change icon", "demo.svg", "image/svg+xml", svg);
  await expect(dialog.getByAltText("Icon preview")).toBeVisible();
  expect(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBeTruthy();
  await button(page, "Save").click();
  await expect(icon(page)).toHaveAttribute("data-icon-source", "custom");
  await expect(
    tab(page, "studio").locator('[data-icon-source="custom"] img'),
  ).toHaveCount(1);
  await expect(page.locator('svg circle[fill="orange"]')).toHaveCount(0);
  await expect(button(page, "View machine photo")).toBeVisible();
  await button(page, "View machine photo").click();
  const large = page.getByAltText("Photo of studio");
  await expect
    .poll(() =>
      large.evaluate((node: HTMLImageElement) => [
        node.naturalWidth,
        node.naturalHeight,
      ]),
    )
    .toEqual([1600, 800]);
  await button(page, "Close photo").click();
  await openEditor(page);
  await button(page, "Use built-in icon").click();
  await button(page, "Remove photo").click();
  await button(page, "Undo photo change").click();
  await expect(dialog.getByAltText("Photo preview")).toBeVisible();
  await button(page, "Save").click();
  await expect(icon(page)).toHaveAttribute("data-icon-source", "built-in");
  await expect(button(page, "View machine photo")).toBeVisible();
  await openEditor(page);
  await button(page, "Remove photo").click();
  await button(page, "Save").click();
  await expect(button(page, "Add photo")).toBeVisible();
  expect((await requests(page)).filter((r) => r.includes(" save "))).toEqual([
    "studio save icon svg",
    "studio save photo jpeg",
    "studio save icon clear",
    "studio save photo clear",
  ]);
});

test("a concurrent edit does not overwrite a newer icon and local file errors are recoverable", async ({
  page,
}) => {
  await page.goto(fixture);
  await expect(icon(page)).toHaveAttribute("data-icon-source", "built-in");
  await openEditor(page);
  await choose(
    page,
    "Change icon",
    "big.svg",
    "image/svg+xml",
    Buffer.alloc(65537, 32),
  );
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    "64 KiB",
  );
  await choose(page, "Change icon", "demo.svg", "image/svg+xml", svg);
  await expect(page.getByAltText("Icon preview")).toBeVisible();
  await notify(page, "studio", "icon");
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    "another client",
  );
  await expect(button(page, "Save")).toBeDisabled();
  await button(page, "Undo icon change").click();
  await expect(page.getByRole("dialog").getByRole("alert")).toHaveCount(0);
  await button(page, "Cancel").click();
  expect((await requests(page)).filter((r) => r.includes(" save "))).toEqual(
    [],
  );
});

test("a new revision or hidden overview cancels only the obsolete photo read", async ({
  page,
}) => {
  await page.goto(fixture);
  await expect(button(page, "Add photo")).toBeVisible();
  const jpeg = await photo(page);
  const pendingPhoto = async (version: number) => {
    await notify(page, "studio", "holdPhoto");
    await notify(page, "studio", "photo", jpeg);
    await expect
      .poll(() => requests(page))
      .toContain("studio photo " + version);
  };
  await pendingPhoto(1);
  await notify(page, "studio", "photo", jpeg);
  await expect.poll(() => requests(page)).toContain("studio cancel 1");
  await expect(button(page, "View machine photo")).toBeVisible();
  await pendingPhoto(3);
  await tab(page, "build").click();
  await expect.poll(() => requests(page)).toContain("studio cancel 3");
  await tab(page, "studio").click();
  await expect(button(page, "View machine photo")).toBeVisible();
  expect((await requests(page)).filter((r) => r.startsWith("studio "))).toEqual(
    [
      "studio subscribe",
      "studio icon built-in",
      "studio photo 1",
      "studio cancel 1",
      "studio photo 2",
      "studio photo 3",
      "studio cancel 3",
      "studio photo 3",
    ],
  );
});

test("a missing save acknowledgement refreshes the snapshot without replaying the upload", async ({
  page,
}) => {
  await page.goto(fixture);
  await expect(icon(page)).toHaveAttribute("data-icon-source", "built-in");
  await openEditor(page);
  await choose(page, "Change icon", "demo.svg", "image/svg+xml", svg);
  await expect(page.getByAltText("Icon preview")).toBeVisible();
  await notify(page, "studio", "loseAck");
  await button(page, "Save").click();
  await expect(icon(page)).toHaveAttribute("data-icon-source", "custom");
  const alert = page.getByRole("dialog").getByRole("alert");
  await expect(alert).toContainText("Save could not be confirmed");
  await expect(alert).toContainText("Undo your icon edit");
  await expect(button(page, "Save")).toBeDisabled();
  await button(page, "Undo icon change").click();
  await expect(alert).toHaveCount(0);
  await expect(button(page, "Use built-in icon")).toBeVisible();
  await button(page, "Cancel").click();
  const calls = await requests(page);
  expect(calls.filter((r) => r.includes(" save "))).toEqual([
    "studio save icon svg",
  ]);
  expect(calls.filter((r) => r === "studio subscribe")).toHaveLength(2);
});

test("photo edit appears on hover and keyboard focus without moving the caption", async ({
  page,
}) => {
  await page.goto(fixture);
  await expect(button(page, "Add photo")).toBeVisible();
  await notify(page, "studio", "photo", await photo(page));
  const view = button(page, "View machine photo");
  const edit = button(page, "Edit appearance");
  await expect(view.locator("svg")).toHaveCount(0);
  await expect(view).toBeVisible();
  const caption = page.locator("header[data-photo] h1");
  const box = await caption.boundingBox();
  await expect(edit).toHaveCSS("opacity", "0");
  await caption.hover();
  await expect(edit).toHaveCSS("opacity", "1");
  expect(await caption.boundingBox()).toEqual(box);
  await page.mouse.move(0, 0);
  await expect(edit).toHaveCSS("opacity", "0");
  await page.keyboard.press("Tab");
  await view.focus();
  await expect(edit).toHaveCSS("opacity", "1");
  await page.keyboard.press("Tab");
  await expect(edit).toBeFocused();
  await expect(edit).toHaveCSS("opacity", "1");
});

test.describe("touch photo controls", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("Edit stays visible without hover and tapping the photo zooms", async ({
    page,
  }) => {
    await page.goto(fixture);
    await expect(button(page, "Add photo")).toBeVisible();
    await notify(page, "studio", "photo", await photo(page));
    const view = button(page, "View machine photo");
    await expect(view.locator("svg")).toHaveCount(0);
    await expect(button(page, "Edit appearance")).toHaveCSS("opacity", "1");
    await view.tap();
    await expect(button(page, "Close photo")).toBeVisible();
  });
});

test("photo captions allow drag selection without opening the photo and Edit fits its label", async ({
  page,
}) => {
  await page.goto(fixture);
  await expect(button(page, "Add photo")).toBeVisible();
  await notify(page, "studio", "photo", await photo(page));
  const header = page.locator("header[data-photo]");
  await expect(header).toBeVisible();
  for (const width of [1350, 390]) {
    await page.setViewportSize({ width, height: 850 });
    const edit = button(page, "Edit appearance");
    await header.hover();
    await expect(edit).toBeVisible();
    const frame = (await header.boundingBox())!;
    const control = (await edit.boundingBox())!;
    expect(control.y - frame.y).toBeCloseTo(10, 0);
    expect(frame.x + frame.width - control.x - control.width).toBeCloseTo(
      10,
      0,
    );
    expect(
      await edit.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.scrollHeight <= el.clientHeight,
      ),
    ).toBe(true);
    for (const text of ["studio", "https://studio.example.test:9012"]) {
      const label = header.getByText(text, { exact: true });
      const box = (await label.boundingBox())!;
      const y = box.y + box.height / 2;
      await page.mouse.move(box.x + 1, y);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 1, y, { steps: 8 });
      await page.mouse.up();
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
        text,
      );
      await expect(page.getByRole("dialog")).toHaveCount(0);
    }
  }
  await button(page, "View machine photo").click();
  await expect(button(page, "Close photo")).toBeVisible();
});

test("the appearance draft stays mounted during exit and is discarded when reopened", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(fixture);
  await openEditor(page);
  const dialog = page.getByRole("dialog", { name: "Edit appearance" });
  const input = dialog.getByRole("textbox", { name: "Daemon name" });
  await input.fill("unsaved draft");
  const handle = (await input.elementHandle())!;
  const retained = await dialog.evaluate(async (el) => {
    const field = el.querySelector<HTMLInputElement>("input[type=text]")!;
    el.querySelector<HTMLButtonElement>(
      'button[aria-label="Close editor"]',
    )!.click();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    return (
      el.hasAttribute("inert") &&
      field.isConnected &&
      field.value === "unsaved draft"
    );
  });
  expect(retained).toBe(true);
  await expect.poll(() => handle.evaluate((el) => el.isConnected)).toBe(false);
  await openEditor(page);
  await expect(input).not.toHaveValue("unsaved draft");
});

test("connection status stays at the right edge of the daemon pane", async ({
  page,
}) => {
  await page.goto(fixture);
  const toolbar = page.getByRole("toolbar", { name: "Daemon", exact: true });
  const status = toolbar.getByText("Connected", { exact: true });
  const trail = toolbar.getByRole("navigation", { name: "Daemon location" });
  for (const width of [1350, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await expect(status).toBeVisible();
    const pane = (await toolbar.locator("..").boundingBox())!;
    const label = (await status.boundingBox())!;
    const path = (await trail.boundingBox())!;
    const gap = pane.x + pane.width - label.x - label.width;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(16);
    expect(path.x + path.width).toBeLessThanOrEqual(label.x);
  }
});

test("daemon photo and management cards survive navigation and connection recovery", async ({
  page,
}) => {
  await page.goto(fixture + "?management");
  await expect(button(page, "Add photo")).toBeVisible();
  await notify(page, "studio", "photo", await photo(page));
  const overview = page.locator('[aria-label="Daemon overview"]:visible');
  const picture = overview.locator("header[data-photo] img");
  const cards = overview.locator('nav[aria-label="Daemon management"]');
  await expect(picture).toBeVisible();
  await expect(cards).toContainText("Windows");
  await expect(cards).toContainText("Processes");
  const src = await picture.getAttribute("src");
  await button(page, "Software update").click();
  await page
    .getByRole("navigation", { name: "Daemon location" })
    .getByRole("button", { name: "Back to Daemon", exact: true })
    .click();
  await expect(picture).toHaveAttribute("src", src!);
  await expect(cards).toBeVisible();
  await notify(page, "studio", "recovering");
  await expect(overview).toBeVisible();
  await expect(picture).toHaveAttribute("src", src!);
  await expect(cards).toBeVisible();
  await notify(page, "studio", "online");
  await expect(picture).toHaveAttribute("src", src!);
  await expect(
    cards.getByRole("button", { name: "Windows", exact: true }),
  ).toBeVisible();
  await expect(
    cards.getByRole("button", { name: "Processes", exact: true }),
  ).toBeVisible();
  await notify(page, "studio", "revoked");
  await expect(picture).toHaveCount(0);
  await expect(cards).toHaveCount(0);
});
