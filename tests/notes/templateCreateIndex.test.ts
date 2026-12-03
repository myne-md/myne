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
// agent reads. `failApplies` is the swallowed failure, made deliberate.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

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

beforeEach(() => {
  invokeMock.mockReset();
  forgetVaultIndicesNotes();
  __resetIndexNonceForTest();
  index = { records: new Map(), failApplies: 0, attempts: 0 };
  minted = 0;

  invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
    switch (cmd) {
      case "plugin:notes|note_create":
        minted += 1;
        // The host's `note_create` upserts the SEARCH index and nothing else, so
        // nothing lands in vault-indices here. Only `vault_indices_apply` does.
        return Promise.resolve(`0198c0de-0000-7000-8000-${String(minted).padStart(12, "0")}`);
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

describe("createTemplate: a record that never lands is a surfaced failure", () => {
  it("rejects with IndexRecordMissing when the index never gains the note", async () => {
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

    // And the note itself was still minted: the failure is about the record, not
    // about the note, and `note_create` is not rolled back.
    expect(minted).toBe(1);
  });
});
