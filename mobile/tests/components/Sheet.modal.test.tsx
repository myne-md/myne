// @vitest-environment jsdom
//
// A sheet is a MODAL, and every sheet in this client inherits that from the shared
// component (review finding on myne-md/myne#183).
//
// The contract used to live in two hand-rolled sheets (`AiHistorySheet`,
// `ListDrawer`) and nowhere else, so the day the memory roster moved from its own
// dismissible sheet onto the shared `Sheet` it lost all three parts of it at once:
// no dialog role, no `aria-modal`, and a Tab key that walked out of the card into
// the panel behind the scrim. Three assertions, one per part, plus Escape.
//
// jsdom runs React's synthetic keydown through a real DOM dispatch, so the `Tab`
// cycle is testable without a browser: what it pins is WHICH element takes focus,
// not the paint.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { fireEvent } from "@testing-library/dom";

import { Sheet } from "../../src/components/misc";

afterEach(cleanup);

function renderSheet(onClose: () => void = vi.fn()) {
  render(
    <Sheet onClose={onClose} padded label="Memory">
      <button type="button" data-testid="sheet-first">
        first
      </button>
      <button type="button" data-testid="sheet-last">
        last
      </button>
    </Sheet>,
  );
  return { card: screen.getByTestId("sheet.card") };
}

describe("the shared sheet's modal contract", () => {
  it("announces itself as a named, dismissible dialog", () => {
    const { card } = renderSheet();
    expect(card.getAttribute("role")).toBe("dialog");
    expect(card.getAttribute("aria-modal")).toBe("true");
    expect(card.getAttribute("aria-label")).toBe("Memory");
  });

  it("does not claim modality for a step that cannot be dismissed", () => {
    // A sheet with no `onClose` is a step the user has to finish. Telling a screen
    // reader that the rest of the page is unavailable while nothing can dismiss it
    // is a trap, so the claim is conditional on there being a way out.
    render(
      <Sheet padded>
        <button type="button">only</button>
      </Sheet>,
    );
    expect(screen.getByTestId("sheet.card").getAttribute("aria-modal")).toBeNull();
  });

  it("closes on Escape", () => {
    // The close is animated: the sheet fades out and reports back when the
    // transition is over, so the assertion is about the report, not the frame.
    vi.useFakeTimers();
    const onClose = vi.fn();
    const { card } = renderSheet(onClose);
    fireEvent.keyDown(card, { key: "Escape" });
    vi.advanceTimersByTime(400);
    expect(onClose).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("leaves Escape inside a text field to the field", () => {
    // A field's own Escape cancels the EDIT. A sheet that also dismissed itself on
    // that key closed the whole surface instead, which is how renaming a device and
    // pressing Escape dismissed the Sync hub (mobile-flow, `devices.flow.ts`).
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(
      <Sheet onClose={onClose} padded label="Rename">
        <input data-testid="sheet-field" defaultValue="Work phone" />
      </Sheet>,
    );
    fireEvent.keyDown(screen.getByTestId("sheet-field"), { key: "Escape" });
    vi.advanceTimersByTime(400);
    expect(onClose).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("keeps Tab inside the card, wrapping both ways", () => {
    const { card } = renderSheet();
    const first = screen.getByTestId("sheet-first");
    const last = screen.getByTestId("sheet-last");
    last.focus();
    fireEvent.keyDown(card, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(card, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("pulls focus back in when it starts outside the card", () => {
    const { card } = renderSheet();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    fireEvent.keyDown(card, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByTestId("sheet-first"));
    outside.remove();
  });
});
