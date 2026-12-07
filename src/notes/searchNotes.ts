// IPC wrapper for the `note_search` Tauri command (MYND-29 backend; consumed
// by MYND-40's command-palette full-text note search).
//
// Slot::Unlocked-gated BM25 full-text search over note title + body. Returns a
// BM25-ranked, top-N-capped list of {note_id, title, score, matched_in}, or an
// empty list when the vault is not unlocked OR the query is empty (the Rust
// command is infallible — it never returns an error variant; the empty-query
// browse list is the frontend's job, see the command palette). A transport-
// level failure still rejects the invoke promise, so callers that care guard
// with try/catch.

import { invoke } from "../platform/core";
import type { NoteSearchResult } from "../types/note-search-result";
import { parseEmbedAlias } from "@myne/dialect/embedLayout";
import { earliestFoldedWord, foldDiacritics } from "@myne/client-core/search-fold";

/**
 * Full-text search the live in-RAM index. Resolves to an empty list when the
 * vault is locked or the query is empty.
 */
export async function searchNotes(
  query: string,
  pass?: "exact" | "folded",
): Promise<NoteSearchResult[]> {
  return await invoke<NoteSearchResult[]>("plugin:notes|note_search", { query, pass: pass ?? null });
}

/**
 * Generation-guard decision for the async note-search type-ahead (MYND-40):
 * apply an arriving result ONLY if it belongs to the latest dispatched query.
 *
 * Tauri `invoke` is not cancelable, so an earlier query's response can land
 * AFTER a newer one (the user typed "ru" → "rus" → "rust" and "ru" resolves
 * last). Stamping each dispatch with a monotonically increasing sequence and
 * applying a response only when its sequence is still the latest keeps the
 * rendered list consistent with what the user last typed — a stale response
 * is dropped rather than overwriting fresher results.
 *
 * Pure + side-effect-free (no React, no IPC) so it is unit-testable the moment
 * a JS test runner lands (PRD testing decision).
 */
export function shouldApplyNoteSearchResult(
  resultSeq: number,
  latestSeq: number,
): boolean {
  return resultSeq === latestSeq;
}

/** A one-line match-context snippet: the text just before / after the matched
 *  span, plus that span (so the UI can highlight it). Answers "what did this note
 *  match?" — e.g. a hit inside an image markdown reference reads as "…link:
 *  ![Clickable image](funny-reaction-gif…" instead of a bare "matched in body".
 *  The span is the query as typed when it occurs literally, and the body's own
 *  word when only the folded fallback could locate it. */
export type MatchSnippet = { before: string; match: string; after: string };

/** Strip wikilink/embed punctuation + internal ids for a READABLE snippet.
 *  `![[att:<hex>|funny.gif]]` → `funny.gif` (the display alias) so a match
 *  inside an embedded-attachment reference doesn't surface the raw
 *  `att:<32-hex>` id and `![[ … ]]` brackets. `[[note|alias]]` → `alias`,
 *  `[[note]]` → `note`. Ordinary markdown image/link URLs are left intact (they
 *  may legitimately carry the searched filename). Display-only. */
function cleanSnippetText(s: string): string {
  return s
    .replace(/!?\[\[[^\]|]*\|([^\]]+)\]\]/g, (_whole, alias: string) =>
      // The alias is no longer the display name (myne#409): a form-C embed's
      // alias is a `|`-separated list whose first segment is the filename, so
      // the raw capture surfaced `photo.png|w=300|align=center|alt=A sunset` in
      // a search excerpt. Route it through the one splitter rather than
      // re-deriving the shape here, which is what four other consumers already
      // do. An ordinary `[[note|alias]]` has no keyed segments, so the parse
      // returns the alias unchanged and this stays correct for it too.
      parseEmbedAlias(alias).filename,
    )
    .replace(/!?\[\[([^\]]+)\]\]/g, "$1"); // [[target]] → target
}

/**
 * Build a {@link MatchSnippet} around the FIRST case-insensitive literal
 * occurrence of `query` in `body`, with up to `radius` context chars each side
 * (whitespace collapsed to one line, ellipses at truncation).
 *
 * When nothing occurs literally the engine may still have matched through its
 * diacritic-folded fallback (myne-md/myne#84), where the body spells the word
 * differently — `sirket` reaching `şirket`. That pass looks for the earliest WORD
 * whose folded form starts with a folded query term and highlights it as the body
 * spells it, so a fallback hit shows its match instead of only a badge. `null`
 * means neither pass located anything, which leaves the plain badge.
 */
export function extractMatchSnippet(
  body: string,
  query: string,
  radius = 34,
): MatchSnippet | null {
  const q = query.trim();
  if (q === "") return null;
  const text = cleanSnippetText(body);

  const literal = text.toLowerCase().indexOf(q.toLowerCase());
  if (literal >= 0) return windowAt(text, literal, literal + q.length, radius);

  const folded = earliestFoldedWord(
    text,
    q.split(/\s+/).filter(Boolean).map(foldDiacritics),
  );
  if (folded === null) return null;
  return windowAt(text, folded.start, folded.end, radius);
}

/** The snippet window around `[start, end)`: `radius` of context each side. */
function windowAt(
  text: string,
  start: number,
  end: number,
  radius: number,
): MatchSnippet {
  const from = Math.max(0, start - radius);
  const to = Math.min(text.length, end + radius);
  const clean = (s: string): string => s.replace(/\s+/g, " ");
  return {
    before: (from > 0 ? "…" : "") + clean(text.slice(from, start)),
    match: text.slice(start, end),
    after: clean(text.slice(end, to)) + (to < text.length ? "…" : ""),
  };
}
