// Shared body for the Settings sheet-height spec, run by two thin specs: one in
// `settings/` (phone, 390x844) and one in `tablet/` (iPad portrait, 834x1194).
//
// The two are not a copy for the sake of coverage. The height logic caps the
// panel at 80% of `window.innerHeight`, so which bug you get depends on the
// viewport: on a phone the Editor panel's natural height stays under the cap and
// the sheet always comes back to `height: auto`, while on a tablet it hits the
// cap and the element keeps an explicit px height. That second case is the one
// that shipped broken (a long panel then Back left Settings expanded at the tall
// detent, owner 2026-12-04), so a phone-only spec proves nothing about it.
import { test, expect, type Page } from "@playwright/test";
import { installMockIpc } from "../mock-ipc";

const NOTE_ID = "note-1";
const BODY = "---\ntitle: Hello\n---\n\nBody\n";

async function sheetBodyHeight(page: Page): Promise<number> {
  const box = await page.getByTestId("sheet.body").boundingBox();
  expect(box).not.toBeNull();
  return box!.height;
}

/**
 * The card animates `height` (var(--duration-slow)), so a fixed sleep can
 * measure mid-transition: a 600ms wait read 653 where the settled panel is 995,
 * and the tablet spec failed on the runner while passing on a faster laptop.
 * Sample until two consecutive reads agree instead of guessing a duration.
 */
async function settledSheetBodyHeight(page: Page): Promise<number> {
  // The card's height transition is var(--duration-slow); give it a full second
  // before sampling, then wait until two consecutive 100ms reads agree. Two
  // early reads can plateau mid-transition: 653 was read twice before the panel
  // reached 995.
  await page.waitForTimeout(1000);
  let previous = -1;
  for (let i = 0; i < 40; i += 1) {
    const height = await sheetBodyHeight(page);
    if (Math.abs(height - previous) < 1) return height;
    previous = height;
    await page.waitForTimeout(100);
  }
  return previous;
}

export function runSettingsSheetHeightSpec(): void {
  test.describe("Settings sheet height", () => {
    // The bug needs a panel TALLER than the root list, because it is the
    // long -> short swap that left the sheet at the tall detent. On a tablet
    // that is wider than it is tall the root list is the tallest surface in
    // Settings (measured at 1280x800: root 649, Editor 653, nothing scrolls),
    // so that state does not exist there and the spec would assert a premise the
    // device cannot show. The portrait and phone projects run it.
    test.skip(
      ({ viewport }) => (viewport?.width ?? 0) >= 1000 && (viewport?.height ?? 0) < 1000,
      "a landscape tablet has no Settings panel taller than the root list",
    );

    test("shrinks back to the root's height when you come back from a long panel", async ({ page }) => {
      await installMockIpc(page, { notes: [{ id: NOTE_ID, text: BODY }], syncStatus: { state: "idle" } });
      await page.goto("/");
      // The shell's first landmark differs by tier: a phone header, a rail split.
      await expect(
        page.getByTestId("workspace.app-header").or(page.getByTestId("workspace.split")).first(),
      ).toBeVisible();

      await page.getByRole("button", { name: "Settings" }).first().click();
      await expect(page.getByText("Options", { exact: true })).toBeVisible();
      const rootHeight = await settledSheetBodyHeight(page);

      // A long panel: Editor carries several groups, so its natural height is
      // comfortably taller than the root list.
      await page.getByText("Editor", { exact: true }).click();
      const editorHeight = await settledSheetBodyHeight(page);
      expect(editorHeight).toBeGreaterThan(rootHeight + 20);

      // Back to the root.
      await page.getByRole("button", { name: "Back" }).first().click();
      // Wait for the root to be the panel on screen before measuring, so the
      // assertion cannot pass or fail on a click that went nowhere.
      await expect(page.getByText("Options", { exact: true })).toBeVisible();
      const backHeight = await settledSheetBodyHeight(page);

      expect(backHeight).toBeLessThanOrEqual(rootHeight + 8);
    });
  });
}
