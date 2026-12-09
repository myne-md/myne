// Mobile's read of the persisted index's per-note summaries
// (`mobile/src/lib/vault-indices.ts`). The metadata-first note list reads this
// instead of decrypting bodies, so the two properties that matter are pinned
// here: the read is memoized per revision, and every mutation the client
// performs invalidates it.

import { beforeEach, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => ({
  invoke: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => []),
}));

vi.mock("../src/platform/core", () => ({ invoke: seam.invoke }));

import {
  forgetVaultIndicesNotes,
  vaultIndicesApply,
  vaultIndicesApplyBatch,
  vaultIndicesNotes,
  vaultIndicesRemove,
  type IndexRecord,
  type VaultNoteSummary,
} from "../src/lib/vault-indices";

const NOTES = "plugin:vault-indices|vault_indices_notes";

const notesCalls = () => seam.invoke.mock.calls.filter((c) => c[0] === NOTES);

function summary(noteId: string): VaultNoteSummary {
  return {
    noteId,
    title: `Title ${noteId}`,
    folder: null,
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
    tags: [{ folded: "area", display: "Area" }],
  };
}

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
  forgetVaultIndicesNotes();
  seam.invoke.mockReset();
  seam.invoke.mockImplementation(async () => []);
});

describe("vaultIndicesNotes", () => {
  it("invokes the summaries command with no payload", async () => {
    await vaultIndicesNotes();
    expect(seam.invoke).toHaveBeenCalledTimes(1);
    expect(seam.invoke.mock.calls[0]).toEqual([NOTES]);
  });

  it("returns the rows the host answers", async () => {
    const rows = [summary("n1"), summary("n2")];
    seam.invoke.mockResolvedValue(rows);
    expect(await vaultIndicesNotes()).toEqual(rows);
  });

  it("reuses the memo while the revision is unchanged", async () => {
    await vaultIndicesNotes();
    await vaultIndicesNotes();
    expect(notesCalls()).toHaveLength(1);
  });

  it("re-invokes after an apply bumps the revision", async () => {
    await vaultIndicesNotes();
    await vaultIndicesApply(record("n1"));
    await vaultIndicesNotes();
    expect(notesCalls()).toHaveLength(2);
  });

  it("sends the display markers with an apply, so a summary is not all-live", async () => {
    const r = record("n1");
    r.flags = { ...r.flags, trashed: "2026-12-02T09:30:00Z", kind: "event", updated: 1_766_000_000_000 };
    await vaultIndicesApply(r);
    const call = seam.invoke.mock.calls.find((c) => c[0] === "plugin:vault-indices|vault_indices_apply");
    expect(call?.[1]).toMatchObject({
      flags: { trashed: "2026-12-02T09:30:00Z", kind: "event", updated: 1_766_000_000_000 },
    });
  });

  it("re-invokes after a batch chunk or a remove bumps the revision", async () => {
    await vaultIndicesNotes();
    await vaultIndicesApplyBatch([record("n1"), record("n2")]);
    await vaultIndicesNotes();
    expect(notesCalls()).toHaveLength(2);

    await vaultIndicesRemove("n1");
    await vaultIndicesNotes();
    expect(notesCalls()).toHaveLength(3);
  });

  it("re-invokes after the cache is forgotten", async () => {
    await vaultIndicesNotes();
    forgetVaultIndicesNotes();
    await vaultIndicesNotes();
    expect(notesCalls()).toHaveLength(2);
  });

  it("reads a non-array answer as an empty list instead of throwing", async () => {
    for (const answer of [undefined, null, "not rows", { rows: [] }]) {
      forgetVaultIndicesNotes();
      seam.invoke.mockResolvedValueOnce(answer);
      expect(await vaultIndicesNotes()).toEqual([]);
    }
  });
});
