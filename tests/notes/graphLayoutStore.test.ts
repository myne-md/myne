// Graph layout store: warm-start map + the serialize/hydrate roundtrip that
// backs the encrypted vault.graph persistence (Tier 3).

import { afterEach, describe, expect, it } from "vitest";
import {
  __resetGraphLayoutForTest,
  getGraphPosition,
  hasGraphLayout,
  hasSettledGraphLayout,
  hydrateGraphLayout,
  seedPositions,
  serializeGraphLayout,
  setGraphPositions,
  setGraphWarmPositions,
  settledLayoutCovers,
} from "../../src/notes/graphLayoutStore";

afterEach(() => __resetGraphLayoutForTest());

describe("graphLayoutStore", () => {
  it("stores and reads back positions", () => {
    setGraphPositions([
      { id: "a", x: 1, y: 2 },
      { id: "b", x: 3, y: 4 },
    ]);
    expect(getGraphPosition("a")).toEqual({ x: 1, y: 2 });
    expect(getGraphPosition("missing")).toBeUndefined();
    expect(hasGraphLayout()).toBe(true);
  });

  it("seedPositions returns only known ids", () => {
    setGraphPositions([{ id: "a", x: 1, y: 2 }]);
    expect(seedPositions(["a", "b"])).toEqual({ a: { x: 1, y: 2 } });
  });

  it("serialize → hydrate round-trips the positions", () => {
    setGraphPositions([
      { id: "n1", x: 12.5, y: -8 },
      { id: "n2", x: 100, y: 42 },
    ]);
    const payload = serializeGraphLayout();
    __resetGraphLayoutForTest();
    expect(hasGraphLayout()).toBe(false);
    hydrateGraphLayout(payload);
    expect(getGraphPosition("n1")).toEqual({ x: 12.5, y: -8 });
    expect(getGraphPosition("n2")).toEqual({ x: 100, y: 42 });
    // What came off disk is a FINISHED layout (the blob only ever holds one), so
    // a mount over this node set is a restore and runs nothing.
    expect(settledLayoutCovers(["n1", "n2"])).toBe(true);
  });

  it("a streamed frame seeds the next run but never counts as restored", () => {
    // The two tiers, which is the whole reason they are separate: a canvas torn
    // down MID-SETTLE must hand the next mount the arrangement on screen, and
    // that mount must still run the simulation it owes.
    setGraphPositions([{ id: "a", x: 1, y: 2 }]);
    setGraphWarmPositions([
      { id: "a", x: 9, y: 9 },
      { id: "b", x: 3, y: 4 },
    ]);
    // Warm start: the arrangement the user was looking at, not the settled one.
    expect(getGraphPosition("a")).toEqual({ x: 9, y: 9 });
    expect(seedPositions(["a", "b"])).toEqual({
      a: { x: 9, y: 9 },
      b: { x: 3, y: 4 },
    });
    // Restored: nothing, because `a`'s position is now a frame in flight too.
    expect(settledLayoutCovers(["a"])).toBe(false);
    expect(settledLayoutCovers(["a", "b"])).toBe(false);
    // A settle re-marks them, and that is what a mount may skip on.
    setGraphPositions([
      { id: "a", x: 9, y: 9 },
      { id: "b", x: 3, y: 4 },
    ]);
    expect(settledLayoutCovers(["a", "b"])).toBe(true);
  });

  it("serialize writes the settled snapshot, never a frame in flight", () => {
    setGraphPositions([{ id: "a", x: 1, y: 2 }]);
    setGraphWarmPositions([{ id: "a", x: 9, y: 9 }]);
    // The blob is read back as a finished layout, so a lock mid-settle writes the
    // arrangement the user last left settled rather than a frozen frame.
    expect(JSON.parse(serializeGraphLayout())).toEqual({
      v: 1,
      pos: [["a", 1, 2]],
    });

    __resetGraphLayoutForTest();
    setGraphWarmPositions([{ id: "b", x: 5, y: 6 }]);
    expect(hasGraphLayout()).toBe(true); // it IS an arrangement to warm-start from
    expect(hasSettledGraphLayout()).toBe(false); // and nothing to write
    expect(JSON.parse(serializeGraphLayout()).pos).toEqual([]);
  });

  it("hydrate CLEARS first (cross-vault safety)", () => {
    setGraphPositions([{ id: "vaultA-note", x: 1, y: 1 }]);
    // Hydrating vault B's payload must drop vault A's positions entirely.
    hydrateGraphLayout(JSON.stringify({ v: 1, pos: [["vaultB-note", 5, 5]] }));
    expect(getGraphPosition("vaultA-note")).toBeUndefined();
    expect(getGraphPosition("vaultB-note")).toEqual({ x: 5, y: 5 });
  });

  it("hydrate(null) clears the store", () => {
    setGraphPositions([{ id: "a", x: 1, y: 1 }]);
    hydrateGraphLayout(null);
    expect(hasGraphLayout()).toBe(false);
  });

  it("hydrate tolerates malformed payloads (→ empty, recompute)", () => {
    setGraphPositions([{ id: "a", x: 1, y: 1 }]);
    hydrateGraphLayout("not json");
    expect(hasGraphLayout()).toBe(false);
    hydrateGraphLayout(JSON.stringify({ v: 2, pos: [["a", 1, 1]] })); // wrong version
    expect(hasGraphLayout()).toBe(false);
  });

  it("hydrate drops non-finite / malformed entries", () => {
    hydrateGraphLayout(
      JSON.stringify({
        v: 1,
        pos: [
          ["ok", 1, 2],
          ["bad-nan", "x", 2],
          ["bad-short", 3],
        ],
      }),
    );
    expect(getGraphPosition("ok")).toEqual({ x: 1, y: 2 });
    expect(getGraphPosition("bad-nan")).toBeUndefined();
    expect(getGraphPosition("bad-short")).toBeUndefined();
  });
});
