// myne-md/myne#658, Tab on a list line must land on a column the parser reads.
//
// The suite has two halves and both matter. The first drives
// `nextIndentColumn`, which is the decision. The second parses the RESULT with
// the real `@lezer/markdown`, because the whole bug was that a plausible indent
// produced a document the parser disagreed with, and a test that only checked
// the arithmetic would have passed for the two-space attempt that broke ordered
// lists.

import { describe, expect, it } from "vitest";
import { indentLess } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  floorCaretInsideListItems,
  keepTypedTextInsideListItems,
  listAwareIndent,
  listAwareOutdent,
  nextIndentColumn,
} from "../../editor/src/list-indent";
import { indentUnit } from "@codemirror/language";
import { completeState } from "./_parse-budget";

describe("nextIndentColumn", () => {
  it("defers to indentMore on a line that is not a list item", () => {
    expect(nextIndentColumn("just prose", []).kind).toBe("defer");
    expect(nextIndentColumn("    code()", []).kind).toBe("defer");
  });

  it("indents a list under a paragraph by two, keeping it a list", () => {
    // One to three columns interrupt a paragraph; four or more do not.
    expect(nextIndentColumn("- [ ] child", ["pelin dilara çolak izle"])).toEqual({ kind: "indent", column: 2 });
  });

  it("reaches a bullet parent's content column", () => {
    expect(nextIndentColumn("- [ ] child", ["- parent"])).toEqual({ kind: "indent", column: 2 });
  });

  it("reaches an ORDERED parent's content column, which is not 2", () => {
    // The case the two-space attempt broke: `1. ` is column 3.
    expect(nextIndentColumn("- [ ] child", ["1. parent"])).toEqual({ kind: "indent", column: 3 });
  });

  it("reaches a wide ordered marker's column", () => {
    expect(nextIndentColumn("- [ ] child", ["10. parent"])).toEqual({ kind: "indent", column: 4 });
  });

  it("nests under the nearest item that is not deeper than this one", () => {
    expect(nextIndentColumn("  - [ ] child", ["- grandparent", "  - parent", "    - deeper"])).toEqual({ kind: "indent", column: 4 });
  });

  // The SECOND press, which the first version of this module got wrong and
  // which is myne#658 reproduced one keystroke later. `own + 2` unclamped walks
  // 0 to 2 to 4, and 4 is the lazy-continuation cliff, so the todo stops being
  // a task exactly as it did before the fix.
  it("refuses to walk a paragraph-interrupting list past column 3", () => {
    expect(nextIndentColumn("  - [ ] child", ["paragraph"])).toEqual({
      kind: "indent",
      column: 3,
    });
    expect(nextIndentColumn("   - [ ] child", ["paragraph"]).kind).toBe("noop");
    expect(nextIndentColumn("    - [ ] child", ["paragraph"]).kind).toBe("noop");
  });

  // `noop`, not `defer`. Deferring runs `indentMore`, which adds the whole
  // four-space unit on top of what is already there, so a list line with no
  // room left would land further past the cliff than it started.
  it("no-ops rather than deferring when a child is already at its parent's column", () => {
    expect(nextIndentColumn("  - [ ] child", ["- parent"]).kind).toBe("noop");
  });
});

describe("the indent the parser actually reads", () => {
  const nested = (doc: string): boolean => {
    const state = completeState(
      EditorState.create({
        doc,
        extensions: [markdown({ base: markdownLanguage })],
      }),
    );
    let depth = 0;
    let maxListDepth = 0;
    syntaxTree(state).iterate({
      enter: (node) => {
        if (node.name === "BulletList" || node.name === "OrderedList") {
          depth += 1;
          maxListDepth = Math.max(maxListDepth, depth);
        }
        return undefined;
      },
      leave: (node) => {
        if (node.name === "BulletList" || node.name === "OrderedList") depth -= 1;
      },
    });
    return maxListDepth >= 2;
  };

  const isTask = (doc: string): boolean => {
    const state = completeState(
      EditorState.create({
        doc,
        extensions: [markdown({ base: markdownLanguage })],
      }),
    );
    let found = false;
    syntaxTree(state).iterate({
      enter: (node) => {
        if (node.name === "TaskMarker" || node.name === "Task") found = true;
        return undefined;
      },
    });
    return found;
  };

  it("two columns under a paragraph keeps the todo a task", () => {
    expect(isTask("pelin dilara çolak izle\n  - [ ] admin preview\n")).toBe(true);
  });

  it("four columns under a paragraph does NOT, the reported bug", () => {
    expect(isTask("pelin dilara çolak izle\n    - [ ] admin preview\n")).toBe(false);
  });

  it("three columns under `1. ` nests; two does not", () => {
    // The regression the two-space indentUnit introduced, pinned so it cannot
    // come back as a "simplification".
    expect(nested("1. parent\n   - [ ] child\n")).toBe(true);
    expect(nested("1. parent\n  - [ ] child\n")).toBe(false);
  });

  it("two columns under `- ` nests", () => {
    expect(nested("- parent\n  - [ ] child\n")).toBe(true);
  });

  // Non-vacuity: the helper must be able to answer false, or every case above
  // is meaningless.
  it("a flat list is not reported as nested", () => {
    expect(nested("- one\n- two\n")).toBe(false);
  });
});

// The COMMAND, not just its arithmetic. Everything between the plan and the
// document lives here: the preceding-line gather with its blank-line stop, the
// `noop` arm, the space insertion and the caret shift. All of it survived being
// deleted while the helper suite stayed green.
describe("listAwareIndent", () => {
  /** Run Tab once with the caret at `caret`, return the resulting document. */
  function tab(doc: string, caret: number): string {
    let state = EditorState.create({
      doc,
      selection: { anchor: caret, head: caret },
      extensions: [markdown({ base: markdownLanguage }), indentUnit.of("    ")],
    });
    listAwareIndent({
      state,
      dispatch: (tr) => {
        state = tr.state;
      },
    });
    return state.doc.toString();
  }

  const isTaskDoc = (doc: string): boolean => {
    const st = completeState(
      EditorState.create({
        doc,
        extensions: [markdown({ base: markdownLanguage })],
      }),
    );
    let found = false;
    syntaxTree(st).iterate({
      enter: (n) => {
        if (n.name === "TaskMarker" || n.name === "Task") found = true;
        return undefined;
      },
    });
    return found;
  };

  it("indents a todo under a paragraph to two columns", () => {
    const out = tab("para\n- [ ] x\n", 7);
    expect(out).toBe("para\n  - [ ] x\n");
    expect(isTaskDoc(out)).toBe(true);
  });

  // The second press, and the reason the command needs its own test: the plan
  // says `noop`, and a `noop` that fell through to `indentMore` would add the
  // four-space unit and destroy the task.
  it("refuses the second press rather than walking past the cliff", () => {
    const once = tab("para\n- [ ] x\n", 7);
    const twice = tab(once, once.indexOf("- [ ]") + 2);
    expect(twice).toBe("para\n   - [ ] x\n");
    expect(isTaskDoc(twice)).toBe(true);
    const thrice = tab(twice, twice.indexOf("- [ ]") + 2);
    expect(thrice).toBe(twice); // no change at all
    expect(isTaskDoc(thrice)).toBe(true);
  });

  it("indents a child to an ordered parent's content column", () => {
    expect(tab("1. parent\n- [ ] child\n", 12)).toBe("1. parent\n   - [ ] child\n");
  });

  it("leaves a non-list line to indentMore's four-space unit", () => {
    expect(tab("plain prose\n", 3)).toBe("    plain prose\n");
  });

  it("stops gathering context at a blank line", () => {
    // The bullet above is separated by a blank line, so it is a different list
    // and must not act as this item's parent.
    expect(tab("- far parent\n\n- [ ] x\n", 18)).toBe("- far parent\n\n  - [ ] x\n");
  });
});

// myne-md/myne#1064: Shift-Tab on a list line, then typing, at every depth the
// report could come from. The family, not the one example: the owner's exact
// keystrokes are "Enter, step out a level, type", and what has to hold is that the
// character lands INSIDE the item and the line still parses as a task.
describe("listAwareOutdent", () => {
  const run = (doc: string, caret: number) => {
    let state = completeState(
      EditorState.create({
        doc,
        selection: { anchor: caret },
        extensions: [markdown({ base: markdownLanguage }), indentUnit.of("  ")],
      }),
    );
    listAwareOutdent({ state, dispatch: (tr) => { state = tr.state; } });
    return state;
  };

  const tasksIn = (state: EditorState) => {
    let count = 0;
    syntaxTree(state).iterate({
      enter: (node) => { if (node.name === "Task") count++; },
    });
    return count;
  };

  it("steps out to the parent's indent, keeping the marker", () => {
    const doc = "- [ ] outer\n    - [ ] inner";
    const out = run(doc, doc.length);
    expect(out.doc.toString()).toBe("- [ ] outer\n- [ ] inner");
    // And it is still a task: the checkbox renders and the todo stays in the
    // Tasks panel.
    expect(tasksIn(out)).toBe(2);
  });

  it("leaves the caret inside the item, so the next character lands there", () => {
    const doc = "- [ ] outer\n    - [ ] inner";
    const out = run(doc, doc.length);
    const line = out.doc.lineAt(out.selection.main.head);
    expect(line.text).toBe("- [ ] inner");
    expect(out.selection.main.head).toBe(line.from + "- [ ] ".length + "inner".length);
    const typed = out.update({ changes: { from: out.selection.main.head, insert: "X" } }).state;
    expect(typed.doc.toString()).toBe("- [ ] outer\n- [ ] innerX");
  });

  it("never leaves the caret in front of the marker, which was the reported shape", () => {
    // The caret at the line start is what an empty rendered item can hand over.
    // Before this command, outdenting here left it at the start and the next
    // character produced `P- [ ]`: text before the marker, and no task at all.
    const doc = "- [ ] outer\n  - [ ] ";
    const caret = doc.length - "  - [ ] ".length; // line start of the empty item
    const out = run(doc, caret);
    const line = out.doc.lineAt(out.selection.main.head);
    expect(out.selection.main.head).toBe(line.from + "- [ ] ".length);
    const typed = out.update({ changes: { from: out.selection.main.head, insert: "P" } }).state;
    expect(typed.doc.toString()).toBe("- [ ] outer\n- [ ] P");
    expect(typed.doc.toString()).not.toContain("P- [ ]");
    expect(tasksIn(typed)).toBe(2);
  });

  it("consumes the key at the outermost level and still puts the caret inside the item", () => {
    const doc = "- [ ] outer";
    const out = run(doc, doc.length);
    expect(out.doc.toString()).toBe(doc);
    const typed = out.update({ changes: { from: out.selection.main.head, insert: "X" } }).state;
    expect(typed.doc.toString()).toBe("- [ ] outerX");
  });

  it("falls through to indentLess off a list line", () => {
    const doc = "    prose";
    const out = run(doc, doc.length);
    expect(out.doc.toString()).toBe("  prose");
  });

  it("outdents every line of a multi-line selection, as indentLess does", () => {
    // A RANGE, not a caret: a caret is one line's job, and that difference is
    // `indentLess`'s decision to make rather than one to re-derive here.
    const doc = "  - [ ] a\n  - [ ] b";
    let state = completeState(
      EditorState.create({
        doc,
        selection: { anchor: doc.length, head: 1 },
        extensions: [markdown({ base: markdownLanguage }), indentUnit.of("  ")],
      }),
    );
    listAwareOutdent({ state, dispatch: (tr) => { state = tr.state; } });
    expect(state.doc.toString()).toBe("- [ ] a\n- [ ] b");
  });
});

// myne-md/myne#1085: the same report as #1064, arriving through a different door.
//
// The command above answers Shift-Tab and floors the caret itself. The owner still
// saw `text- [ ]`: an outdent that reached `indentLess` (a rebound chord, a
// different binding, any route that removes the indentation without asking this
// file) leaves the caret at the LINE START, so the next character lands in front
// of the bullet and the line stops being a task. The filter is the invariant that
// no route can dodge.
describe("floorCaretInsideListItems", () => {
  const withFilter = (doc: string, anchor: number) =>
    EditorState.create({
      doc,
      selection: { anchor },
      extensions: [
        markdown({ base: markdownLanguage }),
        indentUnit.of("  "),
        floorCaretInsideListItems,
        keepTypedTextInsideListItems,
      ],
    });

  const tasksIn = (state: EditorState) => {
    let count = 0;
    syntaxTree(state).iterate({
      enter: (node) => { if (node.name === "Task") count++; },
    });
    return count;
  };

  it("rescues the caret an outdent left at the line start, whichever command it was", () => {
    const doc = "- [ ] parent\n  - [ ] sub\n    - [ ] ";
    const emptyItemStart = doc.length - "    - [ ] ".length;
    const state = withFilter(doc, emptyItemStart);

    // `indentLess`: NOT the command in `keymap.ts`, which is the point. Two
    // spaces come off, the caret maps to the new line's start, and before the
    // filter the next character produced `Z  - [ ] ` with no Task node left.
    const outdented = state.update({ changes: { from: emptyItemStart, to: emptyItemStart + 2 } }).state;

    const line = outdented.doc.lineAt(outdented.selection.main.head);
    expect(line.text).toBe("  - [ ] ");
    expect(outdented.selection.main.head).toBe(line.from + "  - [ ] ".length);

    const typed = outdented.update({
      changes: { from: outdented.selection.main.head, insert: "Z" },
    }).state;
    expect(typed.doc.toString()).toBe("- [ ] parent\n  - [ ] sub\n  - [ ] Z");
    expect(typed.doc.toString()).not.toContain("Z  - [ ]");
    expect(tasksIn(typed)).toBe(3);
  });

  it("leaves a selection-only transaction alone, so the caret can sit on the marker", () => {
    // Load-bearing, not a leftover: `decorations/task-list.ts` lifts the raw
    // `- [ ] ` while the caret is inside it (myne#563), so this arrival is the
    // way the marker is edited as text. myne#94 is answered on the keystroke in
    // `keepTypedTextInsideListItems` instead of here.
    const doc = "- [ ] parent\n  - [ ] item";
    const state = withFilter(doc, doc.length);
    const line = state.doc.line(2);
    const moved = state.update({ selection: { anchor: line.from } }).state;
    expect(moved.selection.main.head).toBe(line.from);
  });

  it("does not move a caret that is already inside the item", () => {
    const doc = "- [ ] item";
    const state = withFilter(doc, doc.length);
    const typed = state.update({
      changes: { from: doc.length, insert: "!" },
      selection: { anchor: doc.length + 1 },
    }).state;
    expect(typed.selection.main.head).toBe(typed.doc.length);
    expect(typed.doc.toString()).toBe("- [ ] item!");
  });

  it("keeps a plain line's caret where the edit left it", () => {
    const state = withFilter("prose", 0);
    const typed = state.update({
      changes: { from: 0, to: 0, insert: "a " },
      selection: { anchor: 2 },
    }).state;
    expect(typed.selection.main.head).toBe(2);
  });

  it("keeps a multi-line selection a selection", () => {
    // A range spanning two list lines outdents as a range; the floor must not
    // collapse it onto the head's line.
    const doc = "  - [ ] a\n  - [ ] b";
    const state = EditorState.create({
      doc,
      selection: { anchor: 0, head: doc.length },
      extensions: [
        markdown({ base: markdownLanguage }),
        indentUnit.of("  "),
        floorCaretInsideListItems,
      ],
    });
    let outdented = state;
    indentLess({ state, dispatch: (tr) => { outdented = tr.state; } });
    const sel = outdented.selection.main;
    expect(sel.from).toBeLessThan(sel.to);
    expect(outdented.doc.lineAt(sel.from).number).not.toBe(
      outdented.doc.lineAt(sel.to).number,
    );
  });
});

// myne-md/myne#94: the report that came back after #1064 and #1085.
//
// Both of those hardened the caret, and the caret was never the whole story: a
// click at the left edge, a second Cmd+ArrowLeft, an arrow that lands on the row
// start, and each leaves the caret in front of the marker, which the reveal feature
// above needs. What the user means there is "write into this item", so the
// keystroke is moved rather than the caret.
describe("keepTypedTextInsideListItems", () => {
  const state = (doc: string, anchor: number) =>
    EditorState.create({
      doc,
      selection: { anchor },
      extensions: [
        markdown({ base: markdownLanguage }),
        indentUnit.of("  "),
        floorCaretInsideListItems,
        keepTypedTextInsideListItems,
      ],
    });

  const tasksIn = (s: EditorState) => {
    let count = 0;
    syntaxTree(s).iterate({ enter: (node) => { if (node.name === "Task") count++; } });
    return count;
  };

  const typeAt = (s: EditorState, at: number, text: string) =>
    s.update({
      changes: { from: at, insert: text },
      selection: { anchor: at + text.length },
      userEvent: "input.type",
    }).state;

  it("puts a character typed in front of the marker inside the item", () => {
    const doc = "- [ ] parent\n  - [ ] item";
    const s = state(doc, doc.length);
    const line = s.doc.line(2);

    const typed = typeAt(s, line.from, "f");
    expect(typed.doc.toString()).toBe("- [ ] parent\n  - [ ] fitem");
    expect(tasksIn(typed)).toBe(2);
    expect(typed.selection.main.head).toBe(line.from + "  - [ ] ".length + 1);
  });

  it("keeps the empty item of the report a task", () => {
    const doc = "- [ ] a\n- [ ] ";
    const s = state(doc, doc.length);
    const typed = typeAt(s, s.doc.line(2).from, "f");
    expect(typed.doc.toString()).toBe("- [ ] a\n- [ ] f");
    expect(tasksIn(typed)).toBe(2);
  });

  it("still lets indentation be typed in front of the marker", () => {
    const doc = "- [ ] item";
    const s = state(doc, doc.length);
    expect(typeAt(s, 0, "  ").doc.toString()).toBe("  - [ ] item");
  });

  it("leaves an insertion that is not user input where it was made", () => {
    const doc = "- [ ] item";
    const s = state(doc, doc.length);
    const merged = s.update({
      changes: { from: 0, insert: "f" },
      selection: { anchor: 1 },
    }).state;
    expect(merged.doc.toString()).toBe("f- [ ] item");
  });

  it("leaves a replacement that takes the marker into a selection alone", () => {
    const doc = "- [ ] item";
    const s = state(doc, doc.length);
    const replaced = s.update({
      changes: { from: 0, to: 2, insert: "1. " },
      selection: { anchor: 3 },
      userEvent: "input.type",
    }).state;
    expect(replaced.doc.toString()).toBe("1. [ ] item");
    expect(tasksIn(replaced)).toBe(1);
  });

  it("leaves a multi-cursor keystroke alone instead of keeping only its last edit", () => {
    // Found by review: a transaction with three changes re-armed the redirect on
    // the last one and rebuilt it with that change only, so a three-cursor
    // keystroke silently dropped the other two characters.
    const doc = "- [ ] one\n- [ ] two\n- [ ] three";
    const s = state(doc, doc.length);
    const lines = [s.doc.line(1), s.doc.line(2), s.doc.line(3)];
    const typed = s.update({
      changes: lines.map((line) => ({ from: line.from, insert: "x" })),
      selection: EditorSelection.create(
        lines.map((line) => EditorSelection.cursor(line.from + 1)),
      ),
      userEvent: "input.type",
    }).state;
    expect(typed.doc.toString()).toBe("x- [ ] one\nx- [ ] two\nx- [ ] three");
  });

  it("leaves a keystroke in front of a marker inside a code fence alone", () => {
    // `- item` inside a fence is literal text, so the key edits the example.
    const doc = "```\n- item\n```";
    const s = state(doc, doc.length);
    const typed = typeAt(s, s.doc.line(2).from, "x");
    expect(typed.doc.toString()).toBe("```\nx- item\n```");
  });

  it("keeps a tab-indented task a task when a character is typed at its line start", () => {
    // Found by review: the content offset was a COLUMN and a leading tab is four
    // columns but one character, so the key landed after `]` and broke the task.
    const doc = "- parent\n\t- [ ] item";
    const s = state(doc, doc.length);
    const typed = typeAt(s, s.doc.line(2).from, "x");
    expect(typed.doc.line(2).text).toBe("\t- [ ] xitem");
    expect(tasksIn(typed)).toBe(1);
  });
});
