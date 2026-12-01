// `loadNoteBatch` — chunked + parallel sidebar batch fetch.
//
// Per the 2026-05-15 MYND-82 grill Q3 (hybrid byte-range parse) +
// Q5 (hard cap 100 per call) + Q6 (parallel decrypt) +
// Q13 (initial-boot chunked Promise.all + action-driven surgical refresh):
//
//   1. Chunk inputs at `BATCH_CAP` so a caller passing the full
//      `note_list` output (potentially thousands of IDs in a future
//      large-vault scenario) doesn't trip the backend's
//      `BatchTooLarge { cap }` precondition.
//   2. Fire chunks in parallel via `Promise.all`. The backend interleaves
//      up to `TITLE_BATCH_CONCURRENCY` (12) items inside a single chunk
//      (myne-md/myne#81: it was a sequential loop with a comment claiming
//      otherwise), and the outer Promise.all stacks chunks on top, so the
//      wall clock is roughly ids / (chunks x 12) decrypt rounds.
//   3. Parse per-item title slices via `js-yaml` (frontmatter `title:` only,
//      no heading fallback) and derive a `TitleRecord` per input ID.
//      Per-item backend failures (CannotDecrypt / NoteNotFound / Io)
//      surface as a `TitleRecord` with `title: null + error: <variant>`.
//
// Discipline rule: `noteUpdate` direct callers are forbidden (the
// `decisions.md` 2026-05-09 grep-greppable invariant); `loadNoteBatch`
// is the read-side analogue — direct `plugin:notes|note_titles_batch`
// callers outside this file are a contract violation.

import { invoke } from "../platform/core";
import { load as parseYaml } from "js-yaml";
import {
  dropDuplicateTopLevelKeys,
  readTitleFromFmBody,
} from "../dialect";
import type { NoteKind } from "../dialect";
import { normalizeFolderPath } from "../dialect/folderPath";
import { markersFromFrontmatter } from "./noteMarkers";
import { recordVaultTrace } from "../perf/vaultTrace";
import type {
  NoteTitleError,
  TitleSlice,
} from "../types/note-title-error";

/**
 * Per-call cap mirrored from the Rust constant `NOTE_TITLES_BATCH_CAP`
 * (`core/src/plugins/notes/commands.rs`). Bumping the value
 * requires updating both sides + the `BatchTooLarge { cap }` payload
 * documentation.
 */
export const NOTE_TITLES_BATCH_CAP = 100;

/**
 * How many ids one frontend chunk carries (myne-md/myne#81).
 *
 * The backend cap above is a VALIDATION limit: it rejects a single call larger
 * than 100. This is a scheduling choice on top of it. The backend now interleaves
 * up to twelve items per call, so chunking at 40 puts roughly sixteen decrypts in
 * flight at a time across four concurrent calls, which is what fills an eight-core
 * machine without turning the blocking pool into a burst.
 *
 * It used to be the cap itself (100), chosen when the backend only ran four
 * items at once: at that rate, 100 was not a burst, it was the only concurrency
 * there was.
 */
export const NOTE_TITLES_CHUNK_SIZE = 40;

/**
 * How many chunks may be in flight at once (myne-md/myne#81).
 *
 * The chunk size above bounds ONE call; this bounds the calls. Without it a
 * `Promise.all` over every chunk makes the peak scale with the vault, which is
 * the opposite of what the chunk size is for: a 10,000-note vault would open 250
 * calls at once, and every decrypt behind them.
 */
export const NOTE_TITLES_CHUNKS_IN_FLIGHT = 4;

/**
 * Per-item shape returned by `loadNoteBatch`. Combines a derived
 * canonical title + `updated_at` Date, with an optional `error` field
 * carrying the per-item backend failure when the slice couldn't be
 * produced. Sidebar UI renders rows with `title === null` as the
 * "Untitled" italic placeholder (2026-05-15 MYND-82 grill Q2).
 */
export type TitleRecord = {
  noteUuid: string;
  title: string | null;
  /**
   * Canonical folder path (trailing-slash form) parsed from the frontmatter
   * `folder:` field, or `null` for a root / unfiled note. Consumed by the
   * sidebar folder-tree derivation (`deriveFolderTree`).
   */
  folder: string | null;
  updatedAt: Date | null;
  /**
   * Value-strict `trashed:` marker (RFC 3339 UTC string) when the note is in
   * the vault trash, else `null` (live). MYND-133. Consumers exclude
   * `trashed !== null` records from the live sidebar tree / folder derivation /
   * search; the Trash panel reads the complement. A user's own non-timestamp
   * `trashed:` value reads as `null` here (value-strict — `readTrashedFromFmBody`).
   */
  trashed: string | null;
  /**
   * Value-strict `deleted:` tombstone marker (RFC 3339 UTC string) when the note
   * has been deleted under sync (MYND-426), else `null`. Unlike `trashed:` (a
   * recoverable raft surfaced by the Trash panel), a `deleted !== null` record is
   * a tombstone: it lingers on disk only to PROPAGATE the deletion to other
   * devices (and for server horizon-GC), so it must be excluded from EVERY local
   * view — sidebar, trash, conflicts, search, resolver. Value-strict
   * (`readDeletedFromFmBody`); a user's own non-timestamp `deleted:` reads `null`.
   */
  deleted: string | null;
  /**
   * Value-strict `archived:` marker (RFC 3339 UTC string) when the note is in
   * the indefinite-retention Archive, else `null` (not archived). note-archive /
   * MYND-331. The value-strict twin of `trashed:`: a user's own non-timestamp
   * `archived:` value reads as `null` here (`readArchivedFromFmBody`). Archive
   * and trash are mutually exclusive — a note is at most one of `archived` /
   * `trashed`. Consumers exclude `archived !== null` records from the live
   * sidebar tree / folder derivation / favorites display, but — unlike trashed —
   * keep them in search results + backlink resolution (archive ≠ soft-trash).
   */
  archived: string | null;
  /**
   * Value-strict `template:` marker (MYND-186) — `true` iff the note carries the
   * canonical `template: true` flag, marking it a reusable template skeleton.
   * The inverse-visibility twin of `trashed:`: template records are excluded from
   * the live sidebar tree / folder derivation / search (like trashed notes) but
   * surfaced by the template picker + management UI (unlike trashed notes). A
   * note that is both `template:` and `trashed:` is in the Trash (restorable) and
   * absent from the template enumeration until restored. A user's own
   * non-canonical `template:` value reads as `false` (value-strict —
   * `readTemplateFromFmBody`).
   */
  template: boolean;
  /**
   * Value-strict `folder_index:` marker (MYND-370) — `true` iff the note carries
   * the canonical `folder_index: true` flag, designating it the **index note** of
   * whichever folder its own `folder:` field names. Unlike `trashed:`/`template:`,
   * this does NOT hide the note: the index note stays a visible, enumerable child
   * of its folder, pinned to the top by the folder-tree derivation. A user's own
   * non-canonical `folder_index:` value reads as `false` (value-strict —
   * `readFolderIndexFromFmBody`).
   */
  folderIndex: boolean;
  /**
   * Value-strict `conflict:` marker (MYND-427) — `true` iff the note is a sync
   * conflict copy (canonical `conflict: true`). Conflict copies are kept OUT of
   * the live sidebar/search (like trashed/template) and surfaced only in the
   * Conflicts view. A user's own non-canonical value reads `false`.
   */
  conflict: boolean;
  /**
   * The original note UUID a conflict copy forked from (`conflict_of:`), or
   * `null`. The Conflicts view groups copies by this value.
   */
  conflictOf: string | null;
  /**
   * `true` iff the note's frontmatter carries a top-level, **unmanaged**
   * `source:` provenance key (url-bookmark / SYNC-16) — the signal that the note
   * is a clipped link-only bookmark. Unlike the value-strict managed markers
   * above, this is mere *presence* detection: `source:` is a plain preserved
   * key the clipper writes (markdown-dialect §3.6, NOT promoted to the canonical
   * set), so any value counts. Drives the per-note tab glyph (`bookmark` instead
   * of `file-text`); carries no other display semantics.
   */
  hasSource: boolean;
  /**
   * Value-strict `kind:` marker (drawing-notes SF2, MYND-499) — `"drawing"` iff
   * the note carries the canonical `kind: drawing` flag (an Excalidraw canvas
   * note), else `null`. Read value-strict from the raw FM slice like
   * `template:`/`folder_index:` (`readKindFromFmBody`); a user's own
   * non-canonical `kind:` reads `null`, so a stray value never force-renders a
   * markdown note as a canvas. Drives the render-surface dispatch + tab/sidebar
   * glyph; unlike `trashed:`/`template:` it does NOT hide the note.
   *
   * **`"event"` is the one value the SIDEBAR acts on** (myne-md/myne#1037): an
   * event is read and edited in the calendar, so `liveCache` keeps it out of the
   * notes tree and its markdown is not part of the notes UI (owner, 2026-11-08).
   * Everything else about the note is unchanged, it stays indexed, synced,
   * searchable and exported. The exclusion lives in `liveCache` and NOT in
   * `isLiveNote`, because `calendar.rs` skips a record whose `live` flag is false:
   * folding it into the shared working-set predicate would empty the calendar.
   */
  kind: NoteKind;
  /** Value-strict `done:` completion stamp (MYND-613) — the RFC 3339 string iff
   *  the note carries a parseable one, else `null`. Meaningful only alongside
   *  `kind: task`; a user's own `done: yes` reads `null`. */
  done: string | null;
  error?: NoteTitleError;
};

/**
 * Tauri wire shape for `Result<T, E>`: `{"Ok": T}` or `{"Err": E}`.
 */
type ItemResult<T, E> = { Ok: T } | { Err: E };

/**
 * Thin IPC wrapper around the `note_titles_batch` Tauri command. Returns
 * the raw per-item Result array in input order; flattening / parsing
 * are caller-side concerns (`loadNoteBatch` orchestrates).
 *
 * **Internal — direct callers should prefer `loadNoteBatch`** which
 * handles chunking + parsing. Calling this directly with `> BATCH_CAP`
 * IDs rejects with `BatchTooLarge { cap }`.
 *
 * Rejects with a `NoteTitleBatchError` (see
 * `src/types/note-title-error.ts`) for batch-level preconditions.
 */
export async function noteTitlesBatch(
  ids: string[],
  caller: string,
): Promise<Array<ItemResult<TitleSlice, NoteTitleError>>> {
  recordVaultTrace("note_titles_batch", caller);
  recordVaultTrace("notes_decrypted", caller, ids.length);
  return await invoke<Array<ItemResult<TitleSlice, NoteTitleError>>>(
    "plugin:notes|note_titles_batch",
    { ids },
  );
}

/**
 * Parse a note's frontmatter block into its top-level keys.
 *
 * Shared with the index's title derivation (`deriveTitleFolder` in
 * `vaultIndices.ts`), which sees the same block through the dialect parser and
 * must answer the same thing: a duplicate top-level key is rescued here rather
 * than read as "no frontmatter" (see the rescue below).
 */
export function parseFrontmatterSlice(
  bytes: string | null,
): Record<string, unknown> {
  if (bytes === null || bytes.length === 0) return {};
  let loaded: unknown;
  try {
    loaded = parseYaml(bytes);
  } catch (err) {
    // ONE malformed case is rescued rather than swallowed: a duplicate
    // top-level key makes js-yaml reject the block WHOLESALE ("duplicated
    // mapping key"), and returning `{}` there nulls title, folder AND
    // `updated:` together, so the note renders "Untitled" and unfiled with no
    // in-app way to repair it (the note's own Properties widget still draws the
    // fields, because it parses line-by-line, but the sidebar reads through
    // js-yaml). `dropDuplicateTopLevelKeys` keeps the first occurrence and
    // re-parses. Every OTHER malformed block keeps the original fall-through,
    // so a genuinely broken `title:` line still reads as no title.
    if (!isDuplicateMappingKeyError(err)) return {};
    try {
      loaded = parseYaml(dropDuplicateTopLevelKeys(bytes));
    } catch {
      return {};
    }
  }
  if (loaded === null || loaded === undefined) return {};
  if (typeof loaded !== "object" || Array.isArray(loaded)) return {};
  return loaded as Record<string, unknown>;
}

/** True iff `err` is js-yaml's own duplicate-key `YAMLException` (its message
 *  is `duplicated mapping key`). Matched on the message because js-yaml exports
 *  no error code, and this is the only shape whose whole-block rejection must
 *  be rescued rather than treated as malformed. */
function isDuplicateMappingKeyError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /duplicated mapping key/i.test(message);
}

function recordFromSlice(slice: TitleSlice): TitleRecord {
  const rawFm = slice.frontmatter_bytes ?? "";
  const parsed = parseFrontmatterSlice(rawFm);
  // Title comes from the frontmatter `title:` key only, no first-H1
  // fallback. A note without an explicit `title:` renders as "Untitled"
  // until the user names it (sidebar rename / Properties title field).
  // js-yaml re-types an unquoted date-/int-/bool-shaped title to a non-string
  // (a daily note titled `2026-06-07` parses to a Date); fall back to the
  // value-strict raw read so the typed title still shows instead of "Untitled"
  // -- heals notes written before the state-B title-quoting fix, plus imported
  // / hand-edited files. New Myne writes quote such titles (see surgery.ts).
  // The index derives its title with the SAME rules (`deriveTitleFolder`), which
  // `tests/notes/indexTitleParity.test.ts` holds to this one.
  const titleRaw = parsed["title"];
  const titleFromFm =
    typeof titleRaw === "string"
      ? // An EMPTY title is untitled, not a title that happens to be blank
        // (myne#653). Every new note is now created carrying `title: ""`, so
        // without this the sidebar row and the tab handle render an empty
        // `<bdi>` instead of the italic "Untitled" placeholder, which is a
        // recorded behaviour (`markdown-dialect.md`: "a note with no FM
        // `title:` reads as 'Untitled' until named or imported") that myne#653
        // never asked to remove. Normalised at the READ boundary rather than
        // at each of the two renderers, because `NoteRow` and `TabStrip` both
        // special-case `null` alone and a third consumer would inherit the gap.
        titleRaw === ""
        ? null
        : titleRaw
      : titleRaw === undefined || titleRaw === null
        ? null
        : readTitleFromFmBody(rawFm);
  // `folder:` --> canonical trailing-slash path (or null = root/unfiled). Parse
  // is tolerant + non-mutating: imported / malformed paths are normalized
  // structurally only (no segment validation here).
  const folderRaw =
    typeof parsed["folder"] === "string" ? (parsed["folder"] as string) : null;
  // The lifecycle markers are read ONCE, here and in the index producer, from
  // the raw frontmatter text (`noteMarkers.ts`). Reading them through the typed
  // object would let js-yaml's retyping diverge from the dialect's own readers,
  // and once the sidebar reads titles from the index a divergence is a note in
  // the wrong list rather than a cosmetic difference.
  const markers = markersFromFrontmatter(rawFm, parsed);
  return {
    noteUuid: slice.note_uuid,
    title: titleFromFm,
    folder: normalizeFolderPath(folderRaw),
    updatedAt: markers.updatedAt,
    trashed: markers.trashed,
    deleted: markers.deleted,
    archived: markers.archived,
    template: markers.template,
    folderIndex: markers.folderIndex,
    conflict: markers.conflict,
    conflictOf: markers.conflictOf,
    hasSource: markers.hasSource,
    kind: markers.kind,
    done: markers.done,
  };
}

function chunk<T>(items: T[], size: number): T[][] {
  if (size <= 0) throw new Error("chunk size must be positive");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * Run `fn` over `items` with at most `limit` calls in flight, in input order.
 *
 * A worker pool rather than `Promise.all`: the peak is `limit` whatever the
 * length of `items`, which is the property `loadNoteBatch` needs.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      out[index] = await fn(items[index]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );
  return out;
}

/**
 * Load the title + `updated_at` Date for each input note ID.
 *
 * Splits the input into ≤ `NOTE_TITLES_CHUNK_SIZE`-sized chunks, runs at most
 * `NOTE_TITLES_CHUNKS_IN_FLIGHT` of them at once, flattens results in input
 * order, and derives `TitleRecord` per item. Per-item backend failures surface
 * as `TitleRecord { title: null, updatedAt: null, error }` keyed by the
 * input ID at that position.
 *
 * Outer rejection propagates `NoteTitleBatchError` from the underlying
 * IPC call (e.g., slot locked mid-fetch).
 */
export async function loadNoteBatch(
  ids: string[],
  caller: string,
): Promise<TitleRecord[]> {
  if (ids.length === 0) return [];

  const chunks = chunk(ids, NOTE_TITLES_CHUNK_SIZE);
  const chunkResults = await mapWithConcurrency(
    chunks,
    NOTE_TITLES_CHUNKS_IN_FLIGHT,
    (c) => noteTitlesBatch(c, caller),
  );
  const flattened = chunkResults.flat();

  return flattened.map((r, idx) => {
    if ("Ok" in r) {
      return recordFromSlice(r.Ok);
    }
    const fallbackId = ids[idx] ?? "";
    return {
      noteUuid: fallbackId,
      title: null,
      folder: null,
      updatedAt: null,
      trashed: null,
      deleted: null,
      archived: null,
      template: false,
      folderIndex: false,
      conflict: false,
      conflictOf: null,
      hasSource: false,
      kind: null,
      done: null,
      error: r.Err,
    };
  });
}
