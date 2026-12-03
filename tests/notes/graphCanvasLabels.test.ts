// K34: graph labels are measured and ellipsised to the pane edge.
//
// The canvas label pass used to call `fillText(title, x, y)` with no width
// bound, so a long title at fit zoom ran off the canvas. This pins the pure
// fitting rule; the render pass supplies `ctx.measureText` as the measure and
// keeps the pane width as the budget.

import { describe, expect, it } from "vitest";
import { fitLabelToWidth } from "@myne/editor/host/notes/GraphCanvas";

/** Ten pixels per code point: enough to make the arithmetic visible. */
const measure = (value: string) => Array.from(value).length * 10;

describe("fitLabelToWidth", () => {
  it("leaves a title that fits untouched", () => {
    expect(fitLabelToWidth("Alpha", 50, measure)).toBe("Alpha");
    expect(fitLabelToWidth("Alpha", 100, measure)).toBe("Alpha");
  });

  it("ellipsises a title that does not fit", () => {
    expect(fitLabelToWidth("A very long title", 50, measure)).toBe("A ve…");
  });

  it("returns nothing when even the ellipsis cannot fit", () => {
    expect(fitLabelToWidth("Alpha", 5, measure)).toBe("");
    expect(fitLabelToWidth("Alpha", 0, measure)).toBe("");
  });

  it("shortens by code point, never splitting a surrogate pair", () => {
    const title = "😀😀😀";
    const fitted = fitLabelToWidth(title, 25, measure);
    expect(fitted).toBe("😀…");
    expect(fitted).not.toContain("\uFFFD");
  });
});
