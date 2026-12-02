// Client-side tag index — the mobile stand-in for the desktop TagBrowser /
// tag-filter layer (which reads the persisted MYI1 structured index). The note's
// tag SET is the same one desktop's `extractTags` (`src/notes/vaultIndices.ts`)
// builds, so a tag added through the properties panel is a real tag on either
// client. Nested tags (`#area/topic`) are supported; a leading `#` followed by a
// space is a Markdown heading, NOT a tag, so it is not matched.

import { load as parseYaml } from "js-yaml";
import { locateFrontmatter } from "@myne/dialect/lezer/frontmatter";
import { foldSegment } from "../dialect/folderPath";
import { pushMap } from "./util";

/** Inline `#tag` tokens. A tag starts at line-start or after whitespace, begins
 *  with an alnum/underscore (so `# Heading` is excluded), and may nest with `/`
 *  (e.g. `#area/topic`). */
function parseInlineTags(text: string): string[] {
  const out: string[] = [];
  const re = /(?:^|\s)#([A-Za-z0-9_][A-Za-z0-9_/-]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push(m[1]);
  }
  return out;
}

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
  const fm = locateFrontmatter(text);
  for (const tag of parseInlineTags(fm === null ? text : text.slice(fm.blockEnd))) {
    recordTag(tag);
  }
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
