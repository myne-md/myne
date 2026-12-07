// @vitest-environment jsdom
//
// The sidebar's drag ghost (owner report, 2026-12-07).
//
// A drag started without `setDragImage` uses the browser's own snapshot of the
// dragged row, and on one Linux/WebKitGTK setup that snapshot arrived several
// times the row's size - the card that followed the pointer filled the sidebar.
// The fix is to hand the drag an image we built, at a size we chose, so the
// assertion here is about that image: one small pill carrying the row's text,
// attached and rendered when `setDragImage` reads it, and gone afterwards.

import { afterEach, describe, expect, it, vi } from "vitest";
import { setRowDragImage } from "../../src/notes/components/dragImage";

afterEach(() => {
  document.body.innerHTML = "";
  vi.useRealTimers();
});

function row(text: string, width = 240, height = 52): HTMLElement {
  const el = document.createElement("div");
  el.textContent = text;
  el.getBoundingClientRect = () =>
    ({ width, height, top: 0, left: 0, right: width, bottom: height, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  document.body.appendChild(el);
  return el;
}

function transfer(): { dt: DataTransfer; calls: Array<{ el: Element; x: number; y: number }> } {
  const calls: Array<{ el: Element; x: number; y: number }> = [];
  const dt = {
    setDragImage: (el: Element, x: number, y: number) => {
      calls.push({ el, x, y });
    },
  } as unknown as DataTransfer;
  return { dt, calls };
}

describe("setRowDragImage", () => {
  it("hands the drag one fixed-size ghost carrying the row's text", () => {
    const { dt, calls } = transfer();
    setRowDragImage(dt, row("2026-W51"));
    expect(calls).toHaveLength(1);
    const ghost = calls[0]!.el as HTMLElement;
    expect(ghost.textContent).toBe("2026-W51");
    // Bounded by the ghost's own constants, not by the row's width.
    expect(ghost.style.width).toBe("240px");
    expect(ghost.style.height).toBe("30px");
    // Rendered when it is read (a detached node is an empty image), and
    // off-screen so it is never seen in place.
    expect(ghost.parentElement).toBe(document.body);
    expect(ghost.style.position).toBe("fixed");
    expect(ghost.style.top).toBe("-1000px");
  });

  it("clamps a wide row and floors a narrow one", () => {
    const { dt, calls } = transfer();
    setRowDragImage(dt, row("wide", 900));
    expect((calls[0]!.el as HTMLElement).style.width).toBe("260px");
    const second = transfer();
    setRowDragImage(second.dt, row("narrow", 20));
    expect((second.calls[0]!.el as HTMLElement).style.width).toBe("80px");
  });

  it("removes the ghost on the next task, so the DOM does not collect them", () => {
    vi.useFakeTimers();
    const { dt, calls } = transfer();
    setRowDragImage(dt, row("2026-W51"));
    expect(document.body.contains(calls[0]!.el)).toBe(true);
    vi.advanceTimersByTime(0);
    expect(document.body.contains(calls[0]!.el)).toBe(false);
  });

  it("leaves the browser's default in place when it has nothing to show", () => {
    const { dt, calls } = transfer();
    setRowDragImage(dt, null);
    setRowDragImage(dt, row("   "));
    expect(calls).toHaveLength(0);
  });
});
