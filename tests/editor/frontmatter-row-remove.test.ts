// @vitest-environment jsdom
//
// The Properties widget's per-row `×`: the user can now delete a property, not
// only add one.
//
// The rule it implements (owner, 2026-12-05: "satır silme mantıklı, zorunlu
// olan property'ler dışında ekleyebiliriz") is the same ownership rule the
// read-only row already states (myne-md/myne#872), turned around: a row the
// widget may WRITE may be REMOVED. So a managed field whose value the app owns
// carries no control, and a managed field the app cannot act on (`kind:`,
// `conflict_of:` — the two exemptions) does, which is the first route either has
// ever had to clear itself.
//
// The removal is addressed by the ROW's own line offset, never by its key: a
// note can carry the same key twice, and a key lookup would delete the first
// line whichever row was pressed.

import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { frontmatterDecorations } from "../../src/editor/decorations/frontmatter";

type Mounted = { view: EditorView; host: HTMLElement };

function mount(lines: readonly string[]): Mounted {
  const doc = ["---", ...lines, "---", "", "body", ""].join("\n");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: doc.length, head: doc.length },
      extensions: [frontmatterDecorations()],
    }),
    parent: host,
  });
  view.requestMeasure();
  return { view, host };
}

let m: Mounted | null = null;
afterEach(() => {
  if (m !== null) {
    m.view.destroy();
    m.host.remove();
  }
  m = null;
});

/** Every row, in the order the panel drew them. */
const rows = (mm: Mounted) =>
  Array.from(mm.host.querySelectorAll<HTMLElement>(".cm-fm-properties-row"));

/** The row whose key cell prints `key` (the first one when it repeats). */
const rowFor = (mm: Mounted, key: string, index = 0): HTMLElement => {
  const matches = rows(mm).filter((row) => {
    const cell = row.querySelector(
      ".cm-fm-properties-key, .cm-fm-properties-key-static",
    );
    if (cell instanceof HTMLInputElement) return cell.value === key;
    return cell?.textContent === key;
  });
  const found = matches[index];
  if (found === undefined) throw new Error(`no row for ${key}`);
  return found;
};

/** Press that row's `×`. `mousedown` then `click`, the way a pointer arrives:
 *  the widget's handlers are on both, and the button is a real `<button>`. */
const pressRemove = (row: HTMLElement) => {
  const button = row.querySelector<HTMLButtonElement>(".cm-fm-properties-remove");
  if (button === null) throw new Error("row carries no remove control");
  button.dispatchEvent(
    new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
  );
  button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
};

const docOf = (mm: Mounted) => mm.view.state.doc.toString();

describe("the row remove control exists exactly where a write is allowed", () => {
  it("is offered on an ordinary property", () => {
    m = mount(["title: T", "status: draft"]);
    expect(
      rowFor(m, "status").querySelector(".cm-fm-properties-remove"),
    ).not.toBeNull();
  });

  it("is NOT offered on a managed field the app owns", () => {
    // `folder_index: true` is app state: the app's own undesignate action is the
    // only thing that may remove it, exactly as the read-only rule says.
    m = mount(["title: T", "folder_index: true"]);
    const row = rowFor(m, "folder_index");
    expect(row.dataset.managed).toBe("true");
    expect(row.querySelector(".cm-fm-properties-remove")).toBeNull();
  });

  it("is offered on the two managed fields no action can clear", () => {
    // `kind:` and `conflict_of:` are deliberately editable (see
    // `MANAGED_FIELD_READERS`), which makes this control the ONLY way either
    // line can ever leave a note.
    m = mount(["title: T", "kind: drawing", "conflict_of: somewhere"]);
    pressRemove(rowFor(m, "kind"));
    expect(docOf(m)).toBe(["---", "title: T", "conflict_of: somewhere", "---", "", "body", ""].join("\n"));
  });

  it("is NOT offered on the always-drawn tags row", () => {
    // The row exists on every note by design (K12), so a `×` there would either
    // delete a line that is not there or leave a button whose only effect is to
    // empty itself. Individual tags are removed by their chips.
    m = mount(["title: T"]);
    const tagsRow = m.host.querySelector<HTMLElement>(".cm-fm-properties-row[data-tags]");
    expect(tagsRow).not.toBeNull();
    expect(tagsRow!.querySelector(".cm-fm-properties-remove")).toBeNull();
  });

  it("is NOT offered on the promoted title field", () => {
    m = mount(["title: T", "status: draft"]);
    expect(m.host.querySelectorAll(".cm-fm-properties-remove")).toHaveLength(1);
  });
});

describe("removing a scalar row deletes that line and nothing else", () => {
  it("takes the line, its newline, and leaves the neighbours byte-identical", () => {
    m = mount(["title: T", "keep: one", "status: draft"]);
    pressRemove(rowFor(m, "status"));
    expect(docOf(m)).toBe(
      ["---", "title: T", "keep: one", "---", "", "body", ""].join("\n"),
    );
  });

  it("addresses the row that was pressed when the key repeats", () => {
    m = mount(["title: T", "status: one", "status: two"]);
    pressRemove(rowFor(m, "status", 1));
    expect(docOf(m)).toBe(
      ["---", "title: T", "status: one", "---", "", "body", ""].join("\n"),
    );
  });

  it("refuses when the document moved under the widget", () => {
    // The captured value range is re-checked against a fresh parse, so a stale
    // widget cannot delete a neighbouring line of the same key.
    m = mount(["title: T", "status: one"]);
    const row = rowFor(m, "status");
    m.view.dispatch({ changes: { from: 4, insert: "inserted: yes\n" } });
    pressRemove(row);
    expect(docOf(m)).toContain("status: one");
  });
});

describe("removing a sequence row deletes its whole block", () => {
  it("takes the key line and its item lines", () => {
    // Not `tags:`: that key is drawn by the always-present tag row (which has no
    // `×`), so the block shape is asserted on an ordinary list property.
    m = mount(["title: T", "aliases:", "  - work", "  - ops", "keep: one"]);
    pressRemove(rowFor(m, "aliases"));
    expect(docOf(m)).toBe(
      ["---", "title: T", "keep: one", "---", "", "body", ""].join("\n"),
    );
  });

  it("takes a `tags:` block out of the file, leaving the always-drawn row", () => {
    // The tag row keeps its own controls (chips), so this is about the LINE: a
    // `tags:` block removed here must be gone from the bytes, and removal is via
    // chips, one item at a time. Asserted through the tag row's absence of a
    // row-remove control, plus the block surviving a chip press on its own.
    m = mount(["title: T", "tags:", "  - work"]);
    const tagsRow = m.host.querySelector<HTMLElement>(
      ".cm-fm-properties-row[data-tags]",
    );
    expect(tagsRow!.querySelector(".cm-fm-properties-remove")).toBeNull();
    const chipRemove = tagsRow!.querySelector<HTMLButtonElement>(
      ".cm-fm-properties-tag-remove",
    )!;
    chipRemove.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
    );
    expect(docOf(m)).toBe(
      ["---", "title: T", "---", "", "body", ""].join("\n"),
    );
  });

  it("takes a flow sequence's single line", () => {
    m = mount(["title: T", "aliases: [a, b]"]);
    pressRemove(rowFor(m, "aliases"));
    expect(docOf(m)).toBe(["---", "title: T", "---", "", "body", ""].join("\n"));
  });

  it("takes a nested mapping's continuation lines with its parent", () => {
    // `person:` reads as a scalar row with an empty value, because the panel
    // only parses `key: value` lines. Deleting it must not orphan `  name: x` -
    // YAML would then attach that line to whatever property precedes it.
    m = mount(["title: T", "person:", "  name: ada", "keep: one"]);
    pressRemove(rowFor(m, "person"));
    expect(docOf(m)).toBe(
      ["---", "title: T", "keep: one", "---", "", "body", ""].join("\n"),
    );
  });
});

describe("the panel survives losing its last ordinary property", () => {
  it("keeps the block and the always-drawn rows", () => {
    m = mount(["title: T", "status: draft"]);
    pressRemove(rowFor(m, "status"));
    expect(docOf(m)).toBe(["---", "title: T", "---", "", "body", ""].join("\n"));
    // The widget is still there: `title:` is what a note is named by, and it is
    // never removable, so an empty frontmatter block can only be reached by
    // deleting the title line outside this panel.
    expect(m.host.querySelector(".cm-fm-properties")).not.toBeNull();
    expect(
      m.host.querySelector(".cm-fm-properties-row[data-tags]"),
    ).not.toBeNull();
  });
});
