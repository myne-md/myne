// Hand-rolled positioning helper for editor floating UI surfaces (slash
// menu + selection toolbar + URL overlay).
//
// PRD `editor-mvp-baseline` Implementation Decisions § positioning. Per
// grill 2026-05-16 Q4: hand-rolled, zero new dep. VirtualList paradigm
// (`decisions.md` 2026-05-15 "Sidebar virtualization") carries the
// precedent — "start hand-rolled, swap to library only if dogfood reveals
// edge cases."
//
// Coverage:
//   - viewport-edge clamp (left / right): pull surface inward if it would
//     overflow the window.
//   - flip-above-when-no-room-below: if the surface won't fit below the
//     anchor + has room above, flip placement.
//
// Three callsites: `src/editor/slash/plugin.ts`, `src/editor/toolbar/
// plugin.ts`, `src/editor/toolbar/url-overlay.tsx`.

export type Rect = { left: number; top: number; right: number; bottom: number };

export type PositionResult = {
  /** Final left coordinate (viewport-clamped). */
  left: number;
  /** Final top coordinate (above or below anchor, viewport-clamped). */
  top: number;
  /** `true` when the surface was flipped above the anchor. */
  flipped: boolean;
};

const VIEWPORT_PADDING = 8;

/** The CSS custom property the mobile host sets to the IME inset, in px. */
export const KEYBOARD_INSET_PROPERTY = "--keyboard-inset";

/**
 * The viewport an omitted `viewport` argument resolves to.
 *
 * It used to be `window.innerWidth/innerHeight`, and on Android that height is the
 * LAYOUT height, which under edge-to-edge is the full screen even with the keyboard
 * up: the tag completion list was measured at `y 1661-1824` while the keyboard
 * started at `~1490`, and the slash / wikilink / template menus share this helper,
 * so they shared the defect (myne-md/myne#123 H2).
 *
 * `visualViewport` reports the VISIBLE box (so iOS, where WKWebView shrinks it, needs
 * nothing more), and the host's `--keyboard-inset` covers the edge-to-edge case where
 * the layout viewport is not resized at all. `min` of the two, exactly like
 * `mobile/src/lib/viewport.ts`: subtracting the inset twice would leave a gap above
 * the keys on the platform that already reports the smaller box.
 *
 * An explicit `viewport` argument still wins, which is how tests pin a size.
 */
export function defaultViewport(): { width: number; height: number } {
  if (typeof window === "undefined") return { width: 1280, height: 800 };
  const vv = window.visualViewport;
  const width = vv?.width ?? window.innerWidth;
  const layoutHeight = window.innerHeight;
  const inset = keyboardInset();
  return {
    width,
    height: Math.max(0, Math.min(vv?.height ?? layoutHeight, layoutHeight - inset)),
  };
}

/**
 * The host-reported keyboard inset in px, or `0`.
 *
 * Read from the custom property rather than from a module variable so it needs no
 * plumbing: the mobile app sets it on `document.documentElement` when the IME inset
 * event arrives (`mobile/src/App.tsx`). getComputedStyle rather than
 * `style.getPropertyValue` because either spelling of the setter then reads the same.
 */
export function keyboardInset(doc?: Document): number {
  const root = doc ?? (typeof document === "undefined" ? undefined : document);
  if (!root) return 0;
  const raw = getComputedStyle(root.documentElement).getPropertyValue(KEYBOARD_INSET_PROPERTY).trim();
  const px = Number.parseFloat(raw);
  return Number.isFinite(px) && px > 0 ? px : 0;
}

/**
 * Compute the surface's `(left, top)` given an anchor rectangle and the
 * surface's intrinsic width + height. Prefers placing the surface BELOW the
 * anchor (slash menu anchored to cursor) or ABOVE (selection toolbar);
 * caller picks via `preferredPlacement`.
 */
export function computePosition(args: {
  anchor: Rect;
  surfaceWidth: number;
  surfaceHeight: number;
  preferredPlacement: "below" | "above";
  /** Vertical gap between anchor edge and surface edge. */
  gap?: number;
  /** Viewport size; defaults to `window.innerWidth/Height` when omitted. */
  viewport?: { width: number; height: number };
}): PositionResult {
  const {
    anchor,
    surfaceWidth,
    surfaceHeight,
    preferredPlacement,
    gap = 4,
  } = args;
  const viewport = args.viewport ?? defaultViewport();

  // Horizontal: align surface's left to anchor's left, then clamp.
  let left = anchor.left;
  if (left + surfaceWidth + VIEWPORT_PADDING > viewport.width) {
    left = viewport.width - surfaceWidth - VIEWPORT_PADDING;
  }
  if (left < VIEWPORT_PADDING) {
    left = VIEWPORT_PADDING;
  }

  // Vertical: try preferred placement first; flip if it doesn't fit AND the
  // opposite side has more room.
  const roomBelow = viewport.height - anchor.bottom - gap - VIEWPORT_PADDING;
  const roomAbove = anchor.top - gap - VIEWPORT_PADDING;
  let top: number;
  let flipped: boolean;
  if (preferredPlacement === "below") {
    if (surfaceHeight <= roomBelow || roomBelow >= roomAbove) {
      top = anchor.bottom + gap;
      flipped = false;
    } else {
      top = anchor.top - gap - surfaceHeight;
      flipped = true;
    }
  } else {
    if (surfaceHeight <= roomAbove || roomAbove >= roomBelow) {
      top = anchor.top - gap - surfaceHeight;
      flipped = false;
    } else {
      top = anchor.bottom + gap;
      flipped = true;
    }
  }

  // Vertical clamp (final safety net for tiny viewports).
  if (top + surfaceHeight + VIEWPORT_PADDING > viewport.height) {
    top = viewport.height - surfaceHeight - VIEWPORT_PADDING;
  }
  if (top < VIEWPORT_PADDING) {
    top = VIEWPORT_PADDING;
  }

  return { left, top, flipped };
}
