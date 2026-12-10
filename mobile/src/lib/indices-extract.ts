// Extract a note's vault-indices contribution TS-side (the sweep that feeds the
// backend `vault_indices_apply`). Wikilink edges come from the SHARED extractor
// (`@myne/editor/host/notes/graphModel`) over the shared dialect parse tree, so
// this client and desktop agree on what a link is and what it points at
// (myne-md/myne#199). Tags + the note's own folded title-key stay folded with
// `foldSegment` (Turkish-correct) — the same model the backend index resolves
// against.

import { foldSegment } from "../dialect/folderPath";
import { parse } from "../dialect/parse";
import {
  readConflictOfFromFmBody,
  readDoneFromFmBody,
  readFolderIndexFromFmBody,
  readUpdatedFromFmBody,
} from "../dialect/surgery";
import { extractLineTasks } from "../dialect/visitors/lineTasks";
import { extractProperties } from "@myne/editor/host/notes/propertyTyping";
import { extractWikilinkEdges } from "@myne/editor/host/notes/graphModel";
import { extractBlockAnchorEntries } from "@myne/editor/host/notes/blockAnchors";
import { parseTags } from "./tags";
import { frontmatterBody, isGrantableNote, isLiveNote, readNoteFlags } from "./note-organize";
import type { WikilinkEdge, TagEntry, IndexRecord } from "./vault-indices";

/**
 * Outbound wikilink edges for a note body.
 *
 * The former mobile-local regex is gone. It scanned the RAW body, so a
 * `[[Link]]` inside a fenced code block or in frontmatter became a real edge,
 * and it folded its title-key from the WHOLE target, so `[[Folder/Note]]` and
 * `[[Note.md]]` matched nothing. The shared extractor walks the parse tree
 * (exclusion zones are structural) and folds only the title component, which is
 * what lets the shared resolver disambiguate a collision by folder.
 */
export function extractWikilinks(body: string): WikilinkEdge[] {
  return extractWikilinkEdges(parse(body).wikilinks);
}

/** Folded tags (deduped by folded key). */
export function extractTagEntries(body: string): TagEntry[] {
  const seen = new Set<string>();
  const out: TagEntry[] = [];
  for (const t of parseTags(body)) {
    const folded = foldSegment(t);
    if (seen.has(folded)) continue;
    seen.add(folded);
    out.push({ folded, display: t });
  }
  return out;
}

/** A stale re-read must not overwrite a newer indexed record (updated: is a
 *  save stamp). An unstamped body is older than a stamped record. */
export function isOlderThanIndexed(body: string, indexed: string | undefined): boolean {
  if (indexed === undefined || indexed === body) return false;
  const indexedIso = readUpdatedFromFmBody(frontmatterBody(indexed));
  if (indexedIso === null) return false;
  const indexedMs = Date.parse(indexedIso);
  if (Number.isNaN(indexedMs)) return false;
  const bodyIso = readUpdatedFromFmBody(frontmatterBody(body));
  if (bodyIso === null) return true;
  const bodyMs = Date.parse(bodyIso);
  return !Number.isNaN(bodyMs) && bodyMs < indexedMs;
}

/** Full apply payload for one note. `title` is the display title (fm or first
 *  line); `body` is the raw note plaintext (frontmatter + body). */
export function extractRecord(noteId: string, title: string, folder: string | null, body: string): IndexRecord {
  // ONE parse per note, feeding both the wikilink edges and the frontmatter
  // block `extractProperties` re-parses. This file used to walk the body twice
  // over (a `locateFrontmatter` parse plus the regex scan), so routing the
  // wikilinks through the shared tree-based extractor costs nothing here.
  const parsed = parse(body);
  // One flag read for both verdicts below: they answer different questions from
  // the same five markers (myne#82), and scanning the body twice for them would
  // be a second reader of the same fields.
  const flags = readNoteFlags(body);
  // The persisted index must carry the display markers, or a metadata-first
  // unlock paints a trashed/archived note in the live list and loses its
  // `updated:` row. The remaining markers come from the same frontmatter slice.
  const fm = frontmatterBody(body);
  const updatedIso = readUpdatedFromFmBody(fm);
  const updated = updatedIso === null ? null : Date.parse(updatedIso);
  return {
    noteId,
    title: title || null,
    folder,
    titleKey: title ? foldSegment(title) : null,
    flags: {
      trashed: flags.trashed,
      deleted: flags.deleted,
      archived: flags.archived,
      folderIndex: readFolderIndexFromFmBody(fm),
      conflict: flags.conflict,
      conflictOf: readConflictOfFromFmBody(fm),
      // Presence of the unmanaged `source:` key, the same fact desktop's
      // marker reader reports (SYNC-16).
      hasSource: /^[ \t]*source[ \t]*:/m.test(fm),
      kind: flags.kind,
      done: readDoneFromFmBody(fm),
      updated: updated === null || Number.isNaN(updated) ? null : updated,
    },
    wikilinks: extractWikilinkEdges(parsed.wikilinks),
    tags: extractTagEntries(body),
    // §3.6.4 typed frontmatter properties — the same coercion desktop's
    // `reindexNoteFromBody` feeds the index, so a saved view's groupBy / sort /
    // columns / property-filter resolve identically on both clients.
    properties: extractProperties(parsed.frontmatter.raw),
    // MYND-612: line-tasks, from the SHARED dialect extractor — like the
    // wikilink edges above. A second recognizer would drift from the first: the
    // field grammar reads three dialects and the parse tree is what keeps code
    // blocks, wikilink interiors and frontmatter structurally out. It owns its
    // own exclusions, so nothing here filters what it returns.
    tasks: extractLineTasks(body),
    // MYND-382: imported `^block-id` anchors for the vault-wide `[[^^` picker,
    // from the SHARED extractor over the one dialect scanner. Mobile had no
    // extractor of its own and no second one was written here: the desktop
    // function moved into `@myne/editor/host/notes/blockAnchors` instead
    // (myne-md/myne#452), because a copy would sit at a different relative path
    // from its twin and so be invisible to every twin guard in the tree.
    blockAnchors: extractBlockAnchorEntries(body),
    // myne#216: headings for the vault-wide `[[##` picker. Unlike the two
    // extractors above this adds NO parse - `parse()` already enumerated them,
    // with the frontmatter guard applied, so this is a map over a result that is
    // already in hand. Identical to desktop's `reindexNoteFromBody`.
    headings: parsed.headings.map((h) => ({ text: h.text, level: h.level })),
    // myne-md/myne#848: the same working-set predicate `EditorFlow` filters the
    // list with, so the agent's scope here is the set the user sees.
    live: isLiveNote(flags),
    // myne#82: the vault's verdict over the SAME flags, read once. A grant on
    // the phone resolves against this, because a template is in the vault and
    // out of the list at the same time.
    grantable: isGrantableNote(flags),
    // myne#82: the raw marker, from the same flags.
    template: flags.template,
  };
}
