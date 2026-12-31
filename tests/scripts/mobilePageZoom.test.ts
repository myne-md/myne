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
});
