// @vitest-environment jsdom
// The notes list's pull-to-open must not fire from inside a modal.
//
// The defect this pins (owner, 2026-12-04): dragging a bottom sheet down to
// dismiss it — and, worse, scrolling inside one — opened the command palette
// underneath. The cause is layout rather than logic: the sheets in this client
// are rendered INSIDE the pane whose list spreads these handlers, so every touch
// on a sheet bubbles through them. `Sheet` marks its root `data-overlay="modal"`
// and `usePullToOpen` refuses to arm on a touch that starts inside one.

import { describe, it, expect, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import type { TouchEvent } from "react";
import { usePullToOpen } from "../src/lib/pull-to-palette";

/** A touch event as React hands it to the handler: only the fields the hook reads. */
function touch(target: EventTarget, y: number): TouchEvent<HTMLElement> {
  return { target, touches: [{ clientY: y }] } as unknown as TouchEvent<HTMLElement>;
}

function pull(handlers: ReturnType<typeof usePullToOpen>, target: EventTarget, travel = 120): void {
  handlers.onTouchStart(touch(target, 100));
  handlers.onTouchMove(touch(target, 100 + travel));
  handlers.onTouchEnd();
}

describe("pull-to-open", () => {
  it("opens the palette on a pull from the top of a plain list", () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() => usePullToOpen(onOpen));
    const row = document.createElement("div");
    document.body.appendChild(row);
    pull(result.current, row);
    expect(onOpen).toHaveBeenCalledTimes(1);
    row.remove();
  });

  it("stays silent when the pull starts inside a modal", () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() => usePullToOpen(onOpen));
    const sheet = document.createElement("div");
    sheet.dataset.overlay = "modal";
    const grabber = document.createElement("div");
    sheet.appendChild(grabber);
    document.body.appendChild(sheet);
    pull(result.current, grabber);
    expect(onOpen).not.toHaveBeenCalled();
    sheet.remove();
  });

  it("stays silent when any modal is open, even for a touch outside it", () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() => usePullToOpen(onOpen));
    const sheet = document.createElement("div");
    sheet.dataset.overlay = "modal";
    document.body.appendChild(sheet);
    const rowElsewhere = document.createElement("div");
    document.body.appendChild(rowElsewhere);
    pull(result.current, rowElsewhere);
    expect(onOpen).not.toHaveBeenCalled();
    sheet.remove();
    rowElsewhere.remove();
  });
});
