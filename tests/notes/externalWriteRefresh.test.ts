import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createExternalWriteCoalescer,
  decodeNoteIdPayload,
  refreshChangedNotes,
} from "../../src/notes/externalWriteRefresh";

describe("decodeNoteIdPayload", () => {
  it("takes the string entries of an array", () => {
    expect(decodeNoteIdPayload(["a", "b"])).toEqual(["a", "b"]);
    expect(decodeNoteIdPayload(["a", 3, null, "b"])).toEqual(["a", "b"]);
  });

  it("treats non-arrays and empty arrays as no ids", () => {
    expect(decodeNoteIdPayload([])).toEqual([]);
    expect(decodeNoteIdPayload(7)).toEqual([]);
    expect(decodeNoteIdPayload(null)).toEqual([]);
    expect(decodeNoteIdPayload({ noteId: "a" })).toEqual([]);
  });
});

describe("refreshChangedNotes", () => {
  it("reindexes each id and reloads the open note once", async () => {
    const reindex = vi.fn(async () => true);
    const reloadOpenNote = vi.fn();
    const noteList = vi.fn();
    const refreshAll = vi.fn();

    await refreshChangedNotes(["a", "b"], reindex, reloadOpenNote);

    expect(reindex.mock.calls).toEqual([["a"], ["b"]]);
    expect(reloadOpenNote).toHaveBeenCalledTimes(1);
    expect(noteList).not.toHaveBeenCalled();
    expect(refreshAll).not.toHaveBeenCalled();
  });
});

describe("createExternalWriteCoalescer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flushes a burst of events in one window as one id batch", async () => {
    vi.useFakeTimers();
    const onIds = vi.fn();
    const onFull = vi.fn();
    const coalescer = createExternalWriteCoalescer({ onIds, onFull });
    for (const id of ["a", "b", "a", "c"]) coalescer.push([id]);

    await vi.advanceTimersByTimeAsync(200);

    expect(onIds).toHaveBeenCalledTimes(1);
    expect(onIds).toHaveBeenCalledWith(["a", "b", "c"]);
    expect(onFull).not.toHaveBeenCalled();
  });

  it("falls back to a full refresh for a payload-less event", async () => {
    vi.useFakeTimers();
    const onIds = vi.fn();
    const onFull = vi.fn();
    const coalescer = createExternalWriteCoalescer({ onIds, onFull });
    coalescer.push(["a"]);
    coalescer.push([]);

    await vi.advanceTimersByTimeAsync(200);

    expect(onFull).toHaveBeenCalledTimes(1);
    expect(onIds).not.toHaveBeenCalled();
  });

  it("queues one follow-up flush for events arriving mid-flush", async () => {
    vi.useFakeTimers();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onIds = vi.fn((ids: string[]) => (ids.includes("a") ? gate : undefined));
    const onFull = vi.fn();
    const coalescer = createExternalWriteCoalescer({ onIds, onFull });

    coalescer.push(["a"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(onIds).toHaveBeenCalledTimes(1);

    coalescer.push(["b"]);
    coalescer.push(["b", "c"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(onIds).toHaveBeenCalledTimes(1);

    release();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(200);

    expect(onIds).toHaveBeenCalledTimes(2);
    expect(onIds.mock.calls[1]).toEqual([["b", "c"]]);
  });

  it("drain flushes queued ids immediately without waiting for the window", async () => {
    vi.useFakeTimers();
    const onIds = vi.fn();
    const onFull = vi.fn();
    const coalescer = createExternalWriteCoalescer({ onIds, onFull });
    coalescer.push(["a"]);

    await coalescer.drain();

    expect(onIds).toHaveBeenCalledTimes(1);
    expect(onIds).toHaveBeenCalledWith(["a"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(onIds).toHaveBeenCalledTimes(1);
  });

  it("drain awaits an in-flight flush and then flushes the queued follow-up", async () => {
    vi.useFakeTimers();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onIds = vi.fn((ids: string[]) => (ids.includes("a") ? gate : undefined));
    const onFull = vi.fn();
    const coalescer = createExternalWriteCoalescer({ onIds, onFull });

    coalescer.push(["a"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(onIds).toHaveBeenCalledTimes(1);
    coalescer.push(["b"]);

    let drained = false;
    const drainPromise = coalescer.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(onIds).toHaveBeenCalledTimes(1);

    release();
    await drainPromise;
    expect(onIds).toHaveBeenCalledTimes(2);
    expect(onIds.mock.calls[1]).toEqual([["b"]]);
  });

  it("drain with nothing pending resolves without callbacks", async () => {
    vi.useFakeTimers();
    const onIds = vi.fn();
    const onFull = vi.fn();
    const coalescer = createExternalWriteCoalescer({ onIds, onFull });

    await coalescer.drain();

    expect(onIds).not.toHaveBeenCalled();
    expect(onFull).not.toHaveBeenCalled();
  });

  it("a push after drain still flushes on a later window", async () => {
    vi.useFakeTimers();
    const onIds = vi.fn();
    const onFull = vi.fn();
    const coalescer = createExternalWriteCoalescer({ onIds, onFull });
    coalescer.push(["a"]);
    await coalescer.drain();

    coalescer.push(["b"]);
    expect(onIds).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(onIds).toHaveBeenCalledTimes(2);
    expect(onIds.mock.calls[1]).toEqual([["b"]]);
  });

  it("dispose cancels a pending flush", async () => {
    vi.useFakeTimers();
    const onIds = vi.fn();
    const onFull = vi.fn();
    const coalescer = createExternalWriteCoalescer({ onIds, onFull });
    coalescer.push(["a"]);

    coalescer.dispose();
    await vi.advanceTimersByTimeAsync(1000);

    expect(onIds).not.toHaveBeenCalled();
    expect(onFull).not.toHaveBeenCalled();
  });
});
