// @vitest-environment node
//
// Policy spec for the mobile client's page-zoom block. It keeps the web-side
// viewport contract, the App layout guard and the CSS control floor in one
// place after the standalone guard scripts were removed.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const near = (a: number, b: number) => Math.abs(a - b) < 0.0005;

function attr(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
  const match = tag.match(re);
  return match ? (match[1] ?? match[2] ?? match[3]) : null;
}

function parseViewport(content: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const part of content.split(/[,\s]+/)) {
    if (!part) continue;
    const at = part.indexOf("=");
    if (at === -1) continue;
    tokens.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim());
  }
  return tokens;
}

function blockAfter(src: string, marker: RegExp): string | null {
  const match = marker.exec(src);
  if (!match) return null;
  const open = src.indexOf("{", match.index + match[0].length);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(open + 1, i);
  }
  return null;
}

function nativeFailures(src: { iosChrome: string; libRs: string }): string[] {
  const chrome = "mobile/src-tauri/src/ios_chrome.rs";
  const lib = "mobile/src-tauri/src/lib.rs";
  const checks: Array<[boolean, string]> = [
    [/setZoomEnabled\s*:\s*false/.test(src.iosChrome), `${chrome} must call setZoomEnabled: false`],
    [/setBouncesZoom\s*:\s*false/.test(src.iosChrome), `${chrome} must call setBouncesZoom: false`],
    [/setMinimumZoomScale\s*:\s*1\.0(?:f64)?\b/.test(src.iosChrome), `${chrome} must pin setMinimumZoomScale: 1.0`],
    [/setMaximumZoomScale\s*:\s*1\.0(?:f64)?\b/.test(src.iosChrome), `${chrome} must pin setMaximumZoomScale: 1.0`],
    [/pub\s+fn\s+install_page_zoom_guard\b/.test(src.iosChrome), `${chrome} must define pub fn install_page_zoom_guard`],
    [/pub\s+fn\s+reapply_page_zoom_guard\b/.test(src.iosChrome), `${chrome} must define pub fn reapply_page_zoom_guard`],
    [
      /ios_chrome::install_page_zoom_guard\s*\(\s*app\.handle\(\)\s*\)/.test(src.libRs),
      `${lib} must call ios_chrome::install_page_zoom_guard(app.handle())`,
    ],
  ];
  if (/pub\s+fn\s+reapply_page_zoom_guard\b/.test(src.iosChrome)) {
    const body = blockAfter(src.iosChrome, /pub\s+fn\s+reapply_page_zoom_guard\b/) ?? "";
    checks.push(
      [/install_did_move_to_window_override\s*\(/.test(body), `${chrome} reapply_page_zoom_guard must call install_did_move_to_window_override`],
      [/disable_wkwebview_zoom\s*\(/.test(body), `${chrome} reapply_page_zoom_guard must call disable_wkwebview_zoom`],
    );
  }
  const pageLoad = blockAfter(src.libRs, /\.on_page_load\s*\(/);
  if (pageLoad === null) {
    checks.push([false, `${lib} must carry an .on_page_load hook calling reapply_page_zoom_guard`]);
  } else {
    checks.push([
      /ios_chrome::reapply_page_zoom_guard\s*\(\s*webview\s*\)/.test(pageLoad),
      `${lib} .on_page_load hook must call ios_chrome::reapply_page_zoom_guard(webview)`,
    ]);
  }
  return checks.filter(([ok]) => !ok).map(([, message]) => message);
}

describe("mobile page-zoom policy", () => {
  it("keeps one no-zoom viewport meta in mobile/index.html", () => {
    const html = read("mobile/index.html");
    const metas = [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => ({
      name: attr(m[0], "name"),
      content: attr(m[0], "content"),
    }));
    const viewports = metas.filter((m) => m.name?.toLowerCase() === "viewport");
    expect(viewports.length, "mobile/index.html must carry exactly one viewport meta").toBe(1);

    const tokens = parseViewport(viewports[0].content ?? "");
    expect(tokens.get("width")?.toLowerCase(), "mobile/index.html viewport must set width=device-width").toBe(
      "device-width",
    );
    for (const key of ["initial-scale", "minimum-scale", "maximum-scale"]) {
      const value = Number(tokens.get(key));
      expect(
        Number.isFinite(value) && near(value, 1),
        `mobile/index.html viewport must set ${key}=1`,
      ).toBe(true);
    }
    expect(
      ["no", "false", "0"].includes(tokens.get("user-scalable")?.toLowerCase() ?? ""),
      "mobile/index.html viewport must set user-scalable=no",
    ).toBe(true);
  });

  it("keeps App.tsx on isPageZoomed(vv.scale) without a > 1 narrowing", () => {
    const app = read("mobile/src/App.tsx");
    expect(app, "mobile/src/App.tsx must call isPageZoomed(vv.scale)").toMatch(
      /\bisPageZoomed\s*\(\s*vv\.scale\s*\)/,
    );
    expect(
      app,
      "mobile/src/App.tsx must not narrow the zoom guard to vv.scale > 1",
    ).not.toMatch(/\bvv\.scale\s*>\s*1\b/);
  });

  it("keeps the un-overridable 16px control floor in mobile/src/styles/mobile.css", () => {
    const css = read("mobile/src/styles/mobile.css");
    expect(
      css,
      "mobile/src/styles/mobile.css must keep the max(16px, 1em) !important control floor",
    ).toMatch(
      /input\s*,\s*textarea\s*,\s*select\s*\{[^}]*font-size\s*:\s*max\(\s*16px\s*,\s*1em\s*\)\s*!important\s*;?[^}]*\}/i,
    );
  });

  it("keeps the native WKWebView zoom guard wired in ios_chrome.rs and lib.rs", () => {
    const goodChrome = `unsafe fn disable_wkwebview_zoom() {
  let _: () = msg_send![scroll_view, setZoomEnabled: false];
  let _: () = msg_send![scroll_view, setBouncesZoom: false];
  let _: () = msg_send![scroll_view, setMinimumZoomScale: 1.0f64];
  let _: () = msg_send![scroll_view, setMaximumZoomScale: 1.0f64];
}
pub fn reapply_page_zoom_guard() { install_did_move_to_window_override(); disable_wkwebview_zoom(); }
pub fn install_page_zoom_guard() { install_did_move_to_window_override(); }`;
    const goodLib = `let app = tauri::Builder::default()
  .on_page_load(|webview, _payload| { ios_chrome::reapply_page_zoom_guard(webview); })
  .setup(|app| { ios_chrome::install_page_zoom_guard(app.handle()); });`;

    const real = {
      iosChrome: read("mobile/src-tauri/src/ios_chrome.rs"),
      libRs: read("mobile/src-tauri/src/lib.rs"),
    };
    expect(nativeFailures(real)).toEqual([]);
    expect(nativeFailures({ iosChrome: goodChrome, libRs: goodLib })).toEqual([]);

    const defects: Array<[string, string, string, string]> = [
      ["setZoomEnabled true", goodChrome.replace("setZoomEnabled: false", "setZoomEnabled: true"), goodLib, "setZoomEnabled"],
      ["setBouncesZoom removed", goodChrome.replace("setBouncesZoom: false", ""), goodLib, "setBouncesZoom"],
      ["minimumZoomScale removed", goodChrome.replace("setMinimumZoomScale: 1.0f64", ""), goodLib, "setMinimumZoomScale"],
      ["maximumZoomScale removed", goodChrome.replace("setMaximumZoomScale: 1.0f64", ""), goodLib, "setMaximumZoomScale"],
      ["install renamed", goodChrome.replace("pub fn install_page_zoom_guard", "pub fn install_zoom_guard"), goodLib, "install_page_zoom_guard"],
      ["reapply renamed", goodChrome.replace("pub fn reapply_page_zoom_guard", "pub fn reapply_zoom_guard"), goodLib, "reapply_page_zoom_guard"],
      ["reapply body loses install", goodChrome.replace("install_did_move_to_window_override();", ""), goodLib, "install_did_move_to_window_override"],
      ["reapply body loses disable", goodChrome.replace("disable_wkwebview_zoom();", ""), goodLib, "disable_wkwebview_zoom"],
      ["setup call removed", goodChrome, goodLib.replace("ios_chrome::install_page_zoom_guard(app.handle());", ""), "install_page_zoom_guard"],
      ["on_page_load call removed", goodChrome, goodLib.replace("ios_chrome::reapply_page_zoom_guard(webview);", ""), "reapply_page_zoom_guard"],
    ];
    for (const [label, chrome, lib, expected] of defects) {
      const failures = nativeFailures({ iosChrome: chrome, libRs: lib });
      expect(failures, label).toHaveLength(1);
      expect(failures[0], label).toContain(expected);
    }
  });
});
