// Unit tests for the note-metadata answer memo in `src/notes/vaultIndices.ts`
// (myne-md/myne#81). The point of these is the memo's contract: one read per
// index revision, no patching, a rejection that is retried rather than cached,
// and a way to forget everything at lock.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import {
  forgetVaultIndicesNotes,
  vaultIndicesNotes,
  type VaultNoteSummary,
} from "../../src/notes/vaultIndices";
import { bumpIndexNonce, __resetIndexNonceForTest } from "../../src/notes/indexNonce";

function summary(
  noteId: string,
  title: string | null,
  folder: string | null,
  live: boolean,
): VaultNoteSummary {
  return {
    noteId,
    title,
    folder,
    live,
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
    updated: null,
    tags: [],
  };
}

const rows: VaultNoteSummary[] = [
  summary("a", "Alpha", null, true),
  summary("b", "Beta", "X/", false),
];

beforeEach(() => {
  invokeMock.mockReset();
  forgetVaultIndicesNotes();
  __resetIndexNonceForTest();
});

afterEach(() => {
  invokeMock.mockReset();
  forgetVaultIndicesNotes();
  __resetIndexNonceForTest();
});

describe("vaultIndicesNotes: one read per revision", () => {
  it("answers two readers inside one revision from a single invocation", async () => {
    invokeMock.mockResolvedValue(rows);
    const first = await vaultIndicesNotes();
    const second = await vaultIndicesNotes();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith(
      "plugin:vault-indices|vault_indices_notes",
    );
    expect(second).toBe(first);
  });

  it("re-reads after the index revision moves", async () => {
    invokeMock.mockResolvedValue(rows);
    await vaultIndicesNotes();
    bumpIndexNonce();
    await vaultIndicesNotes();
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("shares one in-flight read between concurrent callers", async () => {
    invokeMock.mockResolvedValue(rows);
    const [a, b] = await Promise.all([vaultIndicesNotes(), vaultIndicesNotes()]);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });
});

describe("vaultIndicesNotes: the memo holds an answer, never state", () => {
  it("adds nothing on a later read that the index did not answer", async () => {
    invokeMock.mockResolvedValueOnce(rows);
    invokeMock.mockResolvedValueOnce([rows[0]]);
    const first = await vaultIndicesNotes();
    bumpIndexNonce();
    const second = await vaultIndicesNotes();
    expect(first).toHaveLength(2);
    // The second answer came wholly from the backend; nothing was merged in
    // from the first, which is the difference between an answer cache and a
    // patched mirror.
    expect(second).toHaveLength(1);
    expect(second[0].noteId).toBe("a");
  });

  it("drops everything when the lock teardown forgets the memo", async () => {
    invokeMock.mockResolvedValue(rows);
    await vaultIndicesNotes();
    forgetVaultIndicesNotes();
    await vaultIndicesNotes();
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });
});

describe("vaultIndicesNotes: an absent answer reads as an empty list", () => {
  // Found by CI rather than locally (myne-md/myne#81): a host that answers nothing
  // for the command, which is what a mock without that arm and a window without the
  // grant both do, used to hand `undefined` to every caller that iterates the result.
  it.each([null, undefined])("coerces %s to []", async (answer) => {
    invokeMock.mockResolvedValueOnce(answer);
    await expect(vaultIndicesNotes()).resolves.toEqual([]);
  });
});

describe("vaultIndicesNotes: a failed read is retried, not replayed", () => {
  it("clears the memo when the read rejects", async () => {
    invokeMock.mockRejectedValueOnce({ kind: "SlotNotUnlocked" });
    await expect(vaultIndicesNotes()).rejects.toMatchObject({
      kind: "SlotNotUnlocked",
    });
    invokeMock.mockResolvedValueOnce(rows);
    const recovered = await vaultIndicesNotes();
    expect(recovered).toEqual(rows);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });
});
