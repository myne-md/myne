import { describe, it, expect } from "vitest";
import { parseTags, buildTagIndex, buildTagIndexFromSummaries } from "../src/lib/tags";

describe("parseTags()", () => {
  it("extracts inline and nested tags", () => {
    expect(parseTags("a #alpha and #beta/child here")).toEqual(["alpha", "beta/child"]);
  });

  it("ignores Markdown headings (# followed by a space)", () => {
    expect(parseTags("# Heading\n## Sub")).toEqual([]);
  });

  it("requires whitespace or line-start before #", () => {
    expect(parseTags("foo#bar and http://x#frag")).toEqual([]);
  });

  it("matches a tag at the very start of the text", () => {
    expect(parseTags("#top of the line")).toEqual(["top"]);
  });

  it("unions frontmatter `tags:` with the inline ones, inline first", () => {
    // The order is desktop's `extractTags`: the parser's inline tags, then the
    // frontmatter list. Pinned here because a tag browser that ordered the two
    // sources differently would be a different list on each client.
    const doc = "---\ntags:\n  - work\n  - ops\n---\n\n#rust notes\n";
    expect(parseTags(doc)).toEqual(["rust", "work", "ops"]);
  });

  it("reads the singular `tag:` key and a numeric item too (§3.7.6)", () => {
    expect(parseTags("---\ntag: journal\n---\n\nbody\n")).toEqual(["journal"]);
    expect(parseTags("---\ntags: [1984]\n---\n\nbody\n")).toEqual(["1984"]);
  });

  it("dedupes across the two sources under the fold", () => {
    const doc = "---\ntags:\n  - Work\n---\n\nbod #work #WORK\n";
    expect(parseTags(doc)).toEqual(["work"]);
  });

  it("does not read a `#` inside the frontmatter as a tag", () => {
    // A `#` in YAML is a comment; desktop's lezer parse excludes the block.
    expect(parseTags("---\ntitle: draft #wip\n---\n\nbody\n")).toEqual([]);
  });

  // The inline half is the SHARED dialect tokenizer's, so these are §3.7's own
  // fixtures (`tests/fixtures/dialect/inline-tags/`), not a mobile opinion: a
  // regex here made the phone index a different tag set than desktop's
  // `extractTags`, one note at a time.
  it("keeps a non-ASCII tag whole instead of truncating it to its ASCII prefix", () => {
    // `#günlük` was `g`, and the two below vanished entirely.
    expect(parseTags("#günlük")).toEqual(["günlük"]);
    expect(parseTags("#日記")).toEqual(["日記"]);
    expect(parseTags("#😀tag")).toEqual(["😀tag"]);
  });

  it("rejects a numeric-only inline tag (§3.7.3), while frontmatter still takes one", () => {
    expect(parseTags("#1234")).toEqual([]);
    expect(parseTags("Suite #200 for the year 1984")).toEqual([]);
  });

  it("excludes a tag inside a fenced code block", () => {
    expect(parseTags("```\n#include <stdio.h>\n```\n")).toEqual([]);
  });

  it("excludes a tag inside an indented code block", () => {
    expect(parseTags("    #include <stdio.h>\n")).toEqual([]);
  });

  it("excludes a tag inside an inline code span", () => {
    expect(parseTags("This has `#include` inline.\n")).toEqual([]);
  });

  it("returns the tag the properties row wrote into `tags:`", () => {
    // The exact document `tests/editor/frontmatter-tags-row.test.ts` produces by
    // typing into the row's add field and pressing its add button.
    const doc = "---\ntitle: N\ntags:\n  - rust\n---\n\nbody\n";
    expect(parseTags(doc)).toEqual(["rust"]);
  });
});

describe("buildTagIndex()", () => {
  const notes = [{ id: "1" }, { id: "2" }, { id: "3" }];
  const bodies = new Map([
    ["1", "#work #urgent notes"],
    ["2", "#work again #work duplicate"],
    ["3", "no tags here"],
  ]);

  it("counts per note (dedupes within a note) and sorts by count", () => {
    const idx = buildTagIndex(notes, bodies);
    expect(idx.tags).toEqual([
      { tag: "work", count: 2 },
      { tag: "urgent", count: 1 },
    ]);
    expect(idx.byTag.get("work")).toEqual(["1", "2"]);
    expect(idx.noteTags.get("1")).toEqual(["work", "urgent"]);
    expect(idx.noteTags.has("3")).toBe(false);
  });

  it("indexes a frontmatter tag the body never mentions", () => {
    const idx = buildTagIndex(
      [{ id: "1" }],
      new Map([["1", "---\ntags:\n  - filed\n---\n\nno inline tags\n"]]),
    );
    expect(idx.tags).toEqual([{ tag: "filed", count: 1 }]);
    expect(idx.noteTags.get("1")).toEqual(["filed"]);
  });

  it("folds case but keeps the first-seen display casing", () => {
    const idx = buildTagIndex(
      [{ id: "1" }, { id: "2" }],
      new Map([
        ["1", "#Work"],
        ["2", "#work"],
      ]),
    );
    expect(idx.tags).toEqual([{ tag: "Work", count: 2 }]);
    expect(idx.byTag.get("work")).toEqual(["1", "2"]);
  });
});

describe("buildTagIndexFromSummaries()", () => {
  const notes = [{ id: "1" }, { id: "2" }, { id: "3" }];

  it("builds the same shape from folded summary tags without parsing bodies", () => {
    const idx = buildTagIndexFromSummaries(
      notes,
      new Map([
        [
          "1",
          [
            { folded: "work", display: "Work" },
            { folded: "urgent", display: "urgent" },
          ],
        ],
        [
          "2",
          [
            { folded: "work", display: "work" },
            { folded: "work", display: "WORK" },
          ],
        ],
      ]),
    );
    expect(idx.tags).toEqual([
      { tag: "Work", count: 2 },
      { tag: "urgent", count: 1 },
    ]);
    expect(idx.byTag.get("work")).toEqual(["1", "2"]);
    expect(idx.noteTags.get("1")).toEqual(["Work", "urgent"]);
    expect(idx.noteTags.get("2")).toEqual(["Work"]);
    expect(idx.noteTags.has("3")).toBe(false);
  });

  it("keeps the first display casing in note order, as the body index does", () => {
    const idx = buildTagIndexFromSummaries(
      [{ id: "1" }, { id: "2" }],
      new Map([
        ["1", [{ folded: "big", display: "Big" }]],
        ["2", [{ folded: "big", display: "BIG" }]],
      ]),
    );
    expect(idx.tags).toEqual([{ tag: "Big", count: 2 }]);
  });
});
