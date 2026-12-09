// Tauri IPC for the vault-indices plugin (MYI1 — backlinks/graph/tags, shared
// `myne-core::plugins::vault_indices`). The mobile WebView extracts each note's
// links/tags TS-side and pushes them to the in-RAM index (`vault_indices_apply`),
// then reads the graph back (`all_edges` / `backlink_candidates` / `orphans`) —
// so link resolution uses the backend's Turkish-correct folded title-keys
// (`foldSegment`), not the old client `toLowerCase`. Struct fields are serde
// camelCase both ways.

import { invoke } from "../platform/core";
import type { LineTask } from "../dialect/visitors/lineTasks";
import type { NoteKind } from "../dialect/surgery";
import type { PropertyEntry } from "@myne/editor/host/notes/propertyTyping";
import type { StoredProperty } from "@myne/editor/host/notes/queryEngine";
// The `[[##` and `[[^^` wire types come from the shared package rather than
// being re-declared here, for the reason the `WikilinkEdge` note below states
// (myne-md/myne#199): a second declaration of a wire type is a second answer
// waiting to drift. Both were desktop-only until myne-md/myne#452; they are
// re-exported so a mobile call site names them without a second import path.
import type { HeadingEntry, VaultHeadingRow } from "@myne/editor/host/notes/vaultHeadings";
import type { BlockAnchorEntry, VaultBlockAnchor } from "@myne/editor/host/notes/blockAnchors";
export type { HeadingEntry, VaultHeadingRow, BlockAnchorEntry, VaultBlockAnchor };

// One outbound wikilink edge — mirror of Rust `WikilinkEdge` (camelCase). The
// local re-declaration is gone (myne-md/myne#199): it typed `targetKind` as a
// bare `string` while the shared model types it as the `WikilinkTargetKind`
// union, and a second declaration of a wire type is a second answer waiting to
// drift. Re-exported so the IPC call sites here read unchanged.
export type { WikilinkEdge } from "@myne/editor/host/notes/graphModel";
import type { WikilinkEdge } from "@myne/editor/host/notes/graphModel";

/** A folded tag — mirror of Rust `TagEntry`. */
export interface TagEntry {
  folded: string;
  display: string;
}

/** A candidate backlink (source note + its matching edge). */
export interface CandidateEdge {
  source: string;
  edge: WikilinkEdge;
}

/** The note's display markers — the camelCase mirror of Rust
 *  `NoteDisplayFlags`. Sent with every apply so the persisted index can paint
 *  the list's trash/archive/template/event/updated state without a body read;
 *  before this, mobile omitted the block and its records carried no markers at
 *  all. */
export interface NoteDisplayFlags {
  trashed: string | null;
  deleted: string | null;
  archived: string | null;
  folderIndex: boolean;
  conflict: boolean;
  conflictOf: string | null;
  hasSource: boolean;
  kind: NoteKind;
  done: string | null;
  /** `updated:` in Unix milliseconds. */
  updated: number | null;
}

/** The full apply payload for one note. */
export interface IndexRecord {
  noteId: string;
  title: string | null;
  folder: string | null;
  titleKey: string | null;
  wikilinks: WikilinkEdge[];
  tags: TagEntry[];
  /** The display markers, from the same frontmatter read that produced `live`
   *  and `grantable`. */
  flags: NoteDisplayFlags;
  /** §3.6.4 typed frontmatter properties (MYND-271). Feeds the by-key property
   *  accessor the saved-view query engine reads for groupBy / sort / columns /
   *  the `property` filter leaf. Previously always `[]` — a saved view could
   *  only filter by tag/folder/search on mobile; now it reaches parity. */
  properties: PropertyEntry[];
  /** The note's line-tasks (MYND-612), typed by the shared dialect extractor.
   *  Same story as `properties` above: the field existed on the Rust side from
   *  the start but no client filled it, so every mobile task surface — the
   *  Tasks tab, the note-scoped panel, and the reminder scheduler that reads
   *  the same index — listed nothing at all. */
  tasks: LineTask[];
  /** The note's imported `^block-id` anchors (MYND-382), for the vault-wide
   *  `[[^^` picker. Enumerate-only: these are markers that already exist in the
   *  body (typically an Obsidian import); Myne mints none. */
  blockAnchors: BlockAnchorEntry[];
  /** The note's headings (myne#216), for the vault-wide `[[##` picker. Same
   *  story as `tasks` and `blockAnchors`: the Rust field has existed since
   *  myne#216 and no mobile client filled it, so every record mobile wrote
   *  stored an empty vector and the picker that reads them back opened with
   *  zero rows. Unlike the other two this costs no extra pass, since
   *  `extractRecord`'s single `parse()` already enumerated them. */
  headings: HeadingEntry[];
  /** Whether this note is in the user's working set (myne-md/myne#848):
   *  `isLiveNote(readNoteFlags(body))`, the same predicate `EditorFlow` filters
   *  the list with. The agent's scope resolves against this on every client, so
   *  a trashed/template/archived note is outside a run's reach here exactly as
   *  it is on desktop. */
  live: boolean;
  /** Whether a GRANT may reach this note (myne#82): `isGrantableNote`, the same
   *  flags `live` comes from. Differs from `live` in one class only, a template
   *  note, which is hidden from the tree and is still vault content a run can be
   *  granted. */
  grantable: boolean;
  /** Whether the note carries the `template:` marker (myne#82). Required by the
   *  host: the same field the desktop payload sends, so a template grant can
   *  resolve only templates on the phone too. */
  template: boolean;
}

/** The index's mutation generation. Every command that changes what an index
 *  read would answer advances it, so a cached answer (the summaries, and the two
 *  whole-vault picker dumps) can be reused only within one index state. */
let indexGeneration = 0;

/** Advance after the host ACCEPTED a mutation. A failed write leaves the index
 *  as it was, so the cached reads are still valid in that case. */
function advanceIndexGeneration(): void {
  indexGeneration += 1;
}

/** A memoized whole-vault picker read and the generation it describes. */
interface PickerRowsMemo<T> {
  generation: number;
  promise: Promise<T[]>;
}

interface PickerRowsCache<T> {
  memo: PickerRowsMemo<T> | null;
}

const headingRowsCache: PickerRowsCache<VaultHeadingRow> = { memo: null };
const blockAnchorRowsCache: PickerRowsCache<VaultBlockAnchor> = { memo: null };

/** Reuse a picker read only while the index generation is unchanged. A rejected
 *  read is dropped rather than cached: `EditorFlow` re-issues it against the
 *  SAME generation after a refusal, and caching the refusal would turn its
 *  retry budget into four reads of one rejected promise. */
function cachedPickerRows<T>(
  cache: PickerRowsCache<T>,
  command: string,
): Promise<T[]> {
  const memo = cache.memo;
  if (memo !== null && memo.generation === indexGeneration) return memo.promise;
  const generation = indexGeneration;
  const promise = invoke<T[] | null | undefined>(command).then((rows) =>
    Array.isArray(rows) ? rows : [],
  );
  const entry: PickerRowsMemo<T> = { generation, promise };
  cache.memo = entry;
  promise.catch(() => {
    if (cache.memo === entry) cache.memo = null;
  });
  return promise;
}

/** Replace-semantics upsert of a note's index contribution. */
export async function vaultIndicesApply(r: IndexRecord): Promise<void> {
  await invoke("plugin:vault-indices|vault_indices_apply", {
    noteId: r.noteId,
    title: r.title,
    folder: r.folder,
    titleKey: r.titleKey,
    wikilinks: r.wikilinks,
    tags: r.tags,
    properties: r.properties,
    // Sent unconditionally, `[]` included: apply replaces the whole record, so
    // a note whose last task was deleted must overwrite the stored vector.
    tasks: r.tasks,
    // Both sent unconditionally for exactly that reason. Omitting a field is
    // NOT the same as sending `[]`, even though Rust's `unwrap_or_default()`
    // maps them to the same value today: a note whose last heading was just
    // deleted must overwrite the stored vector, and relying on the default to
    // mean "the client has none" would leave a stale heading in the picker the
    // moment that default changed.
    blockAnchors: r.blockAnchors,
    headings: r.headings,
    // The marker block, exactly as desktop sends it: without this the persisted
    // record reads as "no markers", and a trashed or archived note paints in
    // the live list on the next metadata-first unlock.
    flags: r.flags,
    // myne-md/myne#848: the working-set verdict, so a run's scope on the phone
    // is the list the phone shows.
    live: r.live,
    // myne#82: and the vault's verdict, which is what a grant resolves against.
    grantable: r.grantable,
    // Plus the raw marker, for the template grant's own predicate.
    template: r.template,
  });
  advanceIndexGeneration();
}

/** Records per `vault_indices_apply_batch` call: 200 keeps a 10k-note rebuild at
 *  fifty calls without a multi-megabyte payload. */
export const VAULT_INDICES_APPLY_BATCH_CHUNK = 200;

/**
 * Upsert many index records, one command per chunk.
 *
 * The unlock sweep used to issue one `vault_indices_apply` per stale note, which
 * on mobile is one WebView IPC round trip each. The per-record shape and
 * replace semantics are unchanged; only the boundary is batched.
 *
 * A rejected chunk rejects the whole call, and the caller leaves those records
 * unmarked so the next sweep retries them — the same fail direction as a failed
 * single apply.
 */
export async function vaultIndicesApplyBatch(records: readonly IndexRecord[]): Promise<void> {
  for (let i = 0; i < records.length; i += VAULT_INDICES_APPLY_BATCH_CHUNK) {
    const chunk = records.slice(i, i + VAULT_INDICES_APPLY_BATCH_CHUNK);
    await invoke("plugin:vault-indices|vault_indices_apply_batch", {
      items: chunk.map((r) => ({
        noteId: r.noteId,
        title: r.title,
        folder: r.folder,
        titleKey: r.titleKey,
        wikilinks: r.wikilinks,
        tags: r.tags,
        properties: r.properties,
        blockAnchors: r.blockAnchors,
        tasks: r.tasks,
        headings: r.headings,
        flags: r.flags,
        live: r.live,
        grantable: r.grantable,
        template: r.template,
      })),
    });
    advanceIndexGeneration();
  }
}

/** Every heading in the vault as `{noteId, text, level}` (myne#216): the one
 *  query behind the `[[##` picker. Trash-blind, so the caller joins against the
 *  resident note-set, which is where trashed/template exclusion lives for every
 *  surface (`joinVaultHeadings`). */
export function vaultIndicesHeadings(): Promise<VaultHeadingRow[]> {
  return cachedPickerRows(
    headingRowsCache,
    "plugin:vault-indices|vault_indices_headings",
  );
}

/** Every imported `^block-id` anchor across the vault (MYND-382): the one query
 *  behind the `[[^^` picker. Enumerate-only, so it surfaces markers that already
 *  exist and never mints one.
 *
 *  **Join these before rendering them, with `joinVaultBlockAnchors`.** Like every
 *  other query on this plugin the dump is trash-blind, so a row arrives for a
 *  trashed, template or conflict-copy note too, and a `[[^^` row is a DEEP LINK:
 *  rendering one unjoined offers to point a live note at a trashed one. The rows
 *  DO carry a `noteTitle` and `noteFolder` of their own, and that is a trap
 *  rather than a shortcut: they are as old as that note's last apply, and the
 *  picker emits a path from them, so the join deliberately takes both from the
 *  resident note-set instead. This docstring said the opposite for one review
 *  round (myne-md/myne#452). */
export function vaultIndicesBlockAnchors(): Promise<VaultBlockAnchor[]> {
  return cachedPickerRows(
    blockAnchorRowsCache,
    "plugin:vault-indices|vault_indices_block_anchors",
  );
}

/** Every note carrying a frontmatter property named `key`, as
 *  `[noteId, StoredProperty]` — the saved-view query engine's by-key primitive.
 *  Mirrors the desktop wrapper + the Rust `vault_indices_property_values`
 *  accessor; the engine compares the opaque pre-typed values type-awarely. */
export function vaultIndicesPropertyValues(
  key: string,
): Promise<Array<[string, StoredProperty]>> {
  return invoke<Array<[string, StoredProperty]>>(
    "plugin:vault-indices|vault_indices_property_values",
    { key },
  );
}

/** Every DISTINCT frontmatter property key present across the vault — the
 *  saved-view authoring UI's groupBy / sort / column picker source. Mirrors the
 *  desktop wrapper + the Rust `vault_indices_property_keys` accessor. */
export function vaultIndicesPropertyKeys(): Promise<string[]> {
  return invoke<string[]>("plugin:vault-indices|vault_indices_property_keys");
}

/** Drop a hard-deleted note from the index. */
export async function vaultIndicesRemove(noteId: string): Promise<void> {
  await invoke("plugin:vault-indices|vault_indices_remove", { noteId });
  advanceIndexGeneration();
}

/** Persist the live in-RAM index to the encrypted `vault.indices` (`MYI1`)
 *  blob (`protocol.md` §9.8; MYND-271 Task 8). Best-effort: a failure leaves
 *  the RAM index intact and the next unlock rebuilds the missing delta. Must
 *  run while the vault is unlocked, because the command peeks `root_key`.
 *
 *  Call it through `lib/vault-indices-lifecycle.ts`, which owns the dirty flag
 *  and the write ordering, rather than from a component. */
export function persistVaultIndicesBlob(): Promise<void> {
  return invoke("plugin:vault-indices|vault_indices_persist");
}

/** Load the `vault.indices` blob on unlock (the fast path) and return the
 *  **stale** note ids (changed / new since the snapshot) for the caller to
 *  re-read and re-apply. Unchanged notes are already populated into the store
 *  by the host; notes deleted since the snapshot are dropped. An absent /
 *  undecodable blob answers every on-disk note as stale, so a cold vault does
 *  a full rebuild; the cache is never authoritative (§9.8.4 / SYNC-1).
 *
 *  The caller must seed the delta tracker from this result before letting the
 *  sweep run; `lib/vault-indices-lifecycle.ts` carries that contract. */
export async function hydrateVaultIndicesBlob(): Promise<string[]> {
  const stale = await invoke<string[]>("plugin:vault-indices|vault_indices_hydrate");
  // Hydration populates the in-RAM store from the persisted blob, so any picker
  // rows cached before it answered describe an index that no longer exists.
  advanceIndexGeneration();
  return stale;
}

/** Whole-vault edge dump: `[noteId, edges][]`. */
export function vaultIndicesAllEdges(): Promise<[string, WikilinkEdge[]][]> {
  return invoke<[string, WikilinkEdge[]][]>("plugin:vault-indices|vault_indices_all_edges");
}

/** Candidate backlinks for a folded title-key. */
export function vaultIndicesBacklinkCandidates(titleKey: string): Promise<CandidateEdge[]> {
  return invoke<CandidateEdge[]>("plugin:vault-indices|vault_indices_backlink_candidates", { titleKey });
}

/** Degree-0 note ids. */
export function vaultIndicesOrphans(): Promise<string[]> {
  return invoke<string[]>("plugin:vault-indices|vault_indices_orphans");
}

/** One note's metadata as the index answers it — the camelCase mirror of the
 *  Rust `NoteSummary`. The metadata-first list reads this instead of decrypting
 *  note bodies. */
export interface VaultNoteSummary {
  readonly noteId: string;
  readonly title: string | null;
  readonly folder: string | null;
  readonly live: boolean;
  readonly trashed: string | null;
  readonly deleted: string | null;
  readonly archived: string | null;
  readonly template: boolean;
  readonly folderIndex: boolean;
  readonly conflict: boolean;
  readonly conflictOf: string | null;
  readonly hasSource: boolean;
  readonly kind: NoteKind;
  readonly done: string | null;
  readonly updated: number | null;
  readonly tags: readonly TagEntry[];
}

/** Mobile has no index-changed nonce, so the summaries memo carries its own
 *  generation: every mutation this client performs advances it, and a cached
 *  promise is reused only while its generation matches. */
let notesMemo: {
  generation: number;
  promise: Promise<VaultNoteSummary[]>;
} | null = null;

/** Metadata for every indexed note, sorted by note id. */
export async function vaultIndicesNotes(): Promise<VaultNoteSummary[]> {
  if (notesMemo !== null && notesMemo.generation === indexGeneration) return notesMemo.promise;
  const generation = indexGeneration;
  // A locked vault, a window without the grant and a host that never registered
  // the command all answer nothing rather than throwing, and every reader of
  // this memo iterates the result.
  const promise = invoke<VaultNoteSummary[] | null | undefined>(
    "plugin:vault-indices|vault_indices_notes",
  ).then((rows) => (Array.isArray(rows) ? rows : []));
  notesMemo = { generation, promise };
  promise.catch(() => {
    if (notesMemo?.promise === promise) notesMemo = null;
  });
  return promise;
}

/** Drop the cached answer, called from the lock teardown so a locked vault keeps
 *  no note titles in RAM. */
export function forgetVaultIndicesNotes(): void {
  notesMemo = null;
}

/** Drop both cached whole-vault picker dumps. The lock teardown calls this
 *  beside {@link forgetVaultIndicesNotes}: headings and block previews are note
 *  content, and a locked vault must not keep them in RAM. */
export function forgetVaultIndicesPickerRows(): void {
  headingRowsCache.memo = null;
  blockAnchorRowsCache.memo = null;
}
