// Flow-logic: Settings → Editor → date, time and time zone (myne-md/myne#609).
// Headless Chromium + mock IPC, so NOT end-to-end. It proves the three rows are
// wired: a pick reaches the setter, the zone row is a LIST rather than a field
// that asks for an IANA identifier from memory, and a write that fails says so
// instead of leaving a value the vault does not hold.
//
// **Why this tier at all, when the surface already has a manual roster item.**
// The half that made this feature inert on mobile in the first place was wiring:
// a control that renders, reads a preference, and calls nothing. That is exactly
// what a mocked IPC can assert cheaply and on every push, and the lane it runs in
// (`mobile-flow-logic`) executes on every push, unlike the desktop E2E lane,
// which has been manual and pre-release only since myne-md/myne#579.
//
// **What this tier cannot touch, and the roster owns instead:** a real
// `vault.prefs` write arriving over sync from another device, and which side of
// the merge each of the three fields lands on. The mock answers whatever it was
// seeded with, so a spec here asserting those would be asserting the mock.

import { test, expect } from "@playwright/test";
import { installMockIpc } from "../mock-ipc";

const NOTE_ID = "note-date-time-1";
const BODY = `---\ntitle: Draft\n---\n\n- [ ] pay rent [due:: 2026-08-01]\n`;

/** Seed the same way the sibling settings specs do: the shell needs a vault
 *  with at least one note before Settings is reachable. */
type Seed = Parameters<typeof installMockIpc>[1];
function seed(extra: Seed = {}): Seed {
  return { noteIds: [NOTE_ID], noteBodies: { [NOTE_ID]: BODY }, ...extra };
}

/** Settings → Editor, where the date and time block lives. */
async function openEditorPanel(page: import("@playwright/test").Page): Promise<void> {
  await page.getByRole("button", { name: "Settings" }).first().click();
  // Wait for the rail before clicking into it: without this the click can land
  // before the sheet mounts and the run then times out on the panel's contents
  // with a page snapshot showing the notes list, which reads as a missing testid
  // rather than a race.
  await expect(page.getByText("Editor", { exact: true })).toBeVisible();
  await page.getByText("Editor", { exact: true }).click();
  // The block sits below the editor toggles, so it needs scrolling into view
  // before Playwright's visibility check will pass on a 390px-tall phone
  // viewport.
  await page.getByTestId("settings.dateTime.date-select").scrollIntoViewIfNeeded();
  await expect(page.getByTestId("settings.dateTime.date-select")).toBeVisible();
}

type Win = {
  __dateFormatWrites?: (string | null)[];
  __timeFormatWrites?: (string | null)[];
  __timezoneWrites?: (string | null)[];
};

test.describe("mobile date and time settings", () => {
  test("picking a date format reaches the setter", async ({ page }) => {
    await installMockIpc(page, seed());
    await page.goto("/");
    await openEditorPanel(page);

    const select = page.getByTestId("settings.dateTime.date-select");
    await expect(select).toBeVisible();
    await select.selectOption("dmy");

    await expect
      .poll(() => page.evaluate(() => (window as unknown as Win).__dateFormatWrites))
      .toEqual(["dmy"]);
  });

  test("choosing the system option CLEARS the stored value rather than storing a name", async ({
    page,
  }) => {
    // `null` is what the blob omits, and the mapping lives in one place for the
    // reason the block's own comment gives: it was written four times and had to
    // agree.
    await installMockIpc(page, seed({ prefs: { date_format: "dmy" } }));
    await page.goto("/");
    await openEditorPanel(page);

    await page.getByTestId("settings.dateTime.date-select").selectOption("system");

    await expect
      .poll(() => page.evaluate(() => (window as unknown as Win).__dateFormatWrites))
      .toEqual([null]);
  });

  test("picking a time format reaches its setter through the segmented control", async ({
    page,
  }) => {
    await installMockIpc(page, seed());
    await page.goto("/");
    await openEditorPanel(page);

    // A HYPHEN before the value. `Segmented` derives its segment testids as
    // `${testIdPrefix}-${value}`, which the reminders flow tier also reads
    // (`settings.reminders-horizon-picker-1`). This read a dot until
    // myne-md/myne#609 met develop's component at a merge.
    await page.getByTestId("settings.dateTime.time-segmented-24h").click();

    await expect
      .poll(() => page.evaluate(() => (window as unknown as Win).__timeFormatWrites))
      .toEqual(["24h"]);
  });

  test("the zone row offers this device first, then a closed list of zones", async ({
    page,
  }) => {
    // The row used to be free text whose placeholder was an identifier, so a
    // reader had to know that their zone is spelled `Europe/Istanbul`. The list
    // comes from the runtime's own ICU data and leads with the device's zone.
    await installMockIpc(page, seed());
    await page.goto("/");
    await openEditorPanel(page);

    await page.getByTestId("settings.dateTime.zone-select").click();
    const list = page.getByTestId("settings.dateTime.zone-list");
    await expect(list).toBeVisible();
    await expect(page.getByTestId("settings.dateTime.zone-option.0")).toHaveAttribute(
      "data-value",
      "",
    );
    await expect(page.getByTestId("settings.dateTime.zone-option.0")).toContainText(
      "This device",
    );
    await expect(
      list.locator('[data-value="Europe/Istanbul"]'),
    ).toHaveCount(1);
  });

  test("searching a city and tapping it commits the identifier", async ({ page }) => {
    await installMockIpc(page, seed());
    await page.goto("/");
    await openEditorPanel(page);

    await page.getByTestId("settings.dateTime.zone-select").click();
    await page.getByTestId("settings.dateTime.zone-search").fill("istanbul");
    const option = page.getByTestId("settings.dateTime.zone-list").locator('[data-value="Europe/Istanbul"]');
    await expect(option).toBeVisible();
    // The threshold is a city and an offset, not an identifier: the label leads
    // with the offset the reader can see on their own clock.
    await expect(option).toContainText("UTC+");
    await option.click();

    await expect
      .poll(() => page.evaluate(() => (window as unknown as Win).__timezoneWrites))
      .toEqual(["Europe/Istanbul"]);
    await expect(page.getByTestId("settings.dateTime.zone-select")).toContainText("Istanbul");
  });

  test("choosing this device CLEARS the stored zone rather than storing a name", async ({
    page,
  }) => {
    await installMockIpc(page, seed({ prefs: { timezone: "Europe/Istanbul" } }));
    await page.goto("/");
    await openEditorPanel(page);

    await page.getByTestId("settings.dateTime.zone-select").click();
    await page.getByTestId("settings.dateTime.zone-option.0").click();

    await expect
      .poll(() => page.evaluate(() => (window as unknown as Win).__timezoneWrites))
      .toEqual([null]);
  });

  test("a write that fails says so and keeps the stored zone", async ({ page }) => {
    await installMockIpc(page, seed({
      prefs: { timezone: "Europe/Berlin" },
      timezoneWriteFails: true,
    }));
    await page.goto("/");
    await openEditorPanel(page);

    await page.getByTestId("settings.dateTime.zone-select").click();
    await page.getByTestId("settings.dateTime.zone-search").fill("istanbul");
    await page.getByTestId("settings.dateTime.zone-list").locator('[data-value="Europe/Istanbul"]').click();

    await expect
      .poll(() => page.evaluate(() => (window as unknown as Win).__timezoneWrites))
      .toEqual(["Europe/Istanbul"]);
    // The row still states the zone the vault holds, and the helper line says the
    // save failed rather than describing the setting it did not apply.
    await expect(page.getByTestId("settings.dateTime.zone-select")).toContainText("Berlin");
    await expect(page.locator("#settings-datetime-zone-help")).toContainText("Couldn't save");

    // And opening the list again clears it: the failure describes one write, so a
    // row that is about to be retried must not still be wearing the last refusal.
    await page.getByTestId("settings.dateTime.zone-select").click();
    await expect(page.locator("#settings-datetime-zone-help")).not.toContainText("Couldn't save");
  });
});
