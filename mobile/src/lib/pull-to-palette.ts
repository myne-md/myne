// Pull down from the top of a list to open the command palette.
//
// ── Why a gesture and not a control ─────────────────────────────────────────
// The palette is already one tap away in the app header, so a second BUTTON would
// be a second way to do one thing. A pull is the gesture every phone already
// teaches for "reach for something app-wide", and it costs the surface no chrome:
// nothing is drawn while you are not pulling.
//
// ── Why it is safe to steal ─────────────────────────────────────────────────
// Only when the scroll container is already at its TOP: mid-list, a downward drag
// is scrolling, and hijacking it would make the list feel broken. The gesture also
// needs real travel (`TRIGGER_PX`), so a tap-then-drag on a row does not open it.

import { useMemo, useRef } from "react";
import type { TouchEvent } from "react";

/** How far the finger has to travel before the palette opens. */
const TRIGGER_PX = 64;

/** How much the finger has to move before this is a pull and not a tap. */
const SLOP_PX = 12;

/** True when the touch started inside a modal (a sheet, a drawer, a dialog).
 *
 *  A modal owns its own gestures: the sheets in this client are rendered INSIDE
 *  the pane whose list listens for this pull, so a drag-down on a sheet's grabber
 *  — or a scroll inside its body — travelled up to these handlers and opened the
 *  palette underneath. `Sheet` marks its root `data-overlay="modal"`; the DOM
 *  query is the belt to the ancestor walk's braces, so a modal mounted in a
 *  portal still counts (owner, 2026-12-04). */
function insideModal(target: EventTarget | null): boolean {
  let el = target instanceof HTMLElement ? target : null;
  while (el !== null) {
    if (el.dataset.overlay === "modal") return true;
    el = el.parentElement;
  }
  return typeof document !== "undefined" && document.querySelector('[data-overlay="modal"]') !== null;
}

/** The nearest scrollable ancestor-or-self, so the "at the top" test is real. */
function scrollerOf(node: HTMLElement | null): HTMLElement | null {
  let el = node;
  while (el !== null) {
    const style = getComputedStyle(el);
    if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) return el;
    el = el.parentElement;
  }
  return null;
}

export interface PullToOpenHandlers {
  onTouchStart: (event: TouchEvent<HTMLElement>) => void;
  onTouchMove: (event: TouchEvent<HTMLElement>) => void;
  onTouchEnd: () => void;
}

/** Touch handlers that open `onOpen` on a pull from the top. Spread them on the
 *  container whose list should be pulled. */
export function usePullToOpen(onOpen: () => void): PullToOpenHandlers {
  const start = useRef<{ y: number; armed: boolean; fired: boolean } | null>(null);

  return useMemo<PullToOpenHandlers>(
    () => ({
      onTouchStart: (event) => {
        const touch = event.touches[0];
        if (touch === undefined) return;
        if (insideModal(event.target)) {
          start.current = null;
          return;
        }
        const scroller = scrollerOf(event.target as HTMLElement);
        // Armed only at the top: anywhere else a downward drag is a scroll.
        start.current = { y: touch.clientY, armed: (scroller?.scrollTop ?? 0) <= 0, fired: false };
      },
      onTouchMove: (event) => {
        const state = start.current;
        const touch = event.touches[0];
        if (state === null || !state.armed || state.fired || touch === undefined) return;
        const travel = touch.clientY - state.y;
        if (travel < SLOP_PX) return;
        if (travel < TRIGGER_PX) return;
        state.fired = true;
        onOpen();
      },
      onTouchEnd: () => {
        start.current = null;
      },
    }),
    [onOpen],
  );
}
