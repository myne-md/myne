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

import {
  earliestFoldedWord,
  foldDiacritics,
  wordSpans,
} from "@myne/client-core/search-fold";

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

/** How many words of `haystack` carry `term` — the folded counterpart of
 *  {@link countOccurrences}, since folding never moves a word boundary. */
function countFoldedWords(haystack: string, term: string): number {
  const foldedTerm = foldDiacritics(term);
  if (foldedTerm === "") return 0;
  let n = 0;
  for (const span of wordSpans(haystack)) {
    if (foldDiacritics(haystack.slice(span.start, span.end)).startsWith(foldedTerm)) {
      n += 1;
    }
  }
  return n;
}

/** ~70-char context window around the first occurrence of `term` in `body`. */
export function matchSnippet(body: string, term: string): string | null {
  const literal = body.toLowerCase().indexOf(term.toLowerCase());
  if (literal >= 0) return windowAt(body, literal, literal + term.length);
  const folded = earliestFoldedWord(body, [foldDiacritics(term)]);
  if (folded === null) return null;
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

type Count = (haystack: string, term: string) => number;

/**
 * Rank notes against a query with one matcher. AND semantics: every
 * whitespace-separated term must appear in the title or body. Title matches
 * weight heavily; body matches add a frequency-scaled boost. An empty query
 * returns every note in the input order (score 0), so the caller can render the
 * full list. Results are sorted by descending score (ties keep input order).
 */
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
    for (const t of terms) {
      const inTitle = count(n.title, t) > 0;
      const bodyCount = count(body, t);
      if (!inTitle && bodyCount === 0) {
        allPresent = false;
        break;
      }
      if (inTitle) score += 10;
      if (bodyCount > 0) score += 1 + Math.min(bodyCount, 20) * 0.2;
    }
    if (!allPresent) continue;

    const snippet = matchSnippet(body, terms[0]) ?? n.snippet;
    hits.push({ id: n.id, title: n.title, snippet, score });
  }

  hits.sort((a, b) => b.score - a.score);
  return hits;
}

const literalCount: Count = (haystack, term) =>
  countOccurrences(haystack.toLowerCase(), term.toLowerCase());
const foldedCount: Count = (haystack, term) => countFoldedWords(haystack, term);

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
