import { describe, expect, it } from "vitest";
import { extractMatchSnippet } from "../../src/notes/searchNotes";

describe("extractMatchSnippet", () => {
  it("returns the matched span with surrounding context", () => {
    const body = "Image wrapped in a link: ![Clickable image](funny-reaction-gif.gif)";
    const snip = extractMatchSnippet(body, "funn", 20);
    expect(snip).not.toBeNull();
    expect(snip!.match).toBe("funn");
    // The context reveals it matched inside an image reference.
    expect(snip!.before).toContain("Clickable image");
    expect(snip!.after).toContain("y-reaction-gif");
  });

  it("is case-insensitive on the match", () => {
    const snip = extractMatchSnippet("The FUNNY thing", "funny");
    expect(snip).not.toBeNull();
    expect(snip!.match).toBe("FUNNY"); // preserves the body's original casing
  });

  it("collapses whitespace/newlines into a one-line snippet", () => {
    const body = "alpha\n\n  beta   TARGET   gamma\ndelta";
    const snip = extractMatchSnippet(body, "target", 40);
    expect(snip!.before.includes("\n")).toBe(false);
    expect(snip!.after.includes("\n")).toBe(false);
    expect(snip!.before).toContain("beta");
    expect(snip!.after).toContain("gamma");
  });

  it("adds an ellipsis only where the body is truncated", () => {
    const snip = extractMatchSnippet("xxxxxxxxxxxxxxxxxxxx MATCH yyyyyyyyyyyyyyyyyyyy", "match", 5);
    expect(snip!.before.startsWith("…")).toBe(true);
    expect(snip!.after.endsWith("…")).toBe(true);
  });

  it("no ellipsis when the match sits at the very start", () => {
    const snip = extractMatchSnippet("MATCH then more text", "match", 40);
    expect(snip!.before.startsWith("…")).toBe(false);
  });

  it("returns null when the query does not occur literally (stem-only)", () => {
    expect(extractMatchSnippet("running quickly", "run", 20)).not.toBeNull(); // literal prefix
    expect(extractMatchSnippet("swimming", "swam", 20)).toBeNull(); // stem-only, no literal
  });

  // ── the diacritic-folded fallback (myne-md/myne#84) ─────────────────────

  it("locates the accented word a folded fallback hit matched", () => {
    // The engine answered a query of `sirket` through its folded pass, so the
    // body spells the word with a cedilla and no literal occurrence exists. The
    // row must still show WHAT matched rather than only a badge.
    const body = "Yıllık notlar: şirketin geliri arttı.";
    const snip = extractMatchSnippet(body, "sirket", 12);
    expect(snip).not.toBeNull();
    // Highlighted as the body spells it, not as the query was typed.
    expect(snip!.match).toBe("şirketin");
    expect(snip!.before).toContain("notlar");
    expect(snip!.after).toContain("geliri");
  });

  it("does not widen: a literal occurrence is preferred over a folded one", () => {
    // Both spellings in the body. The exact pass found `sirket` literally and the
    // snippet must highlight that occurrence, not the accented one.
    const body = "sirket once, sonra şirketin ikinci satırı";
    expect(extractMatchSnippet(body, "sirket")!.match).toBe("sirket");
  });

  it("folds İ and ı like the engine, where toLowerCase alone would miss", () => {
    // `İSTANBUL`.toLowerCase() is `i̇stanbul` (i + combining dot), so the literal
    // pass cannot find `istanbul` — this is the case a `toLowerCase`-only
    // snippet got wrong.
    const snip = extractMatchSnippet("Toplantı: İSTANBUL ofisi", "istanbul", 8)!;
    expect(snip.match).toBe("İSTANBUL");
    expect(extractMatchSnippet("ıspanak tarifi", "ispanak", 8)!.match).toBe("ıspanak");
  });

  it("locates a decomposed (NFD) word", () => {
    const body = "rapor: s\u0327irket"; // s + combining cedilla
    expect(extractMatchSnippet(body, "sirket")!.match).toBe("s\u0327irket");
  });

  it("finds the word for a multi-term query's LAST term", () => {
    // The engine ANDs every term; the snippet points at whichever matched word
    // comes first, so a query whose first term is absent from the body still
    // has something to show.
    const body = "şirket yıllık raporu";
    expect(extractMatchSnippet(body, "rapor sirket")!.match).toBe("şirket");
  });

  it("returns null when neither the literal nor a folded word matches", () => {
    expect(extractMatchSnippet("şirketin raporu", "zebra", 10)).toBeNull();
  });

  it("returns null for an empty query", () => {
    expect(extractMatchSnippet("some text", "   ", 20)).toBeNull();
  });

  it("strips the attachment embed id, showing the readable filename alias", () => {
    const body =
      "see this: ![[att:e7ee5be253f09ea0e3f5937c14da9f445|funny-reaction-gif-3266770713.gif]] done";
    const snip = extractMatchSnippet(body, "funn", 40);
    expect(snip).not.toBeNull();
    expect(snip!.match).toBe("funn");
    // No raw hex id, no ![[ ]] brackets, no att: scheme in the snippet.
    const whole = snip!.before + snip!.match + snip!.after;
    expect(whole).not.toContain("e7ee5be253");
    expect(whole).not.toContain("![[");
    expect(whole).not.toContain("att:");
    expect(whole).toContain("funny-reaction-gif-3266770713.gif");
  });

  it("reduces a plain wikilink to its alias / target", () => {
    expect(extractMatchSnippet("go [[My Note|the alias here]] now", "alias", 40)!.before).not.toContain(
      "[[",
    );
    const t = extractMatchSnippet("ref [[Target Note]] end", "target", 40);
    expect(t!.match).toBe("Target");
    expect((t!.before + t!.match + t!.after)).not.toContain("[[");
  });

  it("shows only the filename of a form-C embed carrying layout segments", () => {
    // myne#409 made the alias a `|`-separated list, so the two-segment
    // assumption here surfaced `photo.png|w=300|align=center|alt=A sunset` in a
    // search excerpt. The test above covers only the two-segment shape, which
    // is why the regression was invisible.
    const id = "a".repeat(64);
    const body = `see ![[att:${id}|photo.png|w=300|align=center|alt=A sunset]] here`;
    const r = extractMatchSnippet(body, "photo", 60)!;
    const whole = r.before + r.match + r.after;
    expect(whole).toContain("photo.png");
    expect(whole).not.toContain("w=300");
    expect(whole).not.toContain("align=center");
    expect(whole).not.toContain("alt=A sunset");
  });
});
