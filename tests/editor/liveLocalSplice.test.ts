// 50 ms local-splice batching for live collaboration (issue #49 item 4).
//
// Pure batching/timing behaviour lives in the shared editor module, so this
// suite drives it with fake timers and injected policy callbacks.

import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangeSet } from "@codemirror/state";
import {
  LOCAL_SPLICE_DEBOUNCE_MS,
  LocalSpliceBatcher,
  applyChangeSetToText,
  changesToLocalSplices,
  type LocalSpliceBatcherDeps,
} from "../../editor/src/live-local-splice";

afterEach(() => {
  vi.useRealTimers();
});

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function makeBatcher(mirror: string, overrides: Partial<LocalSpliceBatcherDeps> = {}) {
  const state = { mirror };
  const { applySplices: overrideApply, fallback: overrideFallback, ...rest } = overrides;
  const applySplices = vi.fn(overrideApply ?? (async () => true));
  const fallback = vi.fn(
    overrideFallback ??
      (async (text: string) => {
        state.mirror = text;
      }),
  );
  const writeMirror = vi.fn((text: string) => {
    state.mirror = text;
  });
  const batcher = new LocalSpliceBatcher({
    readMirror: () => state.mirror,
    writeMirror,
    hash: async (text) => `h:${text}`,
    applySplices,
    fallback,
    ...rest,
  });
  return { batcher, state, applySplices, fallback, writeMirror };
}

describe("changesToLocalSplices", () => {
  it("converts a CodeMirror ChangeSet to the core from/to/insert shape", () => {
    const changes = ChangeSet.of(
      [
        { from: 0, to: 0, insert: "X" },
        { from: 3, to: 3, insert: "Y" },
      ],
      3,
    );
    expect(changesToLocalSplices(changes)).toEqual([
      { from: 0, to: 0, insert: "X" },
      { from: 3, to: 3, insert: "Y" },
    ]);
    expect(applyChangeSetToText("abc", changes)).toBe("XabcY");
  });
});

describe("LocalSpliceBatcher", () => {
  it("composes changes and flushes once after the 50 ms trailing window", async () => {
    vi.useFakeTimers();
    const { batcher, state, applySplices, writeMirror } = makeBatcher("abc");
    batcher.push(ChangeSet.of({ from: 0, to: 0, insert: "X" }, 3));
    batcher.push(ChangeSet.of({ from: 4, to: 4, insert: "Y" }, 4));

    await vi.advanceTimersByTimeAsync(LOCAL_SPLICE_DEBOUNCE_MS - 1);
    expect(applySplices).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await drainMicrotasks();

    expect(applySplices).toHaveBeenCalledTimes(1);
    expect(applySplices).toHaveBeenCalledWith(
      [
        { from: 0, to: 0, insert: "X" },
        { from: 3, to: 3, insert: "Y" },
      ],
      "h:abc",
    );
    expect(writeMirror).toHaveBeenCalledWith("XabcY");
    expect(state.mirror).toBe("XabcY");
  });

  it("merges changes arriving while an apply is in flight into the next batch", async () => {
    vi.useFakeTimers();
    const resolvers: (() => void)[] = [];
    const { batcher, state, applySplices } = makeBatcher("abc", {
      applySplices: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolvers.push(() => resolve(true));
          }),
      ),
    });
    batcher.push(ChangeSet.of({ from: 0, to: 0, insert: "X" }, 3));
    await vi.advanceTimersByTimeAsync(LOCAL_SPLICE_DEBOUNCE_MS);
    await drainMicrotasks();
    expect(applySplices).toHaveBeenCalledTimes(1);

    // Typing during the in-flight apply accumulates for the next batch.
    batcher.push(ChangeSet.of({ from: 0, to: 0, insert: "Z" }, 4));
    await vi.advanceTimersByTimeAsync(LOCAL_SPLICE_DEBOUNCE_MS);
    await drainMicrotasks();
    expect(applySplices).toHaveBeenCalledTimes(1);

    resolvers[0]();
    await drainMicrotasks();
    expect(state.mirror).toBe("Xabc");
    expect(applySplices).toHaveBeenCalledTimes(2);
    expect(applySplices).toHaveBeenNthCalledWith(
      2,
      [{ from: 0, to: 0, insert: "Z" }],
      "h:Xabc",
    );
    resolvers[1]();
    await drainMicrotasks();
    expect(state.mirror).toBe("ZXabc");
  });

  it("falls back to the full markdown path on BaseMismatch", async () => {
    vi.useFakeTimers();
    const applySplices = vi.fn(async () => {
      throw { kind: "BaseMismatch" };
    });
    const { batcher, state, fallback, writeMirror } = makeBatcher("abc", { applySplices });
    batcher.push(ChangeSet.of({ from: 0, to: 0, insert: "X" }, 3));
    await vi.advanceTimersByTimeAsync(LOCAL_SPLICE_DEBOUNCE_MS);
    await drainMicrotasks();

    expect(fallback).toHaveBeenCalledWith("Xabc", "abc");
    expect(writeMirror).not.toHaveBeenCalled();
    expect(state.mirror).toBe("Xabc");
  });

  it("drops the batch on NotOpen without touching the mirror", async () => {
    vi.useFakeTimers();
    const applySplices = vi.fn(async () => false);
    const { batcher, state, fallback, writeMirror } = makeBatcher("abc", { applySplices });
    batcher.push(ChangeSet.of({ from: 0, to: 0, insert: "X" }, 3));
    await vi.advanceTimersByTimeAsync(LOCAL_SPLICE_DEBOUNCE_MS);
    await drainMicrotasks();

    expect(fallback).not.toHaveBeenCalled();
    expect(writeMirror).not.toHaveBeenCalled();
    expect(state.mirror).toBe("abc");
  });

  it("dispose cancels a pending timer without applying", async () => {
    vi.useFakeTimers();
    const { batcher, applySplices } = makeBatcher("abc");
    batcher.push(ChangeSet.of({ from: 0, to: 0, insert: "X" }, 3));
    batcher.dispose();
    await vi.advanceTimersByTimeAsync(LOCAL_SPLICE_DEBOUNCE_MS * 2);
    expect(applySplices).not.toHaveBeenCalled();
  });
});
