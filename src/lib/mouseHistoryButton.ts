// Physical mouse back/forward buttons (owner report, 2026-12-07).
//
// The desktop has three ways into the same note history - the top bar's arrows,
// `Mod-[` / `Mod-]`, and the history the workspace keeps per pane - and a mouse
// with side buttons was a fourth one that did nothing at all. The buttons arrive
// as `mousedown` with `button` 3 (back) and 4 (forward) and fire no `click`, which
// is why a listener on `click` sees nothing from them.
//
// Kept out of the screen that wires it so the one rule worth pinning - which
// button number means which direction - is testable without a window.

/** Which way a physical side button points, or `null` for any other press. */
export function mouseHistoryButton(button: number): "back" | "forward" | null {
  if (button === 3) return "back";
  if (button === 4) return "forward";
  return null;
}
