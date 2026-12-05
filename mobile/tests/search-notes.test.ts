import { describe, it, expect } from "vitest";
import { searchNotes, matchSnippet } from "../src/lib/search-notes";

const notes = [
  { id: "1", title: "Threat model", snippet: "adversary" },
  { id: "2", title: "Weekly review", snippet: "shipped" },
  { id: "3", title: "Reading list", snippet: "books" },
];
const bodies = new Map([
  ["1", "We assume a powerful network adversary that can observe all traffic."],
  ["2", "Shipped the sync resolver. Next: mobile share sheet."],
  ["3", "Seeing Like a State — legibility notes."],
]);

describe("searchNotes()", () => {
  it("returns every note (score 0) for an empty query", () => {
    const r = searchNotes("  ", notes, bodies);
    expect(r.map((h) => h.id)).toEqual(["1", "2", "3"]);
    expect(r.every((h) => h.score === 0)).toBe(true);
  });

  it("matches note BODY content, not just title/snippet", () => {
    // "adversary" is in body #1 (and its snippet); "traffic" is body-only.
    expect(searchNotes("traffic", notes, bodies).map((h) => h.id)).toEqual(["1"]);
  });

  it("ranks a title match above a body-only match", () => {
    const rankNotes = [
      { id: "a", title: "cats", snippet: "" },
      { id: "b", title: "dogs", snippet: "" },
    ];
    const rankBodies = new Map([
      ["a", ""],
      ["b", "i really love cats"],
    ]);
    expect(searchNotes("cats", rankNotes, rankBodies).map((h) => h.id)).toEqual(["a", "b"]);
  });

  it("requires ALL terms (AND semantics)", () => {
    expect(searchNotes("sync mobile", notes, bodies).map((h) => h.id)).toEqual(["2"]);
    expect(searchNotes("sync zzznope", notes, bodies)).toEqual([]);
  });

  it("is case-insensitive", () => {
    expect(searchNotes("SHIPPED", notes, bodies).map((h) => h.id)).toEqual(["2"]);
  });
});

describe("matchSnippet()", () => {
  it("returns a context window around the term", () => {
    const s = matchSnippet("alpha beta gamma delta epsilon zeta eta theta", "gamma");
    expect(s).toContain("gamma");
  });

  it("returns null when the term is absent", () => {
    expect(matchSnippet("nothing to see here", "xyz")).toBeNull();
  });

  it("locates the accented word a folded hit matched", () => {
    // The engine matched through the folded pass, so the body's own spelling is
    // what the snippet has to show (myne-md/myne#84).
    expect(matchSnippet("Yıllık notlar: şirketin geliri", "sirket")).toContain("şirketin");
  });

  it("prefers a literal occurrence over a folded one", () => {
    // The window is ~70 chars of context, so both spellings can appear inside it.
    // What must hold is that it ANCHORS on the literal occurrence: no leading
    // ellipsis, and the window starts at the literal word rather than later.
    const s = matchSnippet("sirket once, sonra şirketin ikinci satırı", "sirket")!;
    expect(s.startsWith("sirket once")).toBe(true);
    expect(s.startsWith("…")).toBe(false);
  });
});

// The engine's diacritic rule, on this client: exact first, folded only when the
// exact scan found nothing, and never both (myne-md/myne#84).
describe("searchNotes() diacritics (myne#84)", () => {
  const trNotes = [
    { id: "accented", title: "Rapor", snippet: "" },
    { id: "ascii", title: "Rapor", snippet: "" },
  ];
  const trBodies = new Map([
    ["accented", "şirketin yıllık geliri"],
    ["ascii", "sirket raporu burada"],
  ]);

  it("an exact spelling is answered exactly, without the folded note", () => {
    // `sirket` occurs literally in one note, so the folded pass must not run: the
    // accented note stays out even though folding could reach it.
    expect(searchNotes("sirket", trNotes, trBodies).map((h) => h.id)).toEqual(["ascii"]);
  });

  it("the folded fallback answers a query with no exact hit", () => {
    const accentedOnly = [trNotes[0]!];
    const bodies = new Map([["accented", trBodies.get("accented")!]]);
    const hits = searchNotes("sirket", accentedOnly, bodies);
    expect(hits.map((h) => h.id)).toEqual(["accented"]);
    // …and the snippet shows the body's own spelling.
    expect(hits[0]!.snippet).toContain("şirketin");
  });

  it("folds every Turkish pair, including the İ/ı family, when nothing is exact", () => {
    const notes = [{ id: "n", title: "", snippet: "" }];
    const bodies = new Map([["n", "İSTANBUL dağ çalışma öğretmen Ürgüp"]]);
    for (const term of ["istanbul", "dag", "calisma", "ogretmen", "urgup"]) {
      expect(searchNotes(term, notes, bodies).map((h) => h.id)).toEqual(["n"]);
    }
  });

  it("finds a decomposed (NFD) body word", () => {
    const notes = [{ id: "n", title: "", snippet: "" }];
    const bodies = new Map([["n", "rapor: s\u0327irket"]]);
    expect(searchNotes("sirket", notes, bodies).map((h) => h.id)).toEqual(["n"]);
  });

  it("keeps AND semantics and the last-term prefix in the folded pass", () => {
    const notes = [
      { id: "both", title: "", snippet: "" },
      { id: "one", title: "", snippet: "" },
    ];
    const bodies = new Map([
      ["both", "şirket yıllık raporu"],
      ["one", "şirket notları"],
    ]);
    expect(searchNotes("sirket yillik rapor", notes, bodies).map((h) => h.id)).toEqual(["both"]);
    expect(searchNotes("sirket zzz", notes, bodies)).toEqual([]);
  });

  it("matches a non-final folded term EXACTLY, prefixing only the last", () => {
    // `şirketler` folds to `sirketler`, which only STARTS WITH `sirket`: the body
    // carries no `şirket` word, so the AND fails the way it does on desktop.
    const notes = [{ id: "n", title: "", snippet: "" }];
    const bodies = new Map([["n", "şirketler raporu"]]);
    expect(searchNotes("sirket rapor", notes, bodies)).toEqual([]);
    // The whole word still passes the exact (non-final) comparison…
    expect(searchNotes("sirketler rapor", notes, bodies).map((h) => h.id)).toEqual(["n"]);
    // …and a prefix still reaches it as the FINAL term.
    expect(searchNotes("sirketler", notes, bodies).map((h) => h.id)).toEqual(["n"]);
    expect(searchNotes("sirk", notes, bodies).map((h) => h.id)).toEqual(["n"]);
  });

  it("does not fold a query the exact pass answers in the title", () => {
    const notes = [
      { id: "title", title: "sirket", snippet: "" },
      { id: "folded", title: "", snippet: "" },
    ];
    const bodies = new Map([
      ["title", "plain words"],
      ["folded", "şirket raporu"],
    ]);
    expect(searchNotes("sirket", notes, bodies).map((h) => h.id)).toEqual(["title"]);
  });
});
