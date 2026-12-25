#!/usr/bin/env node
// Guard: the mobile client's page-zoom block stays systemic.
//
// WHY THIS GATE EXISTS. On the iPhone build a two-finger pinch/drag resized the
// WHOLE app page: zoom-out shrank it into a ~0.63 rectangle anchored top-left
// with the native status bar untouched, and zoom-IN later magnified spaces like
// a browser page. `<meta name="viewport">` scale limits are ignored by iOS
// WebKit for user gestures since iOS 10 (`minimum-scale`, `maximum-scale`,
// `user-scalable` all of them), and `touch-action` on the root did not stop
// WKScrollView's pinch recogniser - Calendar's `pan-y` is gesture arbitration
// for its own two-finger touch handler, not page zoom. The working stop is
// native: `mobile/src-tauri/src/ios_chrome.rs` turns every WKWebView's
// scrollView zoom off (`setZoomEnabled:NO`, `bouncesZoom:NO`), called from the
// Tauri `.setup()` hook; `maximum-scale=1.0, user-scalable=no` keeps the
// web-side no-zoom contract for engines that read it and `minimum-scale=1.0` is
// the fit floor. `App.tsx`'s `useViewport` still keeps the layout height for
// any non-unit scale via `isPageZoomed(vv.scale)`.
//
// What this guard reads: `mobile/index.html`'s viewport meta (parsed by its
// tokens rather than substring), the single policy call in
// `mobile/src/App.tsx` (`isPageZoomed(vv.scale)`, not a `vv.scale > 1` special
// case), the native switch in `mobile/src-tauri/src/ios_chrome.rs` and its call
// in `mobile/src-tauri/src/lib.rs`. It fails BY NAME on each shape that would
// bring the defect back: missing/duplicate viewport meta, width not
// device-width, initial-scale/minimum-scale/maximum-scale not 1, user-scalable
// not no, App.tsx narrowing the guard back to `> 1`, or either native switch /
// its setup call removed.
//
// Wired into: CI `guards` (`scripts/ci-guards.sh`). Zero dependencies.
// Run by hand: node scripts/check-mobile-page-zoom.mjs

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const INDEX_HTML = join(ROOT, "mobile", "index.html");
export const APP_TSX = join(ROOT, "mobile", "src", "App.tsx");
export const IOS_CHROME_RS = join(ROOT, "mobile", "src-tauri", "src", "ios_chrome.rs");
export const LIB_RS = join(ROOT, "mobile", "src-tauri", "src", "lib.rs");

const near = (a, b) => Math.abs(a - b) < 0.0005;

/** Attribute value from one tag's source, handling single, double and bare. */
function attr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
  const m = tag.match(re);
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}

/** Every `<meta>` tag in the document, reduced to `{ name, content }`. */
export function metaTags(html) {
  return [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => ({
    name: attr(m[0], "name"),
    content: attr(m[0], "content"),
  }));
}

/** `width=device-width, minimum-scale=1.0` -> Map of lowercased key -> value. */
export function parseViewport(content) {
  const tokens = new Map();
  for (const part of content.split(/[,\s]+/)) {
    if (!part) continue;
    const at = part.indexOf("=");
    if (at === -1) continue;
    tokens.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim());
  }
  return tokens;
}

/**
 * Audit the viewport meta, App.tsx's scale policy and the native iOS zoom
 * switch.
 *
 * Pure over its inputs for the same reason the other guards here are: a test
 * drives synthetic HTML and source with each defect injected, rather than
 * asserting whatever the repository happens to contain today.
 */
export function audit({ indexHtml, appTsx, iosChrome = "", libRs = "" }) {
  const failures = [];
  const viewports = metaTags(indexHtml).filter(
    (m) => typeof m.name === "string" && m.name.toLowerCase() === "viewport",
  );

  if (viewports.length === 0) {
    failures.push("mobile/index.html has no viewport meta; the page loses its fit and scale floors");
  } else if (viewports.length > 1) {
    failures.push(`mobile/index.html has ${viewports.length} viewport meta tags; the policy must live in exactly one`);
  }

  if (viewports.length === 1) {
    const tokens = parseViewport(viewports[0].content ?? "");
    if (tokens.size === 0) failures.push("mobile/index.html's viewport meta has no content tokens");

    if ((tokens.get("width") ?? "").toLowerCase() !== "device-width") {
      failures.push(`mobile/index.html viewport width is ${JSON.stringify(tokens.get("width") ?? null)}, not device-width`);
    }

    const initial = Number(tokens.get("initial-scale"));
    if (!Number.isFinite(initial) || !near(initial, 1)) {
      failures.push(`mobile/index.html viewport initial-scale is ${JSON.stringify(tokens.get("initial-scale") ?? null)}, not 1.0`);
    }

    for (const [key, why] of [
      ["minimum-scale", "a value below 1 restores the page shrink, a value above 1 magnifies the initial layout"],
      ["maximum-scale", "without the 1.0 cap a pinch can magnify the page like a browser"],
    ]) {
      const raw = tokens.get(key);
      if (raw === undefined) {
        failures.push(`mobile/index.html viewport lacks ${key}=1.0; ${why}`);
      } else if (!Number.isFinite(Number(raw)) || !near(Number(raw), 1)) {
        failures.push(`mobile/index.html viewport ${key} is ${JSON.stringify(raw)}, not 1.0; ${why}`);
      }
    }

    const userScalable = tokens.get("user-scalable")?.toLowerCase();
    if (!["no", "false", "0"].includes(userScalable)) {
      failures.push(
        `mobile/index.html viewport user-scalable is ${JSON.stringify(tokens.get("user-scalable") ?? null)}; it must be no so pinch zoom stays off`,
      );
    }
  }

  if (!/\bisPageZoomed\s*\(\s*vv\.scale\s*\)/.test(appTsx)) {
    failures.push(
      "mobile/src/App.tsx does not guard useViewport with isPageZoomed(vv.scale); a non-unit scale would reflow the app " +
        "into the smaller rectangle again",
    );
  }
  if (/\bvv\.scale\s*>\s*1\b/.test(appTsx)) {
    failures.push(
      "mobile/src/App.tsx narrows the zoom guard to vv.scale > 1; both zoom directions must keep the layout height",
    );
  }

  if (!/setZoomEnabled:\s*false/.test(iosChrome)) {
    failures.push(
      "mobile/src-tauri/src/ios_chrome.rs no longer calls setZoomEnabled: false on the scrollView; iOS ignores " +
        "viewport scale limits so native page zoom returns",
    );
  }
  if (!/setBouncesZoom:\s*false/.test(iosChrome)) {
    failures.push(
      "mobile/src-tauri/src/ios_chrome.rs no longer calls setBouncesZoom: false; a pinch can rubber-band the page below fit",
    );
  }
  if (!/setMinimumZoomScale:\s*1/.test(iosChrome) || !/setMaximumZoomScale:\s*1/.test(iosChrome)) {
    failures.push(
      "mobile/src-tauri/src/ios_chrome.rs no longer pins the scrollView zoom range to [1, 1]; a WebKit transaction could re-open pinch zoom",
    );
  }
  if (!/pub fn reapply_page_zoom_guard\b/.test(iosChrome)) {
    failures.push("mobile/src-tauri/src/ios_chrome.rs lacks reapply_page_zoom_guard");
  }
  if (!/pub fn install_page_zoom_guard\b/.test(iosChrome)) {
    failures.push("mobile/src-tauri/src/ios_chrome.rs lacks install_page_zoom_guard");
  }
  if (!/ios_chrome::install_page_zoom_guard\s*\(\s*app\.handle\(\)\s*\)/.test(libRs)) {
    failures.push(
      "mobile/src-tauri/src/lib.rs does not call ios_chrome::install_page_zoom_guard(app.handle()) from setup",
    );
  }
  if (!/ios_chrome::reapply_page_zoom_guard\s*\(\s*webview\s*\)/.test(libRs)) {
    failures.push(
      "mobile/src-tauri/src/lib.rs does not call ios_chrome::reapply_page_zoom_guard(webview) from the page-load hook",
    );
  }

  return { failures, viewport: viewports[0]?.content ?? null };
}

function main() {
  const result = audit({
    indexHtml: readFileSync(INDEX_HTML, "utf8"),
    appTsx: readFileSync(APP_TSX, "utf8"),
    iosChrome: readFileSync(IOS_CHROME_RS, "utf8"),
    libRs: readFileSync(LIB_RS, "utf8"),
  });
  if (result.failures.length > 0) {
    console.error("check-mobile-page-zoom: the systemic page-zoom block is broken:\n");
    for (const failure of result.failures) console.error(`  - ${failure}`);
    console.error("\n  See mobile/index.html, ios_chrome.rs and the header of scripts/check-mobile-page-zoom.mjs.");
    process.exit(1);
  }
  console.log(
    "check-mobile-page-zoom: OK (no-zoom meta policy, native scrollView zoom switch wired, App guards any non-unit scale)",
  );
}

if (import.meta.url === `file://${process.argv[1]}`) main();
