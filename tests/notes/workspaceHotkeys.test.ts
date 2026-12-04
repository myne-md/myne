// Keymap-collision guard for the workspace (window-level) shortcuts (MYND-166
// task 7, MYND-260, myne#728).
//
// The chords come from PRODUCTION, not from a copy. The previous version of this
// file held a local `WORKSPACE_CHORDS` table and compared it with a second local
// `RESERVED` table, so it asserted that the copy did not collide with itself: it
// would have passed with any chords in it, forgot every command the window
// engine gained, and had already gone stale twice — `Mod-Shift-\` where the
// catalog carries `Mod-Shift-|` (myne#337: Shift+`\` arrives as `|`, so the
// stored chord could never match) and a `Ctrl-Shift-Tab` that no command claims.
//
// The chords are resolved through `catalogDefaults()`, which is the same call
// `src/screens/Editor.tsx` makes for its `KEYBIND_DEFAULTS`, so this test and
// the window engine cannot disagree. What is still written here is the ID LIST:
// `WorkspaceHotkeys`'s entries are built inside an Editor component rather than
// in a module, so there is nothing to import. Every id is resolved and asserted
// present, so a renamed or removed command fails this test instead of silently
// contributing no chord.
//
// Static contract only: the live key handling is exercised by the `pnpm tauri
// dev` smoke test.

import { describe, expect, it } from "vitest";
import { defaultKeymap } from "@codemirror/commands";
import { catalogDefaults } from "../../src/commands/bindableCatalog";
import { EDITOR_KEYMAP_DEFAULTS, myneKeyBindings } from "../../src/editor/keymap";

/** Every command id `WorkspaceHotkeys` registers (`src/screens/Editor.tsx`,
 *  its `entries` memo), in that order. */
const WORKSPACE_COMMAND_IDS = [
  "note.new-tab",
  "pane.close-tab",
  "pane.split-row",
  "pane.split-column",
  "pane.focus-next",
  "pane.focus-prev",
  "focus.cycle-region",
  "focus.sidebar",
  "focus.editor",
  "focus.right-panel",
  "nav.back",
  "nav.forward",
  "view.toggle-reading",
  "view.toggle-focus",
  "palette.toggle",
  "app.open-settings",
  "graph.show",
  "tasks.show",
  "find.open",
];

/** The two entries registered with `phase: "capture"`. They are the ONE
 *  deliberate exception to the no-shadowing rule: CM's `defaultKeymap` binds
 *  Cmd/Ctrl+[ and ] to indentLess/indentMore, so they are intercepted in the
 *  capture phase and `stopPropagation()`ed to navigate note history instead.
 *  They are excluded from the bubble-phase set below because that set models
 *  what the bubble-phase switch claims. */
const CAPTURE_PHASE_IDS = new Set(["nav.back", "nav.forward"]);

const DEFAULTS = catalogDefaults();

/** `[command id, chord]` for every default chord of `ids`. */
function chordsOf(ids: readonly string[]): { id: string; chord: string }[] {
  return ids.flatMap((id) =>
    (DEFAULTS[id] ?? []).map((chord) => ({ id, chord })),
  );
}

const BUBBLE_CHORDS = chordsOf(
  WORKSPACE_COMMAND_IDS.filter((id) => !CAPTURE_PHASE_IDS.has(id)),
);

describe("MYND-166 tab/pane keymap", () => {
  it("names only commands the catalog has", () => {
    for (const id of WORKSPACE_COMMAND_IDS) {
      expect(
        Object.hasOwn(DEFAULTS, id),
        `no catalog command ${id}: the id list here and src/screens/Editor.tsx have drifted`,
      ).toBe(true);
    }
  });

  it("does not collide with any editor (myneKeyBindings) chord", () => {
    expect(BUBBLE_CHORDS.length).toBeGreaterThan(0);
    const editorKeys = new Set(myneKeyBindings.map((b) => b.key));
    for (const { id, chord } of BUBBLE_CHORDS) {
      expect(editorKeys.has(chord), `${id} collides with editor: ${chord}`).toBe(
        false,
      );
    }
  });

  it("claims no chord for two different commands", () => {
    const byChord = new Map<string, string[]>();
    for (const { id, chord } of BUBBLE_CHORDS) {
      byChord.set(chord, [...(byChord.get(chord) ?? []), id]);
    }
    const shared = [...byChord].filter(([, ids]) => ids.length > 1);
    expect(
      shared,
      "two window-engine entries with one default chord both fire on one keypress",
    ).toEqual([]);
  });

  it("does not touch the section-scoped Cmd+A or wrap chords", () => {
    // The editor owns these; the workspace set must stay off them, which the
    // disjointness test above asserts. This one pins the ownership side, so a
    // rebinding that moved them out of the editor surfaces here too.
    const owned = ["editor.select-all", "editor.bold", "editor.italic", "editor.code"];
    for (const id of owned) {
      expect(EDITOR_KEYMAP_DEFAULTS[id], `${id} default`).toBeDefined();
    }
  });
});

describe("MYND-260 back/forward bracket chords", () => {
  it("are bound by CM defaultKeymap — the reason the capture override exists", () => {
    const keys = new Set(defaultKeymap.map((b) => b.key));
    for (const id of CAPTURE_PHASE_IDS) {
      const chords = chordsOf([id]).map((c) => c.chord);
      expect(chords, `${id} default chord`).not.toEqual([]);
      for (const chord of chords) {
        expect(keys.has(chord), `${id}: ${chord} is not CM-bound`).toBe(true);
      }
    }
  });

  it("are kept out of the bubble-phase workspace chord set", () => {
    const bubble = new Set(BUBBLE_CHORDS.map((c) => c.chord));
    expect(bubble.has("Mod-[")).toBe(false);
    expect(bubble.has("Mod-]")).toBe(false);
  });
});
