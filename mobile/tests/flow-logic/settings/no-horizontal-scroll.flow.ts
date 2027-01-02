// Flow-logic: the Settings sheet is a vertical-only scroller (phone, 390x844).
// Headless Chromium + mock IPC, so NOT end-to-end. It proves neither the sheet
// body nor the Settings scroller can pan sideways on the root panel or a
// drilled panel, including while the panel slide transition is in flight.

import { test, expect, type Page } from "@playwright/test";
import { installMockIpc } from "../mock-ipc";

type AxisSample = { overflowX: string; scrollWidth: number; clientWidth: number; scrollLeft: number };
type AxisFrame = { body: AxisSample | null; scroller: AxisSample | null };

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

// The slide is 180ms, so sleep-then-measure only sees the settled layout.
// Sample both elements on every animation frame across the whole transition.
async function startAxisSampler(page: Page): Promise<void> {
  await page.evaluate(() => {
    const host = window as unknown as { __axisSamples?: AxisFrame[]; __stopAxisSampler?: () => void };
    const samples: AxisFrame[] = [];
    host.__axisSamples = samples;
    const measure = (el: HTMLElement | null): AxisSample | null => {
      if (!el) return null;
      return {
        overflowX: getComputedStyle(el).overflowX,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollLeft: el.scrollLeft,
      };
    };
    let running = true;
    host.__stopAxisSampler = () => {
      running = false;
    };
    const tick = () => {
      if (!running) return;
      const body = document.querySelector<HTMLElement>('[data-testid="sheet.body"]');
      const scroller = (body?.children[1] as HTMLElement | undefined) ?? null;
      samples.push({ body: measure(body), scroller: measure(scroller) });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function stopAxisSampler(page: Page): Promise<AxisFrame[]> {
  return page.evaluate(() => {
    const host = window as unknown as { __axisSamples?: AxisFrame[]; __stopAxisSampler?: () => void };
    host.__stopAxisSampler?.();
    return host.__axisSamples ?? [];
  });
}

test.describe("mobile settings sheet horizontal axis", () => {
  test("root and Editor panels cannot scroll sideways", async ({ page }) => {
    await installMockIpc(page, {});
    await page.goto("/");

    await page.getByRole("button", { name: "Settings" }).first().click();
    await expect(page.getByTestId("settings.panel-title")).toBeVisible();
    await page.waitForTimeout(500);
    await assertAxisLocked(page);

    await startAxisSampler(page);
    await page.getByText("Editor", { exact: true }).click();
    await expect(page.getByTestId("settings.panel-title")).toHaveText("Editor");
    await page.waitForTimeout(450);
    const samples = await stopAxisSampler(page);
    expect(samples.length).toBeGreaterThan(0);
    // The translated scroller widens body.scrollWidth mid-slide; hidden overflow clips it.
    for (const frame of samples) {
      expect(frame.body).not.toBeNull();
      expect(frame.scroller).not.toBeNull();
      for (const el of [frame.body!, frame.scroller!]) {
        expect(el.overflowX).toBe("hidden");
        expect(el.scrollLeft).toBe(0);
      }
      expect(frame.scroller!.scrollWidth <= frame.scroller!.clientWidth).toBe(true);
    }
    await assertAxisLocked(page);
  });
});
