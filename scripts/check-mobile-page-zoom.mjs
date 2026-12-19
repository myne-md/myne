#!/usr/bin/env node
// Guard: the mobile client's page-zoom floor stays systemic.
//
// WHY THIS GATE EXISTS. On the iPhone build a two-finger pinch/drag could
// shrink the WHOLE app page to about 63% anchored top-left, with black around
// it and the native status bar untouched. The root cause was the viewport meta:
// `width=device-width, initial-scale=1.0` sets the fit scale, not the minimum.
// With `minimum-scale` omitted, WebKit's `ViewportConfiguration` leaves
// `minimumScale` at 0.25 (`platformMinimumScaleForWebpage`), and WKWebView
// copies that into its UIScrollView `minimumZoomScale`; Chromium's viewport
// parser sets `min_zoom = 0.25` by the same omission, and Android WebView
// keeps `viewport_meta_enabled` true, so both engines allow zooming the whole
// page out below fit. `minimum-scale=1.0` on the one document every screen and
// future route renders into clamps only the MINIMUM, leaving pinch zoom-IN (the
// client's only text-enlargement path, WCAG 2.2 AA 1.4.4) working because no
// `maximum-scale` or `user-scalable=no` is present. `App.tsx`'s `useViewport`
// shares the policy through `isPageZoomed`, so a host that still reports
// `scale < 1` externally cannot reflow the app into the smaller rectangle.
//
// What this guard reads: `mobile/index.html`'s viewport meta, parsed by its
// tokens rather than substring, and the single policy call in
// `mobile/src/App.tsx` (`isPageZoomed(vv.scale)`, not a `vv.scale > 1` special
// case that leaves zoom-out unhandled). It fails BY NAME on each shape that
// would bring the defect back: no viewport meta or more than one, width not
// device-width, initial-scale not 1, minimum-scale absent or not exactly 1,
// maximum-scale that caps zoom-in below 2 (100% -> 200% per WCAG 1.4.4),
// user-scalable=no/false/0, or App.tsx narrowing the guard back to `> 1`.
//
// Wired into: CI `guards` (`scripts/ci-guards.sh`). Zero dependencies.
// Run by hand: node scripts/check-mobile-page-zoom.mjs

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const INDEX_HTML = join(ROOT, "mobile", "index.html");
export const APP_TSX = join(ROOT, "mobile", "src", "App.tsx");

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
 * Audit the viewport meta and App.tsx's scale policy.
 *
 * Pure over its inputs for the same reason the other guards here are: a test
 * drives synthetic HTML and source with each defect injected, rather than
 * asserting whatever the repository happens to contain today.
 */
export function audit({ indexHtml, appTsx }) {
  const failures = [];
  const viewports = metaTags(indexHtml).filter(
    (m) => typeof m.name === "string" && m.name.toLowerCase() === "viewport",
  );

  if (viewports.length === 0) {
    failures.push("mobile/index.html has no viewport meta; the page loses both its fit and its minimum-scale floor");
  } else if (viewports.length > 1) {
    failures.push(`mobile/index.html has ${viewports.length} viewport meta tags; the floor must live in exactly one`);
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

    const minimum = tokens.get("minimum-scale");
    if (minimum === undefined) {
      failures.push(
        "mobile/index.html viewport lacks minimum-scale=1.0; WebKit and Chromium default the minimum to 0.25 " +
          "so a pinch can shrink the whole app below fit",
      );
    } else {
      const value = Number(minimum);
      if (!Number.isFinite(value) || !near(value, 1)) {
        failures.push(
          `mobile/index.html viewport minimum-scale is ${JSON.stringify(minimum)}, not 1.0; a value below 1 restores ` +
            "the page shrink, a value above 1 magnifies the initial layout",
        );
      }
    }

    if (tokens.has("maximum-scale")) {
      const value = Number(tokens.get("maximum-scale"));
      if (!Number.isFinite(value) || value < 2) {
        failures.push(
          `mobile/index.html viewport maximum-scale is ${JSON.stringify(tokens.get("maximum-scale"))}; it must stay ` +
            "absent (or at least 2) so pinch zoom-IN still reaches 200% (WCAG 1.4.4)",
        );
      }
    }

    const userScalable = tokens.get("user-scalable")?.toLowerCase();
    if (userScalable !== undefined && ["no", "false", "0"].includes(userScalable)) {
      failures.push(
        `mobile/index.html viewport user-scalable=${JSON.stringify(tokens.get("user-scalable"))} blocks pinch ` +
          "zoom-IN, the client's only text-enlargement path (WCAG 1.4.4)",
      );
    }
  }

  if (!/\bisPageZoomed\s*\(\s*vv\.scale\s*\)/.test(appTsx)) {
    failures.push(
      "mobile/src/App.tsx does not guard useViewport with isPageZoomed(vv.scale); a scale below 1 would reflow the app " +
        "into the smaller rectangle again",
    );
  }
  if (/\bvv\.scale\s*>\s*1\b/.test(appTsx)) {
    failures.push(
      "mobile/src/App.tsx narrows the zoom guard to vv.scale > 1; both zoom directions must keep the layout height",
    );
  }

  return { failures, viewport: viewports[0]?.content ?? null };
}

function main() {
  const result = audit({
    indexHtml: readFileSync(INDEX_HTML, "utf8"),
    appTsx: readFileSync(APP_TSX, "utf8"),
  });
  if (result.failures.length > 0) {
    console.error("check-mobile-page-zoom: the systemic page-zoom floor is broken:\n");
    for (const failure of result.failures) console.error(`  - ${failure}`);
    console.error("\n  See mobile/index.html and the header of scripts/check-mobile-page-zoom.mjs.");
    process.exit(1);
  }
  console.log(
    "check-mobile-page-zoom: OK (minimum-scale=1.0 clamps zoom-out, zoom-in stays allowed, App guards any non-unit scale)",
  );
}

if (import.meta.url === `file://${process.argv[1]}`) main();
