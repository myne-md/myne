// A pane's first paint, as a pure decision.
//
// `PaneView` starts in the loading state when a note is already active, because
// a pane that mounts with a note active has no body for it yet: the effect that
// reads one runs after the first paint. Between those two moments the editor
// would render an EMPTY document, and a reader who presses into it puts a
// selection anchor at position 0; the body then arrives underneath the gesture
// and the release extends that anchor to the clicked point, so the note opens
// with everything from its first character to the click selected and scrolled to
// the top (myne-md/myne#1071).
//
// The window is one React commit wide, which no test can reliably land inside.
// What CAN be asserted is this decision, and it can only be asserted against the
// production function: the spec used to define its own `startsLoading`, so
// "simplify back to `useState(false)`" — the exact regression — would have left
// the suite green.

/**
 * Whether a pane's `loading` state starts true.
 *
 * Defaulted from `activeId` and not from a bare `true`: a pane that mounts with
 * no note selected has nothing to load, and a loading flash on every split would
 * be a regression of its own.
 */
export function paneStartsLoading(activeId: string | null): boolean {
  return activeId !== null;
}
