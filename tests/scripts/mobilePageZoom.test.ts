// @vitest-environment node
//
// Injection spec for `scripts/check-mobile-page-zoom.mjs`: the guard exists so
// the systemic page-zoom floor cannot be removed silently. Every failure shape
// it names is driven here against synthetic HTML/source, not against whatever
// the repo happens to say today; the baseline case proves each injected defect
// is the only reason its case goes red.

import { describe, expect, it } from "vitest";
import { audit, parseViewport } from "../../scripts/check-mobile-page-zoom.mjs";

const GOOD_HTML = `<!doctype html>
<html>
  <head>
    <meta name="viewport" content="width=device-width, initial-scale=1.0, minimum-scale=1.0, viewport-fit=cover" />
  </head>
</html>`;

const GOOD_APP = `if (isPageZoomed(vv.scale)) { setVp({ height: document.documentElement.clientHeight, offsetTop: 0 }); }`;

const run = (overrides: { indexHtml?: string; appTsx?: string } = {}) =>
  audit({
    indexHtml: overrides.indexHtml ?? GOOD_HTML,
    appTsx: overrides.appTsx ?? GOOD_APP,
  });

const failuresOf = (overrides: { indexHtml?: string; appTsx?: string }) =>
  run(overrides).failures.join("\n");

describe("check-mobile-page-zoom", () => {
  it("passes the healthy shape", () => {
    expect(run().failures).toEqual([]);
  });

  it("parses tokens regardless of order, spacing or quote style", () => {
    const html = `<meta content='minimum-scale=1.0, width=device-width, initial-scale=1' name='viewport'>`;
    expect([...parseViewport("width=device-width, initial-scale=1.0").entries()]).toEqual([
      ["width", "device-width"],
      ["initial-scale", "1.0"],
    ]);
    expect(run({ indexHtml: html }).failures).toEqual([]);
  });

  it("fails when minimum-scale is removed (the original defect)", () => {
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

  it("fails when zoom-in is capped below 200% or user-scalable is off", () => {
    const capped = GOOD_HTML.replace("viewport-fit=cover", "maximum-scale=1, viewport-fit=cover");
    expect(failuresOf({ indexHtml: capped })).toContain("maximum-scale");
    const blocked = GOOD_HTML.replace("viewport-fit=cover", "user-scalable=no, viewport-fit=cover");
    expect(failuresOf({ indexHtml: blocked })).toContain("user-scalable");
  });

  it("allows a maximum-scale that still reaches 200%", () => {
    const max2 = GOOD_HTML.replace("viewport-fit=cover", "maximum-scale=2, viewport-fit=cover");
    expect(run({ indexHtml: max2 }).failures).toEqual([]);
  });

  it("fails when App.tsx stops calling isPageZoomed or narrows to scale > 1", () => {
    expect(failuresOf({ appTsx: "if (isZoomed(vv.scale)) {}" })).toContain("isPageZoomed");
    expect(failuresOf({ appTsx: "if (vv.scale > 1) {} if (isPageZoomed(vv.scale)) {}" })).toContain(
      "vv.scale > 1",
    );
  });
});
