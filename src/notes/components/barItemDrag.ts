// Dragging one bottom-bar item to a new place in its cluster.
//
// ── Why this is not the platform drag ───────────────────────────────────────
// The bar carried `draggable` plus `dragstart`/`dragover`/`drop`, and the gesture
// never started from an item inside the desktop webview: an item's child is a
// button and the platform claimed the gesture first (owner, 2026-12-05: "tutup
// sağa sola oynatabildiğin bir sistem vardı, muhtemelen bir noktada onu
// uçurmuşuz, onu tekrar yapalım"). A pointer drag is the same discipline the home
// board and the tab strip already use, and it behaves the same in every webview.
//
// ── Why the press is not taken over immediately ─────────────────────────────
// A press on a bar control has to stay a click. Nothing is prevented and nothing
// is captured until the pointer has travelled `BAR_DRAG_PX`, so a click still
// reaches its button; from then on the gesture IS a drag, and the click it would
// have ended in is swallowed so releasing over another control does not press it.
//
// The geometry (which side of the hovered item the caret sits on, and the reorder
// itself) lives in `reorderDnd`/`barItemsOrder`: this module owns only the gesture.

import { edgeAtX } from "./reorderDnd";

/** How far the pointer travels before a press on a bar item becomes a drag. */
export const BAR_DRAG_PX = 4;

/** Where a dragged item would land: the item it is over, and which side. */
export interface BarDropTarget {
  id: string;
  edge: "before" | "after";
}

export interface BarDragHooks {
  /** The gesture passed the threshold: the caller marks the item as dragged. */
  onStart: (id: string) => void;
  /** The insertion point under the pointer, or `null` when it is over nothing. */
  onTarget: (target: BarDropTarget | null) => void;
  /** Released over a different item: the caller writes the new order. */
  onDrop: (draggedId: string, target: BarDropTarget) => void;
  /** The gesture is over, whatever it did: the caller clears its drag state. */
  onEnd: () => void;
}

/** The part of a pointer event this gesture reads. */
export interface BarDragOrigin {
  button: number;
  clientX: number;
  clientY: number;
  pointerId: number;
}

/**
 * Track a press on the bar item `id` until it is released; the returned function
 * abandons the gesture.
 *
 * The window listeners survive the pointer leaving the item — nothing is captured,
 * because a captured pointer retargets the click a plain press has to keep. A
 * CANCELLED gesture is not a drop: `pointercancel` or the window losing focus used
 * to run the release path, which rewrote and synced the order to whatever item the
 * pointer last passed over, and a gesture that never ended left its listeners
 * behind (review findings, myne-md/myne#159).
 */
export function beginBarItemDrag(
  id: string,
  origin: BarDragOrigin,
  hooks: BarDragHooks,
): () => void {
  if (origin.button !== 0) return () => {};
  let dragging = false;
  let target: BarDropTarget | null = null;

  /** The item under a point, and which side of it the pointer is on. */
  const targetAt = (clientX: number, clientY: number): BarDropTarget | null => {
    const over = document
      .elementFromPoint(clientX, clientY)
      ?.closest<HTMLElement>("[data-bar-item-id]");
    const overId = over?.dataset.barItemId;
    if (over === null || over === undefined || overId === undefined || overId === id) {
      return null;
    }
    return { id: overId, edge: edgeAtX(over, clientX) };
  };

  const trackPointer = (e: PointerEvent) => {
    if (e.pointerId !== origin.pointerId) return;
    if (!dragging) {
      const travelled =
        Math.abs(e.clientX - origin.clientX) + Math.abs(e.clientY - origin.clientY);
      if (travelled < BAR_DRAG_PX) return;
      dragging = true;
      hooks.onStart(id);
    }
    target = targetAt(e.clientX, e.clientY);
    hooks.onTarget(target);
  };

  const stopListening = () => {
    window.removeEventListener("pointermove", trackPointer);
    window.removeEventListener("pointerup", releasePointer);
    window.removeEventListener("pointercancel", cancelPointer);
    window.removeEventListener("blur", cancelPointer);
  };

  const finish = (commit: boolean) => {
    stopListening();
    if (commit && dragging) {
      // The release lands on whatever is under the pointer, and a bar item is
      // usually a button: without this the drag would also press it.
      const swallow = (ev: MouseEvent) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      // The release does not always produce a click (it can land outside the
      // window), so the listener also lifts itself on the next task: one left
      // behind would swallow the user's next real click.
      setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
      if (target !== null) hooks.onDrop(id, target);
    }
    hooks.onTarget(null);
    hooks.onEnd();
  };

  const releasePointer = (e: PointerEvent) => {
    if (e.pointerId !== origin.pointerId) return;
    // **The release is its own sample.** A fast gesture can end on an item the
    // pointer never produced a move event over, and dropping on the last hovered one
    // put the item where the pointer had already left (review finding,
    // myne-md/myne#159).
    if (dragging) target = targetAt(e.clientX, e.clientY);
    finish(true);
  };

  /** Abandoned: no drop, no click to swallow, just back to rest. */
  const cancelPointer = () => {
    finish(false);
  };

  window.addEventListener("pointermove", trackPointer);
  window.addEventListener("pointerup", releasePointer);
  window.addEventListener("pointercancel", cancelPointer);
  window.addEventListener("blur", cancelPointer);
  return cancelPointer;
}
