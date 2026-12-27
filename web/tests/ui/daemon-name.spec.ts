import { expect, test } from "@playwright/test";

test("daemon name editor persists a name and restores the endpoint default", async ({
  page,
}) => {
  await page.setViewportSize({ width: 350, height: 750 });
  await page.goto("/tests/fixtures/daemon-name.html");
  const displayed = (name: string) =>
    page.getByRole("heading", { name, exact: true });
  const editor = page.getByRole("button", { name: "Edit appearance" });
  await expect(displayed("studio")).toBeVisible();
  await page.locator("header").filter({ has: editor }).hover();
  await editor.click();
  const input = page.getByRole("textbox", { name: "Daemon name" });
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute("placeholder", "studio");
  await input.fill("  리을 Studio  ");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(displayed("리을 Studio")).toBeVisible();
  await page.setViewportSize({ width: 1250, height: 890 });
  await page.reload();
  await expect(displayed("리을 Studio")).toBeVisible();
  await page.locator("header").filter({ has: editor }).hover();
  await editor.click();
  await input.clear();
  await input.press("Enter");
  await expect(displayed("studio")).toBeVisible();
  await page.goto("/tests/fixtures/daemon-name.html?old");
  await expect(displayed("studio")).toBeVisible();
  await expect(editor).toHaveCount(0);
});
