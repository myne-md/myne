// myne-md/myne#81: the note-metadata memos are dropped by ONE function, called
// from every vault-leaving path (the wiring itself is asserted by
// `scripts/check-frontend-lock-teardown.mjs`). What these cases hold is the other
// half: that the function actually empties all three memos, so a lock leaves no
// title, folder path or tag name resident.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const prefsReadMock = vi.fn();
vi.mock("../../src/lib/prefs", () => ({
  prefsRead: () => prefsReadMock(),
}));

import { clearVaultMetadataMemos } from "../../src/notes/vaultMetadataCache";
import { vaultIndicesNotes } from "../../src/notes/vaultIndices";
import { listFolderPaths } from "../../src/notes/listFolderPaths";
import { tagTree } from "../../src/notes/vaultIndices";
import { __resetIndexNonceForTest } from "../../src/notes/indexNonce";
import { __resetPrefsNonceForTest } from "../../src/notes/prefsNonce";

/** Count the reads each memo would repeat if it were NOT cleared: every cleared
 *  memo has to go back to the backend on the next call. */
async function readAll(): Promise<void> {
  await vaultIndicesNotes();
  await listFolderPaths();
  await tagTree();
}

beforeEach(() => {
  invokeMock.mockReset();
  prefsReadMock.mockReset();
  prefsReadMock.mockResolvedValue({});
  invokeMock.mockImplementation(async (cmd: string) => {
    if (cmd === "plugin:vault-indices|vault_indices_notes") {
      return [
        {
          noteId: "a",
          title: "Alpha",
          folder: "Projects/",
          live: true,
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
        },
      ];
    }
    if (cmd === "plugin:vault-indices|vault_indices_tag_tree") return [];
    return undefined;
  });
  clearVaultMetadataMemos();
  __resetIndexNonceForTest();
  __resetPrefsNonceForTest();
});

afterEach(() => {
  clearVaultMetadataMemos();
  __resetIndexNonceForTest();
  __resetPrefsNonceForTest();
});

describe("clearVaultMetadataMemos", () => {
  it("drops the note metadata memo, so the next read goes back to the index", async () => {
    await vaultIndicesNotes();
    const readsBefore = invokeMock.mock.calls.filter(
      (c) => c[0] === "plugin:vault-indices|vault_indices_notes",
    ).length;
    clearVaultMetadataMemos();
    await vaultIndicesNotes();
    const readsAfter = invokeMock.mock.calls.filter(
      (c) => c[0] === "plugin:vault-indices|vault_indices_notes",
    ).length;
    expect(readsAfter).toBe(readsBefore + 1);
  });

  it("drops the folder-path derivation", async () => {
    await listFolderPaths();
    const before = prefsReadMock.mock.calls.length;
    clearVaultMetadataMemos();
    await listFolderPaths();
    expect(prefsReadMock.mock.calls.length).toBe(before + 1);
  });

  it("drops the tag tree", async () => {
    await tagTree();
    const before = invokeMock.mock.calls.filter(
      (c) => c[0] === "plugin:vault-indices|vault_indices_tag_tree",
    ).length;
    clearVaultMetadataMemos();
    await tagTree();
    const after = invokeMock.mock.calls.filter(
      (c) => c[0] === "plugin:vault-indices|vault_indices_tag_tree",
    ).length;
    expect(after).toBe(before + 1);
  });

  it("empties all three at once, and is idempotent", async () => {
    await readAll();
    clearVaultMetadataMemos();
    clearVaultMetadataMemos();
    await readAll();
    // One extra round of reads: notes, tag tree and (through the folder
    // derivation) prefs. A memo that survived would answer without one.
    const notesReads = invokeMock.mock.calls.filter(
      (c) => c[0] === "plugin:vault-indices|vault_indices_notes",
    ).length;
    const tagReads = invokeMock.mock.calls.filter(
      (c) => c[0] === "plugin:vault-indices|vault_indices_tag_tree",
    ).length;
    expect(notesReads).toBe(2);
    expect(tagReads).toBe(2);
    expect(prefsReadMock.mock.calls.length).toBe(2);
  });

});
