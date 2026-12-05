// Frontmatter block/flow-sequence editing core — the key-parameterized engine
// shared by the AI tag-accept path (`src/notes/ai/acceptTag.ts`, which has its
// own thorough state coverage) and the editor's frontmatter chip widget. These
// exercise it directly for a NON-tags key and cover the removal side (which
// acceptTag has no counterpart for).

import { describe, it, expect } from "vitest";
import { load } from "js-yaml";
import {
  planKeyLineRemove,
  planSequenceItemInsert,
  planSequenceItemRemove,
  readFrontmatterSequences,
} from "../../src/dialect/frontmatterSequence";

/** Apply an insert plan for `key`+`item` to `doc`, or return `doc` unchanged. */
function applyInsert(doc: string, key: string, item: string): string {
  const plan = planSequenceItemInsert(doc, key);
  if (plan === null) return doc;
  const e = plan(item);
  return doc.slice(0, e.from) + e.insert + doc.slice(e.to);
}

/** Apply a remove plan for `key`+`targetFold` to `doc`, or return `doc`. */
function applyRemove(doc: string, key: string, fold: string): string {
  const e = planSequenceItemRemove(doc, key, fold);
  if (e === null) return doc;
  return doc.slice(0, e.from) + e.insert + doc.slice(e.to);
}

describe("readFrontmatterSequences", () => {
  it("reads a block sequence's decoded items", () => {
    const seqs = readFrontmatterSequences("---\ntags:\n  - work\n  - ops\n---\nb");
    expect(seqs?.get("tags")).toEqual(["work", "ops"]);
  });

  it("reads a flow sequence's decoded items", () => {
    const seqs = readFrontmatterSequences("---\ntags: [work, ops]\n---\nb");
    expect(seqs?.get("tags")).toEqual(["work", "ops"]);
  });

  it("decodes quoted / re-typed items to their logical string", () => {
    const seqs = readFrontmatterSequences('---\ntags:\n  - "2026"\n  - true\n---\nb');
    expect(seqs?.get("tags")).toEqual(["2026", "true"]);
  });

  it("omits scalar and mapping values (only arrays surface)", () => {
    const seqs = readFrontmatterSequences("---\ntitle: Note\ntags:\n  - a\n---\nb");
    expect(seqs?.has("title")).toBe(false);
    expect(seqs?.get("tags")).toEqual(["a"]);
  });

  it("is null for no frontmatter and for unparseable YAML", () => {
    expect(readFrontmatterSequences("just a body\n")).toBeNull();
    expect(readFrontmatterSequences("---\ntitle: [unclosed\n---\nb")).toBeNull();
  });
});

describe("planSequenceItemInsert — key-parameterized (aliases)", () => {
  it("synthesizes a whole block for a note with no frontmatter", () => {
    expect(applyInsert("body\n", "aliases", "AKA")).toBe(
      "---\naliases:\n  - AKA\n---\n\nbody\n",
    );
  });

  it("adds the key to a block that lacks it", () => {
    expect(applyInsert("---\ntitle: N\n---\nb", "aliases", "AKA")).toBe(
      "---\ntitle: N\naliases:\n  - AKA\n---\nb",
    );
  });

  it("appends to an existing block sequence at its indentation", () => {
    expect(applyInsert("---\naliases:\n  - one\n---\nb", "aliases", "two")).toBe(
      "---\naliases:\n  - one\n  - two\n---\nb",
    );
  });

  it("appends to a flow sequence", () => {
    expect(applyInsert("---\naliases: [one]\n---\nb", "aliases", "two")).toBe(
      "---\naliases: [one, two]\n---\nb",
    );
  });

  it("refuses a mapping / block scalar / multi-line flow", () => {
    expect(planSequenceItemInsert("---\naliases: {a: 1}\n---\nb", "aliases")).toBeNull();
    expect(planSequenceItemInsert("---\naliases: |\n  x\n---\nb", "aliases")).toBeNull();
    expect(planSequenceItemInsert("---\naliases: [a,\n  b]\n---\nb", "aliases")).toBeNull();
  });
});

describe("planSequenceItemRemove — block sequence", () => {
  it("removes a middle item, keeping the rest byte-stable", () => {
    expect(applyRemove("---\ntags:\n  - a\n  - b\n  - c\n---\nx", "tags", "b")).toBe(
      "---\ntags:\n  - a\n  - c\n---\nx",
    );
  });

  it("removes the last remaining item AND collapses the key line", () => {
    expect(applyRemove("---\ntags:\n  - only\ntitle: N\n---\nx", "tags", "only")).toBe(
      "---\ntitle: N\n---\nx",
    );
  });

  it("matches case-insensitively (fold identity) and decodes quoted items", () => {
    expect(applyRemove("---\ntags:\n  - Work\n  - ops\n---\nx", "tags", "work")).toBe(
      "---\ntags:\n  - ops\n---\nx",
    );
    expect(applyRemove('---\ntags:\n  - "2026"\n  - ops\n---\nx', "tags", "2026")).toBe(
      "---\ntags:\n  - ops\n---\nx",
    );
  });

  it("is a no-op (null) when nothing folds onto the target", () => {
    expect(planSequenceItemRemove("---\ntags:\n  - a\n---\nx", "tags", "z")).toBeNull();
  });
});

describe("planSequenceItemRemove — flow sequence & scalar", () => {
  it("removes a flow item, re-serializing the remainder", () => {
    expect(applyRemove("---\ntags: [a, b, c]\n---\nx", "tags", "b")).toBe(
      "---\ntags: [a, c]\n---\nx",
    );
  });

  it("collapses the key line when the last flow item is removed", () => {
    expect(applyRemove("---\ntags: [only]\ntitle: N\n---\nx", "tags", "only")).toBe(
      "---\ntitle: N\n---\nx",
    );
  });

  it("re-quotes a re-typed flow item so it round-trips", () => {
    expect(applyRemove("---\ntags: [2026, work]\n---\nx", "tags", "work")).toBe(
      '---\ntags: ["2026"]\n---\nx',
    );
  });

  it("removes a lone scalar value by dropping its key line", () => {
    expect(applyRemove("---\ntags: work\ntitle: N\n---\nx", "tags", "work")).toBe(
      "---\ntitle: N\n---\nx",
    );
  });
});

describe("planKeyLineRemove", () => {
  /** Apply the plan for the line starting at `lineFrom`. */
  function removeAt(doc: string, lineFrom: number): string | null {
    const e = planKeyLineRemove(doc, lineFrom);
    if (e === null) return null;
    return doc.slice(0, e.from) + e.insert + doc.slice(e.to);
  }
  /** The offset `needle` starts at, asserted to be a line start by the caller. */
  function at(doc: string, needle: string): number {
    const i = doc.indexOf(needle);
    if (i === -1) throw new Error(`no ${needle}`);
    return i;
  }

  it("deletes one scalar line with its newline", () => {
    const doc = "---\ntitle: T\nstatus: draft\nkeep: one\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "status:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
  });

  it("deletes a block sequence's key line and its item lines", () => {
    const doc = "---\ntitle: T\naliases:\n  - a\n  - b\nkeep: one\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "aliases:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
  });

  it("deletes a nested mapping with its parent line", () => {
    const doc = "---\ntitle: T\nperson:\n  name: ada\n  city: x\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "person:"))).toBe(
      "---\ntitle: T\n---\n\nx\n",
    );
  });

  it("deletes a flow sequence's single line", () => {
    const doc = "---\ntags: [a, b]\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "tags:"))).toBe("---\n---\n\nx\n");
  });

  it("takes the LAST property line without eating the closing fence", () => {
    const doc = "---\ntitle: T\nkeep: one\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "keep:"))).toBe("---\ntitle: T\n---\n\nx\n");
  });

  it("addresses the line it is given when a key repeats", () => {
    const doc = "---\nstatus: one\nstatus: two\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "status: two"))).toBe(
      "---\nstatus: one\n---\n\nx\n",
    );
  });

  it("takes an INDENTATIONLESS block sequence with the key", () => {
    // YAML reads a column-zero `- a` under `tags:` as that key's list, so
    // deleting the key line alone would leave a top-level sequence with no key:
    // unparseable frontmatter, and every row on the note gone with it.
    const doc = "---\ntitle: T\ntags:\n- a\n- b\nkeep: one\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "tags:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
  });

  it("takes a sequence that carries a blank line between its items", () => {
    const doc = "---\ntitle: T\ntags:\n  - a\n\n  - b\nkeep: one\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "tags:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
  });

  it("leaves the blank lines AFTER the last item to the next property", () => {
    // The user's spacing is not this key's value; eating it would move the next
    // property up against the one before it.
    const doc = "---\ntitle: T\ntags:\n  - a\n\n\nkeep: one\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "tags:"))).toBe(
      "---\ntitle: T\n\n\nkeep: one\n---\n\nx\n",
    );
  });

  it("takes a MULTI-LINE flow sequence, closing bracket included", () => {
    // `aliases: [` then items then a column-zero `]` is valid YAML, and the
    // widget renders it as a removable row. Deleting only the key and the items
    // left the bracket behind, which made the whole frontmatter unparseable.
    const doc = "---\ntitle: T\naliases: [\n  a,\n  b,\n]\nkeep: one\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "aliases:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
  });

  it("takes a multi-line flow mapping", () => {
    const doc = "---\ntitle: T\nperson: {\n  name: ada,\n}\nkeep: one\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "person:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
  });

  it("does not let a bracket inside a QUOTED value swallow the next property", () => {
    // The flow counter skips quoted spans, so this value opens nothing and the
    // walk stops at the next key line.
    const doc = '---\ntitle: "a [note"\nkeep: one\n---\n\nx\n';
    expect(removeAt(doc, at(doc, "title:"))).toBe(
      "---\nkeep: one\n---\n\nx\n",
    );
  });

  it("does not follow a bracket that is not at the head of the value", () => {
    // An unmatched `[` inside a COMMENT costs the file nothing, and the first
    // version of the flow walk treated every line below as part of the value:
    // removing this row deleted the rest of the frontmatter.
    const doc = "---\ntitle: T\ndescription: hello # see [draft\nstatus: draft\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "description:"))).toBe(
      "---\ntitle: T\nstatus: draft\n---\n\nx\n",
    );
  });

  it("does not follow a plain value that merely contains a bracket", () => {
    const doc = "---\ntitle: T\nnote: a [b\nstatus: draft\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "note:"))).toBe(
      "---\ntitle: T\nstatus: draft\n---\n\nx\n",
    );
  });

  it("ignores a bracket inside a comment on a CONTINUATION line", () => {
    // Valid YAML: `[` inside a comment is text. Counting it kept the walk going
    // past the real `]` and into the properties below.
    const doc = "---\ntitle: T\naliases: [\n  a, # note [\n]\nkeep: one\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "aliases:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
  });

  it("recognises a flow behind an anchor or a tag", () => {
    // Without this the seed never opened, the walk stopped at the column-zero
    // `]`, and the orphaned bracket made the frontmatter unparseable.
    const anchored = "---\ntitle: T\naliases: &x [\n  a,\n]\nkeep: one\n---\n\nx\n";
    expect(removeAt(anchored, at(anchored, "aliases:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
    const tagged = "---\ntitle: T\naliases: !seq [\n  a,\n]\nkeep: one\n---\n\nx\n";
    expect(removeAt(tagged, at(tagged, "aliases:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
  });

  it("reads a quoted ` #` as text, not as a comment", () => {
    // A one-line flow list whose item contains ` #` is ordinary YAML. Cutting
    // the value at that `#` dropped the closing `]` from the count, so the walk
    // never came back to zero and deleted every property below the row.
    const inline = "---\ntitle: T\ntags: ['Meeting #2']\nkeep: one\n---\n\nx\n";
    expect(removeAt(inline, at(inline, "tags:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
    const multi =
      "---\ntitle: T\naliases: [\n  'Meeting #2',\n]\nkeep: one\n---\n\nx\n";
    expect(removeAt(multi, at(multi, "aliases:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
  });

  it("counts the closing bracket of a list whose item carries an apostrophe", () => {
    // `O'Brien` is a plain scalar, so that apostrophe opens nothing; treating it
    // as a quote swallowed the `]` and the walk deleted the property below.
    const doc = "---\ntitle: T\ncrew: [O'Brien]\nkeep: one\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "crew:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
    const multi =
      "---\ntitle: T\ncrew: [\n  O'Brien,\n  don't,\n]\nkeep: one\n---\n\nx\n";
    expect(removeAt(multi, at(multi, "crew:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
  });

  it("does not open a quote at an apostrophe after whitespace either", () => {
    // `[ask O'Brien]` is one plain-scalar item: YAML only starts a quoted scalar
    // at a token boundary, not simply after a space.
    const doc = "---\ntitle: T\ncrew: [ask O'Brien]\nkeep: one\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "crew:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
  });

  it("ignores a bracket in a comment on the key line itself", () => {
    const doc = "---\ntitle: T\naliases: [ # note [\n  a,\n]\nkeep: one\n---\n\nx\n";
    expect(removeAt(doc, at(doc, "aliases:"))).toBe(
      "---\ntitle: T\nkeep: one\n---\n\nx\n",
    );
  });

  it("refuses an offset that does not start a top-level key line", () => {
    const doc = "---\ntitle: T\n  indented: x\n---\n\nx\n";
    // The indented line is a continuation, not a property of its own.
    expect(removeAt(doc, at(doc, "  indented:"))).toBeNull();
    // Mid-line offsets refuse too.
    expect(removeAt(doc, at(doc, "title:") + 3)).toBeNull();
  });

  // The invariant that makes this planner safe, checked against a real YAML
  // parser rather than against expected bytes one shape at a time: after the
  // removal the remaining frontmatter must still PARSE, and it must parse to
  // exactly the original body minus the removed key. Every bug this planner has
  // had - an orphaned `- item`, a leftover `]`, a walk that ate the properties
  // below - fails this on the shape that caused it.
  it("leaves parseable frontmatter equal to the original minus the key", () => {
    const cases: ReadonlyArray<{ body: readonly string[]; key: string }> = [
      { body: ["title: T", "status: draft"], key: "status" },
      { body: ["title: T", 'place: "Personal: Weekly"'], key: "place" },
      { body: ["title: T", "tags:", "  - a", "  - b"], key: "tags" },
      { body: ["title: T", "tags:", "- a", "- b"], key: "tags" },
      { body: ["title: T", "tags: [a, b]"], key: "tags" },
      { body: ["title: T", "aliases: [", "  a,", "]"], key: "aliases" },
      { body: ["title: T", "aliases: &x [", "  a,", "]"], key: "aliases" },
      { body: ["title: T", "person: {", "  name: ada,", "}"], key: "person" },
      { body: ["title: T", "person:", "  name: ada"], key: "person" },
      { body: ["title: T", "note: |", "  line one", "  line two"], key: "note" },
      { body: ["title: T", "tags:", "  - a", "", "  - b"], key: "tags" },
      { body: ["title: T", "description: hello # see [draft", "status: draft"], key: "description" },
      { body: ["title: T", "tags: ['Meeting #2']", "keep: one"], key: "tags" },
      { body: ["title: T", "crew: [O'Brien]", "keep: one"], key: "crew" },
      { body: ["title: T", "crew: [ask O'Brien]", "keep: one"], key: "crew" },
      { body: ["title: T", "crew: [", "  O'Brien,", "]", "keep: one"], key: "crew" },
      { body: ["title: T", "aliases: [", "  'Meeting #2',", "]", "keep: one"], key: "aliases" },
      { body: ["title: T", "aliases: [ # note [", "  a,", "]", "keep: one"], key: "aliases" },
      { body: ["title: T", "keep: one", "status: draft"], key: "status" },
    ];
    for (const { body, key } of cases) {
      const doc = ["---", ...body, "---", "", "x", ""].join("\n");
      const after = removeAt(doc, at(doc, `${key}:`));
      expect(after, `nothing removed for ${key}`).not.toBeNull();
      const remaining = body.filter((line) => !line.startsWith(`${key}:`));
      // The removed key's continuation lines are gone too, so compare against the
      // original body with the key's whole block dropped: the assertion is that
      // whatever remains PARSES and holds the same keys and values.
      const parsedAfter = load(
        after!.slice(4, after!.indexOf("\n---")),
      ) as Record<string, unknown>;
      const parsedBefore = load(
        ["---", ...body, "---", "", "x", ""].join("\n").slice(4).split("\n---")[0],
      ) as Record<string, unknown>;
      const expected = { ...parsedBefore };
      delete expected[key];
      expect(parsedAfter, `after removing ${key}`).toEqual(expected);
      expect(remaining.length).toBeGreaterThan(0);
    }
  });

  it("refuses an offset outside the frontmatter body", () => {
    const doc = "---\ntitle: T\n---\n\nbody: x\n";
    expect(removeAt(doc, at(doc, "body:"))).toBeNull();
    expect(planKeyLineRemove("no frontmatter\n", 0)).toBeNull();
  });
});
