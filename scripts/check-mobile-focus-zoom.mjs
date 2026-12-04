#!/usr/bin/env node
// Every text-entry control in the mobile client renders at 16px or larger.
//
// WHY THIS IS A GATE AND NOT A STYLE PREFERENCE. iOS WKWebView ZOOMS the whole
// page when a control takes focus while its font-size is under 16px, and the
// zoom outlives the keyboard: the app is left magnified with its right edge cut
// off, and the only way back is a pinch. `mobile/index.html` records why the
// usual `maximum-scale=1` workaround is not available here (it is this client's
// only text-enlargement path, WCAG 2.2 AA 1.4.4), so the control's own size is
// the fix. `mobile/src/styles/mobile.css` carries the floor for controls that
// declare no size at all; this script covers the ones that DO declare one,
// because a declaration beats the stylesheet.
//
// What it reads: every `<input>` / `<textarea>` in `mobile/src` (the gallery
// under `screens/` is a design specimen and is skipped), the style attribute's
// `fontSize` expressions, and the `--text-*` scale from the shared token sheet
// so `var(--text-base)` is measured at its real 14px rather than trusted by
// name. A conditional (`revealed ? 16 : 14`) is judged by its SMALLEST branch,
// which is exactly the shape that shipped the defect this gate exists for.
//
// A control with no `fontSize` at all is not this script's business: it inherits
// the stylesheet's floor.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MOBILE_SRC = join(root, "mobile", "src");
const TOKENS = join(root, "client-core", "src", "tokens.css");
const FLOOR = 16;

/** `--text-*` token values, read from the shared sheet that defines them. */
function textScale() {
  const css = readFileSync(TOKENS, "utf8");
  const scale = new Map();
  for (const m of css.matchAll(/(--text-[a-z0-9]+)\s*:\s*(\d+(?:\.\d+)?)px/g)) {
    scale.set(m[1], Number(m[2]));
  }
  return scale;
}

function tsxFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "screens" || entry.name === "node_modules") continue;
      tsxFiles(path, out);
    } else if (entry.name.endsWith(".tsx")) {
      out.push(path);
    }
  }
  return out;
}

const scale = textScale();
const findings = [];

for (const file of tsxFiles(MOBILE_SRC)) {
  // Comments are blanked, not dropped, so a documented `<textarea>` (there are
  // several in the flow headers) is not mistaken for a control while the line
  // numbers stay the ones an editor shows.
  const src = readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (comment) => " ".repeat(comment.length));
  const re = /<(input|textarea)\b/g;
  let match;
  while ((match = re.exec(src)) !== null) {
    const start = match.index;
    // JSX self-closes both tags, so the first `/>` after the opening is the end
    // of this element. Parsing the expression braces instead is what makes this
    // kind of scan report the NEXT element's props.
    const end = src.indexOf("/>", start);
    if (end === -1) continue;
    const tag = src.slice(start, end);
    const line = src.slice(0, start).split("\n").length;
    for (const decl of tag.matchAll(/fontSize:\s*([^,\n}]+)/g)) {
      const expr = decl[1];
      const sizes = [];
      for (const token of expr.matchAll(/var\((--text-[a-z0-9]+)\)/g)) {
        // An unknown token is not silently 16: a renamed token would otherwise
        // pass while resolving to whatever the browser defaults to.
        const value = scale.get(token[1]);
        if (value === undefined) {
          findings.push({ file, line, expr, why: `${token[1]} is not a size token` });
        } else {
          sizes.push(value);
        }
      }
      for (const number of expr.matchAll(/\b(\d+(?:\.\d+)?)\b/g)) sizes.push(Number(number[1]));
      if (sizes.length > 0 && Math.min(...sizes) < FLOOR) {
        findings.push({ file, line, expr: expr.trim(), why: `${Math.min(...sizes)}px < ${FLOOR}px` });
      }
    }
  }
}

if (findings.length === 0) {
  console.log(`check-mobile-focus-zoom: OK (every sized control is at least ${FLOOR}px)`);
  process.exit(0);
}

console.error(
  `check-mobile-focus-zoom: ${findings.length} control(s) sized under ${FLOOR}px.\n` +
    "iOS zooms the page when one of these takes focus and stays zoomed after the\n" +
    "keyboard closes (details at the top of this script).",
);
for (const f of findings) {
  console.error(`  ${relative(root, f.file)}:${f.line}  fontSize: ${f.expr}  (${f.why})`);
}
process.exit(1);
