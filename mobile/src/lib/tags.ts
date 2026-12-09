// Client-side tag index — the mobile stand-in for the desktop TagBrowser /
// tag-filter layer (which reads the persisted MYI1 structured index). The note's
// tag SET is the same one desktop's `extractTags` (`src/notes/vaultIndices.ts`)
// builds, so a tag added through the properties panel is a real tag on either
// client. Nested tags (`#area/topic`) are supported; a leading `#` followed by a
// space is a Markdown heading, NOT a tag, so it is not matched.

import { load as parseYaml } from "js-yaml";
import { locateFrontmatter } from "@myne/dialect/lezer/frontmatter";
import { foldSegment } from "../dialect/folderPath";
import { parse } from "../dialect/parse";
import { pushMap } from "./util";

/** Flatten one `tags:` / `tag:` value to strings. A scalar, a number and a
 *  list (nested lists included) are all legal frontmatter (§3.7.6). */
function flattenTagValue(raw: unknown): string[] {
  const queue: unknown[] = [raw];
  const out: string[] = [];
  while (queue.length > 0) {
    const value = queue.shift();
    if (typeof value === "string") out.push(value);
    else if (typeof value === "number") out.push(String(value));
    else if (Array.isArray(value)) queue.unshift(...value);
  }
  return out;
}

/** The frontmatter half of a note's tags: `tags:` and the singular `tag:`, read
 *  with js-yaml so a quoted or numeric item decodes as the index reads it. The
 *  cheap pre-test keeps the common note (no tag key at all) off the parser. */
function parseFrontmatterTags(body: string): string[] {
  if (!/(^|\n)tags?[ \t]*:/.test(body)) return [];
  let parsed: unknown;
  try {
    parsed = parseYaml(body);
  } catch {
    return []; // unparseable frontmatter: the inline tags are still real tags
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }
  const record = parsed as Record<string, unknown>;
  return [...flattenTagValue(record["tags"]), ...flattenTagValue(record["tag"])];
}

/** The note's tags: inline `#tag` in the BODY (a `#` in the frontmatter is YAML,
 *  not a tag) unioned with frontmatter `tags:`/`tag:`, deduped by folded key
 *  (first display form wins) in that order — the same union, in the same order,
 *  as desktop's `extractTags`. */
export function parseTags(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const recordTag = (tag: string): void => {
    const display = tag.trim();
    const folded = foldSegment(display);
    if (folded.length === 0 || seen.has(folded)) return;
    seen.add(folded);
    out.push(display);
  };
  // The inline half is the SHARED dialect tokenizer's, the same `inlineTags`
  // desktop's `extractTags` reads. Its regex predecessor was ASCII-only and
  // blind to code zones: `#günlük` indexed as `g`, `#1234` as a tag (myne#112).
  for (const { tag } of parse(text).inlineTags) recordTag(tag);
  const fm = locateFrontmatter(text);
  if (fm !== null) {
    for (const tag of parseFrontmatterTags(text.slice(fm.bodyStart, fm.bodyEnd))) {
      recordTag(tag);
    }
  }
  return out;
}

export interface TagIndex {
  /** All tags, most-used first (ties broken alphabetically). Display form is the
   *  first-seen casing; counts are per-note (a note with `#a #a` counts once). */
  tags: { tag: string; count: number }[];
  /** folded tag (lowercase) → note ids carrying it. */
  byTag: Map<string, string[]>;
  /** note id → its unique tags (display form). */
  noteTags: Map<string, string[]>;
}

/** Build the tag index over a set of notes. Tags fold case-insensitively; the
 *  displayed casing is the first occurrence across the vault (deterministic in
 *  note order). Each note contributes {@link parseTags}, i.e. its frontmatter
 *  tags as well as its inline ones. */
export function buildTagIndex(
  notes: readonly { id: string }[],
  bodies: Map<string, string>,
): TagIndex {
  const byTag = new Map<string, string[]>();
  const noteTags = new Map<string, string[]>();
  const display = new Map<string, string>();

  for (const n of notes) {
    const seen = new Set<string>();
    const perNote: string[] = [];
    for (const t of parseTags(bodies.get(n.id) ?? "")) {
      const folded = foldSegment(t);
      if (!display.has(folded)) display.set(folded, t);
      if (seen.has(folded)) continue;
      seen.add(folded);
      perNote.push(display.get(folded)!);
      pushMap(byTag, folded, n.id);
    }
    if (perNote.length > 0) noteTags.set(n.id, perNote);
  }

  const tags = [...byTag.entries()]
    .map(([folded, ids]) => ({ tag: display.get(folded) as string, count: ids.length }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

  return { tags, byTag, noteTags };
}

/** One already-folded tag, the shape `vault_indices_notes` returns. Declared
 *  structurally rather than imported from `vault-indices.ts`: this module is
 *  the tag derivation, and the wire type must not become its dependency. */
export interface SummaryTagEntry {
  readonly folded: string;
  readonly display: string;
}

/** Build the same {@link TagIndex} from summaries instead of bodies — the
 *  metadata-first list already carries each note's folded tags, so booting does
 *  not have to decrypt a single note to paint the tag tree. */
export function buildTagIndexFromSummaries(
  notes: readonly { id: string }[],
  tagsByNote: ReadonlyMap<string, readonly SummaryTagEntry[]>,
): TagIndex {
  const byTag = new Map<string, string[]>();
  const noteTags = new Map<string, string[]>();
  const display = new Map<string, string>();

  for (const n of notes) {
    const seen = new Set<string>();
    const perNote: string[] = [];
    for (const t of tagsByNote.get(n.id) ?? []) {
      const folded = t.folded;
      if (!display.has(folded)) display.set(folded, t.display);
      if (seen.has(folded)) continue;
      seen.add(folded);
      perNote.push(display.get(folded)!);
      pushMap(byTag, folded, n.id);
    }
    if (perNote.length > 0) noteTags.set(n.id, perNote);
  }

  const tags = [...byTag.entries()]
    .map(([folded, ids]) => ({ tag: display.get(folded) as string, count: ids.length }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

  return { tags, byTag, noteTags };
}
