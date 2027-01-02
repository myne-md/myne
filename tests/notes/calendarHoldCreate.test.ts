// @vitest-environment jsdom
//
// The phone's hold-to-create gesture (owner, 2026-12-07).
//
// The hour axis is a scroll surface and a target at once, and the tap-to-create it
// used to carry made every stray touch and every attempt to scroll leave a form
// behind it: "tıklama kısmı çok hassas, burda tıklarken event oluşturmamalı basılı
// tutarken oluşturmalı". So the three states are pinned here as three separate
// cases, because the defect was exactly their blurring into one:
//
//   a tap                    does nothing
//   a drag that never held   does nothing (the axis scrolls)
//   a hold                   opens a half-hour draft the same hold can resize
//
// The column's box is stubbed to 1px per minute, the same trick the pane's gesture
// tests use: jsdom computes no layout, so a pointer at y=540 IS 09:00 and the
// assertion is about the mapping rather than about a rect.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOLD_CREATE_MINUTES,
  HOLD_CREATE_MS,
  beginHoldCreateGesture,
} from "../../src/notes/calendar/gesture";

let host: HTMLElement;
let column: HTMLElement;
let anchor: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  column = document.createElement("div");
  column.className = "myne-calendar__column";
  anchor = document.createElement("div");
  anchor.dataset.hour = "9";
  column.appendChild(anchor);
  host.appendChild(column);
  document.body.appendChild(host);
  column.getBoundingClientRect = () =>
    ({ top: 0, left: 0, bottom: 1440, right: 200, width: 200, height: 1440, x: 0, y: 0 }) as DOMRect;
});

afterEach(() => {
  vi.useRealTimers();
  host.remove();
});

/** A pointer event at `minutes` past midnight, over the axis. */
function pointer(type: string, minutes: number, pointerId = 1): PointerEvent {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: 10,
    clientY: minutes,
    button: 0,
    pointerId,
  });
  document.body.dispatchEvent(event);
  return event;
}

function press(minutes: number, collected: { ranges: [number, number][]; drawn: [number, number][]; cancelled: number }) {
  beginHoldCreateGesture(
    { currentTarget: anchor, clientX: 10, clientY: minutes, pointerId: 1 },
    {
      date: "2026-11-05",
      onRange: (from, to) => collected.ranges.push([from, to]),
      onDrawn: (from, to) => collected.drawn.push([from, to]),
      onCancelled: () => {
        collected.cancelled += 1;
      },
    },
  );
}

const empty = () => ({ ranges: [] as [number, number][], drawn: [] as [number, number][], cancelled: 0 });

describe("holding on empty hour space", () => {
  it("creates nothing on a tap", () => {
    const seen = empty();
    press(540, seen);
    pointer("pointerup", 540);
    vi.advanceTimersByTime(HOLD_CREATE_MS * 2);
    // The whole point: the press that started a form on every stray touch now
    // resolves to nothing at all.
    expect(seen.drawn).toEqual([]);
    expect(seen.ranges).toEqual([]);
  });

  it("creates nothing on a drag that never became a hold", () => {
    const seen = empty();
    press(540, seen);
    pointer("pointermove", 600);
    vi.advanceTimersByTime(HOLD_CREATE_MS * 2);
    pointer("pointerup", 600);
    // A vertical sweep on the axis is a scroll, so the gesture has to let go of it
    // rather than guess that it meant to draw.
    expect(seen.drawn).toEqual([]);
    expect(seen.ranges).toEqual([]);
  });

  it("opens a half-hour draft when the press is held", () => {
    const seen = empty();
    press(540, seen);
    vi.advanceTimersByTime(HOLD_CREATE_MS);
    expect(seen.ranges).toEqual([[540, 540 + HOLD_CREATE_MINUTES]]);
    pointer("pointerup", 540);
    expect(seen.drawn).toEqual([[540, 540 + HOLD_CREATE_MINUTES]]);
  });

  it("lets the same hold resize the draft, downward and upward", () => {
    const down = empty();
    press(540, down);
    vi.advanceTimersByTime(HOLD_CREATE_MS);
    pointer("pointermove", 660);
    expect(down.ranges.at(-1)).toEqual([540, 660]);
    pointer("pointerup", 660);
    expect(down.drawn).toEqual([[540, 660]]);

    const up = empty();
    press(660, up);
    vi.advanceTimersByTime(HOLD_CREATE_MS);
    // Above the pressed minute the range grows the other way and stays ordered.
    pointer("pointermove", 540);
    expect(up.ranges.at(-1)).toEqual([540, 660]);
    pointer("pointerup", 540);
    expect(up.drawn).toEqual([[540, 660]]);
  });

  it("keeps a draft at least one snap unit long", () => {
    const seen = empty();
    press(540, seen);
    vi.advanceTimersByTime(HOLD_CREATE_MS);
    // Four minutes below the pressed minute: closer to 09:00 than to 09:15, so the
    // range is one snap unit rather than a zero-length event.
    pointer("pointermove", 544);
    expect(seen.ranges.at(-1)).toEqual([540, 555]);
  });

  it("keeps the axis from scrolling the drag away once a draft exists", () => {
    // The axis is a `pan-y` scroller, so the browser takes a vertical move for a
    // scroll and cancels the pointer: without the guard the resize never happens on
    // a phone (review finding on myne-md/myne#183).
    const seen = empty();
    press(540, seen);
    vi.advanceTimersByTime(HOLD_CREATE_MS);
    const move = new Event("touchmove", { bubbles: true, cancelable: true });
    document.dispatchEvent(move);
    expect(move.defaultPrevented).toBe(true);
    pointer("pointerup", 540);
  });

  it("leaves the axis free to scroll before a draft exists", () => {
    // The same guard must not stop a scroll on a press that never became a hold.
    const seen = empty();
    press(540, seen);
    const move = new Event("touchmove", { bubbles: true, cancelable: true });
    document.dispatchEvent(move);
    expect(move.defaultPrevented).toBe(false);
    pointer("pointerup", 540);
  });

  it("drops the draft when the platform takes the pointer", () => {
    const seen = empty();
    press(540, seen);
    vi.advanceTimersByTime(HOLD_CREATE_MS);
    pointer("pointercancel", 540);
    expect(seen.cancelled).toBe(1);
    expect(seen.drawn).toEqual([]);
  });

  it("cancels the platform's own long press while the press is its own", () => {
    // The engine starts its own text interaction on a hold and hangs a caret with
    // selection handles over the draft being drawn (owner, 2026-12-09: "basılı tutup
    // event oluştururken hala caret select atıyor"); `user-select: none` cannot stop
    // it, so the two events it acts on are cancelled for the length of the press.
    const seen = empty();
    press(540, seen);
    const select = new Event("selectstart", { bubbles: true, cancelable: true });
    document.dispatchEvent(select);
    expect(select.defaultPrevented).toBe(true);
    const menu = new Event("contextmenu", { bubbles: true, cancelable: true });
    document.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
    pointer("pointerup", 540);
    // ...and hands the document back the moment the press is over.
    const after = new Event("contextmenu", { bubbles: true, cancelable: true });
    document.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });

  it("ignores a pointer that is not the one that pressed", () => {
    const seen = empty();
    press(540, seen);
    vi.advanceTimersByTime(HOLD_CREATE_MS);
    pointer("pointermove", 660, 2);
    pointer("pointercancel", 540, 2);
    pointer("pointerup", 660, 2);
    expect(seen.ranges).toEqual([[540, 540 + HOLD_CREATE_MINUTES]]);
    expect(seen.cancelled).toBe(0);
    expect(seen.drawn).toEqual([]);
    pointer("pointermove", 660);
    pointer("pointerup", 660);
    expect(seen.drawn).toEqual([[540, 660]]);
  });

  it("stops listening once the gesture has resolved", () => {
    const seen = empty();
    press(540, seen);
    pointer("pointerup", 540);
    // A released gesture that still listened would hand over a second range from
    // a finger it no longer owns.
    vi.advanceTimersByTime(HOLD_CREATE_MS * 2);
    pointer("pointermove", 900);
    pointer("pointerup", 900);
    expect(seen.drawn).toEqual([]);
    expect(seen.ranges).toEqual([]);
  });
});
