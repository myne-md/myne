// The mobile app container's height arithmetic, as a pure function (H1).
//
// WHY THIS IS NOT INLINE IN `App.tsx`. The defect it fixes is arithmetic that was
// silently wrong on Android: under `targetSdk` 36 the window is edge-to-edge, the
// system does not resize it for the on-screen keyboard, and `visualViewport.height`
// keeps reporting the full screen. Measured by the 2026-12-03 QA pilot: the Undo bar
// at `y 2283-2399` on a 2400 px screen with the keyboard starting at `y 1490`. The
// clamp below is the whole fix on the JS side, so it is a function a test can call
// rather than a closure nobody can.

/**
 * The app container's height, in CSS px.
 *
 * `min(visualHeight, innerHeight - imeInset)`, and the `min` is the point: on iOS
 * WKWebView already shrinks `visualViewport` for the keyboard, so subtracting the
 * inset a second time there would leave a gap above the keys. Taking the smaller of
 * the two is right in both cases, and it degrades to `visualHeight` when the host
 * reports no inset at all (`0`, the desktop and web paths).
 *
 * A negative or non-finite result is floored at 0 rather than passed through: a
 * height of `-12px` on a container is a layout the browser answers unpredictably.
 */
export function fitHeight(
  visualHeight: number | undefined,
  innerHeight: number,
  imeInset: number,
): number {
  const ime = Number.isFinite(imeInset) && imeInset > 0 ? imeInset : 0;
  const layout = Number.isFinite(innerHeight) ? innerHeight - ime : 0;
  const visual = typeof visualHeight === "number" && Number.isFinite(visualHeight) ? visualHeight : layout;
  const fit = Math.min(visual, layout);
  return fit > 0 ? Math.round(fit) : 0;
}

/**
 * Whether the visual viewport reports a page zoom, in EITHER direction.
 *
 * `App.tsx`'s `useViewport` must stop tracking `visualViewport` and keep the
 * LAYOUT height for any non-unit scale: while zoomed, `vv.height`/`offsetTop`
 * describe the zoomed window, and following them reflows the whole app into
 * the smaller rectangle (defect K07: the owner screenshot showed the app at
 * 0.635 anchored top-left). Zoom-OUT below fit is now stopped at the root by
 * `mobile/index.html`'s `minimum-scale=1.0` (WKWebView scroll-view minimum
 * zoom, Android WebView's meta viewport), but a host can still report scale < 1
 * externally, so the hook treats BOTH directions the same instead of only
 * special-casing `scale > 1`. The tolerance ignores unit-scale float noise.
 */
export function isPageZoomed(scale: number | undefined): boolean {
  return typeof scale === "number" && Number.isFinite(scale) && Math.abs(scale - 1) > 0.001;
}

/** The CSS custom property the editor's floating surfaces read (H2 popups). */
export const KEYBOARD_INSET_PROPERTY = "--keyboard-inset";
