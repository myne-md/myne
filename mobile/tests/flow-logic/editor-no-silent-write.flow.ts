// Flow-logic: the editor's write discipline — opening a note must never write
// on its own. Headless Chromium against the dev server with mock IPC — NOT an
// end-to-end suite. Pins two data-integrity invariants around the open-note
// buffer:
//
//   • an open alone never rewrites the note — not on mount (the desktop
//     mount-rewrite class), and not on backgrounding (the pagehide flush must
//     skip an untouched buffer: a no-op rewrite burns a fresh nonce + bumps
//     `updated:`, which reads as a phantom edit to sync on other devices);
//   • an EDITED note still flushes on backgrounding — exactly once, with the
//     typed content (the flush exists for the app-suspend save; the no-op skip
//     must not eat real edits);
//   • a FAILED read never binds the editor: the user stays on the list and no
//     later flush can hand the note's id a blank body (silent data loss).

import { test, expect, type Page } from "@playwright/test";
import { installMockIpc } from "./mock-ipc";

/** One seeded note with a frontmatter title + a recognizable body line. */
const NOTE = {
  id: "n1",
  text: "---\ntitle: Alpha\nupdated: 2026-07-01T10:00:00.000Z\n---\n\nalpha body line\n",
};

/** The writes that went through the LIVE SESSION rather than the stateless
 *  command. A live session owns the note while it is on screen (`SYNC-33`), so
 *  this is where an open note's save must land (myne-md/myne#849 review). */
async function readSessionPatches(page: Page): Promise<string[]> {
  return page.evaluate(
    () => (window as unknown as { __liveSessionPatches?: string[] }).__liveSessionPatches ?? [],
  );
}

async function readNoteUpdates(page: Page): Promise<string[]> {
  return page.evaluate(
    () => (window as unknown as { __noteUpdates?: string[] }).__noteUpdates ?? [],
  );
}

async function firePagehide(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
}

async function bootAndOpenNote(page: Page): Promise<void> {
  await installMockIpc(page, { notes: [NOTE] });
  await page.goto("/");
  await expect(page.getByTestId("workspace.app-header")).toBeVisible();
  await page.locator('[data-testid="notes.row"][data-note-id="n1"]').click();
  await expect(page.getByTestId("editor.top-bar")).toBeVisible();
}

test.describe("editor never writes silently", () => {
  test("opening a note never writes on its own", async ({ page }) => {
    await bootAndOpenNote(page);

    // A mount-triggered rewrite would land within moments of the editor
    // appearing; give it ample time to (not) happen.
    await page.waitForTimeout(1500);
    expect(await readNoteUpdates(page)).toHaveLength(0);
  });

  test("backgrounding an untouched note does not write", async ({ page }) => {
    await bootAndOpenNote(page);

    await firePagehide(page);

    await page.waitForTimeout(300);
    expect(await readNoteUpdates(page)).toHaveLength(0);
  });

  test("backgrounding an edited note flushes it exactly once", async ({ page }) => {
    await bootAndOpenNote(page);
    // Click the body LINE, not `.cm-content` — the live-preview frontmatter
    // renders a Properties widget whose key input sits at the content's
    // center, and a center-click types into that input instead of the note.
    await page.locator(".cm-content").getByText("alpha body line").click();
    await page.keyboard.press("End");
    await page.keyboard.type("edited marker");

    await firePagehide(page);

    await expect.poll(() => readNoteUpdates(page)).toHaveLength(1);
    const [update] = await readNoteUpdates(page);
    expect(update).toContain("edited marker");
    expect(update).toContain("alpha body line");
  });

  test("backgrounding an edited note drains the splice batch before the save", async ({ page }) => {
    await bootAndOpenNote(page);
    await page.clock.install();
    await page.locator(".cm-content").getByText("alpha body line").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" clock marker");

    await firePagehide(page);
    await page.clock.runFor(60);

    await expect.poll(() => readNoteUpdates(page)).toHaveLength(1);
    const updates = await readNoteUpdates(page);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toContain("clock marker");
    expect(updates[0]).not.toContain("updated: 2026-07-01T10:00:00.000Z");
    const patches = await readSessionPatches(page);
    expect(patches).toHaveLength(1);
    expect(patches[0]).toContain("clock marker");
  });

  test("typing while a background flush drains is kept in the saved text", async ({ page }) => {
    await installMockIpc(page, { notes: [NOTE], liveSpliceApplyDelayMs: 600 });
    await page.goto("/");
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();
    await page.locator('[data-testid="notes.row"][data-note-id="n1"]').click();
    await expect(page.getByTestId("editor.top-bar")).toBeVisible();
    await page.locator(".cm-content").getByText("alpha body line").click();
    await page.keyboard.press("End");
    await page.keyboard.type("early marker");
    await page.waitForTimeout(80);

    await firePagehide(page);
    await page.keyboard.type(" late marker");

    await expect.poll(() => readNoteUpdates(page)).toHaveLength(1);
    const updates = await readNoteUpdates(page);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toContain("early marker");
    expect(updates[0]).toContain("late marker");
  });

  test("an open note's save goes through the LIVE SESSION, not the stateless command", async ({
    page,
  }) => {
    // The C1 defect this pins: the funnel used to live in the editor's flush
    // closure, so a spec could pass with the routing removed. Here the routing IS
    // the assertion, and the mock's patch handler refuses a note nothing opened, so
    // this also proves something opened it first.
    await bootAndOpenNote(page);
    // Click the body LINE, not `.cm-content`: the live-preview frontmatter renders
    // a Properties widget at the content's centre, so a centre-click lands in that
    // widget's key input and the typed text splits between it and the note. That
    // is what this spec did, and it failed 5 times in 12 locally and once in CI with
    // the body holding "routed edit" and "session-" gone into the widget.
    await page.locator(".cm-content").getByText("alpha body line").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" session-routed edit");
    await firePagehide(page);

    await expect.poll(() => readSessionPatches(page)).toHaveLength(1);
    const [patched] = await readSessionPatches(page);
    expect(patched).toContain("session-routed edit");
  });

  test("a failed read never binds the editor", async ({ page }) => {
    await installMockIpc(page, { notes: [NOTE], noteReadErrorIds: ["n1"] });
    await page.goto("/");
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();

    await page.locator('[data-testid="notes.row"][data-note-id="n1"]').click();

    // The open fails: the list stays up with the failure banner, and no editor
    // is bound to the unreadable note.
    await expect(page.getByText("Couldn't open this note.")).toBeVisible();
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();
    await expect(page.getByTestId("editor.top-bar")).toHaveCount(0);

    // Backgrounding now must write nothing — a bound empty buffer here would
    // overwrite the real note body with "".
    await firePagehide(page);
    await page.waitForTimeout(300);
    expect(await readNoteUpdates(page)).toHaveLength(0);
  });
});
