// @vitest-environment jsdom
//
// A sheet's body scrolls (K48).
//
// `Sheet` renders a fixed-bottom card whose height is its content's. Nothing in
// the card scrolled, so a sheet with more description than fits had its last
// lines painted past the card's bottom edge and clipped by it: unreachable, not
// merely below the fold. The body now has a scroll region, and the card's own
// padding keeps carrying `env(safe-area-inset-bottom)`, so the region ends
// above the home indicator rather than running text under it.
//
// jsdom computes no layout and drops `calc()`/`env()` from a `maxHeight`, so
// what is asserted is what it does preserve: the scroll container exists, it is
// the direct parent of the children, and it is allowed to shrink inside a card
// that manages its own height (`minHeight: 0`) — without that, a flex child
// floors at its content height and the overflow never engages.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { Sheet } from "../../src/components/misc";

afterEach(cleanup);

describe("Sheet body", () => {
  it("puts its children inside a scroll container", () => {
    render(
      <Sheet onClose={vi.fn()}>
        <p data-testid="sheet-prose">A long description.</p>
      </Sheet>,
    );

    const body = screen.getByTestId("sheet.body");
    expect(body.style.overflowY).toBe("auto");
    expect(body.style.overflowX).toBe("hidden");
    // The content has to live INSIDE the scroller, or nothing scrolls.
    expect(body.contains(screen.getByTestId("sheet-prose"))).toBe(true);
  });

  it("lets the scroll region shrink inside a card that caps its own height", () => {
    render(
      <Sheet onClose={vi.fn()} style={{ maxHeight: "88%", display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <p>A long description.</p>
      </Sheet>,
    );

    const body = screen.getByTestId("sheet.body");
    expect(body.style.minHeight).toBe("0px");
    // `flex: 1 1 auto` is what makes the body take the card's leftovers instead
    // of overflowing it.
    expect(body.style.flexGrow).toBe("1");
    // And a caller that capped the card keeps its own cap: no second cap is
    // layered on top of it.
    expect(body.style.maxHeight).toBe("");
  });

  it("caps the body on a card that does not cap itself", () => {
    render(<Sheet onClose={vi.fn()}>A long description.</Sheet>);
    // The value is a `calc(100vh - …)` expression, which jsdom cannot store, so
    // the assertion is that the component ASKED for a cap rather than leaving
    // the bar at `auto` — the pre-fix behaviour.
    const body = screen.getByTestId("sheet.body");
    expect(body.getAttribute("style") ?? "").toContain("max-height");
  });
});
