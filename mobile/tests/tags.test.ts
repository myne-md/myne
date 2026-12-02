import { describe, it, expect } from "vitest";
import { parseTags, buildTagIndex } from "../src/lib/tags";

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
