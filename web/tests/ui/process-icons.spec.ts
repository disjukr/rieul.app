import { expect, test, type Page } from "@playwright/test";

type FixtureWindow = Window & { fixtureCalls: number[][]; fixturePng: string };
function requested(page: Page) {
  return page.evaluate(() => (window as unknown as FixtureWindow).fixtureCalls);
}

test("requests visible process icons and batches icon reads", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/process-icons.html");
  await expect(page.getByTestId("pid-1").locator("img")).toBeVisible();
  await expect(page.getByTestId("pid-2").locator("img")).toHaveCount(0);
  expect((await requested(page)).flat()).not.toContain(3);
  await page.locator("#viewport").evaluate((viewport) => {
    viewport.scrollTop = viewport.scrollHeight;
  });
  await expect(page.getByTestId("pid-3").locator("img")).toBeVisible();

  await page.getByRole("button", { name: "Request 72 icons" }).click();
  await expect
    .poll(
      async () =>
        (await requested(page)).flat().filter((pid) => pid >= 100).length,
    )
    .toBe(72);
  expect(
    (await requested(page))
      .filter((batch) => batch[0] >= 100)
      .map((batch) => batch.length),
  ).toEqual([32, 32, 8]);
});

test("clears process icons on disconnect and ignores an old response after reconnect", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/process-icons.html?stale");
  await expect.poll(async () => (await requested(page)).length).toBe(1);
  const icon = page.getByTestId("pid-1").locator("img");
  await expect(icon).toHaveCount(0);
  await page.getByRole("button", { name: "Disconnect" }).click();
  await page.getByRole("button", { name: "Reconnect" }).click();
  const expected = await page.evaluate(
    () => (window as unknown as FixtureWindow).fixturePng,
  );
  await expect(icon).toHaveAttribute(
    "src",
    "data:image/png;base64," + expected,
  );
  await page.getByRole("button", { name: "Release old response" }).click();
  // Let the delayed fixture transport deliver the old response before
  // checking that it cannot replace the current generation's icon.
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  await expect(icon).toHaveAttribute(
    "src",
    "data:image/png;base64," + expected,
  );
  await page.getByRole("button", { name: "Disconnect" }).click();
  await expect(icon).toHaveCount(0);
});
