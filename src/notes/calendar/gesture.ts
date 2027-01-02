// The two hour-axis gestures, once (myne-md/myne#1037).
//
// A block is moved and an edge is dragged by exactly the same arithmetic on a phone
// and on a laptop: where the pointer is inside the block, which day column its x is
// over, and what minutes that resolves to. Writing that twice is how the two clients
// start disagreeing about where a drag landed, and `check-duplication` reported the
// copy the first time it was written twice. So the GESTURE lives here and a surface
// supplies what only it knows: the row, the span it was drawn from, and what to do
// with the result.
//
// It is DOM-bound on purpose, and that is the one reason it is not in `layout.ts`
// with the rest of the mapping: this half owns event listeners on a window it does
// not own, so it also owes their removal, which it does in the `pointerup` that ends
// the gesture.
//
// What the CALLER decides, because it is policy and not geometry:
//
// - whether this row may move at all (a projected occurrence has no legal write, a
//   task row is not an event);
// - what a tap means (desktop opens its inline form, the phone opens its sheet);
// - what a preview means (both paint the row optimistically; neither writes until
//   release).

import { parseCivilDate } from "@myne/dialect/civilDate";
import { DAY_MINUTES, SNAP_MINUTES, columnUnder, minuteAt, snapMinute } from "./layout";
import { planEdgeResize, planMoveTo, type EventSpan } from "./dragWrite";

/** The pressed element and the pointer that pressed it, as the caller saw them. */
export type GesturePress = {
  readonly currentTarget: HTMLElement;
  readonly clientX: number;
  readonly clientY: number;
  readonly pointerId: number;
};

/** What a surface supplies for a move. */
export type MoveGestureHandlers = {
  /** The span the row was DRAWN from: the anchor a write is checked against. */
  readonly rendered: EventSpan;
  /** The minute past midnight the block's own start was drawn at. */
  readonly drawnStartMin: number;
  /** The day of the column that was pressed. */
  readonly date: string;
  /** A span the pointer has reached, before any write. */
  readonly onPreview: (next: EventSpan) => void;
  /** The span the pointer was released on, once. */
  readonly onCommit: (next: EventSpan) => void;
  /** A press that never moved. Absent means "do nothing", which is what a surface
   *  that has no second meaning for a tap wants. */
  readonly onTap?: () => void;
  readonly onCancel?: () => void;
};

/** What a surface supplies for an edge drag. */
export type ResizeGestureHandlers = {
  readonly rendered: EventSpan;
  readonly date: string;
  readonly edge: "start" | "end";
  readonly onPreview: (next: EventSpan) => void;
  readonly onCommit: (next: EventSpan) => void;
  readonly onCancel?: () => void;
};

/** The day column a gesture started in, or `null` outside the axis. */
function originColumn(press: GesturePress): HTMLElement | null {
  return press.currentTarget.closest<HTMLElement>(".myne-calendar__column");
}

/** The window the listeners go on: the element's own, never a global one. */
function hostWindow(press: GesturePress): Window | null {
  return press.currentTarget.ownerDocument.defaultView;
}

/**
 * Hold the platform's own long press off for the length of a gesture, and hand back the
 * function that lets go. The engine reads a hold as text interaction and draws a caret
 * over whatever the client is drawing; `user-select: none` cannot stop it, because the
 * meaning is decided before a stylesheet is read. The listeners ride the document, since
 * the selection can be raised on an element beside the pressed one.
 */
function holdOffPlatformPress(host: Window): () => void {
  const swallow = (event: Event) => event.preventDefault();
  host.document.addEventListener("selectstart", swallow);
  host.document.addEventListener("contextmenu", swallow);
  return () => {
    host.document.removeEventListener("selectstart", swallow);
    host.document.removeEventListener("contextmenu", swallow);
  };
}

/**
 * Drag a block's body: the whole span moves by the pointer, so the day and the time
 * both follow it and the duration survives.
 *
 * The point INSIDE the block that was grabbed stays under the pointer, so grabbing an
 * event near its bottom does not slide its start to the pointer's minute.
 */
export function beginMoveGesture(press: GesturePress, handlers: MoveGestureHandlers): void {
  const origin = originColumn(press);
  const host = hostWindow(press);
  if (origin === null || host === null) return;
  const grabAt = minuteAt(press.clientY, origin);
  if (grabAt === null) return;
  const grabOffset = grabAt - handlers.drawnStartMin;
  const { rendered, date } = handlers;
  let preview: EventSpan | null = null;
  const releasePlatformPress = holdOffPlatformPress(host);

  const stopListening = () => {
    host.removeEventListener("pointermove", onPointerMove);
    host.removeEventListener("pointerup", onPointerUp);
    host.removeEventListener("pointercancel", onPointerCancel);
    host.removeEventListener("blur", onBlur);
    releasePlatformPress();
  };

  const onPointerMove = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    const under = columnUnder(next.clientX, origin) ?? { column: origin, date };
    const minute = minuteAt(next.clientY, under.column);
    if (minute === null) return;
    const targetStart = snapMinute(minute - grabOffset);
    const from = parseCivilDate(date);
    const to = parseCivilDate(under.date) ?? from;
    if (from === null || to === null) return;
    const dayDelta = Math.round(
      (Date.UTC(to.year, to.month - 1, to.day) - Date.UTC(from.year, from.month - 1, from.day)) / 86_400_000,
    );
    const planned = planMoveTo(
      rendered,
      dayDelta * DAY_MINUTES + (targetStart - handlers.drawnStartMin),
    );
    if (planned === null) return;
    preview = planned;
    handlers.onPreview(planned);
  };

  const onPointerUp = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    stopListening();
    if (preview === null) {
      handlers.onTap?.();
      return;
    }
    handlers.onCommit(preview);
  };

  const cancel = () => {
    stopListening();
    handlers.onCancel?.();
  };

  const onPointerCancel = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    cancel();
  };

  const onBlur = () => cancel();

  host.addEventListener("pointermove", onPointerMove);
  host.addEventListener("pointerup", onPointerUp);
  host.addEventListener("pointercancel", onPointerCancel);
  host.addEventListener("blur", onBlur);
}

/** What a surface supplies for a create-drag. */
export type CreateGestureHandlers = {
  /** The day column that was pressed. */
  readonly date: string;
  /** The range a drag has drawn so far, snapped, `from < to` always. */
  readonly onRange: (from: number, to: number) => void;
  /** The drag ended: clear the preview and act on the range. */
  readonly onDrawn: (from: number, to: number) => void;
  /** A press that never moved: a TAP at that minute, which is a different act. */
  readonly onTap: (minute: number) => void;
  readonly onCancel?: () => void;
};

/**
 * Press and drag on empty hour space: draw a range, then hand it over.
 *
 * `onDrawn` gets the range CLAMPED to the day, and a drag never produces an empty one
 * (a zero-length event is not a shape either client writes). A press that does not
 * move resolves to `onTap` with the minute it landed on, because a phone has no
 * second gesture for "create here".
 */
export function beginCreateGesture(press: GesturePress, handlers: CreateGestureHandlers): void {
  const origin = originColumn(press);
  const host = hostWindow(press);
  if (origin === null || host === null) return;
  const anchor = minuteAt(press.clientY, origin);
  if (anchor === null) return;
  let from = anchor;
  let to = anchor + SNAP_MINUTES;
  let dragged = false;
  const releasePlatformPress = holdOffPlatformPress(host);

  const stopListening = () => {
    host.removeEventListener("pointermove", onPointerMove);
    host.removeEventListener("pointerup", onPointerUp);
    host.removeEventListener("pointercancel", onPointerCancel);
    host.removeEventListener("blur", onBlur);
    releasePlatformPress();
  };

  const onPointerMove = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    const minute = minuteAt(next.clientY, origin);
    if (minute === null) return;
    dragged = true;
    from = Math.min(anchor, minute);
    to = Math.max(Math.max(anchor, minute), from + SNAP_MINUTES);
    handlers.onRange(from, to);
  };

  const onPointerUp = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    stopListening();
    if (!dragged) {
      handlers.onTap(anchor);
      return;
    }
    // `23:59`, because a clock has 1440 minutes and 1440 is not one.
    const startMin = Math.min(from, DAY_MINUTES - SNAP_MINUTES);
    const endMin = Math.min(Math.max(to, startMin + SNAP_MINUTES), DAY_MINUTES - 1);
    handlers.onDrawn(startMin, endMin);
  };

  const cancel = () => {
    stopListening();
    handlers.onCancel?.();
  };

  const onPointerCancel = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    cancel();
  };

  const onBlur = () => cancel();

  host.addEventListener("pointermove", onPointerMove);
  host.addEventListener("pointerup", onPointerUp);
  host.addEventListener("pointercancel", onPointerCancel);
  host.addEventListener("blur", onBlur);
}

/** How long a press has to last before the phone opens a draft. Long enough that a
 *  scroll or a tap cannot reach it, short enough that it does not feel like the
 *  device missed the press. */
export const HOLD_CREATE_MS = 400;

/** How far a finger may travel before the hold is abandoned: under this the press
 *  is still a press, over it the gesture was a drag the surface does not own. */
export const HOLD_CREATE_SLOP_PX = 8;

/** The slot a fresh hold opens with, before the finger's own drag resizes it. */
export const HOLD_CREATE_MINUTES = 30;

/** What a surface supplies for a hold-to-create. */
export type HoldCreateGestureHandlers = {
  /** The day column that was pressed. */
  readonly date: string;
  /** The draft's current range, snapped, `from < to` always. */
  readonly onRange: (from: number, to: number) => void;
  /** The finger lifted with a draft open: act on that range once. */
  readonly onDrawn: (from: number, to: number) => void;
  /** The draft has to go without being acted on (the platform took the pointer). */
  readonly onCancelled: () => void;
};

/**
 * Press AND HOLD on empty hour space, then drag to size the event.
 *
 * **Why a hold rather than a drag or a tap** (owner, 2026-12-07: "tıklama kısmı çok
 * hassas, burda tıklarken event oluşturmamalı basılı tutarken oluşturmalı"). The
 * phone's axis is a scroll surface and a tap target at once, so a press that does
 * nothing but start a form made every attempt to scroll and every stray touch
 * create something. The three states are now distinct: a tap does NOTHING, a press
 * held past {@link HOLD_CREATE_MS} opens a {@link HOLD_CREATE_MINUTES} draft, and
 * the same hold's vertical drag resizes that draft before the finger lifts.
 *
 * A drag that never became a hold does nothing either, which is what leaves a
 * vertical sweep on the axis free to scroll. The gesture therefore owns no path
 * that writes: the draft is the caller's preview, and only its release hands a
 * range over.
 */
export function beginHoldCreateGesture(
  press: GesturePress,
  handlers: HoldCreateGestureHandlers,
): void {
  const origin = originColumn(press);
  const host = hostWindow(press);
  if (origin === null || host === null) return;
  const anchor = minuteAt(press.clientY, origin);
  if (anchor === null) return;
  const startX = press.clientX;
  const startY = press.clientY;
  let timer: number | null = null;
  let draft: { from: number; to: number } | null = null;

  /**
   * **Hold the axis still once the draft is armed.** The axis is a `pan-y`
   * scroller, so without this the browser takes the finger's first vertical move
   * for a scroll, sends `pointercancel`, and the resize the gesture advertises
   * never happens on a phone (review finding on myne-md/myne#183). A non-passive
   * `touchmove` that preventDefaults before the finger has travelled anywhere is
   * what keeps the pan from starting: nothing has been committed while the hold was
   * being timed, so the first move is still cancelable.
   */
  const onTouchMove = (event: TouchEvent) => {
    if (draft === null) return;
    if (event.cancelable) event.preventDefault();
  };

  /**
   * **The platform's own long press is not this gesture**, and it is the caret the
   * owner saw over the draft: the shared hold-off is what takes it away (owner,
   * 2026-12-09: "basılı tutup event oluştururken hala caret select atıyor").
   */
  const releasePlatformPress = holdOffPlatformPress(host);

  const stopListening = () => {
    host.removeEventListener("pointermove", onPointerMove);
    host.removeEventListener("pointerup", onPointerUp);
    host.removeEventListener("pointercancel", onPointerCancel);
    host.removeEventListener("blur", onBlur);
    host.document.removeEventListener("touchmove", onTouchMove);
    releasePlatformPress();
    if (timer !== null) {
      host.clearTimeout(timer);
      timer = null;
    }
  };

  /** The draft's range for a pointer at `clientY`: the pressed minute stays one end
   *  and the finger moves the other, so the event grows in the direction it was
   *  dragged and never inverts. */
  const rangeAt = (clientY: number, minimum = SNAP_MINUTES) => {
    const minute = minuteAt(clientY, origin);
    if (minute === null) return null;
    const from = Math.min(anchor, minute);
    const to = Math.max(Math.max(anchor, minute), from + minimum);
    // 23:59 because a clock has 1440 minutes and 1440 is not one.
    const startMin = Math.min(from, DAY_MINUTES - SNAP_MINUTES);
    return { from: startMin, to: Math.min(Math.max(to, startMin + SNAP_MINUTES), DAY_MINUTES - 1) };
  };

  const onPointerMove = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    if (draft === null) {
      // Still waiting out the hold. A finger that travels is scrolling, not
      // pressing, so the gesture ends silently rather than guessing.
      if (
        Math.abs(next.clientX - startX) > HOLD_CREATE_SLOP_PX ||
        Math.abs(next.clientY - startY) > HOLD_CREATE_SLOP_PX
      ) {
        stopListening();
      }
      return;
    }
    const range = rangeAt(next.clientY);
    if (range === null) return;
    draft = range;
    handlers.onRange(range.from, range.to);
  };

  const onPointerUp = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    const open = draft;
    stopListening();
    if (open === null) return;
    handlers.onDrawn(open.from, open.to);
  };

  const cancel = () => {
    const open = draft;
    stopListening();
    if (open !== null) handlers.onCancelled();
  };

  const onPointerCancel = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    cancel();
  };

  const onBlur = () => cancel();

  timer = host.setTimeout(() => {
    timer = null;
    // The slot opens at the owner's own size, not at the gesture's grain: holding
    // still should hand over a half-hour event, and the drag is what makes it
    // longer or shorter.
    const range = rangeAt(startY, HOLD_CREATE_MINUTES);
    if (range === null) return;
    draft = range;
    handlers.onRange(range.from, range.to);
  }, HOLD_CREATE_MS);

  host.addEventListener("pointermove", onPointerMove);
  host.addEventListener("pointerup", onPointerUp);
  host.addEventListener("pointercancel", onPointerCancel);
  host.addEventListener("blur", onBlur);
  // Non-passive from the start: a listener added later cannot be made passive, and
  // this one only acts once a draft exists.
  host.document.addEventListener("touchmove", onTouchMove, { passive: false });
}

export type TapGestureHandlers = {
  readonly onTap: () => void;
};

export function beginTapGesture(press: GesturePress, handlers: TapGestureHandlers): void {
  const host = hostWindow(press);
  if (host === null) return;
  const startX = press.clientX;
  const startY = press.clientY;

  const stopListening = () => {
    host.removeEventListener("pointermove", onPointerMove);
    host.removeEventListener("pointerup", onPointerUp);
    host.removeEventListener("pointercancel", onPointerCancel);
    host.removeEventListener("blur", onBlur);
  };

  const onPointerMove = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    if (
      Math.abs(next.clientX - startX) > HOLD_CREATE_SLOP_PX ||
      Math.abs(next.clientY - startY) > HOLD_CREATE_SLOP_PX
    ) {
      stopListening();
    }
  };

  const onPointerUp = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    stopListening();
    handlers.onTap();
  };

  const onPointerCancel = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    stopListening();
  };

  const onBlur = () => stopListening();

  host.addEventListener("pointermove", onPointerMove);
  host.addEventListener("pointerup", onPointerUp);
  host.addEventListener("pointercancel", onPointerCancel);
  host.addEventListener("blur", onBlur);
}

/** Drag one end of a block: that instant moves, the other one stays. */
export function beginResizeGesture(press: GesturePress, handlers: ResizeGestureHandlers): void {
  const column = originColumn(press);
  const host = hostWindow(press);
  if (column === null || host === null) return;
  const { rendered, date, edge } = handlers;
  let preview: EventSpan | null = null;
  const releasePlatformPress = holdOffPlatformPress(host);

  const stopListening = () => {
    host.removeEventListener("pointermove", onPointerMove);
    host.removeEventListener("pointerup", onPointerUp);
    host.removeEventListener("pointercancel", onPointerCancel);
    host.removeEventListener("blur", onBlur);
    releasePlatformPress();
  };

  const onPointerMove = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    const minute = minuteAt(next.clientY, column);
    if (minute === null) return;
    const hh = String(Math.floor(minute / 60)).padStart(2, "0");
    const mm = String(minute % 60).padStart(2, "0");
    const planned = planEdgeResize(rendered, edge, `${date} ${hh}:${mm}`);
    if (planned === null) return;
    preview = planned;
    handlers.onPreview(planned);
  };

  const onPointerUp = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    stopListening();
    if (preview !== null) handlers.onCommit(preview);
  };

  const cancel = () => {
    stopListening();
    handlers.onCancel?.();
  };

  const onPointerCancel = (next: PointerEvent) => {
    if (next.pointerId !== press.pointerId) return;
    cancel();
  };

  const onBlur = () => cancel();

  host.addEventListener("pointermove", onPointerMove);
  host.addEventListener("pointerup", onPointerUp);
  host.addEventListener("pointercancel", onPointerCancel);
  host.addEventListener("blur", onBlur);
}
