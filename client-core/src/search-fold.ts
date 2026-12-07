// The diacritic fold both clients compare a matched word against
// (myne-md/myne#84), mirroring `core/src/text.rs::fold_diacritics`.
//
// The search index decides a hit by folding tokens, so a client that wants to
// show WHY a hit matched has to fold the same way. `sirket` reaching a note that
// says `şirket` is the case that made this necessary: the engine answers it, and
// without this the row would carry a "matched in body" badge and no excerpt.
//
// Deliberately NOT `src/components/settings/search/foldAccents.ts`: that leaves
// the Turkish dotless `ı` alone (a distinct letter, and settings matching is about
// the letters the user typed). Search folding takes the opposite decision on
// purpose — `ı`, `I` and `İ` all fold to `i`, because the index and the OCR that
// produced attachment text confuse exactly those.

/** A half-open `[start, end)` range of BYTE-INDEX-free UTF-16 offsets in a string. */
export interface WordSpan {
  readonly start: number;
  readonly end: number;
}

/** A maximal run of letters, digits or combining marks: `text.rs::word_spans`. */
const WORD_RUN = /[\p{L}\p{N}\p{M}]+/gu;

/** Fold `text` to its diacritic-stripped, lowercased form: `şirket` → `sirket`. */
export function foldDiacritics(text: string): string {
  return text
    .replace(/ı/g, "i")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
}

/** The word runs of `text`, in order. */
export function wordSpans(text: string): WordSpan[] {
  const spans: WordSpan[] = [];
  for (const match of text.matchAll(WORD_RUN)) {
    const start = match.index ?? 0;
    spans.push({ start, end: start + match[0].length });
  }
  return spans;
}

/**
 * The earliest word of `text` whose folded form STARTS WITH one of
 * `foldedTerms` — the word the engine could have matched through its folded
 * fallback, for a caller that has to point at it.
 *
 * Prefix rather than equality for the same reason the ranker works that way: the
 * last query term matches as a prefix, and a folded form is what an accented word
 * compares as (`sirket` against `şirketin`).
 */
export function earliestFoldedWord(
  text: string,
  foldedTerms: readonly string[],
): WordSpan | null {
  const terms = foldedTerms.filter((term) => term !== "");
  if (terms.length === 0) return null;
  for (const span of wordSpans(text)) {
    const folded = foldDiacritics(text.slice(span.start, span.end));
    if (terms.some((term) => folded.startsWith(term))) return span;
  }
  return null;
}
