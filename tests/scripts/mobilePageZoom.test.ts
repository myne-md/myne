// @vitest-environment node
//
// Injection spec for `scripts/check-mobile-page-zoom.mjs`: the guard exists so
// the systemic page-zoom block cannot be removed silently. Every failure shape
// it names is driven here against synthetic HTML/source, not against whatever
// the repo happens to say today; the baseline case proves each injected defect
// is the only reason its case goes red.

import { describe, expect, it } from "vitest";
import { audit, parseViewport } from "../../scripts/check-mobile-page-zoom.mjs";

const GOOD_HTML = `<!doctype html>
<html>
  <head>
    <meta name="viewport" content="width=device-width, initial-scale=1.0, minimum-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  </head>
</html>`;

const GOOD_APP = `if (isPageZoomed(vv.scale)) { setVp({ height: document.documentElement.clientHeight, offsetTop: 0 }); }`;

const GOOD_CHROME = `unsafe fn disable() { let _: () = msg_send![scroll_view, setZoomEnabled: false]; let _: () = msg_send![scroll_view, setBouncesZoom: false]; let _: () = msg_send![scroll_view, setMinimumZoomScale: 1.0f64]; let _: () = msg_send![scroll_view, setMaximumZoomScale: 1.0f64]; }
pub fn reapply_page_zoom_guard() {}
pub fn install_page_zoom_guard() {}`;

const GOOD_LIB = `ios_chrome::install_page_zoom_guard(app.handle());
ios_chrome::reapply_page_zoom_guard(webview);`;

const run = (
  overrides: { indexHtml?: string; appTsx?: string; iosChrome?: string; libRs?: string } = {},
) =>
  audit({
    indexHtml: overrides.indexHtml ?? GOOD_HTML,
    appTsx: overrides.appTsx ?? GOOD_APP,
    iosChrome: overrides.iosChrome ?? GOOD_CHROME,
    libRs: overrides.libRs ?? GOOD_LIB,
  });

const failuresOf = (overrides: { indexHtml?: string; appTsx?: string; iosChrome?: string; libRs?: string }) =>
  run(overrides).failures.join("\n");

describe("check-mobile-page-zoom", () => {
  it("passes the healthy shape", () => {
    expect(run().failures).toEqual([]);
  });

  it("parses tokens regardless of order, spacing or quote style", () => {
    const html = `<meta content='minimum-scale=1.0, maximum-scale=1, width=device-width, initial-scale=1, user-scalable=no' name='viewport'>`;
    expect([...parseViewport("width=device-width, initial-scale=1.0").entries()]).toEqual([
      ["width", "device-width"],
      ["initial-scale", "1.0"],
    ]);
    expect(run({ indexHtml: html }).failures).toEqual([]);
  });

  it("fails when minimum-scale is removed (the original shrink path)", () => {
    const html = GOOD_HTML.replace(", minimum-scale=1.0", "");
    expect(failuresOf({ indexHtml: html })).toContain("minimum-scale");
  });

  it("fails when minimum-scale is below fit or above 1", () => {
    expect(failuresOf({ indexHtml: GOOD_HTML.replace("minimum-scale=1.0", "minimum-scale=0.25") })).toContain(
      "minimum-scale",
    );
    expect(failuresOf({ indexHtml: GOOD_HTML.replace("minimum-scale=1.0", "minimum-scale=1.5") })).toContain(
      "minimum-scale",
    );
  });

  it("fails when maximum-scale is missing or does not cap zoom", () => {
    expect(failuresOf({ indexHtml: GOOD_HTML.replace(", maximum-scale=1.0", "") })).toContain(
      "lacks maximum-scale",
    );
    expect(failuresOf({ indexHtml: GOOD_HTML.replace("maximum-scale=1.0", "maximum-scale=5.0") })).toContain(
      "maximum-scale",
    );
  });

  it("fails when user-scalable does not turn zoom off", () => {
    expect(failuresOf({ indexHtml: GOOD_HTML.replace(", user-scalable=no", "") })).toContain(
      "user-scalable",
    );
    expect(failuresOf({ indexHtml: GOOD_HTML.replace("user-scalable=no", "user-scalable=yes") })).toContain(
      "user-scalable",
    );
  });

  it("fails when the viewport meta is missing or duplicated", () => {
    expect(failuresOf({ indexHtml: "<html></html>" })).toContain("no viewport meta");
    const viewport = GOOD_HTML.match(/<meta name="viewport"[^>]*>/)?.[0] ?? "";
    const twice = GOOD_HTML.replace("</head>", `${viewport}</head>`);
    expect(failuresOf({ indexHtml: twice })).toContain("2 viewport meta");
  });

  it("fails when width or initial-scale lost the device-width fit", () => {
    expect(failuresOf({ indexHtml: GOOD_HTML.replace("width=device-width", "width=980") })).toContain(
      "not device-width",
    );
    expect(failuresOf({ indexHtml: GOOD_HTML.replace("initial-scale=1.0", "initial-scale=0.5") })).toContain(
      "initial-scale",
    );
  });

  it("fails when App.tsx stops calling isPageZoomed or narrows to scale > 1", () => {
    expect(failuresOf({ appTsx: "if (isZoomed(vv.scale)) {}" })).toContain("isPageZoomed");
    expect(failuresOf({ appTsx: "if (vv.scale > 1) {} if (isPageZoomed(vv.scale)) {}" })).toContain(
      "vv.scale > 1",
    );
  });

  it("fails when the native scrollView zoom switches are missing", () => {
    expect(failuresOf({ iosChrome: GOOD_CHROME.replace("setZoomEnabled: false", "setZoomEnabled: true") })).toContain(
      "setZoomEnabled",
    );
    expect(failuresOf({ iosChrome: GOOD_CHROME.replace("setBouncesZoom: false", "") })).toContain(
      "setBouncesZoom",
    );
    expect(failuresOf({ iosChrome: GOOD_CHROME.replace("pub fn install_page_zoom_guard", "fn gone") })).toContain(
      "install_page_zoom_guard",
    );
  });

  it("fails when setup stops installing the native zoom guard", () => {
    expect(failuresOf({ libRs: "fn run() {}" })).toContain("install_page_zoom_guard");
  });

  it("fails when the [1, 1] zoom range clamp or the page-load re-arm is removed", () => {
    expect(failuresOf({ iosChrome: GOOD_CHROME.replace("setMaximumZoomScale: 1.0f64", "") })).toContain(
      "zoom range",
    );
    expect(failuresOf({ iosChrome: GOOD_CHROME.replace("pub fn reapply_page_zoom_guard", "fn gone") })).toContain(
      "reapply_page_zoom_guard",
    );
    expect(failuresOf({ libRs: "ios_chrome::install_page_zoom_guard(app.handle());" })).toContain(
      "reapply_page_zoom_guard",
    );
  });
});
