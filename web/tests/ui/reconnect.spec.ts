import { test, expect } from "@playwright/test";
test("RPC reconnects after daemon restart and half-open loss, but not explicit disconnect", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.clock.install();
  await page.goto("/tests/fixtures/reconnect.html");
  await expect(page.getByLabel("Connection")).toHaveText("reachable");
  await expect(page.getByLabel("Attempts")).toHaveText("1");
  await page.getByRole("button", { name: "Daemon restart" }).click();
  await expect(page.getByLabel("Connection")).toHaveText("offline");
  await page.clock.runFor(500);
  await expect(page.getByLabel("Instance")).toHaveText("daemon-2");
  await page.getByRole("button", { name: "Drop packets" }).click();
  await page.clock.runFor(10500);
  await expect(page.getByLabel("Instance")).toHaveText("daemon-3");
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.getByRole("button", { name: "Online", exact: true }).click();
  await page.clock.fastForward(60000);
  await expect(page.getByLabel("Connection")).toHaveText("offline");
  await expect(page.getByLabel("Attempts")).toHaveText("3");
  expect(errors).toEqual([]);
});

test("an offline machine exposes a keyboard-accessible retry without changing the other machine or workspace", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (/STRICT_|REACTIVITY_HALTED/.test(message.text()))
      errors.push(message.text());
  });
  await page.setViewportSize({ width: 1040, height: 670 });
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
  await page.addInitScript(() => {
    const names = ["Studio", "Build"];
    localStorage.setItem(
      "rieul.machines.v1",
      JSON.stringify(
        names.map((name) => ({
          id: name,
          name,
          baseUrl: "https://" + name.toLowerCase() + ".invalid:9012",
          clientId: "test",
          clientSecret: "test",
        })),
      ),
    );
    localStorage.setItem("rieul.expanded-machines.v1", JSON.stringify(names));
    const opens: string[] = [];
    Object.assign(window, {
      fixtureOpens: opens,
      WebTransport: class {
        constructor(url: string) {
          opens.push(new URL(url).hostname);
          throw new Error("The remote machine could not be reached.");
        }
      },
    });
  });
  const opens = () =>
    page.evaluate(() => Reflect.get(window, "fixtureOpens") as string[]);
  await page.goto("/");
  const studio = page.locator('[data-machine-group="Studio"]');
  const status = studio.getByRole("button", {
    name: /Connection: .*Reconnecting/,
  });
  await expect(status).toBeVisible();
  expect((await opens()).sort()).toEqual(["build.invalid", "studio.invalid"]);
  await studio.getByRole("button", { name: "Daemon", exact: true }).click();
  const tab = page.getByRole("tab", { name: "Daemon", exact: true });
  await expect(tab).toHaveAttribute("aria-description", /Studio.*Reconnecting/);
  await page.clock.fastForward(1800);
  await expect(
    page.getByRole("status").filter({ hasText: "Reconnecting…" }),
  ).toHaveCount(1);
  await status.focus();
  await expect(status).toBeFocused();
  await status.press("Enter");
  const detail = page.getByRole("dialog", { name: "Studio connection" });
  await expect(detail).toContainText("Next retry");
  const error = detail.getByText("The remote machine could not be reached.");
  await expect(error).toBeVisible();
  expect(
    await error.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  const previous = await opens();
  await detail.getByText("Reconnect now").click();
  await expect(detail).toHaveCount(0);
  await expect.poll(opens).toEqual([...previous, "studio.invalid"]);
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab")).toHaveCount(1);
  await page.setViewportSize({ width: 360, height: 640 });
  await status.click();
  await expect(detail).toBeVisible();
  const bounds = (await detail.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(360);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(640);
  await page.keyboard.press("Escape");
  await expect(detail).toHaveCount(0);
  expect(errors).toEqual([]);
});
