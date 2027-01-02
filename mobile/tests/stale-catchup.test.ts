import { describe, expect, it } from "vitest";
import { STALE_CATCHUP_SLICE, runSlicedCatchup } from "../src/lib/stale-catchup";

const ids = (count: number): string[] => Array.from({ length: count }, (_, i) => `n${i}`);

describe("runSlicedCatchup", () => {
  it("runs 40 ids in slices of 16, 16, 8 in order and awaits each slice", async () => {
    const slices: string[][] = [];
    const events: string[] = [];
    await runSlicedCatchup({
      ids: ids(40),
      isCancelled: () => false,
      isPaused: () => false,
      yieldTurn: async () => {},
      waitWhilePaused: async () => {},
      runSlice: async (chunk) => {
        events.push(`start:${chunk[0]}`);
        slices.push(chunk);
        await Promise.resolve();
        events.push(`end:${chunk[chunk.length - 1]}`);
      },
    });

    expect(STALE_CATCHUP_SLICE).toBe(16);
    expect(slices.map((slice) => slice.length)).toEqual([16, 16, 8]);
    expect(slices.flat()).toEqual(ids(40));
    expect(events).toEqual([
      "start:n0",
      "end:n15",
      "start:n16",
      "end:n31",
      "start:n32",
      "end:n39",
    ]);
  });

  it("runs no slice for an empty id list", async () => {
    let calls = 0;
    await runSlicedCatchup({
      ids: [],
      isCancelled: () => false,
      isPaused: () => false,
      yieldTurn: async () => {},
      waitWhilePaused: async () => {},
      runSlice: async () => {
        calls++;
      },
    });
    expect(calls).toBe(0);
  });

  it("calls yieldTurn before each slice", async () => {
    const events: string[] = [];
    await runSlicedCatchup({
      ids: ids(20),
      isCancelled: () => false,
      isPaused: () => false,
      yieldTurn: async () => {
        events.push("yield");
      },
      waitWhilePaused: async () => {},
      runSlice: async (chunk) => {
        events.push(`slice:${chunk.length}`);
      },
    });
    expect(events).toEqual(["yield", "slice:16", "yield", "slice:4"]);
  });

  it("waits repeatedly while paused and runs no slice until it resumes", async () => {
    let paused = true;
    let waits = 0;
    let slices = 0;
    await runSlicedCatchup({
      ids: ids(16),
      isCancelled: () => false,
      isPaused: () => paused,
      yieldTurn: async () => {},
      waitWhilePaused: async () => {
        waits++;
        expect(slices).toBe(0);
        if (waits === 3) paused = false;
      },
      runSlice: async () => {
        slices++;
      },
    });
    expect(waits).toBe(3);
    expect(slices).toBe(1);
  });

  it("continues past a rejected slice and reports the error through onSliceError", async () => {
    const slices: string[][] = [];
    const errors: unknown[] = [];
    const sentinel = new Error("slice failed");
    await runSlicedCatchup({
      ids: ids(40),
      isCancelled: () => false,
      isPaused: () => false,
      yieldTurn: async () => {},
      waitWhilePaused: async () => {},
      runSlice: async (chunk) => {
        slices.push(chunk);
        if (chunk[0] === "n16") throw sentinel;
      },
      onSliceError: (error) => {
        errors.push(error);
      },
    });

    expect(slices.map((slice) => slice.length)).toEqual([16, 16, 8]);
    expect(errors).toEqual([sentinel]);
  });

  it("stops after a cancel raised inside a slice and runs none when cancelled before start", async () => {
    let cancelled = false;
    const slices: string[][] = [];
    await runSlicedCatchup({
      ids: ids(40),
      isCancelled: () => cancelled,
      isPaused: () => false,
      yieldTurn: async () => {},
      waitWhilePaused: async () => {},
      runSlice: async (chunk) => {
        slices.push(chunk);
        cancelled = true;
      },
    });
    expect(slices).toHaveLength(1);
    expect(slices[0]).toHaveLength(16);

    let yielded = 0;
    let ran = 0;
    await runSlicedCatchup({
      ids: ids(10),
      isCancelled: () => true,
      isPaused: () => false,
      yieldTurn: async () => {
        yielded++;
      },
      waitWhilePaused: async () => {},
      runSlice: async () => {
        ran++;
      },
    });
    expect(yielded).toBe(0);
    expect(ran).toBe(0);
  });
});
