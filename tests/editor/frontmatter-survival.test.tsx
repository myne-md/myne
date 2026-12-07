// @vitest-environment jsdom
//
// A note keeps its frontmatter (owner decision, 2026-12-07).
//
// The Properties block carries the note's title, folder and tags, and the app
// itself writes it. The owner deleted it in the running build and the note came
// back as an untitled, body-less shell. `frontmatterSurvivalGuard` puts the block
// back rather than refusing the keystroke, and the narrowness of that rule is
// what these two tests pin: a USER edit that takes the block gets it back, and a
// programmatic rewrite does not (the writers that own the block name their own
// user events, and a guard that fired on them would fight them).

import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { frontmatterDecorations } from "../../src/editor/decorations/frontmatter";
import "./_conformance";

const DOC = "---\ntitle: 1 Eylul\nfolder: 00 - INBOX/\ntags: [a]\n---\nbody line\n";

let view: EditorView | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  view?.destroy();
  host?.remove();
  view = null;
  host = null;
});

function mountDoc(doc: string, anchor: number): EditorView {
  host = document.createElement("div");
  document.body.appendChild(host);
  view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor },
      extensions: [frontmatterDecorations()],
    }),
    parent: host,
  });
  return view;
}

describe("frontmatterSurvivalGuard", () => {
  it("puts the block back when a user edit takes it, keeping what was typed", () => {
    const v = mountDoc(DOC, DOC.indexOf("body line"));
    v.dispatch({
      changes: { from: 0, to: v.state.doc.length, insert: "replacement" },
      userEvent: "delete.selection",
    });
    const text = v.state.doc.toString();
    expect(text.startsWith("---\ntitle: 1 Eylul\n")).toBe(true);
    // The whole block, not a regenerated stub: the folder and the tags the note
    // carried are what the user would otherwise have lost silently.
    expect(text).toContain("folder: 00 - INBOX/");
    expect(text).toContain("tags: [a]");
    // And the edit itself survived - the guard restores, it does not revert.
    expect(text.endsWith("replacement")).toBe(true);
  });

  it("keeps an emptied note's properties instead of leaving a bare body", () => {
    const v = mountDoc(DOC, DOC.indexOf("body line"));
    v.dispatch({
      changes: { from: 0, to: v.state.doc.length, insert: "" },
      userEvent: "delete.selection",
    });
    const text = v.state.doc.toString();
    expect(text).toContain("title: 1 Eylul");
    // Nothing but the block and the newline that separates it from the body.
    expect(text.trimEnd()).toBe("---\ntitle: 1 Eylul\nfolder: 00 - INBOX/\ntags: [a]\n---");
  });

  it("leaves the caret after the restored block, so the next keystroke cannot double it", () => {
    const v = mountDoc(DOC, DOC.indexOf("body line"));
    // The exact path from the report: Backspace takes everything, the block
    // comes back, and the next typed character goes wherever the caret was
    // left. At offset 0 it lands in front of the block, `locateFrontmatter`
    // stops finding one, and this guard restores a second copy.
    v.dispatch({
      changes: { from: 0, to: v.state.doc.length, insert: "" },
      userEvent: "delete.deleteBackward",
    });
    const head = v.state.selection.main.head;
    expect(head, "the caret was left inside the restored block").toBe(v.state.doc.length);

    v.dispatch({
      changes: { from: head, insert: "x" },
      selection: { anchor: head + 1 },
      userEvent: "input.type",
    });
    const text = v.state.doc.toString();
    expect(text.match(/title: 1 Eylul/g)?.length, "the block was restored twice").toBe(1);
    expect(text.startsWith("---\ntitle: 1 Eylul\n")).toBe(true);
    expect(text.endsWith("x")).toBe(true);
  });

  it("leaves a programmatic rewrite alone", () => {
    const v = mountDoc(DOC, DOC.indexOf("body line"));
    // A writer that replaces a document wholesale names its own user event (a
    // template apply, an import, a conversion). Only `input.` and `delete.`
    // belong to the typist, so those writers keep ownership of the block.
    v.dispatch({
      changes: { from: 0, to: v.state.doc.length, insert: "rewritten" },
      userEvent: "template.apply",
    });
    expect(v.state.doc.toString()).toBe("rewritten");
    // Same for a transaction that carries no user event at all, which is what a
    // `setDoc`-style reload from disk looks like.
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: "from disk" } });
    expect(v.state.doc.toString()).toBe("from disk");
  });

  it("does nothing to a document that never had frontmatter", () => {
    const v = mountDoc("only body\n", 0);
    v.dispatch({
      changes: { from: 0, to: v.state.doc.length, insert: "" },
      userEvent: "delete.selection",
    });
    expect(v.state.doc.toString()).toBe("");
  });
});
