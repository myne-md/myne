// Drawing-notes flow (drawing-notes epic MYND-497, SF2 MYND-499).
//
// Pins the user-facing "New drawing" flow the feature adds: the new-tab chooser's
// "New drawing" button mints a `kind: drawing` note whose editing surface is the
// Excalidraw canvas (not CodeMirror), the note survives a WebView reload, and it
// reads distinctly (a drawing tab, not a markdown one).
//
// Scaffold note (CI): this suite drives the real tauri-driver harness (Linux/CI,
// `dev-notes/e2e.md`) — it is NOT runnable headless on macOS. The load-bearing
// seams it attaches to are stable testids shipped WITH the flow (`src/AGENTS.md`
// "Test observability"): `notes.newTab.create-drawing` (the chooser button)
// and `drawing.canvas` (the mounted Excalidraw surface). The canvas is an HTML5
// `<canvas>`, so asserting drawn *content* (vs. its mount + persistence) needs the
// canvas-interaction support layer — tracked as the depth follow-up; this suite
// pins create → canvas-mounts → reload-survives, which is the load-bearing loop.
//
// Chrome-curation coverage (MYND-514, excalidraw-chrome-fit): the curated menu
// {Theme, Canvas background, Reset} + dropped Open/Save/Export + hidden Library/Help
// + suppressed welcome screen are Excalidraw-internal DOM — NOT Myne-owned, so they
// carry no testid and (per this dir's byTestId-only / no-CSS-selector rule) are NOT
// asserted here. The declarative posture that drives them (UIOptions.canvasActions,
// egress fields) is locked by the Vitest guard `tests/drawing/embed-hardening.test.ts`
// ("excalidraw chrome curation"); the CSS hides + token colours are a visual/manual
// check. This suite's role for the feature is the no-regression proof: after the
// chrome changes, the canvas still mounts and a drawing still persists across reload.

import { expect, it } from "vitest";
import { describeE2E, scenario } from "./support/scenario";
import { seedVault, type SeededVault } from "./support/fixtures";
import { reopenNoteAfterReload, unlockToEditor } from "./support/flows";
import { testIdSelector, type Session } from "./support/webdriver";

const CANVAS = testIdSelector("drawing.canvas");

/** Open the new-tab chooser and click "New drawing", committing the inline
 *  rename with a title. Returns once the Excalidraw canvas has mounted. */
async function createDrawing(session: Session, title: string): Promise<void> {
  // The empty pane / "+" surfaces the new-tab chooser; its "New drawing" button
  // is the create-drawing entry (mirrors `createNote`'s `notes.create`).
  await (await session.byTestId("notes.newTab.create-drawing")).click();
  const rename = await session.byTestId("notes.rename-input");
  await rename.sendKeys(`${title}`);
  await session.waitForGone(testIdSelector("notes.rename-input"));
  // `waitForElement` throws when nothing matches, so this line is the assertion
  // that the drawing surface mounted rather than the CodeMirror one.
  await session.waitForElement(CANVAS);
}

describeE2E("dr1 drawing note: create → canvas mounts → reload survives", () => {
  it("mints a kind:drawing note that opens the Excalidraw canvas and persists", async () => {
    // `scenario(label, opts, body)` — three arguments, and the seed runs BEFORE the
    // app is launched so the vault exists on disk at the moment the process
    // spawns. This suite was written against the removed one-argument
    // `scenario(body)`, so its body arrived as the LABEL: the spec collected,
    // skipped nothing, and asserted nothing about drawings while the file read as
    // coverage. `app.session` is the WebDriver session every helper takes.
    let fixture!: SeededVault;
    await scenario(
      "dr1-drawing-note",
      {
        seed: (appDataDir) => {
          fixture = seedVault(appDataDir);
        },
      },
      async (app) => {
        const s = app.session;
        await unlockToEditor(s, fixture.password);

        // Create a drawing → the canvas surface (not CodeMirror) mounts.
        // `createDrawing` already waits for it; exactly one canvas must be mounted.
        await createDrawing(s, "My Sketch");
        expect(await s.byTestIdAll("drawing.canvas")).toHaveLength(1);
        // The pane frame is present too — that is the wrapper the canvas lives in,
        // which is why the pre-#1075 line asserted its presence while its comment
        // claimed the opposite. Stated for what it is: a mount check, not a claim
        // that CodeMirror is absent.
        await s.waitForElement(testIdSelector("editor.content-frame"));

        // Survive a WebView reload — the `.myn` round-trips (MY01 envelope) and the
        // canvas re-mounts for the reopened drawing (not the CodeMirror editor).
        await s.refresh();
        await reopenNoteAfterReload(s);
        await s.waitForElement(CANVAS);
        expect(await s.byTestIdAll("drawing.canvas")).toHaveLength(1);
      },
    );
  });
});
