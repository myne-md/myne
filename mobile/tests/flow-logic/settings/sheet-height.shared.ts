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

export function runSettingsSheetHeightSpec(): void {
  test.describe("Settings sheet height", () => {
    test("shrinks back to the root's height when you come back from a long panel", async ({ page }) => {
      await installMockIpc(page, { notes: [{ id: NOTE_ID, text: BODY }], syncStatus: { state: "idle" } });
      await page.goto("/");
      // The shell's first landmark differs by tier: a phone header, a rail split.
      await expect(
        page.getByTestId("workspace.app-header").or(page.getByTestId("workspace.split")).first(),
      ).toBeVisible();

      await page.getByRole("button", { name: "Settings" }).first().click();
      await expect(page.getByText("Options", { exact: true })).toBeVisible();
      // Let the open animation and the first-paint measurement settle.
      await page.waitForTimeout(600);
      const rootHeight = await sheetBodyHeight(page);

      // A long panel: Editor carries several groups, so its natural height is
      // comfortably taller than the root list.
      await page.getByText("Editor", { exact: true }).click();
      await page.waitForTimeout(600);
      const editorHeight = await sheetBodyHeight(page);
      expect(editorHeight).toBeGreaterThan(rootHeight + 20);

      // Back to the root.
      await page.getByRole("button", { name: "Back" }).first().click();
      // Wait for the root to be the panel on screen before measuring, so the
      // assertion cannot pass or fail on a click that went nowhere.
      await expect(page.getByText("Options", { exact: true })).toBeVisible();
      await page.waitForTimeout(600);
      const backHeight = await sheetBodyHeight(page);

      expect(backHeight).toBeLessThanOrEqual(rootHeight + 8);
    });
  });
}
