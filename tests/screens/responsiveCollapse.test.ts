// MYND-192 — pure responsive auto-collapse decision.
//
// The window-resize trigger is unreachable through the tauri-driver E2E
// harness (no window-rect primitive), so per e2e/AGENTS.md the load-bearing
// logic is covered here as a Vitest unit (E2E downgrade recorded on
// MYND-192). The hook in `responsiveCollapse.ts` is thin ResizeObserver
// glue over this function. Cases pin: both-fit, right-first yield,
// both-collapse, the exact fit boundary, the manual-collapse interplay (a
// collapsed side frees room for the other), and the pre-measure no-op.

import { describe, it, expect } from "vitest";
import { computeResponsiveCollapse } from "../../src/screens/layoutClamp";
import {
  applyWholeSurfaceEntry,
  wholeSurfaceTabClosesRight,
} from "../../src/screens/editorLayout";

// Default sidebar widths. need-both = 260+280+16+360 = 916;
// need-left = 260+8+360 = 628.
const L = 260;
const R = 280;

describe("computeResponsiveCollapse (MYND-192)", () => {
  it("keeps both sidebars on a wide row", () => {
    expect(computeResponsiveCollapse(1400, L, R)).toEqual({
      forceLeftCollapsed: false,
      forceRightCollapsed: false,
    });
  });

  it("collapses the right sidebar first when both no longer fit", () => {
    expect(computeResponsiveCollapse(700, L, R)).toEqual({
      forceLeftCollapsed: false,
      forceRightCollapsed: true,
    });
  });

  it("collapses both when even center + left no longer fit", () => {
    expect(computeResponsiveCollapse(500, L, R)).toEqual({
      forceLeftCollapsed: true,
      forceRightCollapsed: true,
    });
  });

  it("honors the exact both-fit boundary (>= keeps both)", () => {
    expect(computeResponsiveCollapse(916, L, R)).toEqual({
      forceLeftCollapsed: false,
      forceRightCollapsed: false,
    });
    expect(computeResponsiveCollapse(915, L, R)).toEqual({
      forceLeftCollapsed: false,
      forceRightCollapsed: true,
    });
  });

  it("honors the exact left-only boundary (>= keeps the left)", () => {
    expect(computeResponsiveCollapse(628, L, R)).toEqual({
      forceLeftCollapsed: false,
      forceRightCollapsed: true,
    });
    expect(computeResponsiveCollapse(627, L, R)).toEqual({
      forceLeftCollapsed: true,
      forceRightCollapsed: true,
    });
  });

  it("frees room for the right when the left is manually collapsed (width 0)", () => {
    // left=0 → need-both = 0+280+16+360 = 656; a 700px row keeps the right.
    expect(computeResponsiveCollapse(700, 0, R)).toEqual({
      forceLeftCollapsed: false,
      forceRightCollapsed: false,
    });
  });

  it("forces nothing before the first measurement (non-positive / non-finite)", () => {
    for (const w of [0, -10, NaN, Infinity]) {
      expect(computeResponsiveCollapse(w, L, R)).toEqual({
        forceLeftCollapsed: false,
        forceRightCollapsed: false,
      });
    }
  });
});

describe("wholeSurfaceTabClosesRight", () => {
  const base = {
    wholeSurfaceTabFocused: true,
    paneCount: 1,
    hydrated: true,
    rightCollapsed: false,
    handledForEntry: false,
  };

  it("closes the right column on a single-pane whole-surface tab", () => {
    // The original report was about the right one (the AI chat), which duplicated
    // the agent pane's own transcript.
    expect(wholeSurfaceTabClosesRight(base)).toBe(true);
  });

  it("applies the entry through the right column's setter and no other", () => {
    // The decision being right is not the bug that shipped: the Editor called a
    // setter of its own beside it, so the call path is what this pins (myne-md/
    // myne#70). `applyWholeSurfaceEntry` only accepts the right column's setter,
    // and the spy records what it actually reached.
    const calls: string[] = [];
    applyWholeSurfaceEntry(base, {
      toggleRightCollapsed: () => calls.push("right"),
    });
    expect(calls).toEqual(["right"]);
  });

  it("applies nothing on a split workspace or before hydration", () => {
    const calls: string[] = [];
    const controller = { toggleRightCollapsed: () => calls.push("right") };
    applyWholeSurfaceEntry({ ...base, paneCount: 2 }, controller);
    applyWholeSurfaceEntry({ ...base, hydrated: false }, controller);
    applyWholeSurfaceEntry({ ...base, handledForEntry: true }, controller);
    expect(calls).toEqual([]);
  });

  it("does nothing while the persisted layout is still loading", () => {
    expect(wholeSurfaceTabClosesRight({ ...base, hydrated: false })).toBe(false);
  });

  it("leaves a split workspace alone", () => {
    expect(wholeSurfaceTabClosesRight({ ...base, paneCount: 2 })).toBe(false);
  });

  it("does not fight a column the user reopened, and asks only for a closed one", () => {
    expect(wholeSurfaceTabClosesRight({ ...base, handledForEntry: true })).toBe(false);
    expect(wholeSurfaceTabClosesRight({ ...base, rightCollapsed: true })).toBe(false);
    expect(wholeSurfaceTabClosesRight({ ...base, wholeSurfaceTabFocused: false })).toBe(false);
  });
});
