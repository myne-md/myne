// The predicate behind `openSettledGraphPane`'s build wait (gc2's red in the
// 2026-12-02 nightly). Hermetic: it imports the helper, not the driver.
//
// The failure it pins: `data-layout-nonce` counts COMPLETED builds on a mount,
// so a pane restored with the workspace on a lock → re-unlock builds once
// against the still-empty note-metadata index and once more when the cache lands
// (`GraphView`'s #727 bootstrap effect). The wait used to require exactly "1"
// and so polled a settled "2" for its whole budget, reporting that the graph had
// not built.

import { describe, expect, it } from "vitest";
import { graphBuildSettled } from "../../e2e/support/graphBuildSettle";

describe("graphBuildSettled", () => {
  it("accepts a pane that has built at least once, whatever the count is", () => {
    // The value gc2 actually holds after a re-unlock: two builds, both real.
    expect(graphBuildSettled("2")).toBe(true);
    expect(graphBuildSettled("3")).toBe(true);
    // The manual-open case this wait was originally written for.
    expect(graphBuildSettled("1")).toBe(true);
  });

  it("refuses a pane that has not built, and one that answered nothing", () => {
    // 0 is a mounted, unbuilt pane: the state the wait exists to leave.
    expect(graphBuildSettled("0")).toBe(false);
    // No attribute at all (a pane from an older build, or a detached handle).
    expect(graphBuildSettled(null)).toBe(false);
    // Not a number is not a build.
    expect(graphBuildSettled("")).toBe(false);
    expect(graphBuildSettled("building")).toBe(false);
    expect(graphBuildSettled("-1")).toBe(false);
  });
});
