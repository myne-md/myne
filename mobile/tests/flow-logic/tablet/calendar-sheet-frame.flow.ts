// Flow-logic: the calendar's own sheets on a TABLET (owner, 2026-12-04).
//
// The surface used to go `position: fixed` over the whole screen whenever one of
// its sheets was open, because on a phone the sheet has to rise from the bottom
// edge past the tab bar. On an iPad there is no tab bar: the same rule dropped the
// navigation rail and stretched the day grid across the device while the user was
// filling in the new-event form. This pins the tablet answer — the surface stays a
// column and the rail stays on screen — and the phone keeps the overlay.

import { test, expect } from "@playwright/test";
import { installMockIpc } from "../mock-ipc";

test("keeps the rail and the column while a calendar sheet is open", async ({ page }) => {
  await installMockIpc(page, { notes: [], syncStatus: { state: "idle" } });
  await page.goto("/");
  await page.getByTestId("workspace.split").waitFor();
  // Expanded navigates from the rail, medium from the phone TabBar scoped to the
  // list column (the two-pane tier), the same branch `graph.flow.ts` takes.
  const expanded = (page.viewportSize()?.width ?? 0) >= 1000;
  const openCalendar = expanded ? "ribbon.nav-calendar" : "workspace.tab-calendar";
  const navigation = expanded ? "ribbon.nav-notes" : "workspace.tab-notes";
  await page.getByTestId(openCalendar).click();

  const surface = page.getByTestId("calendar.surface");
  await expect(surface).toBeVisible();
  await expect(page.getByTestId(navigation)).toBeVisible();

  // The view menu is one of the surface's sheets, so it takes the same branch a
  // composer or an editor does.
  await page.getByTestId("calendar.view-menu").click();
  await expect(page.getByTestId("calendar.view-day")).toBeVisible();

  expect(await surface.evaluate((el) => getComputedStyle(el).position)).toBe("relative");
  await expect(page.getByTestId(navigation)).toBeVisible();

  // The month title and the grid share one left edge, and the body is bounded
  // rather than reaching the device's edge.
  await page.getByTestId("calendar.view-day").click();
  await page.waitForTimeout(300);
  const edges = await surface.evaluate((el) => {
    const title = el.querySelector('[data-testid="calendar.heading"]');
    const grid = el.querySelector('.myne-calendar__month, [data-testid="calendar.timegrid"]');
    return {
      surface: Math.round(el.getBoundingClientRect().left),
      title: Math.round(title?.getBoundingClientRect().left ?? -1),
      grid: Math.round(grid?.getBoundingClientRect().left ?? -1),
      width: Math.round(el.getBoundingClientRect().width),
    };
  });
  expect(edges.title).toBe(edges.grid);
  expect(edges.title - edges.surface).toBe(20);
  expect(edges.width).toBeLessThanOrEqual(980);
});
