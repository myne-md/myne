// Flow-logic: a brand-new mobile note opens with a `title:` frontmatter block
// and puts the caret in the promoted title field (myne-md/myne#653 desktop
// parity). Headless Chromium against the dev server with mock IPC - NOT an
// end-to-end suite.
//
// Before this, mobile's new-note paths created `buildInitialPlaintext` bytes:
// the root note was EMPTY (no frontmatter, no title field to type into) and a
// foldered note carried only `folder:`. The title is frontmatter-only on this
// client, so a fresh root note had nowhere to put its name. Desktop fixed this
// in #653 and focuses `editor.frontmatter-title` on create; mobile never got
// the port.
//
// Typing must go into the title. With a frontmatter block in the buffer,
// focusing the CodeMirror view at offset 0 would place the caret BEFORE the
// opening `---` and the keystrokes would corrupt the block.

import { test, expect, type Page } from "@playwright/test";
import { installMockIpc } from "../mock-ipc";
import { longPress, swipeBackGesture } from "../helpers";

/** Two unrelated notes: `maybeSeedTestData` spreads a demo vault under vite dev
 *  for a vault of one note or fewer, which would muddy the write ledgers. */
const SEED = [
  { id: "note-a", text: "---\ntitle: Alpha\n---\n\nalpha\n" },
  { id: "note-b", text: "---\ntitle: Beta\n---\n\nbeta\n" },
];

/** Every durable note write the mock recorded, creates then updates. A fresh
 *  note may be created by autosave and then updated after the title commits, so
 *  the last entry is the state the user's title reached. */
function noteWrites(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __noteCreates?: string[]; __noteUpdates?: string[] };
    return [...(w.__noteCreates ?? []), ...(w.__noteUpdates ?? [])];
  });
}

/** Assert the persisted bytes have one leading frontmatter block carrying the
 *  typed title and no title text in the body. */
function expectWellFormedFrontmatter(raw: string, title: string): void {
  const lines = raw.split("\n");
  expect(lines[0], "the note must open with the frontmatter delimiter").toBe("---");
  const close = lines.indexOf("---", 1);
  expect(close, "the frontmatter block must close").toBeGreaterThan(0);
  const frontmatter = lines.slice(1, close);
  const body = lines.slice(close + 1).join("\n");
  expect(frontmatter).toContain(`title: ${title}`);
  expect(body).not.toContain(title);
}

test.describe("a brand-new note carries and focuses its title field", () => {
  test("the root button opens frontmatter and types immediately into the title", async ({ page }) => {
    await installMockIpc(page, { notes: SEED, statefulNoteWrites: true });
    await page.goto("/");
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();

    await page.getByTestId("notes.new-note").click();
    const title = page.getByTestId("editor.frontmatter-title");
    await expect(title).toBeVisible();
    await expect(title).toBeFocused();

    // Type immediately, without clicking into the body: the create focus owns
    // the keyboard.
    const typed = "Typed title immediately";
    await page.keyboard.type(typed);
    await expect(title).toHaveValue(typed);
    // Enter commits the title field (its change handler writes `title:` through
    // CodeMirror), then leaving the editor flushes the note.
    await page.keyboard.press("Enter");
    await page.waitForTimeout(50);
    await page.getByTestId("editor.back").click();
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();

    await expect
      .poll(async () => (await noteWrites(page)).at(-1) ?? "")
      .toContain(`title: ${typed}`);
    expectWellFormedFrontmatter((await noteWrites(page)).at(-1)!, typed);
  });

  test("an untouched new note discards on back without writing", async ({ page }) => {
    await installMockIpc(page, { notes: SEED, statefulNoteWrites: true });
    await page.goto("/");
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();

    await page.getByTestId("notes.new-note").click();
    // Immediately leave without typing. The buffer carries the create-time
    // frontmatter block, but no title and no body: it must be discarded rather
    // than persisted as an empty Untitled note. (The previous test types a
    // title first and proves that still persists.)
    await page.getByTestId("editor.back").click();
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();
    await expect(page.getByTestId("editor.top-bar")).toHaveCount(0);
    await page.waitForTimeout(1200);
    expect(await noteWrites(page)).toEqual([]);
  });

  test("a folder's New note seeds folder + title and focuses the title field", async ({ page }) => {
    await installMockIpc(page, {
      notes: SEED,
      prefs: { deliberate_folders: ["Projects/"] },
      statefulNoteWrites: true,
    });
    await page.goto("/");
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();

    await longPress(page, '[data-testid="notes.folder-row"][data-folder-path="Projects"]');
    await page.getByTestId("sheet.card").getByRole("button", { name: "New note" }).click();

    const title = page.getByTestId("editor.frontmatter-title");
    await expect(title).toBeVisible();
    await expect(title).toBeFocused();

    const typed = "Folder note title";
    await page.keyboard.type(typed);
    await expect(title).toHaveValue(typed);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(50);
    await page.getByTestId("editor.back").click();
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();

    await expect
      .poll(async () => (await noteWrites(page)).at(-1) ?? "")
      .toContain(`title: ${typed}`);
    const raw = (await noteWrites(page)).at(-1)!;
    expectWellFormedFrontmatter(raw, typed);
    expect(raw).toContain("folder: Projects/");
  });

  test("a tag added in the Properties widget persists an otherwise empty new note", async ({ page }) => {
    await installMockIpc(page, { notes: SEED, statefulNoteWrites: true });
    await page.goto("/");
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();

    await page.getByTestId("notes.new-note").click();
    const title = page.getByTestId("editor.frontmatter-title");
    await expect(title).toBeVisible();
    await expect(title).toHaveValue("");

    // The tag is the ONLY user content: title stays empty and the body stays
    // empty. A discard rule that looked at the title alone threw this note away
    // and took the tag with it.
    const tagInput = page.getByTestId("editor.frontmatter-tag-input").first();
    await tagInput.click();
    await page.keyboard.type("urgent");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("editor.frontmatter-tag")).toContainText("urgent");

    await page.getByTestId("editor.back").click();
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();

    await expect.poll(async () => (await noteWrites(page)).at(-1) ?? "").toContain("urgent");
    const raw = (await noteWrites(page)).at(-1)!;
    const lines = raw.split("\n");
    expect(lines[0]).toBe("---");
    const close = lines.indexOf("---", 1);
    const frontmatter = lines.slice(1, close).join("\n");
    const body = lines.slice(close + 1).join("\n");
    expect(frontmatter).toContain("tags:");
    expect(frontmatter).toContain("urgent");
    expect(body.trim()).toBe("");
  });
});

test.describe("swipe-back with the caret still in the title field", () => {
  // The swipe dispatches real TouchEvents, which only exist in a touch context.
  test.use({ hasTouch: true });

  test("a typed title commits on swipe-back without Enter or blur", async ({ page }) => {
    await installMockIpc(page, { notes: SEED, statefulNoteWrites: true });
    await page.goto("/");
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();

    await page.getByTestId("notes.new-note").click();
    const title = page.getByTestId("editor.frontmatter-title");
    await expect(title).toBeVisible();
    await expect(title).toBeFocused();

    const typed = "Typed then swiped";
    await page.keyboard.type(typed);
    await expect(title).toHaveValue(typed);

    // No Enter and no blur: the title input commits on `change`, so the write
    // path has to commit it before it reads the buffer.
    await swipeBackGesture(page, [10, 40, 100, 160, 200]);
    await expect(page.getByTestId("workspace.app-header")).toBeVisible();

    await expect
      .poll(async () => (await noteWrites(page)).at(-1) ?? "")
      .toContain(`title: ${typed}`);
    expectWellFormedFrontmatter((await noteWrites(page)).at(-1)!, typed);
  });
});
