// The two whole-vault picker reads (`[[##` and `[[^^`) are cached per index
// generation (`mobile/src/lib/vault-indices.ts`). The cache is what lets the
// picker coexist with a store that is mutated in place, but it is only correct
// while every mutation advances the generation: an apply that leaves the cached
// promise in place is exactly the stale row set `vault-pickers.flow.ts` caught,
// where the index held the new heading and the picker still read the boot set.
//
// The rejected-read arm is separate and load-bearing: `EditorFlow` retries a
// refused picker read against the SAME generation. Caching the rejection would
// turn that retry budget into four reads of one already-rejected promise.

import { beforeEach, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => ({
  invoke: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => []),
}));

vi.mock("../src/platform/core", () => ({ invoke: seam.invoke }));

import {
  forgetVaultIndicesPickerRows,
  vaultIndicesApply,
  vaultIndicesApplyBatch,
  vaultIndicesBlockAnchors,
  vaultIndicesHeadings,
  vaultIndicesRemove,
  type IndexRecord,
} from "../src/lib/vault-indices";

const HEADINGS = "plugin:vault-indices|vault_indices_headings";
const ANCHORS = "plugin:vault-indices|vault_indices_block_anchors";

const calls = (command: string) =>
  seam.invoke.mock.calls.filter((call) => call[0] === command);

function record(noteId: string): IndexRecord {
  return {
    noteId,
    title: `Title ${noteId}`,
    folder: null,
    titleKey: null,
    wikilinks: [],
    tags: [],
    flags: {
      trashed: null,
      deleted: null,
      archived: null,
      folderIndex: false,
      conflict: false,
      conflictOf: null,
      hasSource: false,
      kind: null,
      done: null,
      updated: null,
    },
    properties: [],
    tasks: [],
    blockAnchors: [],
    headings: [],
    live: true,
    grantable: true,
    template: false,
  };
}

beforeEach(() => {
  forgetVaultIndicesPickerRows();
  seam.invoke.mockReset();
  seam.invoke.mockImplementation(async () => []);
});

describe("picker read cache", () => {
  it("reuses a read while the index generation is unchanged", async () => {
    const rows = [{ noteId: "n1", text: "Hedefler", level: 2 }];
    seam.invoke.mockImplementation(async (cmd: string) => (cmd === HEADINGS ? rows : []));

    expect(await vaultIndicesHeadings()).toEqual(rows);
    expect(await vaultIndicesHeadings()).toEqual(rows);
    expect(calls(HEADINGS)).toHaveLength(1);
  });

  it("re-reads headings after an apply advances the generation", async () => {
    let rows = [{ noteId: "n1", text: "Hedefler", level: 2 }];
    seam.invoke.mockImplementation(async (cmd: string) => (cmd === HEADINGS ? rows : []));

    expect(await vaultIndicesHeadings()).toEqual([{ noteId: "n1", text: "Hedefler", level: 2 }]);
    rows = [...rows, { noteId: "n1", text: "Yepyeni baslik", level: 2 }];
    await vaultIndicesApply(record("n1"));

    expect(await vaultIndicesHeadings()).toEqual(rows);
    expect(calls(HEADINGS)).toHaveLength(2);
  });

  it("re-reads block anchors after a batch apply or a remove advances the generation", async () => {
    seam.invoke.mockImplementation(async (cmd: string) =>
      cmd === ANCHORS ? [{ noteId: "n1", noteTitle: "T", noteFolder: null, blockId: "b1", preview: "p" }] : [],
    );

    await vaultIndicesBlockAnchors();
    await vaultIndicesApplyBatch([record("n1"), record("n2")]);
    await vaultIndicesBlockAnchors();
    expect(calls(ANCHORS)).toHaveLength(2);

    await vaultIndicesRemove("n1");
    await vaultIndicesBlockAnchors();
    expect(calls(ANCHORS)).toHaveLength(3);
  });

  it("does not cache a refused read, so the retry re-issues it", async () => {
    seam.invoke.mockRejectedValueOnce({ kind: "slot_not_unlocked" });
    await expect(vaultIndicesHeadings()).rejects.toEqual({ kind: "slot_not_unlocked" });

    const rows = [{ noteId: "n1", text: "Hedefler", level: 2 }];
    seam.invoke.mockResolvedValue(rows);
    expect(await vaultIndicesHeadings()).toEqual(rows);
    expect(calls(HEADINGS)).toHaveLength(2);
  });
});
