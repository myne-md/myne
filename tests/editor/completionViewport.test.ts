// The completion popup's placement and the default viewport it is measured against
// (myne-md/myne#123 H2).
//
// The 2026-12-03 QA pilot measured the `#` completion list at y 1661-1824 while
// the Android keyboard started at y 1490: the whole list under the keys. Two causes,
// and neither is visible from a screenshot alone:
//
//   1. CM's tooltip places itself in LAYOUT viewport coordinates, and the mobile host
//      never asked for `aboveCursor`;
//   2. this tree's own positioning helper defaulted to `window.innerHeight`, which
//      under edge-to-edge is the full screen even with the keyboard up, so the slash
//      / wikilink / template menus carried the same defect.
//
// These are the two defaults, as data.

import { describe, expect, it, afterEach, vi } from "vitest";
import { completionConfig } from "@myne/editor/completion";
import { defaultViewport, keyboardInset } from "@myne/editor/positioning";

afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as { document?: unknown }).document;
});

describe("the completion config", () => {
  it("keeps CM's own placement unless a host asks otherwise", () => {
    // Desktop bit-for-bit: `aboveCursor` false is what CM does when the option is
    // absent, so the default is a statement rather than a new behaviour.
    expect(completionConfig()?.aboveCursor).toBe(false);
    expect(completionConfig({})?.aboveCursor).toBe(false);
    expect(completionConfig({ aboveCursor: true })?.aboveCursor).toBe(true);
  });

  it("still carries the one override set", () => {
    // `override` is per-config, so a second autocompletion() call would clobber the
    // first: the emoji and tag sources must both stay in the single config.
    const config = completionConfig({ aboveCursor: true });
    expect(Array.isArray(config?.override)).toBe(true);
    expect(config?.override?.length).toBe(2);
    expect(config?.activateOnTyping).toBe(true);
  });
});

describe("the default viewport", () => {
  const stubWindow = (opts: { innerHeight: number; vv?: { width: number; height: number } }) => {
    vi.stubGlobal("window", { innerWidth: 400, innerHeight: opts.innerHeight, visualViewport: opts.vv });
  };

  it("uses the visual viewport when the host reports one", () => {
    stubWindow({ innerHeight: 800, vv: { width: 390, height: 500 } });
    expect(defaultViewport()).toEqual({ width: 390, height: 500 });
  });

  it("subtracts the keyboard inset when the layout viewport was not resized", () => {
    // The Android case: `visualViewport` still says 800 because the window was never
    // resized, and the host's custom property is the only report of the keyboard.
    stubWindow({ innerHeight: 800, vv: { width: 390, height: 800 } });
    vi.stubGlobal("document", {
      documentElement: {},
    });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => " 300px " }));
    expect(keyboardInset()).toBe(300);
    expect(defaultViewport().height).toBe(500);
  });

  it("takes the smaller box, so the inset is never subtracted twice", () => {
    // The whole reason for `min`: a platform that already shrank the visual viewport
    // (iOS) must keep its own number when it is the smaller one, and one that did
    // not (Android) must lose the inset. Checking both sides is what pins `min`
    // rather than an unconditional subtraction.
    stubWindow({ innerHeight: 800, vv: { width: 390, height: 520 } });
    vi.stubGlobal("document", { documentElement: {} });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "300px" }));
    expect(defaultViewport().height).toBe(500);

    stubWindow({ innerHeight: 800, vv: { width: 390, height: 480 } });
    expect(defaultViewport().height).toBe(480);
  });

  it("treats an absent or nonsense inset as zero", () => {
    stubWindow({ innerHeight: 800 });
    expect(keyboardInset()).toBe(0);
    expect(defaultViewport()).toEqual({ width: 400, height: 800 });
  });

  it("falls back to a fixed size with no window at all", () => {
    vi.stubGlobal("window", undefined);
    expect(defaultViewport()).toEqual({ width: 1280, height: 800 });
  });
});
