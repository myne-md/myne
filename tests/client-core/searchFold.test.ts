// The diacritic fold both clients point a matched excerpt at (myne-md/myne#84).
//
// The gates are the Turkish letter pairs the search engine folds — every one of
// them is a character the index can match and a client could not locate before
// this module existed — plus the two shapes a body can arrive in: NFC (what the
// editor stores) and NFD (what a paste or an extractor can produce).

import { describe, expect, it } from "vitest";
import {
  earliestFoldedWord,
  foldDiacritics,
  wordSpans,
} from "@myne/client-core/search-fold";

describe("foldDiacritics", () => {
  it("folds every Turkish diacritic pair the engine folds", () => {
    // ş/s, ğ/g, ç/c, ö/o, ü/o and the ı/i/İ family, which is the whole set
    // `fold_diacritics` names in core/src/text.rs.
    expect(foldDiacritics("şirket")).toBe("sirket");
    expect(foldDiacritics("dağ")).toBe("dag");
    expect(foldDiacritics("çalışma")).toBe("calisma");
    expect(foldDiacritics("öğretmen")).toBe("ogretmen");
    expect(foldDiacritics("Ürgüp")).toBe("urgup");
  });

  it("converges the Turkish i family, including the dotless ı", () => {
    expect(foldDiacritics("İSTANBUL")).toBe("istanbul");
    expect(foldDiacritics("ISTANBUL")).toBe("istanbul");
    expect(foldDiacritics("ıspanak")).toBe("ispanak");
    expect(foldDiacritics("İzmir")).toBe(foldDiacritics("Izmir"));
    expect(foldDiacritics("Işık")).toBe("isik");
  });

  it("folds a decomposed (NFD) spelling to the same form as a composed one", () => {
    const nfd = "s\u0327irket"; // s + combining cedilla: NFD of `şirket`
    expect(nfd).not.toBe("şirket");
    expect(foldDiacritics(nfd)).toBe(foldDiacritics("şirket"));
  });

  it("is idempotent and leaves plain ASCII alone", () => {
    for (const word of ["şirket", "dağ", "istanbul", "plain"]) {
      const once = foldDiacritics(word);
      expect(foldDiacritics(once)).toBe(once);
    }
    expect(foldDiacritics("invoice")).toBe("invoice");
  });
});

describe("wordSpans", () => {
  it("splits on punctuation and keeps a decomposed word whole", () => {
    expect(wordSpans("Hello, World! rust-lang").map((s) => s.end - s.start)).toEqual([
      5, 5, 4, 4,
    ]);
    // The combining mark belongs to the word it sits on, so a decomposed
    // `şirket` is ONE span rather than a word plus a stray mark.
    expect(wordSpans("s\u0327irket, rapor")).toHaveLength(2);
  });

  it("keeps an apostrophe suffix as its own word, so `şirket'in` is two", () => {
    // Turkish possessive/compound spellings use an apostrophe: the engine
    // tokenizes `şirket'in` as `şirket` + `in`, and so does this.
    expect(wordSpans("şirket'in raporu")).toHaveLength(3);
  });
});

describe("earliestFoldedWord", () => {
  it("finds the accented word a folded fallback hit matched", () => {
    const body = "yıllık rapor: şirketin geliri";
    const span = earliestFoldedWord(body, ["sirket"]);
    expect(span).not.toBeNull();
    expect(body.slice(span!.start, span!.end)).toBe("şirketin");
  });

  it("matches as a PREFIX, like the ranker's last term", () => {
    const body = "şirket raporu";
    const span = earliestFoldedWord(body, ["sirketler"]);
    // `sirketler` is longer than the folded word, so it is not a prefix match.
    expect(span).toBeNull();
    expect(earliestFoldedWord(body, ["sirk"])).not.toBeNull();
  });

  it("returns the earliest of several matching words, and null for none", () => {
    const body = "şirket sonra dağ sonra çalışma";
    const span = earliestFoldedWord(body, ["calisma", "sirket"])!;
    expect(body.slice(span.start, span.end)).toBe("şirket");
    expect(earliestFoldedWord(body, ["zzz"])).toBeNull();
    expect(earliestFoldedWord(body, [])).toBeNull();
  });

  it("finds a decomposed word in an NFD body", () => {
    const body = "rapor: s\u0327irket"; // decomposed ş
    const span = earliestFoldedWord(body, ["sirket"])!;
    expect(body.slice(span.start, span.end)).toBe("s\u0327irket");
  });
});
