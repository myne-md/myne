// Template CRUD — TS orchestrators over the existing note IPC (MYND-187).
//
// `template:` is the 5th Myne-managed canonical FM field (markdown-dialect
// §3.6.1; storage contract in `decisions.md` 2026-06-07). Per SYNC-1-R / SYNC-9
// a template is just a `.myn` note carrying the flag, so every operation here
// is a TS orchestrator over the existing `note_create` / `note_update` /
// `note_list` / soft-trash primitives — **no new backend command, no new
// capability-ACL entry**, exactly like `trashNote.ts` / `moveNote.ts`.
//
// Like trash/move, the convert orchestrators call `note_update` directly WITHOUT
// bumping `updated:` (a flag flip is not a content edit) — the same index.ts
// exception `trashNote.ts` documents for trash/restore.

import {
  patchTemplateField,
  patchTitleField,
  TEMPLATE_FLAG_VALUE,
} from "../dialect";
import { noteCreate } from "./createNote";
import { flushBeforeFrontmatterWrite } from "./flushBeforeFrontmatterWrite";
import { noteRead } from "./readNote";
import { noteUpdate } from "./updateNote";
import { noteList } from "./listNotes";
import { loadNoteBatch, type TitleRecord } from "./loadNoteBatch";
import { templateRecords } from "./sidebarState";
import { trashNote } from "./trashNote";
import { reindexNoteFromBody } from "./vaultIndices";
import { awaitVaultIndexRecord } from "./vaultIndexReadiness";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A create whose note could not be taken back again: the note EXISTS at
 *  {@link noteId}. Thrown instead of {@link VaultIndexRecordMissingError}, so a
 *  caller that reads every rejection as "nothing was created" is not lied to. */
export class TemplateNoteLeftBehindError extends Error {
  readonly code = "TemplateNoteLeftBehind";
  readonly noteId: string;
  /** Why the create failed: the record that never landed. */
  readonly indexError: unknown;
  /** Why taking the note back failed. */
  readonly cause: unknown;

  constructor(noteId: string, indexError: unknown, cause: unknown) {
    super(
      `template note ${noteId} exists: its vault-index record never landed ` +
        `and the note could not be trashed (${String(cause)})`,
    );
    this.name = "TemplateNoteLeftBehindError";
    this.noteId = noteId;
    this.indexError = indexError;
    this.cause = cause;
  }
}

/**
 * Mint a brand-new template: a `.myn` note carrying `title: <name>` +
 * `template: true` + the given body, created through `note_create` (the backend
 * mints the UUIDv7 identity — never UI-supplied, so the template is rename-safe).
 * Body is persisted verbatim; no `{{...}}` parsing happens here (that is the
 * variable engine's job at fill time). Returns the new `NoteId`. Rejects with
 * whatever `note_create` propagates, and with `VaultIndexRecordMissingError`
 * when the note was written but its index record never became readable — after
 * trashing that note, so a rejection still means nothing was created.
 *
 * **The template's index record is part of the create, not a follow-up** (ag10),
 * and this is the one CRUD path where that must hold before it returns: a
 * template is referenced BY TITLE and the agent resolves that against a snapshot
 * of the vault index taken when the run starts, so a create that returned early
 * produced a template a run could not see. Unlike an ordinary note it is never
 * edited again, so no autosave heals the swallowed reindex the create fires.
 */
export async function createTemplate(
  name: string,
  body: string,
): Promise<string> {
  // Annotated wide (`Uint8Array<ArrayBufferLike>`) so the `patchTitleField`
  // return (bare `Uint8Array`) reassigns cleanly under TS 6.0's stricter
  // typed-array buffer generic — `encoder.encode()` narrows to `<ArrayBuffer>`.
  let bytes: Uint8Array = encoder.encode(body);
  // State A/B compose to canonical `---\ntitle: <name>\ntemplate: true\n---\n\n<body>`.
  bytes = patchTitleField(bytes, name);
  bytes = patchTemplateField(bytes, TEMPLATE_FLAG_VALUE);
  const plaintext = decoder.decode(bytes);
  // A template note is filed nowhere: `template: true` and no `folder:`, so
  // there is no folder to register.
  const id = await noteCreate(plaintext, null, { awaitIndex: true });
  try {
    // Awaiting the apply is not the guarantee: `reindexNoteFromBody` swallows
    // its own failure by contract ("self-healed by a later apply"), and a
    // template never gets that later apply. So read the index the resolver will
    // read, and re-ask while a bounded deadline allows.
    await awaitVaultIndexRecord(id, {
      repair: () => reindexNoteFromBody(id, plaintext),
    });
  } catch (err) {
    // `note_create` already persisted the note, so rejecting here hands a live
    // template to a caller that reads a rejection as "nothing was created"
    // (`TemplatesManager` keeps its list and offers a retry) and the retry mints
    // a duplicate (D8). Brand-new and empty, so put it in the trash first.
    try {
      await trashNote(id);
    } catch (trashErr) {
      // Saying nothing was created would be a lie the next retry acts on.
      throw new TemplateNoteLeftBehindError(id, err, trashErr);
    }
    throw err;
  }
  return id;
}

/**
 * Promote an ordinary note to a template by writing `template: true` into its
 * frontmatter (state A/B/C). Idempotent: converting an already-template note
 * just re-sets the canonical value. Does NOT bump `updated:` (flag toggle, not a
 * content edit). Rejects with whatever `noteRead` / `noteUpdate` propagate.
 */
export async function convertNoteToTemplate(noteId: string): Promise<void> {
  // Same class as `setNoteCover` (myne-md/myne#520): read-patch-write against
  // disk on a note that may be open and dirty, fired from the command palette —
  // the type-then-Cmd+K window that fits inside one autosave debounce.
  await flushBeforeFrontmatterWrite();
  const current = await noteRead(noteId);
  const marked = patchTemplateField(encoder.encode(current), TEMPLATE_FLAG_VALUE);
  await noteUpdate(noteId, decoder.decode(marked), undefined, current);
}

/**
 * Demote a template back to an ordinary note by deleting its `template:` field
 * (state D). The exact inverse of {@link convertNoteToTemplate}: a round-trip
 * touches only the `template:` line, leaving title, body, folder, `updated:` and
 * any user fields byte-preserved (no content copy, no new file). This is the
 * **non-destructive** "remove from templates" action, distinct from
 * {@link deleteTemplate} (soft-trash), and no-op-safe on a note that is not a
 * template. Rejects with the underlying IPC error.
 */
export async function convertTemplateToNote(noteId: string): Promise<void> {
  await flushBeforeFrontmatterWrite();
  const current = await noteRead(noteId);
  const demoted = patchTemplateField(encoder.encode(current), null);
  await noteUpdate(noteId, decoder.decode(demoted), undefined, current);
}

/**
 * Delete a template by **delegating to the normal note soft-trash flow**: a
 * deleted template writes the recoverable `trashed:` marker exactly like
 * deleting a note (not a hard erase, not an unflag), so it leaves
 * {@link listTemplates}, stays restorable from the Trash panel, and returns to
 * the template set with its flag intact. That keeps **delete** (destructive but
 * recoverable) distinct from {@link convertTemplateToNote} (non-destructive
 * demotion). Rejects with the underlying `trashNote` error.
 */
export async function deleteTemplate(noteId: string): Promise<void> {
  await trashNote(noteId);
}

/**
 * The canonical template enumeration the management UI (#4) and picker (#5) both
 * call: every `template: true` note, **excluding** soft-trashed templates,
 * newest-updated first. Reuses `note_list` + `loadNoteBatch` and the value-strict
 * `template:` filter ({@link templateRecords}), with no new IPC. Rejects with
 * whatever `noteList` / `loadNoteBatch` propagate.
 */
export async function listTemplates(): Promise<TitleRecord[]> {
  const ids = await noteList();
  const records = await loadNoteBatch(ids, "templates.list");
  const cache = new Map(records.map((r) => [r.noteUuid, r]));
  return templateRecords(cache);
}
