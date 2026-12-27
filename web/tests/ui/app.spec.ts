import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  // No real daemon, credentials, user browser profile, or transport connection.
  await page.addInitScript(() => {
    Object.defineProperty(window, "WebTransport", {
      configurable: true,
      value: class {
        constructor() {
          throw new Error("isolated UI fixture: offline");
        }
      },
    });
  });
});
test("empty app adds a synthetic machine and restores it on reload", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await page
    .getByRole("textbox", { name: "Machine name" })
    .fill("Fixture machine");
  await page
    .getByRole("textbox", { name: "Machine URL" })
    .fill("fixture.invalid");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Pair machine" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Fixture machine", exact: true }),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("tab")).toHaveCount(0);
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Fixture machine", exact: true }),
  ).toHaveAttribute("aria-expanded", "true");
  expect(
    await page.evaluate(
      () => JSON.parse(localStorage.getItem("rieul.machines.v1")!)[0].baseUrl,
    ),
  ).toBe("https://fixture.invalid:9012");
  expect(errors).toEqual([]);
});
test("on mobile the first machine opens setup and returns to the expanded list with no tabs", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const add = page.getByRole("button", { name: "Add machine", exact: true });
  await expect(add).toBeInViewport();
  await add.click();
  const name = page.getByRole("textbox", { name: "Machine name" });
  await expect(name).toBeInViewport();
  await name.fill("Studio");
  await page
    .getByRole("textbox", { name: "Machine URL" })
    .fill("studio.invalid");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  const studio = page.getByRole("button", { name: "Studio", exact: true });
  await expect(studio).toHaveAttribute("aria-expanded", "true");
  await expect(studio).toBeInViewport();
  await expect(page.getByRole("tab")).toHaveCount(0);
  await page.getByRole("button", { name: "Daemon", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Daemon" })).toBeInViewport();
  await expect(page.locator(".workbench-mobile-header")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Back to app rail" }),
  ).toBeInViewport();
});
test("machine disclosures stay open together across reloads", async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (localStorage.getItem("fixture-seeded")) return;
    localStorage.setItem("fixture-seeded", "true");
    localStorage.setItem(
      "rieul.machines.v1",
      JSON.stringify(
        ["A", "B"].map((id) => ({
          id,
          name: `Fixture ${id}`,
          baseUrl: `https://${id.toLowerCase()}.invalid:9012`,
        })),
      ),
    );
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Fixture B", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Fixture B", exact: true }),
  ).toHaveAttribute("aria-expanded", "true");
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Fixture B", exact: true }),
  ).toHaveAttribute("aria-expanded", "true");
});
test("Solid consumers share writers, retain them on partial unmount, reload and replace storage scope", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/bunja.html");
  await page.getByRole("button", { name: "Add from one", exact: true }).click();
  await expect(page.getByLabel("one")).toHaveText("1");
  await expect(page.getByLabel("two")).toHaveText("1");
  const writes = () =>
    page.evaluate(() =>
      (
        window as unknown as { fixture: { domains: { writes: number }[] } }
      ).fixture.domains.map((domain) => domain.writes),
    );
  expect(await writes()).toEqual([2, 0]);
  await page.getByRole("button", { name: "One consumer", exact: true }).click();
  await page.getByRole("button", { name: "Add from one", exact: true }).click();
  expect(await writes()).toEqual([4, 0]);
  await page.getByRole("button", { name: "Unmount all", exact: true }).click();
  await expect(page.getByLabel("one")).toHaveCount(0);
  // The Bunja adapter delays final cleanup by one timer tick.
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { fixture: { cleanups: number } }).fixture
            .cleanups,
      ),
    )
    .toBe(1);
  await page.evaluate(() =>
    (
      window as unknown as {
        fixture: { lastStore: { toggleMachine(id: string): void } };
      }
    ).fixture.lastStore.toggleMachine("removed"),
  );
  expect(await writes()).toEqual([4, 0]);
  await page.getByRole("button", { name: "Remount", exact: true }).click();
  await expect(page.getByLabel("one")).toHaveText("2");
  await expect(page.getByLabel("two")).toHaveText("2");
  await page
    .getByRole("button", { name: "Replace domain", exact: true })
    .click();
  await expect(page.getByLabel("one")).toHaveText("0");
  await expect(page.getByLabel("two")).toHaveText("0");
  await page.getByRole("button", { name: "Add from two", exact: true }).click();
  await expect(page.getByLabel("one")).toHaveText("1");
  expect(await writes()).toEqual([4, 2]);
});

test("explorer child observers wait for the shared Bunja owner and retain one subscription", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/explorer.html");
  await expect(page.getByLabel("one")).toHaveText("Fixture root");
  await expect(page.getByLabel("two")).toHaveText("Fixture root");
  const metrics = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            explorerFixture: {
              opens: number;
              closes: number;
              earlyCalls: number;
            };
          }
        ).explorerFixture,
    );
  expect(await metrics()).toEqual({ opens: 1, closes: 0, earlyCalls: 0 });
  await page
    .getByRole("button", { name: "Keep one owner", exact: true })
    .click();
  await expect(page.getByLabel("two")).toHaveCount(0);
  await expect(page.getByLabel("one")).toHaveText("Fixture root");
  expect(await metrics()).toEqual({ opens: 1, closes: 0, earlyCalls: 0 });
  await page
    .getByRole("button", { name: "Remove owners", exact: true })
    .click();
  await expect.poll(async () => (await metrics()).closes).toBe(1);
  expect(await metrics()).toEqual({ opens: 1, closes: 1, earlyCalls: 0 });
});

test("Solid signals observe child mount writes and isolate Bunja providers", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/signals.html");
  await expect(page.getByLabel("first", { exact: true })).toHaveText("1");
  await expect(page.getByLabel("second", { exact: true })).toHaveText("0");
  await page.getByRole("button", { name: "Increment first" }).click();
  await expect(page.getByLabel("first", { exact: true })).toHaveText("2");
  await expect(page.getByLabel("second", { exact: true })).toHaveText("0");
});

test("pane split and close preserve the controlled workbench layout", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem(
      "rieul.machines.v1",
      JSON.stringify([
        { id: "A", name: "Fixture A", baseUrl: "https://a.invalid:9012" },
      ]),
    );
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Files", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Pane actions", exact: true }),
  ).toHaveCount(1);
  await page.getByRole("button", { name: "Split right", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Pane actions", exact: true }),
  ).toHaveCount(2);
  await page
    .getByRole("button", { name: "Pane actions", exact: true })
    .last()
    .click();
  await expect
    .poll(() =>
      page.getByRole("menu").evaluate((menu) => {
        const rect = menu.getBoundingClientRect();
        return (
          rect.left >= 0 &&
          rect.top >= 0 &&
          rect.right <= innerWidth &&
          rect.bottom <= innerHeight
        );
      }),
    )
    .toBe(true);
  await page.getByRole("menuitem", { name: "Close pane", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Pane actions", exact: true }),
  ).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("Solid signals release replaced scope lifetimes and ignore stale writes", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/tests/fixtures/signals.html");
  const result = page.getByLabel("replacement", { exact: true });
  const metrics = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            signalFixture: { mounts: number; cleanups: number };
          }
        ).signalFixture,
    );
  await expect(result).toHaveText("10");
  await expect.poll(metrics).toEqual({ mounts: 1, cleanups: 0 });
  await page
    .getByRole("button", { name: "Replace signal", exact: true })
    .click();
  await expect(result).toHaveText("20");
  await expect.poll(metrics).toEqual({ mounts: 2, cleanups: 1 });
  await page
    .getByRole("button", { name: "Write stale signal", exact: true })
    .click();
  await expect(result).toHaveText("20");
  await page
    .getByRole("button", { name: "Replace domain", exact: true })
    .click();
  await expect.poll(metrics).toEqual({ mounts: 3, cleanups: 2 });
  await page
    .getByRole("button", { name: "Write old domain", exact: true })
    .click();
  await expect(result).toHaveText("20");
  await page
    .getByRole("button", { name: "Remove reader", exact: true })
    .click();
  await expect(result).toHaveCount(0);
  await expect.poll(metrics).toEqual({ mounts: 3, cleanups: 3 });
  expect(errors).toEqual([]);
});

test("Screen workbench opens the catalog without manual connection controls", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "rieul.machines.v1",
      JSON.stringify([
        {
          id: "desktop-fixture",
          name: "Desktop fixture",
          baseUrl: "https://fixture.invalid:9012",
        },
      ]),
    );
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Screen", exact: true })
    .first()
    .click();
  const screen = page.getByRole("region", { name: "Screen" });
  await expect(screen).toBeVisible();
  await expect(
    screen.getByRole("navigation", { name: "Displays", exact: true }),
  ).toBeVisible();
  await expect(
    screen.getByRole("button", {
      name: /Open screen|Close screen|Reconnect|Open in another window/,
    }),
  ).toHaveCount(0);
  await expect(screen.getByRole("button", { name: /control/i })).toHaveCount(0);
  await expect(screen.locator(":scope > p")).toHaveCount(0);
  await expect(
    screen.getByLabel("Connection status", { exact: true }),
  ).toHaveCount(0);
  await expect(screen.getByRole("status")).toContainText(
    "Waiting for this machine to connect",
  );
});
