// @vitest-environment jsdom
//
// The boot fallback panel (`mobile/public/boot-fallback.js`, defect K02).
//
// It exists for the one failure nothing inside the app can report: a main bundle
// the engine cannot PARSE, so no app code runs at all. Its two signals are a
// capture-phase `error` on the module script and a timer, because a bundle that
// does not parse can also fail to fire that event.
//
// # The defect this file guards (myne-md/myne#112 review, D7)
//
// The timer cannot tell a SLOW boot from a FAILED one until something mounts. On
// a slow device it fired first, revealed "Myne could not start on this device",
// and the app then came up underneath it — and `check()` returned "done" as soon
// as anything had mounted, clearing the interval and leaving the panel up. A
// working app was reported as unstartable for the rest of the session.
//
// # Why it reads and evaluates the file
//
// The script is a classic `<script>` in `public/`, copied verbatim into `dist`
// because it has to survive a bundle the module system never loads. So it is not
// importable, and the property under test is the interval's own state machine
// over real ticks, which no static assertion reaches. It is evaluated the way the
// WebView evaluates it — against a DOM built from `index.html`'s own boot markup,
// with `window` supplied per test so one run's `error` listener cannot be called
// by another's.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const source = readFileSync(resolve(process.cwd(), "public/boot-fallback.js"), "utf8");

/**
 * `index.html`'s boot markup, in the shape that matters: the panel carries its
 * layout INLINE (`display: flex`), because a failed boot never loads the sheet
 * that could supply it. That inline `display` is what made `hidden` inert here
 * and is kept in the fixture on purpose — a fixture without it would pass over
 * the defect (see the `setVisible` comment in the script).
 */
function installDom(): void {
  document.body.innerHTML =
    '<div id="root"></div>' +
    '<div id="boot-fallback" hidden style="position: fixed; inset: 0; display: flex">' +
    "<strong>Myne could not start on this device</strong>" +
    '<p id="boot-fallback-detail"></p>' +
    "</div>";
}

/**
 * Evaluate the script as a classic `<script>` would, and hand back the way to
 * fire the error signal it listens for. `window` is a per-call stand-in, so a run
 * in one test cannot keep listening during the next one.
 */
function runFallbackScript(): { fireScriptError: (src?: string) => void } {
  const errorListeners: EventListener[] = [];
  const scriptWindow = {
    addEventListener: (type: string, listener: EventListener) => {
      if (type === "error") errorListeners.push(listener);
    },
  };
  new Function("window", "document", source)(scriptWindow, document);
  return {
    fireScriptError(src = "/assets/boot.js") {
      const target = document.createElement("script");
      target.src = src;
      const event = new Event("error") as Event & { target: EventTarget };
      Object.defineProperty(event, "target", { value: target });
      for (const listener of errorListeners) listener(event);
    },
  };
}

const panel = () => document.getElementById("boot-fallback") as HTMLElement;
const detail = () => document.getElementById("boot-fallback-detail") as HTMLElement;
const mountApp = () => document.getElementById("root")!.appendChild(document.createElement("div"));
/** The property a user sees. `hidden` is the flag; `display` is the behaviour. */
const visible = () => getComputedStyle(panel()).display !== "none";

describe("the mobile boot fallback panel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installDom();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("reveals the panel when nothing mounts, and keeps it up", () => {
    // The positive control: without this, a script that did nothing at all would
    // pass every assertion below.
    runFallbackScript();
    expect(visible()).toBe(false);

    vi.advanceTimersByTime(8_500);
    expect(visible()).toBe(true);
    expect(panel().hidden).toBe(false);
    expect(detail().textContent).toContain("no UI mounted");

    // A boot that never mounts is the case the panel is FOR, so it stays.
    vi.advanceTimersByTime(30_000);
    expect(visible()).toBe(true);
  });

  it("starts hidden over markup whose inline style would show it", () => {
    // The fixture's `display: flex` beats the UA `[hidden] { display: none }`,
    // and this client ships no `!important` override, so the ATTRIBUTE is inert:
    // only `style.display` hides the panel on a real device.
    expect(visible()).toBe(true); // the raw fixture, before the script runs
    runFallbackScript();
    expect(visible()).toBe(false);
    expect(panel().hidden).toBe(true);
  });

  it("reveals the panel from the script error signal alone", () => {
    const { fireScriptError } = runFallbackScript();
    fireScriptError();
    expect(visible()).toBe(true);
    expect(detail().textContent).toContain("script failed");
  });

  it("hides the panel again when the app mounts after the timeout", () => {
    // The reported defect: a boot slower than the timer was reported as a failed
    // boot, and mounting did not take it back.
    runFallbackScript();
    vi.advanceTimersByTime(8_500);
    expect(visible()).toBe(true);

    mountApp();
    vi.advanceTimersByTime(500);

    expect(visible()).toBe(false);
    expect(panel().hidden).toBe(true);
  });

  it("stops the timer once the app is up", () => {
    runFallbackScript();
    mountApp();
    vi.advanceTimersByTime(500);
    expect(visible()).toBe(false);

    // Tear the UI down again, far past the timeout. A still-running interval
    // would see "nothing mounted" and reveal the panel on its next tick.
    document.getElementById("root")!.innerHTML = "";
    vi.advanceTimersByTime(30_000);
    expect(visible()).toBe(false);
  });

  it("does not reveal the panel over a mounted app", () => {
    // The listener stays attached for the life of the page, so every later lazy
    // chunk that fails to parse fires the same signal. Reporting a boot failure
    // over the UI the user is using is the same lie in a different trigger.
    const { fireScriptError } = runFallbackScript();
    mountApp();
    vi.advanceTimersByTime(500);

    fireScriptError("/assets/lazy-chunk.js");
    expect(visible()).toBe(false);
  });
});
