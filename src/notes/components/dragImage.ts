// A fixed-size drag ghost for sidebar rows (owner report, 2026-12-07).
//
// A drag started without `setDragImage` uses the browser's own snapshot of the
// dragged element, and that snapshot is where the gesture stops being ours. On
// one Linux/WebKitGTK setup the snapshot came out scaled by the display's factor
// on top of the row's own transform, so the card that followed the pointer was
// several times the row's size - the note you were moving filled the sidebar.
// macOS and the other Linux builds render it correctly, which is why this was
// reported as one distro misbehaving rather than as a bug in the list.
//
// Rather than chase which compositor scales what, the drag image is now OURS:
// one small pill carrying the row's text at a size we choose. That is the only
// way this class of bug can close for a surface we ship to unknown display
// stacks, and it reads better anyway - the ghost no longer covers the folder it
// is about to be dropped into.

/** Widest the ghost may get, in CSS pixels. Long titles ellipsize instead of
 *  dragging a sidebar-width card across the editor. */
const MAX_GHOST_WIDTH = 260;
/** Tallest the ghost may get: one note row's resting height. */
const GHOST_HEIGHT = 30;

/**
 * Hand the drag a small, fixed-size image of `source`'s text.
 *
 * `source` is the row element the gesture started on; `null`/`undefined` (a
 * test, or a synthetic drag) leaves the browser's default in place, which is no
 * worse than before this existed.
 */
export function setRowDragImage(
  dataTransfer: DataTransfer | null | undefined,
  source: Element | null | undefined,
): void {
  // A synthetic drag (a test, or a browser that hands us no transfer) has no
  // image to set, and the row's box is what sizes the ghost, so both are
  // required.
  if (dataTransfer == null || source == null) return;
  if (typeof dataTransfer.setDragImage !== "function") return;
  const text = (source.textContent ?? "").replace(/\s+/g, " ").trim();
  if (text === "") return;

  const rect = source.getBoundingClientRect();
  const ghost = document.createElement("div");
  ghost.textContent = text;
  // Fixed and off-screen: the ghost has to be RENDERED at the moment
  // `setDragImage` reads it, but it must never be seen in place.
  ghost.style.cssText = [
    "position: fixed",
    "top: -1000px",
    "left: -1000px",
    `width: ${Math.max(80, Math.min(rect.width || MAX_GHOST_WIDTH, MAX_GHOST_WIDTH))}px`,
    `height: ${GHOST_HEIGHT}px`,
    "display: flex",
    "align-items: center",
    "box-sizing: border-box",
    "padding: 0 10px",
    "border-radius: 6px",
    "border: 1px solid var(--line-1)",
    "background: var(--paper-2)",
    "color: var(--ink-1)",
    "font: inherit",
    "font-size: var(--text-sm)",
    "overflow: hidden",
    "white-space: nowrap",
    "text-overflow: ellipsis",
    "pointer-events: none",
  ].join("; ");
  document.body.appendChild(ghost);
  try {
    dataTransfer.setDragImage(ghost, 12, Math.round(GHOST_HEIGHT / 2));
  } finally {
    // The spec reads the image when the call returns; removing it on the next
    // task keeps WebKit (which paints it a frame later) happy and the DOM clean.
    setTimeout(() => ghost.remove(), 0);
  }
}
