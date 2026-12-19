// The mobile container's height arithmetic (myne-md/myne#123 H1).
//
// Under `targetSdk` 36 on Android 15+ the window is edge-to-edge, so the system does
// not resize it for the keyboard and `visualViewport.height` keeps reporting the full
// screen. The 2026-12-03 QA pilot measured the consequence: the Undo bar at
// y 2283-2399 on a 2400 px screen with the keyboard starting at y 1490, i.e. laid out
// where nothing can see or tap it. `mobile/src-tauri/tauri-plugin-ime-inset` reports
// the IME inset; `fitHeight` is the clamp that consumes it.
//
// The clamp's own failure mode is subtracting the inset on a platform that already
// shrank the box, which leaves a gap above the keys on iOS. That is the `min`.

import { describe, expect, it } from "vitest";
import { fitHeight, isPageZoomed, KEYBOARD_INSET_PROPERTY } from "../src/lib/viewport";

describe("fitHeight", () => {
  it("leaves the height alone when there is no inset", () => {
    expect(fitHeight(800, 800, 0)).toBe(800);
    // The web and iOS paths: the host reports nothing.
    expect(fitHeight(520, 800, 0)).toBe(520);
  });

  it("subtracts the reported inset when the layout viewport was not resized", () => {
    // The measured Android case, in CSS px: 2400 px tall screen, keyboard from 1490.
    expect(fitHeight(2400, 2400, 910)).toBe(1490);
    expect(fitHeight(800, 800, 300)).toBe(500);
  });

  it("never subtracts the inset twice", () => {
    // iOS already reports the smaller visual viewport, so `min` keeps it.
    expect(fitHeight(500, 800, 300)).toBe(500);
    expect(fitHeight(400, 800, 300)).toBe(400);
  });

  it("clamps nonsense to zero rather than passing it to CSS", () => {
    expect(fitHeight(100, 100, 400)).toBe(0);
    expect(fitHeight(100, 100, Number.NaN)).toBe(100);
    expect(fitHeight(100, 100, -50)).toBe(100);
    expect(fitHeight(undefined, 640, 0)).toBe(640);
    expect(fitHeight(undefined, 640, 140)).toBe(500);
  });

  it("rounds to a whole CSS pixel", () => {
    // `visualViewport` reports fractional CSS px on a zoomed page; a fractional
    // container height is a subpixel seam nobody asked for.
    expect(fitHeight(500.4, 800, 0)).toBe(500);
    expect(fitHeight(500.6, 800, 0)).toBe(501);
  });

  it("names the property the popups read", () => {
    // The same string `editor/src/positioning.ts` reads, which is what carries the
    // inset to the slash / wikilink / template menus as well as the container.
    expect(KEYBOARD_INSET_PROPERTY).toBe("--keyboard-inset");
  });
});

describe("isPageZoomed", () => {
  it("treats unit scale as unzoomed, ignoring floating-point noise", () => {
    expect(isPageZoomed(1)).toBe(false);
    expect(isPageZoomed(0.9999)).toBe(false);
    expect(isPageZoomed(1.0009)).toBe(false);
    expect(isPageZoomed(Number.NaN)).toBe(false);
    expect(isPageZoomed(undefined)).toBe(false);
  });

  it("treats zoom-IN as zoomed", () => {
    // The WCAG 1.4.4 text-enlargement path: a pinch above fit.
    expect(isPageZoomed(1.2)).toBe(true);
    expect(isPageZoomed(2)).toBe(true);
  });

  it("treats zoom-OUT below fit as zoomed too", () => {
    // The owner-reported page-shrink shape: 0.635 of the layout. The viewport
    // meta now blocks it at the root, but a host that still reports it must not
    // make useViewport reflow the app into the smaller rectangle.
    expect(isPageZoomed(0.635)).toBe(true);
    expect(isPageZoomed(0.99)).toBe(true);
  });
});
