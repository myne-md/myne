// `check-comment-density.mjs --record` must not raise the ratchet by accident.
//
// THE FAILURE THIS PINS. `--record` rewrote the whole baseline from whatever the
// tree carried, so it was the one command that could raise a ratchet silently: add
// forty lines of narration, run it, and the diff shows a number going up in a JSON
// file nobody reads, with the gate green on both sides afterwards. Root `AGENTS.md`
// forbids exactly that shape ("a gate that reports on itself"), and the audit found
// it in this script.
//
// The script has no filesystem seam, so the decision is exported as a pure function
// and pinned here; `--record` itself is the thin loop around it.

import { describe, expect, it } from "vitest";

import { recordPlan } from "../../scripts/check-comment-density.mjs";

const base = { "a.rs": 100, "b.rs": 50 };

describe("recordPlan", () => {
  it("refuses a baseline that would grow, and names what grew", () => {
    const { refuse, growths } = recordPlan({
      previous: base,
      current: { "a.rs": 130, "b.rs": 50 },
    });
    expect(refuse).toBe(true);
    expect(growths.map((g) => `${g.path}+${g.delta}`)).toEqual(["a.rs+30"]);
  });

  it("allows growth when the caller asks for it", () => {
    const { refuse, growths, deltas } = recordPlan({
      previous: base,
      current: { "a.rs": 130, "b.rs": 50 },
      allowGrowth: true,
    });
    expect(refuse).toBe(false);
    expect(growths).toHaveLength(1);
    // The delta is ALWAYS produced, so the run prints what it is about to write
    // whether or not it is allowed to.
    expect(deltas).toEqual([{ path: "a.rs", from: 100, to: 130, delta: 30, first: false }]);
  });

  it("never refuses a shrink, which is the direction the ratchet wants", () => {
    const { refuse, deltas } = recordPlan({ previous: base, current: { "a.rs": 80, "b.rs": 50 } });
    expect(refuse).toBe(false);
    expect(deltas).toEqual([{ path: "a.rs", from: 100, to: 80, delta: -20, first: false }]);
  });

  it("refuses a file measured for the first time, because the total went up", () => {
    const { refuse, deltas } = recordPlan({ previous: base, current: { ...base, "c.rs": 12 } });
    expect(refuse).toBe(true);
    expect(deltas).toEqual([{ path: "c.rs", from: 0, to: 12, delta: 12, first: true }]);
  });

  it("reports nothing to change when the baseline already matches", () => {
    const { deltas, refuse } = recordPlan({ previous: base, current: { ...base } });
    expect(deltas).toEqual([]);
    expect(refuse).toBe(false);
  });

  it("orders the deltas by size, so the biggest decision prints first", () => {
    const { deltas } = recordPlan({
      previous: base,
      current: { "a.rs": 105, "b.rs": 90 },
    });
    expect(deltas.map((d) => d.path)).toEqual(["b.rs", "a.rs"]);
  });
});
