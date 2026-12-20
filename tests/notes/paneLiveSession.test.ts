// PaneView's per-effect live-session ownership.
//
// These use the same small seam the pane uses. In particular, no note-read
// promise gates `release`: a failed or cancelled load cannot strand the outgoing
// note's registry entry.

import { describe, expect, it, vi } from "vitest";
import {
  openPaneLiveSession,
  type PaneLiveSessionHost,
} from "../../src/notes/paneLiveSession";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function host(overrides: Partial<PaneLiveSessionHost> = {}) {
  return {
    open: vi.fn<(noteId: string) => Promise<void>>().mockResolvedValue(undefined),
    close: vi.fn<(noteId: string) => Promise<void>>().mockResolvedValue(undefined),
    flushOutgoing: vi.fn<() => Promise<void> | undefined>().mockResolvedValue(undefined),
    afterClose: vi.fn<(noteId: string) => void>(),
    ...overrides,
  };
}

describe("PaneView live-session ownership", () => {
  it("flushes the outgoing editor before closing the captured open id", async () => {
    const flushing = deferred();
    const calls: string[] = [];
    const h = host({
      close: vi.fn(async (noteId: string) => {
        calls.push(`close:${noteId}`);
      }),
      flushOutgoing: vi.fn(() => {
        calls.push("flush");
        return flushing.promise;
      }),
      afterClose: vi.fn((noteId: string) => calls.push(`after:${noteId}`)),
    });
    const session = openPaneLiveSession("note-A", h);
    session.release();
    session.release();

    expect(h.flushOutgoing).toHaveBeenCalledTimes(1);
    expect(h.close).not.toHaveBeenCalled();
    flushing.resolve();
    await flushing.promise;
    await Promise.resolve();

    expect(calls).toEqual(["flush", "close:note-A", "after:note-A"]);
    expect(h.open).toHaveBeenCalledWith("note-A");
  });

  it("releases without waiting for the note open/read path to succeed", async () => {
    const opening = deferred();
    const h = host({ open: vi.fn(() => opening.promise) });
    const session = openPaneLiveSession("cancelled-note", h);

    // Models a note load cancelled while the open is still unsettled. Release
    // itself waits only for autosave; the shared policy coordinates open/close.
    session.release();
    await Promise.resolve();
    await Promise.resolve();

    expect(h.close).toHaveBeenCalledWith("cancelled-note");
    expect(h.afterClose).toHaveBeenCalledWith("cancelled-note");
    opening.resolve();
    await session.opened;
  });

  it("still releases when autosave fails, leaving flush recovery to close policy", async () => {
    const h = host({
      flushOutgoing: vi.fn().mockRejectedValue(new Error("editor save failed")),
    });
    const session = openPaneLiveSession("note-A", h);
    session.release();
    await Promise.resolve();
    await Promise.resolve();

    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.close).toHaveBeenCalledWith("note-A");
  });

  it("closes immediately when no autosave hook is mounted", () => {
    const h = host({ flushOutgoing: vi.fn(() => undefined) });
    const session = openPaneLiveSession("note-A", h);
    session.release();

    expect(h.close).toHaveBeenCalledWith("note-A");
    expect(h.afterClose).toHaveBeenCalledWith("note-A");
  });

  it("handles null and repeated switch/unmount releases with no wrong or double close", async () => {
    const h = host();
    const empty = openPaneLiveSession(null, h);
    empty.release();
    expect(h.open).not.toHaveBeenCalled();
    expect(h.flushOutgoing).not.toHaveBeenCalled();

    const first = openPaneLiveSession("note-A", h);
    first.release(); // switch away (or a failed incoming load elsewhere)
    first.release(); // an overlapping cleanup cannot release the same hold twice
    const second = openPaneLiveSession("note-B", h);
    second.release(); // unmount
    await Promise.resolve();
    await Promise.resolve();

    expect(h.open).toHaveBeenCalledTimes(2);
    expect(h.open).toHaveBeenNthCalledWith(1, "note-A");
    expect(h.open).toHaveBeenNthCalledWith(2, "note-B");
    expect(h.close).toHaveBeenCalledTimes(2);
    expect(h.close).toHaveBeenNthCalledWith(1, "note-A");
    expect(h.close).toHaveBeenNthCalledWith(2, "note-B");
    expect(h.afterClose).toHaveBeenCalledTimes(2);
    expect(h.afterClose).toHaveBeenNthCalledWith(1, "note-A");
    expect(h.afterClose).toHaveBeenNthCalledWith(2, "note-B");
  });
});
