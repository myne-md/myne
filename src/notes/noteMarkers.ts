// One definition of a note's lifecycle markers, read from its frontmatter, for
// every reader that needs them.
//
// # Why this module exists
//
// Two readers derive the same eleven values from the same frontmatter bytes: the
// sidebar's `recordFromSlice` (`loadNoteBatch`, which decrypts a frontmatter
// slice) and the index producer (`vaultIndices.ts`, which ships the markers into
// the encrypted structured index so no surface has to decrypt). Once the sidebar
// reads titles from the index (myne-md/myne#81), a divergence between the two is
// not a cosmetic difference, it is a note appearing in the wrong list: the tree,
// the trash, the archive, the template picker and the conflicts view are all
// filtered by these fields.
//
// So the reading lives here once, and both callers use it. The two rules that
// matter and are easy to get wrong:
//
// - **Value-strict, from the RAW frontmatter text, never from the YAML object.**
//   js-yaml retypes an unquoted `2026-01-02` to a `Date` and `true` to a boolean,
//   and a marker read through the typed object would then diverge from the
//   dialect's own readers (`readTrashedFromFmBody` and siblings). The typed object
//   is used only for the two facts that are presence-or-value rather than
//   value-strict: an unmanaged `source:` key and the `updated:` timestamp.
// - **A missing marker is "visible", not "hidden".** Every field below defaults
//   to the plain list. The opposite default would hide a note whose frontmatter a
//   reader failed to parse, which reads as data loss to the person looking at it.

import {
  readArchivedFromFmBody,
  readConflictFromFmBody,
  readConflictOfFromFmBody,
  readDeletedFromFmBody,
  readDoneFromFmBody,
  readFolderIndexFromFmBody,
  readKindFromFmBody,
  readTemplateFromFmBody,
  readTrashedFromFmBody,
} from "../dialect";
import type { NoteKind } from "../dialect";

/** The marker set both readers derive, plus the stamp the sidebar renders. */
export interface NoteMarkers {
  /** Value-strict `trashed:` (RFC 3339), or null when the note is live. */
  readonly trashed: string | null;
  /** `deleted:` sync tombstone (MYND-426), or null. */
  readonly deleted: string | null;
  /** Per-note `archived:` stamp, or null. */
  readonly archived: string | null;
  /** Value-strict `template: true` (MYND-186). */
  readonly template: boolean;
  /** Value-strict `folder_index: true` (MYND-370). */
  readonly folderIndex: boolean;
  /** Value-strict `conflict: true` (MYND-427). */
  readonly conflict: boolean;
  /** The original a conflict copy forked from (`conflict_of:`), or null. */
  readonly conflictOf: string | null;
  /** Presence of the unmanaged `source:` key (url-bookmark / SYNC-16). */
  readonly hasSource: boolean;
  /** Value-strict `kind:` (drawing-notes SF2 / calendar events). */
  readonly kind: NoteKind;
  /** Value-strict `done:` completion stamp (MYND-613), or null. */
  readonly done: string | null;
  /** `updated:` as a Date, or null. */
  readonly updatedAt: Date | null;
}

/**
 * Read the marker set from a note's raw frontmatter body plus its parsed
 * (js-yaml) object.
 *
 * `rawFm` is the frontmatter body without the `---` fences, the exact slice shape
 * `loadNoteBatch` receives and the shape `parse()` keeps in
 * `frontmatter.raw`. `parsed` is that same body through js-yaml, or null when the
 * body has no frontmatter at all.
 */
export function markersFromFrontmatter(
  rawFm: string,
  parsed: Record<string, unknown> | null,
): NoteMarkers {
  return {
    trashed: readTrashedFromFmBody(rawFm),
    deleted: readDeletedFromFmBody(rawFm),
    archived: readArchivedFromFmBody(rawFm),
    template: readTemplateFromFmBody(rawFm),
    folderIndex: readFolderIndexFromFmBody(rawFm),
    conflict: readConflictFromFmBody(rawFm),
    conflictOf: readConflictOfFromFmBody(rawFm),
    hasSource:
      parsed !== null && Object.prototype.hasOwnProperty.call(parsed, "source"),
    kind: readKindFromFmBody(rawFm),
    done: readDoneFromFmBody(rawFm),
    updatedAt: deriveUpdatedAt(parsed),
  };
}

/**
 * `updated:` as a Date. js-yaml's default schema parses RFC 3339 / YAML 1.1
 * timestamps to native `Date` instances; the string fallback covers a quoted
 * value or one YAML could not infer. Anything unparseable is null rather than an
 * invalid Date, which would sort unpredictably.
 */
function deriveUpdatedAt(
  parsed: Record<string, unknown> | null,
): Date | null {
  if (parsed === null) return null;
  const raw = parsed["updated"];
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw;
  }
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? null : new Date(ms);
  }
  return null;
}
