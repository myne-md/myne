// Flow-logic: the Settings sheet is a vertical-only scroller (phone, 390x844).
// Headless Chromium + mock IPC, so NOT end-to-end. It proves neither the sheet
// body nor the Settings scroller can pan sideways on the root panel or a
// drilled panel, including while the panel slide transition is settling.

import { test, expect, type Page } from "@playwright/test";
import { installMockIpc } from "../mock-ipc";

async function assertAxisLocked(page: Page): Promise<void> {
  const result = await page.evaluate(() => {
    const body = document.querySelector<HTMLElement>('[data-testid="sheet.body"]');
    const scroller = body?.children[1] as HTMLElement | undefined;
    if (!body || !scroller) return null;
    const measure = (el: HTMLElement) => {
      const overflowX = getComputedStyle(el).overflowX;
      const fits = el.scrollWidth <= el.clientWidth;
      el.scrollLeft = 100;
      return { overflowX, fits, scrollLeft: el.scrollLeft };
    };
    return { body: measure(body), scroller: measure(scroller) };
  });
  expect(result).not.toBeNull();
  for (const el of [result!.body, result!.scroller]) {
    expect(el.overflowX).toBe("hidden");
    expect(el.fits).toBe(true);
    expect(el.scrollLeft).toBe(0);
  }
}

test.describe("mobile settings sheet horizontal axis", () => {
  test("root and Editor panels cannot scroll sideways", async ({ page }) => {
    await installMockIpc(page, {});
    await page.goto("/");

    await page.getByRole("button", { name: "Settings" }).first().click();
    await expect(page.getByTestId("settings.panel-title")).toBeVisible();
    await page.waitForTimeout(500);
    await assertAxisLocked(page);

    await page.getByText("Editor", { exact: true }).click();
    await expect(page.getByTestId("settings.panel-title")).toHaveText("Editor");
    await page.waitForTimeout(500);
    await assertAxisLocked(page);
  });
});
