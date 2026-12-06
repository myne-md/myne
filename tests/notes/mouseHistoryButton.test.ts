// Physical mouse side buttons (owner report, 2026-12-07).
//
// The window's own handler is not exercised here - it is wired inside the Editor
// screen, whose live key/mouse handling the workspace suite leaves to the smoke
// test. What is pinned is the mapping that makes the feature work at all: the
// side buttons report `button` 3 and 4 and fire no `click`, so a listener that
// checked the wrong numbers would do nothing while looking correct.

import { describe, expect, it } from "vitest";
import { mouseHistoryButton } from "../../src/lib/mouseHistoryButton";

describe("mouseHistoryButton", () => {
  it("maps the side buttons to the two directions", () => {
    expect(mouseHistoryButton(3)).toBe("back");
    expect(mouseHistoryButton(4)).toBe("forward");
  });

  it("ignores every ordinary press, so clicks elsewhere are untouched", () => {
    for (const button of [0, 1, 2, 5, 8, 9]) {
      expect(mouseHistoryButton(button)).toBeNull();
    }
  });
});
