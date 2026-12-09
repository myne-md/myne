// The desktop layout persistence latch: one `vault.graph` read per unlock
// session, and concurrent callers (React StrictMode's double mount) share it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/platform/core", () => ({ invoke: invokeMock }));

import {
  __resetGraphLayoutPersistForTest,
  ensureGraphLayoutHydrated,
  resetGraphLayoutOnLock,
} from "../../src/notes/graphLayoutPersist";
import {
  __resetGraphLayoutForTest,
  getGraphPosition,
  hasGraphLayout,
  setGraphPositions,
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
