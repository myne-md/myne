// `sidebarState` — Editor-screen-scoped React Context that holds the
// sidebar's selected ID, in-flight rename state, and the
// `Map<NoteId, TitleRecord>` cache that backs the rendered list.
//
// Per the 2026-05-15 MYND-82 grill Q15 (state location: `src/notes/`
// React Context, not the app-state-machine) + Q13 (hybrid initial-boot
// + action-driven surgical refresh + optimistic UI for create / delete /
// rename, no-optimistic for saveNote).
//
// Pure helpers (`applyCacheUpdate`, `applyOptimistic*`, `rollback*`,
// `sortBatchIds`) are exported alongside the React API so tests can
// exercise the state-transition logic without rendering a tree. The
// Context layer is a thin wrapper that owns the `useState` slot + the
// IPC orchestration (calls into `createNote` / `renameNote` /
// `deleteNoteRouted` / `loadNoteBatch` from the same module).

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  uuidv7Ms,
  buildRankMap,
  type NoteId,
} from "@myne/editor/host/notes/itemOrder";
import {
  isLiveNote,
  isListedTemplate,
  isResolverCandidate,
  isTrashedNote,
} from "@myne/editor/host/notes/selectors";
import { createNote } from "./createNote";
import { createDrawing } from "./createDrawing";
import { isNoteFolderArchived } from "./archivedFolders";
import { prefsRead, normalizeNewNoteLocation } from "../lib/prefs";
import { recordVaultTrace } from "../perf/vaultTrace";
import { deleteNoteRouted } from "./deleteNote";
import {
  archiveNote,
  bulkArchiveNotes,
  bulkUnarchiveNotes,
  unarchiveNote,
  type BulkArchiveResult,
  type BulkUnarchiveResult,
} from "./archiveNote";
import { duplicateNote } from "./duplicateNote";
import { emptyTrash, type EmptyTrashResult } from "./emptyTrash";
import { bulkMoveNotes, type BulkMoveResult } from "./moveNote";
import {
  bulkTrashNotes,
  restoreNote,
  trashNote,
  type BulkTrashResult,
} from "./trashNote";
import type { TitleRecord } from "./loadNoteBatch";
import { noteRead } from "./readNote";
import { renamedTitleBody } from "./renameNote";
import { resolverNotesFromCache } from "./resolverNotes";
import {
  defaultRenameInboundDeps,
  planRenameBatch,
} from "./renameInbound";
import { renameFlushHooks } from "./renameFlushHook";
import {
  noteWriteBatchTransactional,
  type NoteBatchEntry,
} from "./noteWriteBatch";
// The live-note funnel (`patchLiveNote`), imported for the RENAME path: the
// batch command refuses the whole set over any note a session owns, so the
// session half has to be routed here instead. See `commitRename`'s own comment.
import { patchLiveNote } from "./liveNote";
import { isBatchCommitted } from "../types/note-batch-error";
import {
  hydrateVaultIndicesOnUnlock,
  reindexNote,
  titleRecordFromSummary,
  vaultIndicesNotes,
  vaultIndicesRemove,
} from "./vaultIndices";
import { useIndexNonce } from "./indexNonce";

// `NoteId`, `uuidv7Ms` and `buildRankMap` moved to the shared
// `@myne/editor/host/notes/itemOrder` module (MYND-596); re-exported here so the
// many desktop consumers that import them from `sidebarState` keep working.
export { uuidv7Ms, buildRankMap };
export type { NoteId };

export type SidebarState = {
  selectedId: NoteId | null;
  /**
   * Multi-selection set (MYND-367) — the ids cmd/ctrl-click and shift-click
   * have gathered for a bulk operation. STRICTLY independent of `selectedId`:
   * a selection-set change must never flow through `selectedId` because that
   * drives Editor.tsx's open-bridge (a `selectedId` write opens the note in the
   * focused pane). Toggle / range gestures leave `selectedId` untouched so the
   * editor keeps showing the open note; a plain click collapses the set and
   * single-selects. Empty in the common single-selection case.
   */
  selectedIds: ReadonlySet<NoteId>;
  /** Range-selection pivot for shift-click (MYND-367) — the last toggled row,
   *  so successive shift-clicks extend from a stable origin. */
  anchorId: NoteId | null;
  renamingId: NoteId | null;
  /**
   * The note created most recently in this session, pinned to the top of its
   * container in the tree (myne#654).
   *
   * **Transient and never persisted**, which is the design rather than a
   * shortcut: it is a "here is the thing you just made" affordance, not an
   * ordering the user chose, so it must not reach `item_order` in `vault.prefs`
   *: see `orderContainerChildren`'s header for the two persisted alternatives
   * and why each is worse. Overwritten by the next create and dropped with the
   * session.
   */
  justCreatedId: NoteId | null;
  cache: Map<NoteId, TitleRecord>;
  /**
   * Bumped whenever the currently-open note is mutated on disk by a
   * sidebar action (today: rename). The Editor watches this to silently
   * re-read the open note's body so the editor's local content — and
   * therefore the autosave writer — picks up the change instead of
   * clobbering it on the next save (MYND-140). Selection-driven loads
   * use `selectedId`; this is strictly for "the open note changed under
   * us" re-syncs.
   */
  contentReloadNonce: number;
};

export const EMPTY_SIDEBAR_STATE: SidebarState = {
  selectedId: null,
  selectedIds: new Set(),
  anchorId: null,
  renamingId: null,
  justCreatedId: null,
  cache: new Map(),
  contentReloadNonce: 0,
};

// ============================================================
// Pure state transitions — testable without a React renderer.
// ============================================================

/**
 * Replace (or insert) the cache entry for `id`. Returns a fresh
 * `SidebarState` with a new `Map` instance so React's `useState` shallow
 * equality picks up the change.
 */
export function applyCacheUpdate(
  state: SidebarState,
  id: NoteId,
  record: TitleRecord,
): SidebarState {
  // Identity-preserving when nothing the sidebar renders changed (myne ref:
  // the long-note save flicker). A save stamps `updated:` on disk and the pane
  // refreshes its own row after every successful save, so this ran once per
  // autosave with a record differing only in `updatedAt`. Allocating a fresh
  // `cache` Map and state object re-rendered EVERY sidebar consumer for a row
  // that did not visibly change, which on a long note shows as a flicker each
  // time the autosave fires.
  //
  // Compared on the fields the sidebar/sorting actually read; `error` is a
  // transient read problem that must still surface, so it participates too.
  const prev = state.cache.get(id);
  if (prev !== undefined && titleRecordsEqual(prev, record)) return state;
  const cache = new Map(state.cache);
  cache.set(id, record);
  return { ...state, cache };
}

/** Deep-equal over every `TitleRecord` field the sidebar derives from. Not a
 *  reference compare: a save produces a NEW record object with identical
 *  visible fields, which is exactly the case this exists to collapse. */
function titleRecordsEqual(a: TitleRecord, b: TitleRecord): boolean {
  return (
    a.title === b.title &&
    a.folder === b.folder &&
    a.trashed === b.trashed &&
    a.deleted === b.deleted &&
    a.archived === b.archived &&
    a.template === b.template &&
    a.folderIndex === b.folderIndex &&
    a.conflict === b.conflict &&
    a.conflictOf === b.conflictOf &&
    a.hasSource === b.hasSource &&
    a.kind === b.kind &&
    a.done === b.done &&
    a.error === b.error &&
    // `updatedAt` is a Date; compare by value, null-safe.
    (a.updatedAt === null || b.updatedAt === null
      ? a.updatedAt === b.updatedAt
      : a.updatedAt.getTime() === b.updatedAt.getTime())
  );
}

/**
 * Optimistic insert: the user just clicked "+ New Note"; the IPC is
 * in flight but the row appears immediately. The placeholder record
 * has `title: null` (rendered as "Untitled" italic placeholder per Q2)
 * and `updatedAt: null` (sort fallback to UUIDv7-derived created_at
 * per Q1; the new note's UUIDv7 timestamp is the latest, so it lands
 * at the top of the list).
 *
 * `folder` is the create target the caller already resolved (myne-md/myne#676):
 * seeding it here — rather than root and letting the post-create refresh move
 * the row under its folder — is what keeps the inline-rename input alive. The
 * move unmounts the row mid-rename; the unmount guard then cancels the rename
 * and the note lands "Untitled" with no input ever observable. That race is
 * load-dependent (the refresh IPC landing after the mount) and hits foldered
 * creates only, which is why it read as flake in exactly one scenario.
 */
export function applyOptimisticCreate(
  state: SidebarState,
  id: NoteId,
  folder: string | null = null,
): SidebarState {
  return applyCacheUpdate(state, id, {
    noteUuid: id,
    title: null,
    folder,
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
  });
}

/**
 * Live (working-set) entries of the cache as a fresh `Map`, for the sidebar
 * tree / folder derivation / favorites display / new-tab quick-open / saved-view
 * results. A record is excluded when it is in the trash (value-strict `trashed:`
 * marker non-null, MYND-133) OR is archived (value-strict `archived:` marker
 * non-null, note-archive / MYND-331) OR is a template (value-strict `template:`
 * flag, MYND-186). This is the **working-set** axis of the two-axis split: archive
 * is hidden from the active tree/favorites (declutter) but — unlike trash —
 * stays discoverable via {@link resolverCache} (backlinks/graph/tag) and search.
 * Complements: {@link trashedRecords}/{@link trashedCount} back the Trash panel;
 * {@link archivedRecords}/{@link archivedCount} back the Archive view.
 *
 * **A calendar event is excluded too** (myne-md/myne#1037): the calendar is where
 * it is read and edited, and its markdown beside real notes is the notes UI
 * showing an implementation detail. HERE and not in `isLiveNote` on purpose:
 * `core/.../calendar.rs` skips a record whose `live` flag is false. It keeps every
 * other property (indexed, synced, searchable, a link target, exported), and the
 * reasoning is `decisions/clients/0800`.
 */
export function liveCache(
  cache: ReadonlyMap<NoteId, TitleRecord>,
  archivedKeys: readonly string[] = [],
): Map<NoteId, TitleRecord> {
  const live = new Map<NoteId, TitleRecord>();
  for (const [id, record] of cache) {
    // `== null` (loose) treats a missing marker as live — defensive against a
    // record constructed without the field. Templates are excluded regardless of
    // trash/archive state (a template is never part of the working set). A note
    // under a FOLDER-archived path (`archived_folders`, folder-archive) is also
    // out of the working set — the folder-level twin of the per-note `archived:`
    // marker; like note-archive (and unlike trash) it stays in {@link
    // resolverCache}, so `archivedKeys` deliberately does NOT touch that axis.
    if (
      isLiveNote(record) &&
      record.kind !== "event" &&
      !isNoteFolderArchived(record.folder, archivedKeys)
    ) {
      live.set(id, record);
    }
  }
  return live;
}

/** Group key for a conflict copy whose `conflict_of:` is missing — an orphan
 *  copy with no locatable original. take-theirs can't act on it (there's no
 *  original to trash); the Conflicts view suppresses that action for this key. */
export const UNKNOWN_CONFLICT_ORIGINAL = "(unknown)";

/** Conflict copies grouped by the original UUID they forked from (MYND-427).
 * The Conflicts view renders these — kept out of the live sidebar (above). */
export function conflictRecordsByOriginal(
  cache: ReadonlyMap<NoteId, TitleRecord>,
): Map<string, TitleRecord[]> {
  const groups = new Map<string, TitleRecord[]>();
  for (const record of cache.values()) {
    // A `deleted:`-tombstoned copy is gone (e.g. the user hit Discard, which
    // routes through the propagating tombstone) — it must drop out of the
    // Conflicts list, not linger with its `conflict:` marker still set.
    if (record.conflict !== true || record.deleted != null) continue;
    const key = record.conflictOf ?? UNKNOWN_CONFLICT_ORIGINAL;
    const list = groups.get(key) ?? [];
    list.push(record);
    groups.set(key, list);
  }
  return groups;
}

/**
 * Reference/discovery entries of the cache — the **resolver** axis of the two-axis
 * split (note-archive / MYND-331 Q3/B). Excludes trashed + template like the
 * working set, but **keeps archived**: an archived note must still resolve as a
 * backlink target and surface in the graph / tag-browser (archive ≠ soft-trash).
 * This is the set {@link resolverNotesFromCache} projects for the single §5.3
 * resolver. The working-set ({@link liveCache}) is a strict subset of this.
 */
export function resolverCache(
  cache: ReadonlyMap<NoteId, TitleRecord>,
): Map<NoteId, TitleRecord> {
  const out = new Map<NoteId, TitleRecord>();
  for (const [id, record] of cache) {
    // Conflict copies are excluded from the resolver too (MYND-427): a transient
    // keep-both copy must not become a backlink target / graph node until reconciled.
    if (isResolverCandidate(record)) {
      out.set(id, record);
    }
  }
  return out;
}

/** Trashed entries of the cache (the Trash panel view), newest-trashed first.
 * Includes trashed templates — a deleted template is restorable from Trash and
 * re-enters the template set on restore (MYND-186). */
export function trashedRecords(
  cache: ReadonlyMap<NoteId, TitleRecord>,
): TitleRecord[] {
  const out: TitleRecord[] = [];
  for (const record of cache.values()) {
    // A tombstoned (`deleted:`) note leaves the Trash too — emptying the trash
    // (or discarding a conflict) is a propagating delete, not a move-to-trash.
    if (isTrashedNote(record)) out.push(record);
  }
  out.sort((a, b) => (b.trashed ?? "").localeCompare(a.trashed ?? ""));
  return out;
}

/** Count of trashed entries — the Trash footer count. Independent of the
 * template flag (a trashed template still occupies the Trash), so this is the
 * correct count now that {@link liveCache} also excludes templates and the old
 * `cache.size - live.size` delta would over-count by the template population. */
export function trashedCount(cache: ReadonlyMap<NoteId, TitleRecord>): number {
  let n = 0;
  for (const record of cache.values()) {
    if (isTrashedNote(record)) n += 1;
  }
  return n;
}

/** Archived entries of the cache (the Archive view), newest-archived first
 * (note-archive / MYND-331). The twin of {@link trashedRecords}: archive and
 * trash are disjoint rafts, so an archived note is never trashed and vice versa
 * (the action layer keeps them mutually exclusive). Sorted by the `archived:`
 * timestamp descending — the same flat, time-ordered shape as the Trash view. */
export function archivedRecords(
  cache: ReadonlyMap<NoteId, TitleRecord>,
): TitleRecord[] {
  const out: TitleRecord[] = [];
  for (const record of cache.values()) {
    if (record.archived != null && record.deleted == null) out.push(record);
  }
  out.sort((a, b) => (b.archived ?? "").localeCompare(a.archived ?? ""));
  return out;
}

/** Count of archived entries — the Archive footer count. Twin of
 * {@link trashedCount}; counts the disjoint archive raft. */
export function archivedCount(cache: ReadonlyMap<NoteId, TitleRecord>): number {
  let n = 0;
  for (const record of cache.values()) {
    if (record.archived != null && record.deleted == null) n += 1;
  }
  return n;
}

/**
 * Template entries of the cache — the canonical enumeration the template picker
 * (#5) and management UI (#4) read (MYND-186; SYNC-9 `listTemplates`). A record
 * is a template iff its value-strict `template:` flag is set; trashed templates
 * are **excluded** (a deleted template leaves the picker but stays restorable in
 * Trash). Ordered newest-updated first, falling back to title for records
 * without an `updated:` timestamp.
 */
export function templateRecords(
  cache: ReadonlyMap<NoteId, TitleRecord>,
): TitleRecord[] {
  const out: TitleRecord[] = [];
  for (const record of cache.values()) {
    if (isListedTemplate(record)) out.push(record);
  }
  out.sort((a, b) => {
    const at = a.updatedAt?.getTime() ?? 0;
    const bt = b.updatedAt?.getTime() ?? 0;
    if (at !== bt) return bt - at;
    return (a.title ?? "").localeCompare(b.title ?? "");
  });
  return out;
}

/**
 * The canonical folder (trailing-slash form) of the currently-selected note, or
 * `null` when no note is selected or the selected note is unfiled / not cached
 * (MYND-462 "Same folder as current note"). Used by `createAndStartRename` to
 * resolve the `new_note_location: "current"` preference at create time. A `null`
 * result means "fall back to vault root".
 */
export function currentNoteFolder(state: SidebarState): string | null {
  const id = state.selectedId;
  if (id === null) return null;
  return state.cache.get(id)?.folder ?? null;
}

/**
 * Rollback for [`applyOptimisticCreate`] — drops the row on IPC
 * failure. No-op if the entry is no longer in the cache (a refresh
 * may have settled the state in between).
 */
export function rollbackOptimisticCreate(
  state: SidebarState,
  id: NoteId,
): SidebarState {
  if (!state.cache.has(id)) return state;
  const cache = new Map(state.cache);
  cache.delete(id);
  return { ...state, cache };
}

export type DeleteSnapshot = {
  record: TitleRecord | null;
  wasSelected: boolean;
};

/**
 * Optimistic delete: removes the row from the cache immediately.
 * Returns the removed record + selection flag so [`rollbackOptimisticDelete`]
 * can restore both.
 */
export function applyOptimisticDelete(
  state: SidebarState,
  id: NoteId,
): { next: SidebarState; snapshot: DeleteSnapshot } {
  const record = state.cache.get(id) ?? null;
  const wasSelected = state.selectedId === id;
  const cache = new Map(state.cache);
  cache.delete(id);
  const next: SidebarState = {
    ...state,
    cache,
    selectedId: wasSelected ? null : state.selectedId,
    renamingId: state.renamingId === id ? null : state.renamingId,
    // A pin on a row that no longer exists (myne#654 + #655). Harmless to the
    // ordering, which only compares keys of children that are present, but a
    // dangling id is exactly the kind of state that becomes a real bug the next
    // time somebody reads it for something else.
    justCreatedId: state.justCreatedId === id ? null : state.justCreatedId,
  };
  return { next, snapshot: { record, wasSelected } };
}

/**
 * Rollback for [`applyOptimisticDelete`] — restores the row and (if
 * it was selected at the time of deletion) the selection state.
 */
export function rollbackOptimisticDelete(
  state: SidebarState,
  id: NoteId,
  snapshot: DeleteSnapshot,
): SidebarState {
  const cache = new Map(state.cache);
  if (snapshot.record !== null) {
    cache.set(id, snapshot.record);
  }
  return {
    ...state,
    cache,
    selectedId: snapshot.wasSelected ? id : state.selectedId,
  };
}

export type RenameSnapshot = {
  prevTitle: string | null;
};

/**
 * Optimistic rename: updates the cache entry's title field
 * immediately. Returns the previous title so [`rollbackOptimisticRename`]
 * can restore it on IPC failure.
 */
export function applyOptimisticRename(
  state: SidebarState,
  id: NoteId,
  newTitle: string,
): { next: SidebarState; snapshot: RenameSnapshot } {
  const existing = state.cache.get(id);
  if (existing === undefined) {
    return { next: state, snapshot: { prevTitle: null } };
  }
  const cache = new Map(state.cache);
  cache.set(id, { ...existing, title: newTitle });
  return {
    next: { ...state, cache },
    snapshot: { prevTitle: existing.title },
  };
}

/**
 * Rollback for [`applyOptimisticRename`] — restores the previous title
 * value. No-op if the cache entry vanished in the meantime (e.g., the
 * row was deleted by a concurrent action).
 */
export function rollbackOptimisticRename(
  state: SidebarState,
  id: NoteId,
  snapshot: RenameSnapshot,
): SidebarState {
  const existing = state.cache.get(id);
  if (existing === undefined) return state;
  const cache = new Map(state.cache);
  cache.set(id, { ...existing, title: snapshot.prevTitle });
  return { ...state, cache };
}

export type TrashedFlagSnapshot = { prev: string | null };

/**
 * Optimistic trash/restore: set (`value` = RFC 3339 string) or clear
 * (`value` = null) the cache record's `trashed:` marker immediately, so the
 * row leaves the live tree (trash) or re-enters it (restore) before the IPC
 * resolves (MYND-133). No-op if the entry is not cached. Paired with
 * [`rollbackOptimisticTrashedFlag`] for IPC-failure recovery. Mirrors the
 * `applyOptimisticRename` snapshot idiom (prev-value capture, cache-lookup
 * rollback).
 */
export function applyOptimisticTrashedFlag(
  state: SidebarState,
  id: NoteId,
  value: string | null,
): { next: SidebarState; snapshot: TrashedFlagSnapshot } {
  const existing = state.cache.get(id);
  if (existing === undefined) {
    return { next: state, snapshot: { prev: null } };
  }
  const cache = new Map(state.cache);
  cache.set(id, { ...existing, trashed: value });
  return { next: { ...state, cache }, snapshot: { prev: existing.trashed } };
}

/**
 * Rollback for [`applyOptimisticTrashedFlag`] — restores the prior marker.
 * No-op if the cache entry vanished in the meantime (mirrors
 * `rollbackOptimisticRename`).
 */
export function rollbackOptimisticTrashedFlag(
  state: SidebarState,
  id: NoteId,
  snapshot: TrashedFlagSnapshot,
): SidebarState {
  const existing = state.cache.get(id);
  if (existing === undefined) return state;
  const cache = new Map(state.cache);
  cache.set(id, { ...existing, trashed: snapshot.prev });
  return { ...state, cache };
}

/** Snapshot for an optimistic archive flip — captures BOTH prior markers because
 * archiving clears `trashed:` for archive ⊥ trash (note-archive / MYND-331). */
export type ArchivedFlagSnapshot = {
  prevArchived: string | null;
  prevTrashed: string | null;
};

/**
 * Optimistic archive/unarchive: set (`value` = RFC 3339 string) or clear
 * (`value` = null) the cache record's `archived:` marker immediately, so the row
 * leaves the live tree (archive) or re-enters it (unarchive) before the IPC
 * resolves (MYND-331). Archiving (`value !== null`) also clears `trashed:` so the
 * optimistic state honors archive ⊥ trash. No-op if the entry is not cached.
 * Twin of {@link applyOptimisticTrashedFlag}; paired with
 * {@link rollbackOptimisticArchivedFlag}.
 */
export function applyOptimisticArchivedFlag(
  state: SidebarState,
  id: NoteId,
  value: string | null,
): { next: SidebarState; snapshot: ArchivedFlagSnapshot } {
  const existing = state.cache.get(id);
  if (existing === undefined) {
    return { next: state, snapshot: { prevArchived: null, prevTrashed: null } };
  }
  const cache = new Map(state.cache);
  cache.set(id, {
    ...existing,
    archived: value,
    // Archiving demotes any trash state; unarchive leaves trashed untouched.
    trashed: value !== null ? null : existing.trashed,
  });
  return {
    next: { ...state, cache },
    snapshot: { prevArchived: existing.archived, prevTrashed: existing.trashed },
  };
}

/**
 * Rollback for {@link applyOptimisticArchivedFlag} — restores both prior markers.
 * No-op if the cache entry vanished in the meantime.
 */
export function rollbackOptimisticArchivedFlag(
  state: SidebarState,
  id: NoteId,
  snapshot: ArchivedFlagSnapshot,
): SidebarState {
  const existing = state.cache.get(id);
  if (existing === undefined) return state;
  const cache = new Map(state.cache);
  cache.set(id, {
    ...existing,
    archived: snapshot.prevArchived,
    trashed: snapshot.prevTrashed,
  });
  return { ...state, cache };
}

// ============================================================
// Multi-selection set transitions (MYND-367) — pure, testable without a
// renderer. None of these touch `selectedId`: the set is the bulk-operation
// surface, `selectedId` is the open-bridge surface, and they are deliberately
// orthogonal (see `SidebarState.selectedIds`).
// ============================================================

/**
 * Toggle `id`'s membership in the multi-selection set and make it the range
 * anchor. Returns a fresh `Set` (React shallow-equality) and leaves
 * `selectedId` untouched — cmd/ctrl-click adds/removes without opening.
 */
export function toggleInSelection(
  state: SidebarState,
  id: NoteId,
): SidebarState {
  const selectedIds = new Set(state.selectedIds);
  if (selectedIds.has(id)) selectedIds.delete(id);
  else selectedIds.add(id);
  return { ...state, selectedIds, anchorId: id };
}

/**
 * Replace the selection set with the contiguous range over `orderedIds` from
 * the current anchor (`anchorId ?? selectedId ?? targetId`) to `targetId`,
 * inclusive and direction-agnostic. The anchor is left untouched so successive
 * shift-clicks pivot on the same origin. If `targetId` isn't in `orderedIds`
 * the state is returned unchanged; if the anchor isn't found the result
 * degrades to a single-`targetId` selection. `selectedId` untouched.
 */
export function selectRange(
  state: SidebarState,
  orderedIds: readonly NoteId[],
  targetId: NoteId,
): SidebarState {
  const ti = orderedIds.indexOf(targetId);
  if (ti < 0) return state;
  const anchor = state.anchorId ?? state.selectedId ?? targetId;
  const ai = orderedIds.indexOf(anchor);
  const selectedIds = new Set<NoteId>();
  if (ai < 0) {
    selectedIds.add(targetId);
  } else {
    const lo = Math.min(ai, ti);
    const hi = Math.max(ai, ti);
    for (let i = lo; i <= hi; i++) selectedIds.add(orderedIds[i]!);
  }
  return { ...state, selectedIds };
}

/**
 * Replace the selection set wholesale; the anchor becomes the last id in
 * iteration order (or `null` when empty). `selectedId` untouched.
 */
export function replaceSelection(
  state: SidebarState,
  ids: Iterable<NoteId>,
): SidebarState {
  const selectedIds = new Set(ids);
  let last: NoteId | null = null;
  for (const id of selectedIds) last = id;
  return { ...state, selectedIds, anchorId: last };
}

/** Clear the multi-selection set + anchor. No-op (same reference) when already
 *  empty. `selectedId` untouched. */
export function clearMultiSelection(state: SidebarState): SidebarState {
  if (state.selectedIds.size === 0 && state.anchorId === null) return state;
  return { ...state, selectedIds: new Set(), anchorId: null };
}

/**
 * Sort comparator for batch IDs in sidebar render order.
 *
 * When a manual `orderRank` map (note_id → index, derived from the
 * `note_order` prefs sequence) is supplied, it is the PRIMARY key: a note
 * listed in `note_order` sorts by its index; an unlisted note (newly created,
 * never reordered) sorts after all listed siblings. Within either group the
 * tiebreak is `updatedAt` descending, falling back to UUIDv7-derived creation
 * time descending. With no `orderRank` (or when neither note is listed) this
 * collapses to the original updatedAt-desc behavior. Per `decisions.md`
 * 2026-05-07 "User-meaningful timestamp storage path" sort key + 2026-05-15
 * MYND-82 grill Q1, extended with the manual-reorder primary key.
 */
export function sortBatchIds(
  ids: readonly NoteId[],
  cache: ReadonlyMap<NoteId, TitleRecord>,
  orderRank?: ReadonlyMap<NoteId, number>,
): NoteId[] {
  return [...ids].sort((a, b) => {
    if (orderRank !== undefined) {
      const ra = orderRank.get(a) ?? Number.MAX_SAFE_INTEGER;
      const rb = orderRank.get(b) ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
    }
    const recA = cache.get(a);
    const recB = cache.get(b);
    const ta = recA?.updatedAt?.getTime() ?? uuidv7Ms(a) ?? 0;
    const tb = recB?.updatedAt?.getTime() ?? uuidv7Ms(b) ?? 0;
    return tb - ta; // desc
  });
}

// ============================================================
// React Context + hook.
// ============================================================

export type UseSelectedNoteReturn = {
  selectedId: NoteId | null;
  /** Multi-selection set for bulk operations (MYND-367). See
   *  [`SidebarState.selectedIds`] — orthogonal to `selectedId`. */
  selectedIds: ReadonlySet<NoteId>;
  /** Range-selection pivot (MYND-367). */
  anchorId: NoteId | null;
  renamingId: NoteId | null;
  /** The session's most recent create, pinned to the top of its container in
   *  the tree, see [`SidebarState.justCreatedId`] (myne#654). */
  justCreatedId: NoteId | null;
  cache: ReadonlyMap<NoteId, TitleRecord>;
  /** Re-sync signal for the open note's body — see [`SidebarState.contentReloadNonce`]. */
  contentReloadNonce: number;
  /**
   * Force every pane's open note body to re-read from disk by bumping
   * `contentReloadNonce`. Used when an action mutates open-note `.myn` files
   * out-of-band of the editor's own autosave — e.g. snapshot restore (MYND-97)
   * or a sync pull, the same re-sync `commitRename` performs. Unconditional:
   * notes can sit in unfocused panes (or panes behind a view/graph tab) with
   * nothing selected, and each pane guards its own reload (dirty buffers are
   * never clobbered; unchanged bodies settle as identity no-ops).
   */
  reloadOpenNote: () => void;
  /** Update selection. Does NOT load editor content; caller orchestrates. */
  select: (id: NoteId | null) => void;
  /** Toggle `id` in the multi-selection set (cmd/ctrl-click). Does NOT open. */
  toggleInSelection: (id: NoteId) => void;
  /** Range-select from the anchor to `targetId` over `orderedIds` (shift-click). */
  selectRange: (orderedIds: readonly NoteId[], targetId: NoteId) => void;
  /** Clear the multi-selection set + anchor. */
  clearMultiSelection: () => void;
  /** Replace the multi-selection set wholesale. */
  replaceSelection: (ids: Iterable<NoteId>) => void;
  /** Select + emit a load-body intent (caller wires the editor). */
  open: (id: NoteId) => Promise<string>;
  /** Enter inline-rename mode for `id`. Caller renders the input. */
  startRename: (id: NoteId) => void;
  /** Leave inline-rename mode without committing. */
  cancelRename: () => void;
  /** Commit an inline rename → calls `renameNote` IPC + optimistic UI. */
  commitRename: (
    id: NoteId,
    currentBytes: string,
    newTitle: string,
  ) => Promise<void>;
  /** Create-from-scratch flow — calls `createNote` + auto-select + auto-rename. */
  createAndStartRename: (folder?: string | null) => Promise<NoteId>;
  /** Like {@link createAndStartRename} but mints a `kind: drawing` note (opens on
   *  the canvas surface). Same default-location + auto-select + inline-rename. */
  createDrawingAndStartRename: (folder?: string | null) => Promise<NoteId>;
  /**
   * Duplicate `sourceId` in place (MYND-332) — clones the `.myn` via
   * `duplicateNote`, registers + caches the copy, and selects it (the Editor
   * bridge opens the selection). No rename: the copy already carries its
   * "(kopya)" title. Returns the new copy's id.
   */
  duplicateAndOpen: (sourceId: NoteId) => Promise<NoteId>;
  /** Delete a note with optimistic remove + rollback on IPC failure. */
  deleteWithRollback: (id: NoteId) => Promise<void>;
  /** Move a note to the trash (optimistic `trashed:` set + rollback). MYND-133. */
  trashWithRollback: (id: NoteId) => Promise<void>;
  /** Restore a note from the trash (optimistic `trashed:` clear + rollback). */
  restoreWithRollback: (id: NoteId) => Promise<void>;
  /** Archive a note (optimistic `archived:` set + `trashed:` clear + rollback). MYND-331. */
  archiveWithRollback: (id: NoteId) => Promise<void>;
  /** Unarchive a note (optimistic `archived:` clear + rollback). MYND-331. */
  unarchiveWithRollback: (id: NoteId) => Promise<void>;
  /** Archive every id at once (MYND-367 bulk archive); optimistic + rollback. */
  bulkArchiveWithSync: (ids: readonly NoteId[]) => Promise<BulkArchiveResult>;
  bulkUnarchiveWithSync: (
    ids: readonly NoteId[],
  ) => Promise<BulkUnarchiveResult>;
  /** Permanently delete every id (empty trash); drops purged ids from the cache. */
  emptyTrashWithSync: (ids: readonly NoteId[]) => Promise<EmptyTrashResult>;
  /** Soft-trash every id at once (e.g. a non-empty folder delete); optimistic + rollback. */
  bulkTrashWithSync: (ids: readonly NoteId[]) => Promise<BulkTrashResult>;
  /** Move every id to `folder` (or root) at once (MYND-367 bulk move); best-effort
   *  via `bulkMoveNotes`, then surgical refresh of the movers. */
  bulkMoveWithSync: (
    ids: readonly NoteId[],
    folder: string | null,
  ) => Promise<BulkMoveResult>;
  /** Surgical refresh: re-fetch a single note's title slice. */
  refreshOne: (id: NoteId) => Promise<void>;
  /**
   * Initial-boot full refresh: load `note_list` + chunked title batch.
   *
   * Returns the records it loaded. The boot caller needs them to register the
   * folders they prove (myne-md/myne#613 back-fill) and a second
   * `loadNoteBatch` would be a whole extra decrypt pass over the vault.
   */
  refreshAll: (allIds: readonly NoteId[]) => Promise<TitleRecord[]>;
};

const SidebarStateContext = createContext<UseSelectedNoteReturn | null>(null);

/**
 * Provider mounts inside the Editor screen (above the LeftSidebar /
 * CenterPane / RightSidebar tree). Owns the `useState<SidebarState>`
 * slot + the IPC orchestration callbacks (memoized via `useCallback`).
 */
export function SidebarStateProvider({
  children,
  initialState,
}: {
  children: ReactNode;
  /** Seed the provider for an isolated render (the story catalogue,
   *  myne-md/myne#845). Production callers pass nothing, so this is inert
   *  there. Read once at mount: the provider still owns every later
   *  transition. */
  initialState?: SidebarState;
}) {
  const [state, setState] = useState<SidebarState>(initialState ?? EMPTY_SIDEBAR_STATE);
  // Always-current snapshot of `state` for synchronous reads inside async
  // callbacks (e.g. `commitRename` must read the PRE-rename cache before the
  // optimistic `setState` updater is flushed). Updated on every render.
  const stateRef = useRef(state);
  stateRef.current = state;

  // The note list is DERIVED, not written (myne-md/myne#81). One read of the
  // index per revision, feeding the lookup structure the selectors walk, and no
  // decrypt of the vault at all. The wholesale replace is safe because every
  // writer applies to the index BEFORE bumping the revision, which is the order
  // the chokepoint's own comment states, so an optimistic row is only lost once
  // the index has the real one. A row the index does not have yet is a note the
  // reconciliation has not reached; it appears when it does, which is the
  // progressive paint the cold-start decision asked for.
  const indexNonce = useIndexNonce();
  useEffect(() => {
    let cancelled = false;
    void vaultIndicesNotes().then(
      (rows) => {
        if (cancelled) return;
        const cache = new Map<NoteId, TitleRecord>();
        for (const row of rows) {
          cache.set(row.noteId, titleRecordFromSummary(row));
        }
        setState((prev) => ({ ...prev, cache }));
      },
      () => {
        // A locked slot or a transient IO failure leaves the previous list in
        // place; the next revision retries. Nothing here is authoritative.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [indexNonce]);

  const select = useCallback((id: NoteId | null) => {
    setState((prev) => ({ ...prev, selectedId: id }));
  }, []);

  // Multi-selection set actions (MYND-367) — thin wrappers over the pure
  // helpers. Named `*Action` here to avoid shadowing the module-level helpers;
  // re-exposed under the helper names in the context value.
  const toggleInSelectionAction = useCallback((id: NoteId) => {
    setState((prev) => toggleInSelection(prev, id));
  }, []);
  const selectRangeAction = useCallback(
    (orderedIds: readonly NoteId[], targetId: NoteId) => {
      setState((prev) => selectRange(prev, orderedIds, targetId));
    },
    [],
  );
  const clearMultiSelectionAction = useCallback(() => {
    setState((prev) => clearMultiSelection(prev));
  }, []);
  const replaceSelectionAction = useCallback((ids: Iterable<NoteId>) => {
    setState((prev) => replaceSelection(prev, ids));
  }, []);

  const open = useCallback(
    async (id: NoteId): Promise<string> => {
      setState((prev) => ({ ...prev, selectedId: id }));
      return await noteRead(id);
    },
    [],
  );

  const startRename = useCallback((id: NoteId) => {
    setState((prev) => ({ ...prev, renamingId: id }));
  }, []);

  const cancelRename = useCallback(() => {
    setState((prev) => ({ ...prev, renamingId: null }));
  }, []);

  // myne-md/myne#81: refreshing a row means RE-INDEXING it. `reindexNote` bumps the
  // index revision at its own chokepoint and the provider derives the cache from
  // it, so the row lands without this function touching the cache.
  const refreshOne = useCallback(async (id: NoteId) => {
    await reindexNote(id);
  }, []);

  // A whole-vault refresh is a whole-vault RE-INDEX (myne-md/myne#81). The path this
  // replaces decrypted every note and rebuilt the cache Map, which is what made
  // opening Settings five full sweeps in forty seconds. It still returns records,
  // derived from the index the reconcile just refreshed, because the unlock boot
  // feeds them to the deliberate-folder backfill (myne-md/myne#613).
  const refreshAll = useCallback(
    async (allIds: readonly NoteId[]) => {
      recordVaultTrace("vault_sweep", "sidebar.reindex-all", allIds.length);
      // The reconcile, not the decrypt: it compares the on-disk manifest against the
      // persisted index without decrypting anything and re-indexes only the stale set.
      await hydrateVaultIndicesOnUnlock(allIds);
      const rows = await vaultIndicesNotes();
      return rows.map(titleRecordFromSummary);
    },
    [],
  );

  const commitRename = useCallback(
    async (id: NoteId, currentBytes: string, newTitle: string) => {
      // Capture the PRE-rename title + resolver note-set SYNCHRONOUSLY from the
      // state ref, BEFORE the optimistic mutation: inbound `[[Old Title]]`
      // links must resolve against the note-set where this note still carries
      // its old title (else nothing resolves to it and no inbound rewrite is
      // planned). The ref read is reliable here — the `setState` updater below
      // may not have flushed by the time the `try` block reads these (MYND-85 /
      // WL-7).
      const preCache = stateRef.current.cache;
      const oldTitle: string | null = preCache.get(id)?.title ?? null;
      const preNotes = resolverNotesFromCache(preCache);
      let snapshot: RenameSnapshot = { prevTitle: null };
      setState((prev) => {
        const result = applyOptimisticRename(prev, id, newTitle);
        snapshot = result.snapshot;
        return { ...result.next, renamingId: null };
      });
      try {
        // §8.3 transactional rename auto-update: the renamed note's new body
        // (title surgery) PLUS every inbound `[[…]]`-bearing note rewrite are
        // committed all-or-nothing — a partial commit would leave an
        // un-rewritten `[[Old Title]]` resolving to nothing. WL-8 open-dirty
        // pre-flight (inside `planRenameBatch`) flushes panes before reading
        // so an open+dirty inbound note is never disk-clobbered (SYNC-15).
        const plan = await planRenameBatch(
          // `renameFlushHooks()` already yields `{ openNoteIds, flushOpenPanes }`,
          // the exact surface `defaultRenameInboundDeps` consumes.
          defaultRenameInboundDeps(renameFlushHooks()),
          {
            renamedNoteId: id,
            oldTitle,
            newTitle,
            renamedNewBody: renamedTitleBody(currentBytes, newTitle),
            preNotes,
          },
        );
        let pendingPublish = false;
        try {
          // ── The single-writer funnel, on the TS side ───────────────────────
          //
          // `note_write_batch_transactional` REFUSES the whole batch with
          // `NoteBatchError::LiveSessionOpen` when ANY item is owned by a live
          // session (`SYNC-33`), and it checks that over every item before any
          // filesystem touch. The renamed note is very often the OPEN one (you
          // click a note, then rename it), so the batch refused it, the rename
          // failed behind the "couldn't save that name" toast, and NOTHING was
          // written. Measured: `rename-inbound-links` ril1 renamed an open note
          // and the app's own toast named the failure while the sidebar kept the
          // old title.
          //
          // The design already says these writers funnel through the session
          // (`live_session_patch_frontmatter_from_host`'s own doc: "task 7 funnels
          // the rename/move/delete writers here so exactly one change graph writes
          // the note"); this is that funnel where the batch is composed. It
          // partitions by ATTEMPT rather than by a predicate: `patchLiveNote`
          // answers the session's text, or `null` when no session owns the note,
          // which is exactly the case the batch must handle, and it also releases
          // a session it finds already closed.
          //
          // **The residual, stated rather than discovered.** The session half
          // flushes per note and the batch half is transactional, so a failure
          // here means "did not complete" rather than "nothing landed" — the same
          // residual `host_adapters.rs` records for the agent's batch. It is
          // narrower than the bug: before this, a rename of an open note could
          // not land at all.
          const remaining: NoteBatchEntry[] = [];
          for (const entry of plan.batch) {
            // `patchLiveNote` answers the session's text after the patch, or
            // `null` when this note has no session. Tested against `null` rather
            // than truthiness, because an EMPTY note's text is `""`, which is a
            // successful route and a falsy value: read as "not routed" it would
            // hand the note to the batch that refuses it (`SYNC-33`).
            // The base is what this batch's body was derived from, so a peer
            // merge that landed in the session since the read is merged rather
            // than replaced (myne-md/myne#849 review). Only the RENAMED note's
            // pre-image is in this scope: the inbound bodies are read inside
            // `planRenameBatch`, so those entries still replace.
            const base = entry.noteId === id ? currentBytes : undefined;
            const routed = await patchLiveNote(entry.noteId, entry.plaintext, { base });
            if (routed === null) remaining.push(entry);
          }
          if (remaining.length > 0) await noteWriteBatchTransactional(remaining);
        } catch (err) {
          // myne#300 — a post-commit failure is not "nothing happened". The
          // `.rename-journal` marker is durable, so the backend publishes the
          // remaining blobs at the next vault open. Rolling the optimistic
          // rename back here would show the user the old title for a change
          // that is already committed, and then have the new one reappear
          // after the next unlock with no explanation.
          if (!isBatchCommitted(err)) throw err;
          pendingPublish = true;
        }
        // Refresh in the background to pull the canonical title + updatedAt
        // from the backend (defensive — the optimistic title matches what we
        // just wrote, but updatedAt only refreshes after the round-trip).
        //
        // Skipped when the publish has not finished: the blob on disk may still
        // be the pre-rename one, so this read would put the OLD title back into
        // the cache — undoing exactly the optimism the branch above kept.
        if (!pendingPublish) await refreshOne(id);
        // MYND-31: the renamed note's title-key changed AND every inbound
        // note's wikilink edges changed → re-index all of them so backlink /
        // graph resolution tracks the new state (live).
        void reindexNote(id);
        for (const inboundId of plan.inboundIds) void reindexNote(inboundId);
        // If we just renamed the OPEN note, its on-disk body now carries
        // the new title but the editor's local content (and the autosave
        // writer's view of it) is stale — a subsequent autosave would
        // overwrite the title back out. Signal the Editor to re-read.
        setState((prev) =>
          prev.selectedId === id
            ? { ...prev, contentReloadNonce: prev.contentReloadNonce + 1 }
            : prev,
        );
      } catch (err) {
        setState((prev) => rollbackOptimisticRename(prev, id, snapshot));
        throw err;
      }
    },
    [refreshOne],
  );

  // Shared create-then-select core, parameterized by the `mint` function so
  // notes (`createNote`) and drawings (`createDrawing`) reuse the identical
  // default-location resolution and optimistic UI.
  //
  // `startRename` is REQUIRED rather than defaulted, and myne#653 is why a
  // default here would be the wrong shape: it decides whether creating a note
  // takes focus away from that note, and a defaulted argument excuses the next
  // create path from making the choice at all (`AGENTS.md`, "a default is the
  // arm that never fires"). The two callers answer it differently on the
  // merits, see each.
  const createWithMintAndStartRename = useCallback(
    async (
      mint: (folder: string | null) => Promise<NoteId>,
      startRename: boolean,
      folder: string | null = null,
    ): Promise<NoteId> => {
      // MYND-462 — resolve the configured "Default location for new notes" when
      // the caller did NOT name a folder. An explicit `folder` argument (the
      // right-click "New … here" path) is AUTHORITATIVE and bypasses the pref:
      // "here" means here, regardless of the default. The pref only applies to
      // the root-level create entry points (Cmd+N, palette, "+ New Note", new tab).
      let target = folder;
      if (target === null) {
        try {
          const prefs = await prefsRead();
          const mode = normalizeNewNoteLocation(prefs.new_note_location);
          if (mode === "specific") {
            target = prefs.new_note_location_folder ?? null;
          } else if (mode === "current") {
            target = currentNoteFolder(stateRef.current);
          }
          // "root" → target stays null (vault root).
        } catch {
          // Pref read failure → fall back to root (target stays null).
        }
      }
      const newId = await mint(target);
      // No registration here any more (myne-md/myne#613 pr-review). `noteCreate`
      // registers at the chokepoint every create path goes through, so doing it
      // again would be a SECOND full `vault.prefs` re-encrypt for one note.
      // The index registration moved to that chokepoint for the same reason
      // (myne-md/myne#1037): the hand-written call covered the paths that existed
      // when it was written, and the calendar's was not one.
      setState((prev) => {
        // Seed WITH the target folder (myne-md/myne#676): the row mounts where
        // it will live, so the post-create refresh never moves it mid-rename.
        const seeded = applyOptimisticCreate(prev, newId, target);
        return {
          ...seeded,
          selectedId: newId,
          justCreatedId: newId,
          renamingId: startRename ? newId : prev.renamingId,
        };
      });
      // A foldered create writes `folder:` at create (a2); settle it into the
      // cache so the new row appears under its folder.
      if (target !== null) void refreshOne(newId);
      return newId;
    },
    [refreshOne],
  );
  const createAndStartRename = useCallback(
    (folder: string | null = null): Promise<NoteId> =>
      // `false` (myne#653). A markdown note is created with a `title:` field of
      // its own now, so the name is typed IN the note. Seeding rename here
      // pulled focus into the sidebar input instead, and that input vanishes on
      // blur: so a freshly created note could not be titled from either place.
      // The name is kept for the callers and the palette action it backs.
      createWithMintAndStartRename(createNote, false, folder),
    [createWithMintAndStartRename],
  );
  const createDrawingAndStartRename = useCallback(
    (folder: string | null = null): Promise<NoteId> =>
      // `true`, and this is not an oversight left behind by myne#653. A drawing
      // opens on its Excalidraw surface, whose body is a fenced scene with no
      // `title:` field to type into (`createDrawing`: "empty-title UX, grill
      // Q3"), so the sidebar rename is the only place its name can come from.
      createWithMintAndStartRename((f) => createDrawing(undefined, f), true, folder),
    [createWithMintAndStartRename],
  );

  const duplicateAndOpen = useCallback(
    async (sourceId: NoteId): Promise<NoteId> => {
      // Clone first — a read/write failure rejects here, before any optimistic
      // cache mutation, so a failed duplicate leaves the tree untouched (no
      // rollback needed). Same ordering as `createAndStartRename`.
      const newId = await duplicateNote(sourceId);
      // The copy is a `noteCreate`, so the chokepoint indexed it.
      setState((prev) => {
        const seeded = applyOptimisticCreate(prev, newId);
        // Select (no rename) → the Editor selection-bridge opens the copy in
        // the focused pane. The copy already carries its "(kopya)" title.
        return { ...seeded, selectedId: newId };
      });
      // Unlike a blank new note, the copy carries create-time frontmatter
      // (title + any folder:); settle the real title slice into the cache.
      await refreshOne(newId);
      return newId;
    },
    [refreshOne],
  );

  const deleteWithRollback = useCallback(async (id: NoteId) => {
    let snapshot: DeleteSnapshot = { record: null, wasSelected: false };
    setState((prev) => {
      const result = applyOptimisticDelete(prev, id);
      snapshot = result.snapshot;
      return result.next;
    });
    try {
      // Sync Bug 3 fix (single-purge half): route through `deleteNoteRouted`,
      // NOT the bare `note_delete` unlink. Under sync this writes a `deleted:`
      // tombstone version that PROPAGATES to peers (and is server-GC'd); local-
      // only it is the hard cryptographic-erase unlink — same as before. The bare
      // unlink dropped the blob from this device only, so a trash purge never
      // reached the other device (it kept showing the note, despite "synced").
      // Mirrors `emptyTrash.ts`, which already routes the bulk path.
      await deleteNoteRouted(id);
      // MYND-31: drop the purged note from the index (live; trash does NOT route
      // here — trashed notes stay indexed, filtered TS-side). Belt-and-suspenders
      // under sync: a tombstoned note is also hidden by the `deleted:` filter.
      void vaultIndicesRemove(id);
    } catch (err) {
      setState((prev) => rollbackOptimisticDelete(prev, id, snapshot));
      throw err;
    }
  }, []);

  // Move a note to the trash: optimistically set its `trashed:` marker (the
  // row leaves the live tree at once), call `trashNote`, then refresh to the
  // canonical timestamp. Rollback restores the prior marker on IPC failure.
  const trashWithRollback = useCallback(
    async (id: NoteId) => {
      const iso = new Date().toISOString();
      let snapshot: TrashedFlagSnapshot = { prev: null };
      setState((prev) => {
        const result = applyOptimisticTrashedFlag(prev, id, iso);
        snapshot = result.snapshot;
        return result.next;
      });
      try {
        await trashNote(id);
        await refreshOne(id);
        // **The INDEX has to hear about this too** (myne-md/myne#848 review).
        // Trashing is deliberately not routed through the autosave path (see the
        // note above), so nothing re-indexes the note, and `live` is now a
        // persisted field the agent's scope is resolved from rather than a
        // read-time filter. `refreshOne` reloads the SIDEBAR's cache and not the
        // index, so without this a note trashed in this session stayed `live` and
        // inside the run's default scope, and one restored after a reconcile
        // stayed out of every later run. Best-effort, like every other caller:
        // `reindexNote` reads, parses and applies, and swallows its own failure.
        void reindexNote(id);
      } catch (err) {
        setState((prev) => rollbackOptimisticTrashedFlag(prev, id, snapshot));
        throw err;
      }
    },
    [refreshOne],
  );

  // Restore a note from the trash: optimistically clear `trashed:` (the row
  // re-enters the live tree), call `restoreNote`, then refresh. Rollback
  // re-applies the marker on IPC failure. Backs both the undo toast and the
  // Trash panel's Restore action.
  const restoreWithRollback = useCallback(
    async (id: NoteId) => {
      let snapshot: TrashedFlagSnapshot = { prev: null };
      setState((prev) => {
        const result = applyOptimisticTrashedFlag(prev, id, null);
        snapshot = result.snapshot;
        return result.next;
      });
      try {
        await restoreNote(id);
        await refreshOne(id);
        // Same index obligation as the trash path above: `refreshOne` reloads
        // the sidebar cache, not the index, and `live` is the scope permission
        // now (myne-md/myne#848 review).
        void reindexNote(id);
      } catch (err) {
        setState((prev) => rollbackOptimisticTrashedFlag(prev, id, snapshot));
        throw err;
      }
    },
    [refreshOne],
  );

  // Archive a note: optimistically set `archived:` + clear `trashed:` (the row
  // leaves the live tree at once), call `archiveNote`, then refresh to the
  // canonical timestamp. Rollback restores both prior markers on IPC failure.
  // Twin of `trashWithRollback` (MYND-331).
  const archiveWithRollback = useCallback(
    async (id: NoteId) => {
      const iso = new Date().toISOString();
      let snapshot: ArchivedFlagSnapshot = {
        prevArchived: null,
        prevTrashed: null,
      };
      setState((prev) => {
        const result = applyOptimisticArchivedFlag(prev, id, iso);
        snapshot = result.snapshot;
        return result.next;
      });
      try {
        await archiveNote(id);
        await refreshOne(id);
        // Same index obligation as the trash path above: `refreshOne` reloads
        // the sidebar cache, not the index, and `live` is the scope permission
        // now (myne-md/myne#848 review).
        void reindexNote(id);
      } catch (err) {
        setState((prev) => rollbackOptimisticArchivedFlag(prev, id, snapshot));
        throw err;
      }
    },
    [refreshOne],
  );

  // Unarchive a note: optimistically clear `archived:` (the row re-enters the
  // live tree, back in its folder), call `unarchiveNote`, then refresh. Rollback
  // re-applies the marker on IPC failure. Backs the Archive panel's Restore.
  const unarchiveWithRollback = useCallback(
    async (id: NoteId) => {
      let snapshot: ArchivedFlagSnapshot = {
        prevArchived: null,
        prevTrashed: null,
      };
      setState((prev) => {
        const result = applyOptimisticArchivedFlag(prev, id, null);
        snapshot = result.snapshot;
        return result.next;
      });
      try {
        await unarchiveNote(id);
        await refreshOne(id);
        // Same index obligation as the trash path above: `refreshOne` reloads
        // the sidebar cache, not the index, and `live` is the scope permission
        // now (myne-md/myne#848 review).
        void reindexNote(id);
      } catch (err) {
        setState((prev) => rollbackOptimisticArchivedFlag(prev, id, snapshot));
        throw err;
      }
    },
    [refreshOne],
  );

  // Permanently delete every id in `ids` (empty trash). Best-effort
  // (`emptyTrash` never rejects); the purged ids are dropped from the cache so
  // the Trash panel + count update. Returns the result for remaining-count UX.
  const emptyTrashWithSync = useCallback(
    async (ids: readonly NoteId[]): Promise<EmptyTrashResult> => {
      const result = await emptyTrash([...ids]);
      if (result.purged.length > 0) {
        const purged = new Set(result.purged);
        setState((prev) => {
          const cache = new Map(prev.cache);
          for (const id of purged) cache.delete(id);
          return { ...prev, cache };
        });
        // MYND-31: drop every purged note from the index (live).
        for (const id of result.purged) void vaultIndicesRemove(id);
      }
      return result;
    },
    [],
  );

  // Soft-trash every id in `ids` (a non-empty folder delete). Optimistically
  // marks all rows trashed (they leave the live tree at once), trashes them
  // best-effort via `bulkTrashNotes`, refreshes the survivors to their canonical
  // on-disk timestamps, and rolls back any that failed. Batched twin of
  // `trashWithRollback` with `emptyTrashWithSync`'s cache-sync posture.
  const bulkTrashWithSync = useCallback(
    async (ids: readonly NoteId[]): Promise<BulkTrashResult> => {
      if (ids.length === 0) return { trashed: [], failed: [] };
      const iso = new Date().toISOString();
      const snapshots = new Map<NoteId, TrashedFlagSnapshot>();
      setState((prev) => {
        let next = prev;
        for (const id of ids) {
          const result = applyOptimisticTrashedFlag(next, id, iso);
          snapshots.set(id, result.snapshot);
          next = result.next;
        }
        return next;
      });
      const result = await bulkTrashNotes([...ids]);
      // Roll back the failures to their prior marker (the optimistic flag was
      // wrong for those); the successes get refreshed to the canonical stamp.
      if (result.failed.length > 0) {
        setState((prev) => {
          let next = prev;
          for (const { noteId } of result.failed) {
            const snap = snapshots.get(noteId);
            if (snap !== undefined) {
              next = rollbackOptimisticTrashedFlag(next, noteId, snap);
            }
          }
          return next;
        });
      }
      await Promise.allSettled(result.trashed.map((id) => refreshOne(id)));
      return result;
    },
    [refreshOne],
  );

  // Archive every id in `ids` at once (MYND-367 bulk archive — the "Arşivle N
  // not" action). Optimistically marks all rows archived (they leave the live
  // tree at once), archives them best-effort via `bulkArchiveNotes`, refreshes
  // the survivors, and rolls back any that failed. Batched twin of
  // `archiveWithRollback` / `bulkTrashWithSync` (MYND-331).
  const bulkArchiveWithSync = useCallback(
    async (ids: readonly NoteId[]): Promise<BulkArchiveResult> => {
      if (ids.length === 0) return { archived: [], failed: [] };
      const iso = new Date().toISOString();
      const snapshots = new Map<NoteId, ArchivedFlagSnapshot>();
      setState((prev) => {
        let next = prev;
        for (const id of ids) {
          const result = applyOptimisticArchivedFlag(next, id, iso);
          snapshots.set(id, result.snapshot);
          next = result.next;
        }
        return next;
      });
      const result = await bulkArchiveNotes([...ids]);
      if (result.failed.length > 0) {
        setState((prev) => {
          let next = prev;
          for (const { noteId } of result.failed) {
            const snap = snapshots.get(noteId);
            if (snap !== undefined) {
              next = rollbackOptimisticArchivedFlag(next, noteId, snap);
            }
          }
          return next;
        });
      }
      await Promise.allSettled(result.archived.map((id) => refreshOne(id)));
      return result;
    },
    [refreshOne],
  );

  // Unarchive every id in `ids` at once — the bulk restore behind the
  // "disable archiving" settings toggle, which empties the Archive so no note
  // is left inaccessible once its entry points are hidden. Optimistically clears
  // the `archived:` marker on all rows (they re-enter the live tree at once),
  // restores them best-effort via `bulkUnarchiveNotes`, refreshes the survivors,
  // and rolls back any that failed. Inverse twin of `bulkArchiveWithSync`.
  const bulkUnarchiveWithSync = useCallback(
    async (ids: readonly NoteId[]): Promise<BulkUnarchiveResult> => {
      if (ids.length === 0) return { unarchived: [], failed: [] };
      const snapshots = new Map<NoteId, ArchivedFlagSnapshot>();
      setState((prev) => {
        let next = prev;
        for (const id of ids) {
          const result = applyOptimisticArchivedFlag(next, id, null);
          snapshots.set(id, result.snapshot);
          next = result.next;
        }
        return next;
      });
      const result = await bulkUnarchiveNotes([...ids]);
      if (result.failed.length > 0) {
        setState((prev) => {
          let next = prev;
          for (const { noteId } of result.failed) {
            const snap = snapshots.get(noteId);
            if (snap !== undefined) {
              next = rollbackOptimisticArchivedFlag(next, noteId, snap);
            }
          }
          return next;
        });
      }
      await Promise.allSettled(result.unarchived.map((id) => refreshOne(id)));
      return result;
    },
    [refreshOne],
  );

  // Move every id to `folder` (or root) at once (MYND-367 bulk move). Best-
  // effort via `bulkMoveNotes` (folder-move is not correctness-critical, Q4) —
  // no optimistic pre-write is needed (a move only relocates rows within the
  // tree, it doesn't make them vanish like trash), so we just refresh the
  // movers to their canonical post-move slice. Twin of `bulkTrashWithSync`.
  const bulkMoveWithSync = useCallback(
    async (
      ids: readonly NoteId[],
      folder: string | null,
    ): Promise<BulkMoveResult> => {
      if (ids.length === 0) return { moved: [], failed: [] };
      const result = await bulkMoveNotes([...ids], folder);
      await Promise.allSettled(result.moved.map((id) => refreshOne(id)));
      return result;
    },
    [refreshOne],
  );

  // MYND-97: re-read open notes' bodies after an out-of-band mutation
  // (snapshot restore / a sync pull overwrite `.myn` files via the backend,
  // not the editor's autosave). Mirrors the re-sync `commitRename` performs
  // after a rename. Unconditionally — a pull must reload notes parked in
  // unfocused panes (or behind a focused view/graph tab, where nothing is
  // selected); every pane applies its own dirty guard, so a blanket bump
  // never clobbers in-flight typing.
  const reloadOpenNote = useCallback(() => {
    setState((prev) => ({ ...prev, contentReloadNonce: prev.contentReloadNonce + 1 }));
  }, []);

  const value = useMemo<UseSelectedNoteReturn>(
    () => ({
      selectedId: state.selectedId,
      selectedIds: state.selectedIds,
      anchorId: state.anchorId,
      renamingId: state.renamingId,
      justCreatedId: state.justCreatedId,
      cache: state.cache,
      contentReloadNonce: state.contentReloadNonce,
      reloadOpenNote,
      select,
      toggleInSelection: toggleInSelectionAction,
      selectRange: selectRangeAction,
      clearMultiSelection: clearMultiSelectionAction,
      replaceSelection: replaceSelectionAction,
      open,
      startRename,
      cancelRename,
      commitRename,
      createAndStartRename,
      createDrawingAndStartRename,
      duplicateAndOpen,
      deleteWithRollback,
      trashWithRollback,
      restoreWithRollback,
      archiveWithRollback,
      unarchiveWithRollback,
      bulkArchiveWithSync,
      bulkUnarchiveWithSync,
      emptyTrashWithSync,
      bulkTrashWithSync,
      bulkMoveWithSync,
      refreshOne,
      refreshAll,
    }),
    [
      state,
      reloadOpenNote,
      select,
      toggleInSelectionAction,
      selectRangeAction,
      clearMultiSelectionAction,
      replaceSelectionAction,
      open,
      startRename,
      cancelRename,
      commitRename,
      createAndStartRename,
      createDrawingAndStartRename,
      duplicateAndOpen,
      deleteWithRollback,
      trashWithRollback,
      restoreWithRollback,
      archiveWithRollback,
      unarchiveWithRollback,
      bulkArchiveWithSync,
      bulkUnarchiveWithSync,
      emptyTrashWithSync,
      bulkTrashWithSync,
      bulkMoveWithSync,
      refreshOne,
      refreshAll,
    ],
  );

  return (
    <SidebarStateContext.Provider value={value}>
      {children}
    </SidebarStateContext.Provider>
  );
}

/** Throws when used outside [`SidebarStateProvider`]. */
export function useSelectedNote(): UseSelectedNoteReturn {
  const ctx = useContext(SidebarStateContext);
  if (ctx === null) {
    throw new Error("useSelectedNote must be used inside <SidebarStateProvider>");
  }
  return ctx;
}

/**
 * The sidebar state, or `null` outside the provider.
 *
 * For a surface that only needs a BEST-EFFORT read and can legitimately render
 * without the editor tree: the reviewed-seed row's staleness hint reads note
 * timestamps when the cache exists and says nothing when it does not (a Settings
 * panel test, a story, or a future surface outside the sidebar). The strict hook
 * stays the default everywhere the state is required.
 */
export function useSelectedNoteOptional(): UseSelectedNoteReturn | null {
  return useContext(SidebarStateContext);
}
