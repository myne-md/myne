// Client-side full-text note search — the mobile stand-in for the desktop
// `note_search` (MYS1 BM25) backend. Desktop persists a ranked index for scale;
// here we scan the already-decrypted note bodies (same "compute over loaded
// notes" pattern as the Graph tab). A persisted MYS1 index is a later scale
// refinement; this searches full CONTENT (not just title/snippet) with a simple
// title-weighted, frequency-aware ranking and a match-context snippet.
//
// Diacritics follow the desktop engine's rule (myne-md/myne#84): the literal scan
// runs first and its result is final when non-empty, so a query with an exact hit
// is never widened or padded; only a query that finds nothing as typed is re-run
// folded, which is what lets `sirket` reach a body that says `şirket` here too.

import { foldDiacritics, wordSpans } from "@myne/client-core/search-fold";
import type { WordSpan } from "@myne/client-core/search-fold";

export interface SearchHit {
  id: string;
  title: string;
  /** Match context from the body, or the note's own snippet when unmatched. */
  snippet: string;
  score: number;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    n += 1;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

/** The words of `text` whose folded form matches `term` — the folded counterpart of
 *  {@link countOccurrences}, since folding never moves a word boundary. All but the
 *  LAST term must match a word EXACTLY and only the last matches by prefix
 *  (`core/src/search/mod.rs::rank`): else `sirket rapor` reaches `şirketler`. */
function foldedMatches(text: string, term: string, last: boolean): WordSpan[] {
  const foldedTerm = foldDiacritics(term);
  if (foldedTerm === "") return [];
  return wordSpans(text).filter((span) => {
    const folded = foldDiacritics(text.slice(span.start, span.end));
    return last ? folded.startsWith(foldedTerm) : folded === foldedTerm;
  });
}

/** ~70-char context window around the first occurrence of `term` in `body`. */
export function matchSnippet(body: string, term: string, last = true): string | null {
  const literal = body.toLowerCase().indexOf(term.toLowerCase());
  if (literal >= 0) return windowAt(body, literal, literal + term.length);
  const folded = foldedMatches(body, term, last)[0];
  if (folded === undefined) return null;
  return windowAt(body, folded.start, folded.end);
}

function windowAt(body: string, start: number, end: number): string {
  const from = Math.max(0, start - 28);
  const to = Math.min(body.length, end + 42);
  let s = body.slice(from, to).replace(/\s+/g, " ").trim();
  if (from > 0) s = "…" + s;
  if (to < body.length) s = s + "…";
  return s;
}

/** A term matcher; `last` is the query's final term, the only prefix match. */
type Count = (haystack: string, term: string, last: boolean) => number;

/** Rank notes against a query with one matcher: AND across the terms, a title boost,
 *  a frequency-scaled body boost, and descending score (ties keep input order). An
 *  empty query returns every note at score 0 so the caller renders the full list. */
function rank(
  query: string,
  notes: readonly { id: string; title: string; snippet: string }[],
  bodies: Map<string, string>,
  count: Count,
): SearchHit[] {
  const q = query.trim();
  if (!q) return notes.map((n) => ({ id: n.id, title: n.title, snippet: n.snippet, score: 0 }));

  const terms = q.split(/\s+/).filter(Boolean);
  const hits: SearchHit[] = [];

  for (const n of notes) {
    const body = bodies.get(n.id) ?? "";

    let score = 0;
    let allPresent = true;
    for (let i = 0; i < terms.length; i += 1) {
      const t = terms[i];
      const last = i === terms.length - 1;
      const inTitle = count(n.title, t, last) > 0;
      const bodyCount = count(body, t, last);
      if (!inTitle && bodyCount === 0) {
        allPresent = false;
        break;
      }
      if (inTitle) score += 10;
      if (bodyCount > 0) score += 1 + Math.min(bodyCount, 20) * 0.2;
    }
    if (!allPresent) continue;

    const snippet = matchSnippet(body, terms[0], terms.length === 1) ?? n.snippet;
    hits.push({ id: n.id, title: n.title, snippet, score });
  }

  hits.sort((a, b) => b.score - a.score);
  return hits;
}

/** The literal scan is a SUBSTRING match for every term, so `last` is unused. */
const literalCount: Count = (haystack, term) =>
  countOccurrences(haystack.toLowerCase(), term.toLowerCase());
const foldedCount: Count = (haystack, term, last) =>
  foldedMatches(haystack, term, last).length;

/**
 * Rank notes for `query`, as written first. When nothing matches as typed the
 * same ranking is re-run folded and THAT result is returned: the two are never
 * merged, so a query with an exact hit is answered exactly (myne-md/myne#84).
 */
export function searchNotes(
  query: string,
  notes: readonly { id: string; title: string; snippet: string }[],
  bodies: Map<string, string>,
): SearchHit[] {
  const exact = rank(query, notes, bodies, literalCount);
  if (exact.length > 0 || query.trim() === "") return exact;
  return rank(query, notes, bodies, foldedCount);
}
