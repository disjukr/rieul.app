import { expect, test } from "@playwright/test";

const fixture = "/tests/fixtures/files-browser.html";
const folderName = "nested-folder-with-a-long-name";
const textName = "a-very-long-synthetic-filename-for-mobile-layout.txt";

test("delete confirmation preserves the file after backdrop dismissal", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 750 });
  await page.goto(fixture);
  const file = page.getByRole("row").filter({ hasText: textName });
  await file.click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Delete/ }).click();
  const dialog = page.getByRole("dialog", { name: "Delete", exact: true });
  await expect(dialog).toContainText(textName);
  await expect(
    dialog.getByRole("button", { name: "Delete", exact: true }),
  ).toBeVisible();
  await page.mouse.click(4, 4);
  await expect(dialog).toHaveCount(0);
  await expect(file).toBeVisible();
});

test("selection stays in the directory and opening a file uses the same tab", async ({
  page,
}) => {
  await page.goto(fixture);
  const grid = page.getByRole("grid", { name: "Files", exact: true });
  const file = grid.getByRole("row").filter({ hasText: textName });
  const folder = grid.getByRole("row").filter({ hasText: folderName });
  const homeTab = page.getByRole("tab", {
    name: "another-long-directory",
    exact: true,
  });
  await expect(homeTab).toHaveAttribute("aria-selected", "true");

  await folder.dblclick();
  await expect(
    page.getByRole("tab", { name: folderName, exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab")).toHaveCount(1);
  await expect(grid).toBeVisible();
  await page.getByRole("button", { name: "Back", exact: true }).click();

  await file.click();
  await expect(file).toHaveAttribute("aria-selected", "true");
  await expect(homeTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("combobox", { name: "File viewer" })).toHaveCount(
    0,
  );

  await expect(page.locator("[data-files-directory] aside")).toHaveCount(0);
  const properties = page.getByRole("dialog", { name: "Properties" });
  await expect(properties).toHaveCount(0);
  await file.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Properties" }).click();
  await expect(properties).toContainText(textName);
  for (const label of [
    "Source",
    "Parent",
    "Kind",
    "Path",
    "Modified",
    "Access",
  ])
    await expect(properties.getByText(label, { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(properties).toHaveCount(0);
  await file.dblclick();
  await expect(page.getByRole("combobox", { name: "File viewer" })).toHaveValue(
    "text",
  );
  await expect(
    page.getByText("Synthetic file contents", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("tab", { name: textName, exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(grid).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(1);

  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(grid).toBeVisible();
  await expect(homeTab).toHaveAttribute("aria-selected", "true");

  await file.press("Enter");
  await expect(page.getByRole("combobox", { name: "File viewer" })).toHaveValue(
    "text",
  );
  await page.getByRole("button", { name: "Up", exact: true }).click();
  await expect(grid).toBeVisible();
  await expect(homeTab).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "File viewer" })).toHaveValue(
    "text",
  );
  await expect(page.getByRole("tab")).toHaveCount(1);
});

for (const [filename, viewer] of [
  ["fixture.png", "image"],
  ["binary.bin", "hex"],
] as const) {
  test(`Enter opens ${filename} in the ${viewer} viewer and reload keeps it open`, async ({
    page,
  }) => {
    await page.goto(fixture);
    const file = page.getByRole("row").filter({ hasText: filename });
    await file.press("Enter");
    const control = page.getByRole("combobox", { name: "File viewer" });
    await expect(control).toHaveValue(viewer);
    await expect(page.getByRole("tab")).toHaveCount(1);
    if (viewer === "image") {
      const image = page.locator("img");
      await expect(image).toBeVisible();
      await expect
        .poll(() =>
          image.evaluate((element: HTMLImageElement) => element.naturalWidth),
        )
        .toBe(1);
    }
    await page.reload();
    await expect(control).toHaveValue(viewer);
    await expect(
      page.getByRole("tab", { name: filename, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  });
}

for (const action of [
  "context menu",
  "keyboard menu",
  "Ctrl+click",
  "middle click",
] as const) {
  test(`${action} opens a second Files tab without changing the source`, async ({
    page,
    context,
  }) => {
    await page.goto(fixture);
    const grid = page.getByRole("grid", { name: "Files", exact: true });
    const file = grid.getByRole("row").filter({ hasText: textName });
    const folder = grid.getByRole("row").filter({ hasText: folderName });
    const openInNewTab = page.getByRole("menuitem", {
      name: "Open in new tab",
      exact: true,
    });
    if (action === "context menu") {
      await folder.click({ button: "right" });
      await expect(
        page.getByRole("menuitem", { name: "Properties" }),
      ).toBeVisible();
      await expect(openInNewTab).toHaveCount(0);
      await page.keyboard.press("Escape");
      await file.click({ button: "right" });
      await openInNewTab.click();
    } else if (action === "keyboard menu") {
      await file.press("Shift+F10");
      await expect(openInNewTab).toBeFocused();
      await page.keyboard.press("Enter");
    } else if (action === "Ctrl+click") {
      await file.click({ modifiers: ["Control"] });
    } else {
      await file.click({ button: "middle" });
    }

    await expect(
      page.getByRole("combobox", { name: "File viewer" }),
    ).toHaveValue("text");
    await expect(
      page.getByRole("tab", { name: textName, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab")).toHaveCount(2);
    expect(context.pages()).toEqual([page]);

    await page
      .getByRole("tab", { name: "another-long-directory", exact: true })
      .click();
    await expect(file).toBeVisible();
    await expect(folder).toBeVisible();
  });
}

test("a fresh directory snapshot cannot replace a dirty editor or silently overwrite a remote change", async ({
  page,
}) => {
  await page.goto(fixture + "?execute&watch");
  await page.getByRole("row").filter({ hasText: textName }).press("Enter");
  await expect(
    page.getByText("Synthetic file contents", { exact: true }),
  ).toBeVisible();
  const editor = page.locator(".monaco-editor").first();
  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText("My unsaved changes");
  await expect(editor).toContainText("My unsaved changes");
  const writes = () =>
    page.evaluate(() => Reflect.get(window, "executeFixtureWrites").length);
  await page.evaluate(() => {
    window.executeWatchFixture.offline = true;
  });
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByText("Fixture disconnected")).toBeVisible();
  await page.evaluate(() => {
    window.executeWatchFixture.offline = false;
    window.executeWatchFixture.refreshFile(99);
  });
  await expect(
    page.getByText("The file changed on the machine. Your draft is preserved."),
  ).toBeVisible();
  await expect(editor).toContainText("My unsaved changes");
  expect(await writes()).toBe(0);
  const conflict = page.getByRole("dialog", { name: "Overwrite file?" });
  await page.keyboard.press("ControlOrMeta+s");
  await expect(conflict).toContainText("Overwrite it with your draft?");
  await conflict.getByRole("button", { name: "Cancel" }).click();
  await expect(conflict).toHaveCount(0);
  expect(await writes()).toBe(0);
  await expect(editor).toContainText("My unsaved changes");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(conflict).toBeVisible();
  await page.evaluate(() => window.executeWatchFixture.refreshFile(101));
  await expect(conflict).toHaveCount(0);
  expect(await writes()).toBe(0);
  await page.keyboard.press("ControlOrMeta+s");
  await conflict
    .getByRole("button", { name: "Overwrite", exact: true })
    .click();
  await expect.poll(writes).toBe(1);
  await expect(editor).toContainText("My unsaved changes");
});

test("edits made during a slow save stay dirty when the older acknowledgement arrives", async ({
  page,
}) => {
  await page.goto(fixture + "?execute&watch");
  await page.getByRole("row").filter({ hasText: textName }).press("Enter");
  await expect(
    page.getByText("Synthetic file contents", { exact: true }),
  ).toBeVisible();
  const editor = page.locator(".monaco-editor").first();
  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText("Submitted");
  await page.evaluate(() => window.executeWatchFixture.holdWrite());
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByText("Saving", { exact: true })).toBeVisible();
  await page.keyboard.insertText(" newer draft");
  await page.evaluate(() => window.executeWatchFixture.releaseWrite());
  await expect(page.getByText("Saving", { exact: true })).toHaveCount(0);
  await expect(editor).toContainText("Submitted newer draft");
  const dirtyTab = page.getByRole("tab", {
    name: textName + " · Unsaved",
    exact: true,
  });
  await expect(dirtyTab).toHaveAttribute("data-dirty");
  await dirtyTab.press("Delete");
  const closeDialog = page.getByRole("dialog", { name: "Close tab?" });
  await expect(closeDialog).toContainText("One tab has unsaved changes.");
  await closeDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dirtyTab).toHaveAttribute("data-dirty");
  expect(
    await page.evaluate(
      () => Reflect.get(window, "executeFixtureWrites").length,
    ),
  ).toBe(1);
});
