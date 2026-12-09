// @vitest-environment jsdom
//
// The home board's graph preview debounces its REBUILD behind ~900 ms of quiet
// (`src/notes/home/graphPreview.ts`), so a bulk import that writes a note every
// few hundred milliseconds costs one stage build rather than one per note.
//
// What had no test was the window itself: that two index bumps inside it adopt
// exactly ONE stage, and that the stage adopted is the LAST generation rather
// than the one that happened to schedule the timer. Both halves are load-bearing.
// A timer that fired per bump is the cost the debounce exists to remove; a timer
// that adopted the scheduling generation would leave the board showing a vault
// that no longer exists, which is the kind of staleness nobody reports as a bug.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

const h = vi.hoisted(() => {
  /** One stable note-set per index nonce, so re-renders do not re-run the
   *  effect for a reason other than the generation changing. */
  const notesByNonce = new Map<
    number,
    Array<{ noteUuid: string; title: string; folder: string | null }>
  >();
  return {
    /** The note-set each actual build was handed — the generation it saw. */
    loads: [] as string[][],
    nonce: 0,
    notesFor(nonce: number) {
      let notes = notesByNonce.get(nonce);
      if (notes === undefined) {
        notes = [{ noteUuid: `n-${nonce}`, title: `n-${nonce}`, folder: null }];
        notesByNonce.set(nonce, notes);
      }
      return notes;
    },
  };
});

vi.mock("../../src/notes/indexNonce", () => ({
  useIndexNonce: () => h.nonce,
}));

vi.mock("../../src/notes/resolverNotes", () => ({
  useLiveResolverNotes: () => h.notesFor(h.nonce),
}));

vi.mock("../../src/hooks/usePrefs", () => ({
  usePrefs: () => ({ prefs: { color_groups: [] } }),
}));

// The board draws the whole vault, tag hubs included, so the stage reads the
// same index dump the graph pane does. Stubbed at the seam, because the subject
// here is WHEN it is read and not what it answers.
vi.mock("../../src/notes/graphAdapter", () => ({
  loadWholeVaultGraph: async (
    notes: ReadonlyArray<{ noteUuid: string; title: string | null }>,
  ) => {
    h.loads.push(notes.map((n) => n.noteUuid));
    return {
      nodes: notes.map((n) => ({ id: n.noteUuid, title: n.title })),
      edges: [],
    };
  },
}));

vi.mock("../../src/notes/vaultIndices", () => ({
  tagTree: async () => [],
  byTag: async () => [],
}));

import { forgetHomeGraphStages, useGraphStage } from "../../src/notes/home/graphPreview";

beforeEach(() => {
  vi.useFakeTimers();
  h.loads.length = 0;
  h.nonce = 0;
  forgetHomeGraphStages();
});

afterEach(() => {
  cleanup();
  forgetHomeGraphStages();
  vi.useRealTimers();
});

/** Let the pending promise chain of a build run to its `setStage`. */
const settle = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
};

describe("the home graph stage debounce", () => {
  it("adopts only the LATEST generation once when two land inside 900 ms", async () => {
    const hook = renderHook(() => useGraphStage());
    await settle();
    // Nothing was on screen for the first generation, so it loads at once rather
    // than leaving the board empty for three quarters of a second.
    expect(h.loads).toEqual([["n-0"]]);
    expect(hook.result.current?.model.nodes.map((n) => n.id)).toEqual(["n-0"]);

    // Two bumps inside the quiet window, the shape a bulk generation produces.
    h.nonce = 1;
    hook.rerender();
    h.nonce = 2;
    hook.rerender();

    // Inside the window nothing is read, and the CURRENT stage stays up.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(899);
    });
    expect(h.loads).toHaveLength(1);
    expect(hook.result.current?.model.nodes.map((n) => n.id)).toEqual(["n-0"]);

    // At 900 ms: one build, for the generation that was on screen when the
    // window expired — never the one that happened to schedule the timer.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    await settle();
    expect(h.loads).toEqual([["n-0"], ["n-2"]]);
    expect(hook.result.current?.model.nodes.map((n) => n.id)).toEqual(["n-2"]);
  });
});
