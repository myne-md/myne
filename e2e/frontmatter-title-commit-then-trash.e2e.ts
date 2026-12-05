// Trashing a note whose title was committed by a CLICK, not by Enter (owner
// report, 2026-12-05, v0.19.0 on macOS).
//
// The report, minimised by the person who hit it:
//
//   create a note, type a title in the Properties widget's title field, press
//   ENTER, then trash the note -> nothing happens, the editor is fine.
//   create a note, type a title, then CLICK INTO THE NOTE BODY (so the field
//   commits on blur instead), then trash it -> the app falls straight to the
//   fail-closed "Unexpected state. Please restart." card, every time.
//
// What the two routes share and where they part is the whole point. Both end in
// the same `change` listener on the same field, writing the same `title:` bytes
// through CodeMirror. The difference is what the browser does with FOCUS around
// that write: with Enter, `input.blur()` runs inside the keydown and focus lands
// on the document body; with a click, CodeMirror's own mousedown has already
// taken focus and a selection, and the field's `change` fires from inside that
// focus transition. Only the second leaves the editor focused when the note is
// trashed.
//
// WHAT THE MACHINE COULD PROVE, before any of this was reproduced in a lane:
//   - `~/Library/Logs/md.myne.desktop/myne.log` for that session carries no
//     ERROR and no panic, and the Rust side kept syncing while the card was up
//     (`note_listed` 565 -> 568, `vault_indices_hydrated stale=8`).
//   - the vault never locked in that window (the only `vault_locked` record is
//     the previous day's idle timeout), so the Editor's slot probe - which runs
//     ONCE at mount - cannot be what drew the card.
//   - no crash report exists for the app or for its WebContent process.
//   That leaves a RENDER exception caught by `RootErrorBoundary`, i.e. a React
//   state the delete re-render cannot handle, and it leaves it as the only
//   explanation standing.
//
// So this scenario asserts the user-visible property rather than a mechanism,
// because the mechanism is what is still unknown: trashing a note in this state
// must leave the app on its editor, with no fail-closed card, and the note must
// land in the Trash rather than be lost. If it goes red, the lane's own failure
// capture carries the page state that names the component.
//
// The commit that lands with this scenario also fixes the two defects this
// surface provably had (see `editor/src/decorations/frontmatter.ts`), so a green
// run here is a regression net rather than proof that the 2026-12-05 card is
// gone. Closing that needs a nightly build of this branch on a real Mac; the
// scenario is what keeps it closed afterwards.

import { expect, it } from "vitest";
import { describeE2E, scenario } from "./support/scenario";
import { seedVault } from "./support/fixtures";
import {
  clickNewItem,
  clickRibbonUntilVisible,
  contextMenuPick,
  dismissImporterOffer,
  unlockToEditor,
} from "./support/flows";
import { testIdSelector } from "./support/webdriver";

/** The promoted note-title field, inside the Properties widget. */
const TITLE_FIELD = testIdSelector("editor.frontmatter-title");
const CM_CONTENT = testIdSelector("editor.content") + " .cm-content";
const FAIL_CLOSED = testIdSelector("fail-closed.root");

describeE2E("fmtrash1 a click-committed title survives the note being trashed", () => {
  // Vault-count precondition: 1 (weak KDF).
  it("trashing after a blur commit keeps the editor and lands the note in the Trash", async () => {
    let password = "";
    await scenario(
      "fmtrash1-click-commit-then-trash",
      { seed: (dir) => void (password = seedVault(dir).password) },
      async (app) => {
        const s = app.session;
        await unlockToEditor(s, password);
        await dismissImporterOffer(s);

        // A note created the way "+ New note" creates one: `title: ""` in its
        // frontmatter, the title field already focused and empty.
        await clickNewItem(s, "notes.create");
        const field = await s.waitForElement(TITLE_FIELD);
        await field.click();
        // TYPED, not set. `nameNewNote` sets the value through the DOM and then
        // fires `change` itself, precisely because a programmatic set never
        // raises the dirty flag and `blur()` therefore never fires it - which is
        // the route this scenario must NOT take, since the blur commit is the
        // subject. Lowercase: WebKitWebDriver drops the shift modifier.
        await field.sendKeys("kanarya");

        // The click this scenario exists for: into a BODY line, so the title
        // field loses focus and its `change` fires from inside that transition.
        // The last `.cm-line` is body by construction - the Properties block is
        // a widget, not a line - which is the same target `typeIntoEditor` picks
        // for its own focus click.
        const bodyLine = (await s.findElements(`${CM_CONTENT} .cm-line`)).at(-1);
        if (bodyLine === undefined) throw new Error("no body line to click");
        await bodyLine.clickOnce();

        // The blur commit has to have LANDED before the trash, or the scenario
        // proves nothing: wait for the sidebar row to read the typed title.
        await s.waitUntil(
          async () => {
            for (const row of await s.byTestIdAll("notes.row")) {
              if ((await row.textContent()).includes("kanarya")) return true;
            }
            return null;
          },
          { label: "a sidebar row titled kanarya", timeoutMs: 15_000 },
        );

        // The user's own action: the row's context menu, Delete, which is the
        // soft trash (`trashed:` via `patchTrashedField`).
        await contextMenuPick(s, await s.byTestId("notes.row"), "delete");
        await s.waitForGone(testIdSelector("notes.row"));

        // THE ASSERTION. A fail-closed card is a hard dead end: a user who sees
        // it cannot get back to their notes without a restart, so it must never
        // be the answer to an ordinary delete.
        const card = await s.findElements(FAIL_CLOSED);
        expect(
          card.length,
          "the app fell to the fail-closed card after trashing a note whose title was committed by a click",
        ).toBe(0);
        // And the editor is still the surface in front of the user.
        await s.byTestId("editor.root", { timeoutMs: 15_000 });

        // The note went to the Trash rather than nowhere: a delete that hides the
        // row and then cannot restore it would pass the assertion above.
        await clickRibbonUntilVisible(s, "trash.open", "trash.panel");
        await s.byTestId("trash.restore");
        await (await s.byTestId("trash.close")).click();
      },
    );
  });
});
