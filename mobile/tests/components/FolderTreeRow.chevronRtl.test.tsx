// @vitest-environment jsdom
//
// The folder-tree disclosure chevron under RTL (K18).
//
// The row's INDENT already follows the writing direction through
// `paddingInlineStart`, so in an RTL locale the tree is laid out from the right
// while the chevron still pointed right: collapsed read as "expanded", which
// inverts the one piece of state the glyph carries. `components/Icon.tsx`
// documents that a glyph with its own rotation transform is excluded from the
// shared `[data-flip]` mirroring, so the flip belongs here and nowhere else.
//
// What is asserted is the ROTATION, because that is what the reader sees: the
// raw `<svg>` paints a right-pointing chevron, so collapsed must be `0deg` in
// LTR and `180deg` in RTL, and expanded must be `90deg` (down) in both.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { FolderTreeRow } from "../../src/app/flows/editor/chrome/FolderTreeRow";

afterEach(() => {
  document.documentElement.dir = "";
  cleanup();
});

function chevronRotation(collapsed: boolean): string {
  const { container } = render(
    <FolderTreeRow
      name="Projects"
      count={3}
      collapsed={collapsed}
      indentPx={0}
      onToggle={vi.fn()}
      onHold={vi.fn()}
    />,
  );
  const svg = container.querySelector("svg");
  // The first svg in the row is the disclosure chevron; the folder glyph comes
  // after it.
  return (svg as SVGElement).style.transform;
}

describe("FolderTreeRow chevron", () => {
  it("points right when collapsed in LTR", () => {
    document.documentElement.dir = "ltr";
    expect(chevronRotation(true)).toBe("rotate(0deg)");
  });

  it("points down when expanded in LTR", () => {
    document.documentElement.dir = "ltr";
    expect(chevronRotation(false)).toBe("rotate(90deg)");
  });

  it("points LEFT when collapsed in RTL", () => {
    // The bug: this used to be `rotate(0deg)`, i.e. still pointing right, so a
    // collapsed RTL folder looked expanded.
    document.documentElement.dir = "rtl";
    expect(chevronRotation(true)).toBe("rotate(180deg)");
  });

  it("still points down when expanded in RTL", () => {
    // Down is direction-neutral: the flip must not leak into the expand state.
    document.documentElement.dir = "rtl";
    expect(chevronRotation(false)).toBe("rotate(90deg)");
  });
});
