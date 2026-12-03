// @vitest-environment jsdom
//
// K12 on the Properties widget: the tag row, and the one extractor it feeds.
//
// The defect: a tag had exactly one source, a `#word` scan of the note body, and
// no surface offered an add control, so a user who did not know the `tags:` key
// could not add a tag at all. The row is now drawn for EVERY note, including one
// whose frontmatter has no `tags:` line, and appending to it writes a real
// `tags:` list — which is the half the extractors read.
//
// The last test crosses the seam on purpose: it drives the DOM, then asks the
// frontmatter reader the desktop tag INDEX is built from
// (`src/notes/frontmatterTags.ts`, pure) whether the tag is now the note's. The
// mobile extractor is pinned over the same document text in
// `mobile/tests/tags.test.ts`, so the two clients' answers are held to one
// document rather than to two fixtures.

import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { frontmatterDecorations } from "../../src/editor/decorations/frontmatter";
import { parse } from "../../dialect/src/parse";
import { collectFrontmatterTags } from "../../src/notes/frontmatterTags";

type Mounted = { view: EditorView; host: HTMLElement; writes: number };

function mount(doc: string): Mounted {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const mounted: Mounted = { view: undefined as never, host, writes: 0 };
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: doc.length, head: doc.length },
      extensions: [
        frontmatterDecorations(),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) mounted.writes += 1;
        }),
      ],
    }),
    parent: host,
  });
  view.requestMeasure();
  mounted.view = view;
  return mounted;
}

let m: Mounted | null = null;
afterEach(() => {
  if (m !== null) {
    m.view.destroy();
    m.host.remove();
  }
  m = null;
});

const tagsRow = (mm: Mounted) =>
  mm.host.querySelector<HTMLElement>(".cm-fm-properties-row[data-tags]");
const chips = (mm: Mounted) =>
  Array.from(
    tagsRow(mm)?.querySelectorAll<HTMLElement>(".cm-fm-properties-tag") ?? [],
  ).map((c) => c.querySelector(".cm-fm-properties-tag-label")?.textContent);
const addInput = (mm: Mounted) =>
  tagsRow(mm)?.querySelector<HTMLInputElement>(".cm-fm-properties-tag-input");
const addButton = (mm: Mounted) =>
  tagsRow(mm)?.querySelector<HTMLButtonElement>(".cm-fm-properties-tag-add");
const clickAdd = (mm: Mounted) => {
  const button = addButton(mm);
  if (button === null || button === undefined) throw new Error("no add button");
  button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
};
const typeAdd = (mm: Mounted, value: string) => {
  const input = addInput(mm);
  if (input === null || input === undefined) throw new Error("no add input");
  input.value = value;
  input.dispatchEvent(new Event("change"));
};

const NO_TAGS = "---\ntitle: N\n---\n\nbody\n";

describe("the tag row exists on a note that has no `tags:` line", () => {
  it("renders the row with its key, an add field and an add button", () => {
    m = mount(NO_TAGS);
    const row = tagsRow(m);
    expect(row).not.toBeNull();
    expect(
      row!.querySelector(".cm-fm-properties-key-static")?.textContent,
    ).toBe("tags");
    expect(addInput(m)).not.toBeNull();
    expect(addButton(m)).not.toBeNull();
    expect(chips(m)).toEqual([]);
  });

  it("writes the `tags:` block on the first add, through the button", () => {
    m = mount(NO_TAGS);
    const before = m.view.state.doc.toString();
    typeAdd(m, "rust");
    clickAdd(m);
    expect(m.view.state.doc.toString()).toBe(
      "---\ntitle: N\ntags:\n  - rust\n---\n\nbody\n",
    );
    expect(before).not.toBe(m.view.state.doc.toString());
    expect(m.writes).toBe(1);
  });
});

describe("the tag row does not rewrite a note it did not change", () => {
  it("is a no-op when the typed tag is already present under the fold", () => {
    m = mount("---\ntags:\n  - Rust\n---\n\nbody\n");
    const before = m.view.state.doc.toString();
    typeAdd(m, "rust");
    clickAdd(m);
    expect(m.view.state.doc.toString()).toBe(before);
    expect(m.writes).toBe(0);
  });

  it("is a no-op on an empty field", () => {
    m = mount("---\ntags:\n  - rust\n---\n\nbody\n");
    const before = m.view.state.doc.toString();
    clickAdd(m);
    typeAdd(m, "   ");
    clickAdd(m);
    expect(m.view.state.doc.toString()).toBe(before);
    expect(m.writes).toBe(0);
  });
});

describe("the tag row keeps the file's own shape", () => {
  it("shows a chip per existing item, in document order", () => {
    m = mount("---\ntags: [work, ops]\n---\n\nbody\n");
    expect(chips(m)).toEqual(["work", "ops"]);
  });

  it("shows a hand-written scalar `tags:` value as its one chip", () => {
    m = mount("---\ntags: work\n---\n\nbody\n");
    expect(chips(m)).toEqual(["work"]);
  });

  it("removes a chip without touching the other items", () => {
    m = mount("---\ntags:\n  - work\n  - ops\n---\n\nbody\n");
    const remove = tagsRow(m)!.querySelector<HTMLButtonElement>(
      ".cm-fm-properties-tag-remove",
    )!;
    remove.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
    );
    expect(m.view.state.doc.toString()).toBe(
      "---\ntags:\n  - ops\n---\n\nbody\n",
    );
  });
});

describe("a tag written by the row is a tag the extractors return", () => {
  it("lands in the frontmatter list the desktop tag index reads", () => {
    m = mount(NO_TAGS);
    typeAdd(m, "rust");
    clickAdd(m);
    const doc = m.view.state.doc.toString();
    // The document `mobile/tests/tags.test.ts` feeds the mobile extractor.
    expect(doc).toBe("---\ntitle: N\ntags:\n  - rust\n---\n\nbody\n");
    expect(collectFrontmatterTags(parse(doc).frontmatter.parsed)).toEqual([
      "rust",
    ]);
  });
});
