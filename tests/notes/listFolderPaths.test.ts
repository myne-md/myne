// Unit tests for `src/notes/listFolderPaths.ts` after myne-md/myne#81 moved the
// note half of the derivation onto the encrypted index. What these hold: the
// picker answers from the index, it costs no note-batch decrypt, it offers the
// same folders the sidebar shows (deliberate ones included), and it re-derives
// when the index or the prefs move.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const prefsReadMock = vi.fn();

vi.mock("../../src/lib/prefs", () => ({
  prefsRead: () => prefsReadMock(),
}));

import {
  forgetFolderPaths,
  listFolderPaths,
  resolveFolderOption,
} from "../../src/notes/listFolderPaths";
import {
  forgetVaultIndicesNotes,
  type VaultNoteSummary,
} from "../../src/notes/vaultIndices";
import {
  bumpIndexNonce,
  __resetIndexNonceForTest,
} from "../../src/notes/indexNonce";
import {
  bumpPrefsNonce,
  __resetPrefsNonceForTest,
} from "../../src/notes/prefsNonce";

function note(
  noteId: string,
  folder: string | null,
  live = true,
): VaultNoteSummary {
  return {
    noteId,
    title: noteId,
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

beforeEach(() => {
  invokeMock.mockReset();
  prefsReadMock.mockReset();
  prefsReadMock.mockResolvedValue({});
  // The memo is module state; start every case from a cold cache and a cold
  // revision so the key cannot collide with the previous test's.
  forgetFolderPaths();
  forgetVaultIndicesNotes();
  __resetIndexNonceForTest();
  __resetPrefsNonceForTest();
});

afterEach(() => {
  forgetFolderPaths();
  forgetVaultIndicesNotes();
  __resetIndexNonceForTest();
  __resetPrefsNonceForTest();
});

describe("listFolderPaths: the note half comes from the index", () => {
  it("offers the folders the index reports, with no note-batch decrypt", async () => {
    invokeMock.mockResolvedValue([note("a", "Projects/"), note("b", "Projects/Deep/")]);
    const options = await listFolderPaths();
    expect(options.map((o) => o.path)).toEqual(["Projects/", "Projects/Deep/"]);
    // One index read, and never the batch command this used to call.
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("plugin:vault-indices|vault_indices_notes");
    expect(invokeMock).not.toHaveBeenCalledWith(
      "plugin:notes|note_titles_batch",
      expect.anything(),
    );
  });

  it("leaves a non-live note out, so a trashed or template note adds no folder", async () => {
    invokeMock.mockResolvedValue([
      note("a", "Live/"),
      note("b", "Trashed/", false),
      note("c", null),
    ]);
    const options = await listFolderPaths();
    expect(options.map((o) => o.path)).toEqual(["Live/"]);
  });

  it("still offers a deliberate folder that holds no notes", async () => {
    invokeMock.mockResolvedValue([]);
    prefsReadMock.mockResolvedValue({ deliberate_folders: ["Empty/"] });
    const options = await listFolderPaths();
    expect(options.map((o) => o.path)).toEqual(["Empty/"]);
  });

  it("keeps archived folders out of the pool", async () => {
    invokeMock.mockResolvedValue([note("a", "Old/"), note("b", "New/")]);
    prefsReadMock.mockResolvedValue({ archived_folders: ["Old/"] });
    const options = await listFolderPaths();
    expect(options.map((o) => o.path)).toEqual(["New/"]);
  });
});

describe("listFolderPaths: one derivation per revision", () => {
  it("answers a second caller from the memo", async () => {
    invokeMock.mockResolvedValue([note("a", "Projects/")]);
    await listFolderPaths();
    await listFolderPaths();
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("re-derives after a note is created, so a new folder appears without a reload", async () => {
    invokeMock.mockResolvedValueOnce([note("a", "Projects/")]);
    await listFolderPaths();
    // A create lands in the index and bumps the revision at its chokepoint.
    invokeMock.mockResolvedValueOnce([
      note("a", "Projects/"),
      note("b", "NewFolder/"),
    ]);
    bumpIndexNonce();
    const options = await listFolderPaths();
    expect(options.map((o) => o.path)).toEqual(["NewFolder/", "Projects/"]);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("re-derives when the prefs move, so a new deliberate folder appears", async () => {
    invokeMock.mockResolvedValue([note("a", "Projects/")]);
    await listFolderPaths();
    prefsReadMock.mockResolvedValue({ deliberate_folders: ["Later/"] });
    bumpPrefsNonce();
    const options = await listFolderPaths();
    expect(options.map((o) => o.path)).toEqual(["Later/", "Projects/"]);
    // The prefs moved but the index did not, so the note half comes from its own
    // memo: one index read for the whole case, one extra prefs read.
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(prefsReadMock).toHaveBeenCalledTimes(2);
  });

  it("retries rather than caching a failed index read", async () => {
    invokeMock.mockRejectedValueOnce({ kind: "SlotNotUnlocked" });
    await expect(listFolderPaths()).rejects.toMatchObject({ kind: "SlotNotUnlocked" });
    invokeMock.mockResolvedValueOnce([note("a", "Projects/")]);
    const options = await listFolderPaths();
    expect(options.map((o) => o.path)).toEqual(["Projects/"]);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });
});

describe("listFolderPaths: deliberate empty folders", () => {
  it("offers a deliberate folder that holds no notes", async () => {
    invokeMock.mockResolvedValue([note("n1", null)]);
    prefsReadMock.mockResolvedValue({
      deliberate_folders: ["Empty/"],
      archived_folders: [],
    });

    const out = await listFolderPaths();
    expect(out.map((o) => o.path)).toContain("Empty/");
  });

  it("offers a deliberate folder even when the vault has no notes", async () => {
    invokeMock.mockResolvedValue([]);
    prefsReadMock.mockResolvedValue({
      deliberate_folders: ["Empty/"],
      archived_folders: [],
    });

    const out = await listFolderPaths();
    expect(out.map((o) => o.path)).toContain("Empty/");
  });

  it("synthesises ancestors of a nested deliberate folder", async () => {
    invokeMock.mockResolvedValue([]);
    prefsReadMock.mockResolvedValue({
      deliberate_folders: ["Projects/Myne/"],
      archived_folders: [],
    });

    const out = (await listFolderPaths()).map((o) => o.path);
    expect(out).toContain("Projects/");
    expect(out).toContain("Projects/Myne/");
  });

  it("hides a deliberate folder that sits under an archived folder", async () => {
    invokeMock.mockResolvedValue([]);
    prefsReadMock.mockResolvedValue({
      deliberate_folders: ["Projects/"],
      archived_folders: ["Projects/"],
    });

    const out = (await listFolderPaths()).map((o) => o.path);
    expect(out).not.toContain("Projects/");
  });

  it("still returns [] when there are no notes and no deliberate folders", async () => {
    invokeMock.mockResolvedValue([]);

    const out = await listFolderPaths();
    expect(out).toEqual([]);
  });

  it("does not offer a folder whose only note is not live (myne-md/myne#828 review)", async () => {
    // The sidebar derives from LIVE notes, so a trashed/template/conflict-only
    // folder is hidden there. The picker must not offer it either, or it is the
    // mirror of the original bug.
    invokeMock.mockResolvedValue([note("n1", "Trashed/", false)]);

    const out = (await listFolderPaths()).map((o) => o.path);
    expect(out).not.toContain("Trashed/");
  });

  it("still offers a live note's folder", async () => {
    invokeMock.mockResolvedValue([note("n1", "Live/")]);

    const out = (await listFolderPaths()).map((o) => o.path);
    expect(out).toContain("Live/");
  });
});

describe("listFolderPaths: note-derived folders", () => {
  it("offers folders found on notes, labelled by depth", async () => {
    invokeMock.mockResolvedValue([note("n1", "a/b/")]);

    const out = await listFolderPaths();
    expect(out.map((o) => o.path).sort()).toEqual(["a/", "a/b/"]);
  });

  it("indents with U+2003, not U+0020 (which the picker collapses)", async () => {
    invokeMock.mockResolvedValue([note("n1", "a/b/")]);

    const out = await listFolderPaths();
    const child = out.find((o) => o.path === "a/b/");
    expect(child?.label.startsWith("\u2003")).toBe(true);
  });
});

describe("resolveFolderOption", () => {
  it("maps a case-differs stored path to the canonical option", () => {
    expect(resolveFolderOption(["Projects/"], "projects/")).toBe("Projects/");
  });

  it("returns the stored value when nothing matches", () => {
    expect(resolveFolderOption(["Projects/"], "Other/")).toBe("Other/");
  });

  it("returns empty for an empty stored value", () => {
    expect(resolveFolderOption(["Projects/"], "")).toBe("");
  });
});
