// Label decluttering: a dense graph draws a readable subset, not every title.
//
// The renderer used to paint one plate per visible node the moment labels faded
// in, so a large vault read as overlapping text. `selectGraphLabels` is the pure
// decision behind the fix; these cases pin the rules it has to keep — priority,
// the gap, the obstacle centres and the budget — without a canvas or a timer.

import { describe, expect, it } from "vitest";
import {
  selectGraphLabels,
  type GraphLabelBox,
  type GraphLabelObstacle,
} from "@myne/editor/host/notes/graphLabelLayout";

/** A 10×10 plate at `(left, top)`, widened as needed by each case. */
function box(
  id: string,
  left: number,
  top: number,
  priority = 0,
): GraphLabelBox {
  return { id, left, top, right: left + 10, bottom: top + 10, priority };
}

describe("selectGraphLabels", () => {
  it("accepts a non-overlapping set in priority order", () => {
    const labels = [box("c", 24, 0, 2), box("a", 0, 0, 0), box("b", 12, 0, 1)];
    const selected = selectGraphLabels(labels, { maxLabels: 10 });
    expect([...selected]).toEqual(["a", "b", "c"]);
  });

  it("keeps the higher-priority label and drops the overlapping one", () => {
    const winner = box("high", 0, 0, 0);
    const loser = box("low", 5, 0, 5);
    expect(selectGraphLabels([loser, winner], { maxLabels: 10 })).toEqual(
      new Set(["high"]),
    );
  });

  it("counts the gap as occupied, not just the box", () => {
    // One graph unit short of the default two-unit clearance.
    expect(
      selectGraphLabels([box("a", 0, 0), box("b", 11, 0)], { maxLabels: 10 }),
    ).toEqual(new Set(["a"]));
    // Exactly the clearance fits.
    expect(
      selectGraphLabels([box("a", 0, 0), box("b", 12, 0)], { maxLabels: 10 }),
    ).toEqual(new Set(["a", "b"]));
  });

  it("never exceeds maxLabels", () => {
    const labels = [box("a", 0, 0), box("b", 20, 0), box("c", 40, 0)];
    const selected = selectGraphLabels(labels, { maxLabels: 2 });
    expect(selected.size).toBe(2);
    expect([...selected]).toEqual(["a", "b"]);
    expect(selectGraphLabels(labels, { maxLabels: 0 }).size).toBe(0);
  });

  it("rejects a label covering another node's centre", () => {
    const obstacles: GraphLabelObstacle[] = [{ id: "other", x: 5, y: 5 }];
    expect(
      selectGraphLabels([box("a", 0, 0)], { maxLabels: 10, obstacles }),
    ).toEqual(new Set());
  });

  it("accepts the same box when the obstacle is the label's own node", () => {
    const obstacles: GraphLabelObstacle[] = [{ id: "a", x: 5, y: 5 }];
    expect(
      selectGraphLabels([box("a", 0, 0)], { maxLabels: 10, obstacles }),
    ).toEqual(new Set(["a"]));
  });

  it("allows a plate beside a disc but not over its centre", () => {
    // The centre is one unit beyond the plate plus the gap, so a label can sit
    // next to a disc; at 11 it would be covered and the label must go.
    const beside: GraphLabelObstacle[] = [{ id: "other", x: 13, y: 5 }];
    expect(
      selectGraphLabels([box("a", 0, 0)], { maxLabels: 10, obstacles: beside }),
    ).toEqual(new Set(["a"]));
    const covered: GraphLabelObstacle[] = [{ id: "other", x: 11, y: 5 }];
    expect(
      selectGraphLabels([box("a", 0, 0)], { maxLabels: 10, obstacles: covered }),
    ).toEqual(new Set());
  });

  it("ignores obstacles outside the label's own x-range", () => {
    const obstacles: GraphLabelObstacle[] = [{ id: "far", x: 500, y: 0 }];
    expect(
      selectGraphLabels([box("a", 0, 0)], { maxLabels: 10, obstacles }),
    ).toEqual(new Set(["a"]));
  });

  it("resolves equal priorities by id, whatever the input order", () => {
    const first = [box("b", 0, 0), box("a", 5, 0)];
    const second = [box("a", 5, 0), box("b", 0, 0)];
    expect(selectGraphLabels(first, { maxLabels: 10 })).toEqual(
      new Set(["a"]),
    );
    expect(selectGraphLabels(second, { maxLabels: 10 })).toEqual(
      new Set(["a"]),
    );
  });
});
