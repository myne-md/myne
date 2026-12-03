import { describe, it, expect, beforeEach } from "vitest";
import i18n, { setLanguage } from "@myne/i18n";
import { deriveTitleSnippet, displayTitle } from "../src/lib/note-title";

describe("deriveTitleSnippet", () => {
  it("uses the frontmatter title + first body line as snippet", () => {
    const t = "---\ntitle: Hello\n---\n\nFirst line\nSecond line";
    expect(deriveTitleSnippet(t)).toEqual({ title: "Hello", snippet: "First line" });
  });

  it("does NOT fall back to the body's first line (desktop parity, owner 2026-11-08)", () => {
    // The body's first line is a SNIPPET, never the name: desktop settled that on
    // 2026-05-28 (`title:` is frontmatter-only, no first-H1 fallback), and mobile
    // drifting from it is why one vault listed one note under two names.
    expect(deriveTitleSnippet("# My Note\n\nbody here")).toEqual({ title: "", snippet: "My Note" });
  });

  it("does NOT throw on a frontmatter-title note with an EMPTY body (the daily-note regression)", () => {
    // A daily note: only a managed title + folder, empty body → firstIdx === -1.
    // The old code set snippetStart to -1 and evaluated lines[-1].replace → crash.
    const daily = '---\ntitle: "2026-07-04"\nfolder: Daily/\n---\n\n';
    expect(() => deriveTitleSnippet(daily)).not.toThrow();
    expect(deriveTitleSnippet(daily)).toEqual({ title: "2026-07-04", snippet: "" });
  });

  it("handles a fully empty note", () => {
    expect(deriveTitleSnippet("")).toEqual({ title: "", snippet: "" });
  });

  it("handles a note that is only a title line (no snippet)", () => {
    // The single line is the snippet and there is nothing after it, so the note
    // reads as untitled with its first line as the second line, which is what
    // desktop shows for the same bytes.
    expect(deriveTitleSnippet("# Only a heading")).toEqual({ title: "", snippet: "Only a heading" });
  });
});

// The editor's title surfaces (the print/PDF `<h1>`, the exported filename and
// the unlinked-mentions fold key) used to carry their own English `Untitled` /
// `New note` literals while the note list rendered `common.untitlednote`, so a
// translated UI read English in the editor and the two surfaces disagreed
// (myne#112 review). Both come from ONE catalog lookup here.
describe("displayTitle() — the catalog owns the untitled wording", () => {
  beforeEach(async () => {
    // The boot language is host-derived (Node exposes the OS locale), so pin it.
    await i18n.changeLanguage("en");
  });

  it("displays the catalog's untitled wording, not an English literal", () => {
    const { title, folded } = displayTitle("", true);
    expect(title).toBe(i18n.t("common.untitlednote"));
    expect(title).toBe("Untitled note");
    expect(folded).toBe("untitled note");
  });

  it("displays `common.newnote` for a note that has no id yet", () => {
    const { title, folded } = displayTitle("", false);
    expect(title).toBe(i18n.t("common.newnote"));
    expect(title).toBe("New note");
    expect(folded).toBe("new note");
  });

  it("keeps a real title over the fallback, and folds it to a DIFFERENT key", () => {
    // The collision the review named: a note the user titled `Untitled` used to
    // fold to the same key as the fallback, so its unlinked mentions were the
    // fallback's. The catalog wording `Untitled note` cannot collide with it.
    const titled = displayTitle("---\ntitle: Untitled\n---\n\nbody\n", true);
    expect(titled.title).toBe("Untitled");
    expect(titled.folded).toBe("untitled");
    expect(titled.folded).not.toBe(displayTitle("", true).folded);
  });

  it("re-resolves both the display and the fold key after a language switch", async () => {
    // Resolution happens at CALL time, so a title shown in the boot language
    // cannot survive a switch: the display and the key move together.
    await expect(setLanguage("tr")).resolves.toBe(true);
    try {
      const { title, folded } = displayTitle("", true);
      expect(title).toBe(i18n.t("common.untitlednote"));
      expect(title).toBe("Başlıksız not");
      expect(folded).toBe("başlıksız not");
    } finally {
      await setLanguage("en");
    }
  });
});
