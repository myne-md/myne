// Flow-logic: the calendar's page slide, in a real browser (owner, 2026-12-05).
//
// "Oklarda ileri geri yaparken de smooth geçmeli", and "bırakınca sanki 1 kere daha
// kayıyormuş gibi garip bişey oluyor". Both claims are about MOTION, which jsdom
// cannot see: it has no layout, no transitions and no `transitionend`. So the
// arithmetic lives in `tests/app/calendarSurface.test.tsx` and the movement is
// asserted here, by sampling the track's transform while the slide runs.

import { test, expect } from "@playwright/test";
import { installMockIpc } from "./mock-ipc";

/** Collect the strip's transform for `ms`, once per animation frame. */
async function sampleTransform(page: import("@playwright/test").Page, ms: number): Promise<string[]> {
  return page.evaluate(async (duration) => {
    const strip = document.querySelector('[data-testid="calendar.strip"]') as HTMLElement | null;
    if (strip === null) return [];
    const seen: string[] = [];
    const start = performance.now();
    await new Promise<void>((resolve) => {
      const tick = () => {
        const value = getComputedStyle(strip).transform;
        if (seen[seen.length - 1] !== value) seen.push(value);
        if (performance.now() - start >= duration) resolve();
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    return seen;
  }, ms);
}

test("a pager press SLIDES the track instead of swapping the month", async ({ page }) => {
  await installMockIpc(page, { notes: [] });
  await page.goto("/");
  await page.getByTestId("workspace.tab-calendar").click();
  // The month under test is whatever TODAY is in: the calendar opens on the real
  // current month, so the spec asserts that it CHANGED rather than naming one.
  const before = await page.getByTestId("calendar.heading").textContent();
  const seen = sampleTransform(page, 1200);
  await page.getByTestId("calendar.next").click();
  await expect(page.getByTestId("calendar.heading")).not.toHaveText(before ?? "");

  // More than two distinct transforms means the track MOVED through intermediate
  // positions: a jump would show at most the start and the end.
  expect((await seen).length).toBeGreaterThan(2);
  // And it comes to rest on the middle page: `-33.3333%` of a three-page track is
  // one page left of its own origin, so the settled offset is -pageWidth.
  await expect
    .poll(async () =>
      page.getByTestId("calendar.strip").evaluate((el) => {
        const page = el.parentElement?.clientWidth ?? 0;
        const m = new DOMMatrixReadOnly(getComputedStyle(el).transform);
        return Math.abs(m.m41 + page) < 2;
      }),
    )
    .toBe(true);
});

test("the slide does not run a second time after it lands", async ({ page }) => {
  await installMockIpc(page, { notes: [] });
  await page.goto("/");
  await page.getByTestId("workspace.tab-calendar").click();
  const before = await page.getByTestId("calendar.heading").textContent();
  await page.getByTestId("calendar.next").click();
  await expect(page.getByTestId("calendar.heading")).not.toHaveText(before ?? "");
  // Settled: from here the track must be still. A second slide (the re-centre
  // animating because the reset raced the transition) would keep changing it.
  await page.waitForTimeout(50);
  const settled = await sampleTransform(page, 350);
  expect(settled).toHaveLength(1);
});
