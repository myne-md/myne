// `createTemplate` must not resolve before the template's vault-indices record
// EXISTS (ag10).
//
// # The failure these tests are the regression for
//
// A template note is the one note in the vault that may never be edited again.
// Its only vault-indices write is the fire-and-forget `void reindexNoteFromBody`
// in `noteCreate`, whose failure is swallowed inside `reindexNoteFromBody`'s own
// catch. An ordinary note gets a second chance: the first autosave reindexes it
// (`useAutosave`). A template does not, so a template whose one apply failed is
// invisible to the index for the rest of the session.
//
// The agent's `set_setting` resolves a template title against a snapshot taken
// when the run starts (`host_commands.rs`, `indices.snapshot()`), so an absent
// record makes `resolve_template_ref` answer `Unresolved` and the run ends with
// an empty proposal: no review card, and ag10 times out on a 30-second wait with
// no clue in it. So the create path is where this is fixed, and the assertion
// is the one the agent's reader makes: the note is in `vaultIndicesNotes()` by
// the time `createTemplate` resolves.
//
// The store below is the real shape of the host: `note_create` writes the SEARCH
// index only, and `vault_indices_apply` is what puts a record in the index the
// agent reads. `failApplies` is the swallowed failure, made deliberate. `disk`
// is the note text itself, because a create that fails after `note_create`
// returned has already put bytes there and what happens to them is half the
// contract (D8).
//
// # Why a failed create must leave nothing in the live list
//
// `note_create` persists the note BEFORE the record is verified, so a rejection
// at the deadline arrives with a real note already on disk. `TemplatesManager`
// reads any rejection from `createTemplate` as "nothing was created": it keeps
// the list it had and shows the retryable copy. So a bare rejection left a live
// template behind and the retry minted a second one. `createTemplate` now trashes
// the note it wrote before it rejects, and says so with the note's id when even
// that fails.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { readTemplateFromFmBody, readTitleFromFmBody, readTrashedFromFmBody } from "../../src/dialect";
import { createTemplate } from "../../src/notes/templates";
import {
  forgetVaultIndicesNotes,
  vaultIndicesNotes,
  type VaultNoteSummary,
} from "../../src/notes/vaultIndices";
import { __resetIndexNonceForTest } from "../../src/notes/indexNonce";

/** What one `vault_indices_apply` sends, as far as the index record needs it. */
interface Applied {
  noteId: string;
  title: string | null;
  template: boolean;
}

interface FakeIndex {
  /** Records the index holds, by note id. */
  readonly records: Map<string, Applied>;
  /** How many applies fail before one lands. */
  failApplies: number;
  /** Applies attempted, successful or not. */
  attempts: number;
}

let index: FakeIndex;
let minted: number;
/** The note text on the fake disk. A create writes here, and so does the
 *  compensating trash, through the same `note_read` / `note_update` pair the
 *  real `trashNote` uses. */
let disk: Map<string, string>;
/** How many `note_update` writes fail, so the rollback's own failure can be a
 *  case rather than an assumption. */
let failWrites: number;

beforeEach(() => {
  invokeMock.mockReset();
  forgetVaultIndicesNotes();
  __resetIndexNonceForTest();
  index = { records: new Map(), failApplies: 0, attempts: 0 };
  minted = 0;
  disk = new Map();
  failWrites = 0;

  invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
    switch (cmd) {
      case "plugin:notes|note_create": {
        minted += 1;
        const noteId = `0198c0de-0000-7000-8000-${String(minted).padStart(12, "0")}`;
        disk.set(noteId, (args as { plaintext: string }).plaintext);
        // The host's `note_create` upserts the SEARCH index and nothing else, so
        // nothing lands in vault-indices here. Only `vault_indices_apply` does.
        return Promise.resolve(noteId);
      }
      case "plugin:notes|note_read":
        return Promise.resolve(disk.get((args as { noteId: string }).noteId) ?? "");
      case "plugin:notes|note_update": {
        if (failWrites > 0) {
          failWrites -= 1;
          return Promise.reject(new Error("write failed"));
        }
        const write = args as { noteId: string; plaintext: string };
        disk.set(write.noteId, write.plaintext);
        return Promise.resolve(undefined);
      }
      case "plugin:vault-indices|vault_indices_apply": {
        index.attempts += 1;
        if (index.failApplies > 0) {
          index.failApplies -= 1;
          return Promise.reject(new Error("slot unavailable"));
        }
        const applied = args as unknown as Applied;
        index.records.set(applied.noteId, applied);
        return Promise.resolve(undefined);
      }
      case "plugin:vault-indices|vault_indices_notes":
        return Promise.resolve(rows());
      case "plugin:attachments|attachment_refs_apply":
        return Promise.resolve(undefined);
      default:
        return Promise.reject(new Error(`unexpected command ${cmd}`));
    }
  });
});

afterEach(() => {
  invokeMock.mockReset();
  forgetVaultIndicesNotes();
  __resetIndexNonceForTest();
  vi.useRealTimers();
});

function rows(): VaultNoteSummary[] {
  return [...index.records.values()].map((r) => ({
    noteId: r.noteId,
    title: r.title,
    folder: null,
    live: true,
    trashed: null,
    deleted: null,
    archived: null,
    template: r.template,
    folderIndex: false,
    conflict: false,
    conflictOf: null,
    hasSource: false,
    kind: null,
    done: null,
    updated: null,
    tags: [],
  }));
}

describe("createTemplate: the index record lands with the create", () => {
  it("resolves only once the note is in the snapshot the agent reads", async () => {
    // The bug, made deliberate: the first apply fails and nothing retries it,
    // because a template note is never edited afterwards.
    index.failApplies = 1;

    const { id, visibleAtResolve } = await createTemplate("Weekly", "").then(
      async (noteId) => ({ id: noteId, visibleAtResolve: await vaultIndicesNotes() }),
    );

    const record = visibleAtResolve.find((r) => r.noteId === id);
    expect(
      record,
      "the template's record must exist by the time createTemplate resolves",
    ).toBeDefined();
    expect(record?.template, "and it must carry the template flag").toBe(true);
    expect(record?.title).toBe("Weekly");
    // The retry is what landed it: proof this went through the repair path and
    // not through a store that happened to be warm.
    expect(index.attempts).toBeGreaterThan(1);
  });

  it("does not cost an extra apply when the first one lands", async () => {
    const id = await createTemplate("Meeting", "# Agenda\n");
    expect(index.attempts).toBe(1);
    expect(index.records.get(id)?.template).toBe(true);
    await expect(vaultIndicesNotes()).resolves.toHaveLength(1);
  });
});

/** The one note the fake vault holds, as its id. */
function onlyNoteId(): string {
  const ids = [...disk.keys()];
  expect(ids, "one note, minted once").toHaveLength(1);
  return ids[0] ?? "";
}

const MINTED_ONCE = "0198c0de-0000-7000-8000-000000000001";

describe("createTemplate: a record that never lands leaves nothing live behind", () => {
  it("rejects with IndexRecordMissing and trashes the note it had already written", async () => {
    // Every apply fails, which is the shape the swallow hides. The create must
    // not resolve: a template nobody can reference is worse than a visible error.
    index.failApplies = Number.POSITIVE_INFINITY;
    vi.useFakeTimers();

    const pending = createTemplate("Weekly", "");
    const settled = expect(pending).rejects.toMatchObject({ code: "IndexRecordMissing" });
    // Past every retry and the deadline, so the bounded wait gives up.
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
    expect(index.records.size).toBe(0);

    // The note was minted, and the create then took it back. That is the half
    // the manager depends on: it answers a rejection with "nothing was
    // created" and a retry, so a note left live here is the duplicate the retry
    // mints (D8). `listTemplates` keeps a record only while `trashed == null`
    // (`isListedTemplate`, editor/src/host/notes/selectors.ts:136).
    expect(minted).toBe(1);
    const text = disk.get(onlyNoteId()) ?? "";
    expect(
      readTrashedFromFmBody(text),
      "the note is in the Trash, so the live template list is unchanged",
    ).not.toBeNull();
    // Recoverable rather than lost: the trash preserves the flag, so a restore
    // puts a template back in the template set instead of an untitled note.
    expect(readTemplateFromFmBody(text)).toBe(true);
    expect(readTitleFromFmBody(text)).toBe("Weekly");
  });

  it("says the note exists, with its id, when the trash fails too", async () => {
    // A rejection that pretends nothing was created is only true while the
    // rollback works. When it does not, the error has to name the note.
    index.failApplies = Number.POSITIVE_INFINITY;
    failWrites = 1;
    vi.useFakeTimers();

    const captured = createTemplate("Weekly", "").catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = (await captured) as { code?: string; noteId?: string; message: string };

    expect(err.code).toBe("TemplateNoteLeftBehind");
    expect(err.noteId).toBe(MINTED_ONCE);
    expect(err.message).toContain(MINTED_ONCE);
    // And the disk backs the message up: the note is still there, untrashed.
    expect(readTrashedFromFmBody(disk.get(MINTED_ONCE) ?? "")).toBeNull();
  });
});
