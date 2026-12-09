// The DESKTOP binding of the shared layout persistence: the desktop seam it
// injects, the one `vault.graph` read per unlock session (concurrent callers,
// i.e. React StrictMode's double mount, share it), and a flush that writes the
// settled snapshot rather than whatever frame was on screen.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/platform/core", () => ({ invoke: invokeMock }));

import {
  __resetGraphLayoutPersistForTest,
  ensureGraphLayoutHydrated,
  flushGraphLayoutNow,
  resetGraphLayoutOnLock,
  scheduleGraphLayoutFlush,
} from "../../src/notes/graphLayoutPersist";
import {
  __resetGraphLayoutForTest,
  getGraphPosition,
  hasGraphLayout,
  setGraphPositions,
  setGraphWarmPositions,
} from "../../src/notes/graphLayoutStore";

beforeEach(() => {
  invokeMock.mockReset();
});

afterEach(() => {
  __resetGraphLayoutPersistForTest();
  __resetGraphLayoutForTest();
});

describe("ensureGraphLayoutHydrated", () => {
  it("reads the blob once per session; remounts are store-served", async () => {
    invokeMock.mockResolvedValue(JSON.stringify({ v: 1, pos: [["n1", 5, 6]] }));
    expect(await ensureGraphLayoutHydrated()).toBe(true);
    expect(getGraphPosition("n1")).toEqual({ x: 5, y: 6 });
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Second mount: no IPC, and in-memory positions newer than disk survive.
    setGraphPositions([{ id: "n1", x: 99, y: 99 }]);
    expect(await ensureGraphLayoutHydrated()).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(getGraphPosition("n1")).toEqual({ x: 99, y: 99 });
  });

  it("collapses a read failure to empty-store (§9.19.4), not an error", async () => {
    invokeMock.mockRejectedValue(new Error("slot locked"));
    expect(await ensureGraphLayoutHydrated()).toBe(false);
    expect(hasGraphLayout()).toBe(false);
  });

  it("lock reset re-arms the latch for the next session", async () => {
    invokeMock.mockResolvedValue(null);
    await ensureGraphLayoutHydrated();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    resetGraphLayoutOnLock();
    invokeMock.mockResolvedValue(JSON.stringify({ v: 1, pos: [["n2", 1, 2]] }));
    expect(await ensureGraphLayoutHydrated()).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(getGraphPosition("n2")).toEqual({ x: 1, y: 2 });
  });
});

describe("flush", () => {
  /** Every `graph_layout_write` the module issued, as its parsed payload. */
  const writes = () =>
    invokeMock.mock.calls
      .filter((c) => c[0] === "plugin:graph-layout|graph_layout_write")
      .map((c) => JSON.parse((c[1] as { payload: string }).payload) as unknown);

  it("writes the settled snapshot, and only once", async () => {
    vi.useFakeTimers();
    try {
      invokeMock.mockResolvedValue(undefined);
      setGraphPositions([{ id: "a", x: 1, y: 2 }]);
      scheduleGraphLayoutFlush();
      scheduleGraphLayoutFlush();
      scheduleGraphLayoutFlush();
      await vi.advanceTimersByTimeAsync(900);
      expect(writes()).toEqual([{ v: 1, pos: [["a", 1, 2]] }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes NOTHING when only in-progress frames ever arrived", async () => {
    // The shared module's half of the mid-settle finding: a teardown (or a lock)
    // that only ever saw streamed frames must not write them to `vault.graph` as
    // a finished layout, and must not blank a good blob with an empty payload.
    vi.useFakeTimers();
    try {
      invokeMock.mockResolvedValue(undefined);
      setGraphWarmPositions([{ id: "a", x: 1, y: 2 }]);
      scheduleGraphLayoutFlush();
      await vi.advanceTimersByTimeAsync(900);
      await flushGraphLayoutNow();
      expect(writes()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
