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
import { SheetHeader } from "../../src/components/SheetHeader";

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

  it("takes the name from the title it already draws", () => {
    // Eighty call sites print their title in a `SheetHeader` and pass no label, and
    // an unnamed `role="dialog"` is worse than none (WCAG 4.1.2). The sheet reads the
    // heading it renders rather than asking every caller for a string it already has.
    render(
      <Sheet onClose={vi.fn()} padded>
        <h2>Rename device</h2>
        <button type="button">ok</button>
      </Sheet>,
    );
    expect(screen.getByTestId("sheet.card").getAttribute("aria-label")).toBe("Rename device");
    expect(screen.getByTestId("sheet.card").getAttribute("role")).toBe("dialog");
  });

  it("names itself from the shared header row too", () => {
    // `SheetHeader` titles almost every sheet in this client, and it drew a span, so
    // a sheet titled only by that row found no heading and claimed no role at all
    // (review finding on myne-md/myne#183). It is a heading now.
    render(
      <Sheet onClose={vi.fn()} padded>
        <SheetHeader title="Calendar view" actionLabel="Done" onAction={vi.fn()} />
      </Sheet>,
    );
    const card = screen.getByTestId("sheet.card");
    expect(card.getAttribute("aria-label")).toBe("Calendar view");
    expect(card.getAttribute("role")).toBe("dialog");
  });

  it("stays unnamed rather than inventing one when it has no title", () => {
    render(
      <Sheet onClose={vi.fn()} padded>
        <p>Bare content.</p>
      </Sheet>,
    );
    const card = screen.getByTestId("sheet.card");
    expect(card.getAttribute("role")).toBeNull();
    expect(card.getAttribute("aria-label")).toBeNull();
  });

  it("takes focus on open and gives it back on close", () => {
    // Without this the keydown trap never sees Escape or Tab: focus stays on the
    // control that opened the sheet, behind the scrim the sheet says is unavailable.
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    const view = render(
      <Sheet onClose={vi.fn()} padded label="Memory">
        <button type="button" data-testid="sheet-first">
          first
        </button>
      </Sheet>,
    );
    expect(document.activeElement).toBe(screen.getByTestId("sheet.card"));
    view.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("does not steal focus from a field the sheet autofocused", () => {
    render(
      <Sheet onClose={vi.fn()} padded label="Rename">
        <input data-testid="sheet-field" autoFocus />
      </Sheet>,
    );
    expect(document.activeElement).toBe(screen.getByTestId("sheet-field"));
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
