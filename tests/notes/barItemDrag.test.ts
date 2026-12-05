// @vitest-environment jsdom
//
// The bottom bar's drag-to-reorder gesture (myne-md/myne#1074 follow-up).
//
// It replaced the platform `draggable` handlers, which never started from a bar
// item inside the desktop webview (owner, 2026-12-05: "tutup sağa sola
// oynatabildiğin bir sistem vardı, onu tekrar yapalım"). Three behaviours are what
// the gesture has to keep right:
//   - a press that does not move is a CLICK, so a bar control still works;
//   - a press that moves is a drag, and the click it would have become is swallowed;
//   - the drop names the item under the pointer and the side the caret sits on.
// Plain DOM, no React: the gesture listens on the window.

import { afterEach, describe, expect, it, vi } from "vitest";
import { BAR_DRAG_PX, beginBarItemDrag, type BarDropTarget } from "../../src/notes/components/barItemDrag";

function moveTo(clientX: number, pointerId = 1): void {
  window.dispatchEvent(new PointerEvent("pointermove", { clientX, clientY: 10, pointerId }));
}

function release(clientX: number, pointerId = 1): void {
  window.dispatchEvent(new PointerEvent("pointerup", { clientX, clientY: 10, pointerId }));
}

/** A bar item at `left`..`left + width`, as the hit test reads it. */
function item(id: string, left: number, width = 60): HTMLElement {
  const el = document.createElement("div");
  el.dataset.barItemId = id;
  el.getBoundingClientRect = () =>
    ({ left, width, right: left + width, top: 0, bottom: 20, height: 20, x: left, y: 0 }) as DOMRect;
  return el;
}

function hooks() {
  const started: string[] = [];
  const targets: (BarDropTarget | null)[] = [];
  const drops: [string, BarDropTarget][] = [];
  let ended = 0;
  return {
    started,
    targets,
    drops,
    get ended() {
      return ended;
    },
    hooks: {
      onStart: (id: string) => started.push(id),
      onTarget: (target: BarDropTarget | null) => targets.push(target),
      onDrop: (draggedId: string, target: BarDropTarget) => drops.push([draggedId, target]),
      onEnd: () => {
        ended += 1;
      },
    },
  };
}

const origin = { button: 0, clientX: 10, clientY: 10, pointerId: 1 };

/** jsdom has no hit testing, so `elementFromPoint` is installed per case. */
function hitTest(result: Element | null): void {
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    writable: true,
    value: () => result,
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  // `delete (document as { elementFromPoint?: unknown }).elementFromPoint;` would
  // remove jsdom's own absent member; nothing to restore beyond the definition.
  Reflect.deleteProperty(document, "elementFromPoint");
  // Let a finished drag's self-lifting click listener go before the next case.
  await new Promise((resolve) => setTimeout(resolve, 0));
});

describe("beginBarItemDrag", () => {
  it("does not start a drag for a press that stays put", () => {
    hitTest(null);
    const h = hooks();
    beginBarItemDrag("a", origin, h.hooks);
    moveTo(11);
    release(11);
    expect(h.started).toEqual([]);
    expect(h.drops).toEqual([]);
    expect(h.ended).toBe(1);
  });

  it("starts once the pointer passes the threshold", () => {
    hitTest(null);
    const h = hooks();
    beginBarItemDrag("a", origin, h.hooks);
    moveTo(origin.clientX + BAR_DRAG_PX);
    expect(h.started).toEqual(["a"]);
    release(origin.clientX + BAR_DRAG_PX);
  });

  it("names the item under the pointer and the side it is over", () => {
    const b = item("b", 100, 60);
    hitTest(b);
    const h = hooks();
    beginBarItemDrag("a", origin, h.hooks);
    moveTo(110);
    // Left half of b: the dragged item lands BEFORE it.
    expect(h.targets.at(-1)).toEqual({ id: "b", edge: "before" });
    moveTo(150);
    expect(h.targets.at(-1)).toEqual({ id: "b", edge: "after" });
    release(150);
    expect(h.drops).toEqual([["a", { id: "b", edge: "after" }]]);
  });

  it("drops nothing when the pointer is released over the dragged item itself", () => {
    const a = item("a", 0, 60);
    hitTest(a);
    const h = hooks();
    beginBarItemDrag("a", origin, h.hooks);
    moveTo(40);
    release(40);
    expect(h.drops).toEqual([]);
    expect(h.targets.at(-1)).toBeNull();
  });

  it("drops nothing when the pointer is released over empty bar space", () => {
    hitTest(document.body);
    const h = hooks();
    beginBarItemDrag("a", origin, h.hooks);
    moveTo(400);
    release(400);
    expect(h.drops).toEqual([]);
  });

  it("drops on the item under the RELEASE, not the last hovered one", () => {
    // Review finding (myne-md/myne#159): a fast gesture can end on an item the
    // pointer never produced a move event over.
    const b = item("b", 100);
    const c = item("c", 200);
    hitTest(b);
    const h = hooks();
    beginBarItemDrag("a", origin, h.hooks);
    moveTo(110);
    expect(h.targets.at(-1)).toEqual({ id: "b", edge: "before" });
    // The pointer is already over c when it is released: no move event for it.
    hitTest(c);
    release(210);
    expect(h.drops).toEqual([["a", { id: "c", edge: "before" }]]);
  });

  it("picks the insertion side in reading order, not by physical left", () => {
    // An RTL locale runs the row the other way: array-before is the RIGHT half.
    const b = item("b", 100, 60);
    b.style.direction = "rtl";
    hitTest(b);
    const h = hooks();
    beginBarItemDrag("a", origin, h.hooks);
    moveTo(150);
    expect(h.targets.at(-1)).toEqual({ id: "b", edge: "before" });
    moveTo(110);
    expect(h.targets.at(-1)).toEqual({ id: "b", edge: "after" });
    release(110);
  });

  it("drops nothing when the platform CANCELS the pointer", () => {
    // Review finding (myne-md/myne#159): a cancelled gesture is abandoned, not
    // dropped. It used to run the release path and rewrite the bar's order to
    // whatever item the pointer last passed over.
    hitTest(item("b", 100));
    const h = hooks();
    beginBarItemDrag("a", origin, h.hooks);
    moveTo(110);
    expect(h.targets.at(-1)).toEqual({ id: "b", edge: "before" });
    window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1 }));
    expect(h.drops).toEqual([]);
    expect(h.targets.at(-1)).toBeNull();
    expect(h.ended).toBe(1);
    // And the listeners are gone: a later move does not revive the drag.
    const seen = h.targets.length;
    moveTo(150);
    expect(h.targets).toHaveLength(seen);
  });

  it("cancels on window blur, and the returned disposer cancels too", () => {
    hitTest(item("b", 100));
    const blurred = hooks();
    const stop = beginBarItemDrag("a", origin, blurred.hooks);
    moveTo(110);
    window.dispatchEvent(new Event("blur"));
    expect(blurred.drops).toEqual([]);
    expect(blurred.ended).toBe(1);

    const disposed = hooks();
    const dispose = beginBarItemDrag("a", origin, disposed.hooks);
    moveTo(110);
    dispose();
    const seen = disposed.targets.length;
    moveTo(150);
    expect(disposed.drops).toEqual([]);
    expect(disposed.targets).toHaveLength(seen);
    expect(typeof stop).toBe("function");
  });

  it("swallows the click a finished drag would otherwise become", () => {
    // Releasing over another control must not also press it.
    hitTest(item("b", 100));
    const h = hooks();
    beginBarItemDrag("a", origin, h.hooks);
    moveTo(110);
    release(110);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    const reachedWindow = window.dispatchEvent(click);
    expect(reachedWindow).toBe(false);
    expect(click.defaultPrevented).toBe(true);
  });

  it("leaves the click alone when the press never became a drag", () => {
    hitTest(null);
    const h = hooks();
    beginBarItemDrag("a", origin, h.hooks);
    release(11);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    window.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
  });

  it("ignores a secondary button", () => {
    hitTest(null);
    const h = hooks();
    beginBarItemDrag("a", { ...origin, button: 2 }, h.hooks);
    moveTo(200);
    release(200);
    expect(h.started).toEqual([]);
    expect(h.ended).toBe(0);
  });
});
