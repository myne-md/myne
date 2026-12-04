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
// A style written as a shared constant (`style={INPUT}`) or merged through a
// spread (`style={{ ...BASE, width: "auto" }}`) is resolved in order, the way the
// browser applies it, through the local `const` it names and through the relative
// modules that `const` is imported from. A spread that cannot be resolved from
// this tree (a component prop, a call result) is a finding rather than a skip:
// "not measured" is the state that let a 13px textarea ship while the gate
// reported OK.
//
// A control with no `fontSize` at all is not this script's business: it inherits
// the stylesheet's floor.

import { readFileSync, readdirSync, existsSync } from "node:fs";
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

/** The index of the brace that closes the one at `open`, or -1. */
function matchBrace(text, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Blank comments so a documented `<textarea>` is not read as a control. */
function blankComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (comment) => " ".repeat(comment.length));
}

/**
 * Local `const NAME = { ... }` object literals and the relative imports that can
 * carry a style constant in from another module.
 */
function loadModule(path, cache) {
  if (cache.has(path)) return cache.get(path);
  const src = blankComments(readFileSync(path, "utf8"));
  const objects = new Map();
  const re = /(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\{/g;
  for (const m of src.matchAll(re)) {
    const open = m.index + m[0].length - 1;
    const close = matchBrace(src, open);
    if (close === -1) continue;
    objects.set(m[1], src.slice(open + 1, close));
  }
  const imports = new Map();
  for (const m of src.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"(\.[^"]+)"/g)) {
    const from = m[2];
    for (const part of m[1].split(",")) {
      const piece = part.trim();
      if (!piece) continue;
      const renamed = piece.split(/\s+as\s+/);
      const imported = renamed[0].trim();
      const local = (renamed[1] ?? renamed[0]).trim();
      imports.set(local, { name: imported, from });
    }
  }
  const mod = { objects, imports };
  cache.set(path, mod);
  return mod;
}

function resolveImport(fromPath, spec) {
  const base = resolve(dirname(fromPath), spec);
  for (const candidate of [
    base,
    `${base}.tsx`,
    `${base}.ts`,
    join(base, "index.tsx"),
    join(base, "index.ts"),
  ]) {
    if (existsSync(candidate) && /\.(tsx|ts)$/.test(candidate)) return candidate;
  }
  return null;
}

/** Resolve an identifier to its object body, following relative imports. */
function findObject(name, fromPath, cache, seen = new Set()) {
  const key = `${fromPath}:${name}`;
  if (seen.has(key)) return null;
  seen.add(key);
  const mod = loadModule(fromPath, cache);
  if (mod.objects.has(name)) return { body: mod.objects.get(name), path: fromPath };
  const imported = mod.imports.get(name);
  if (!imported) return null;
  const target = resolveImport(fromPath, imported.from);
  return target ? findObject(imported.name, target, cache, seen) : null;
}

/** Top-level `key: value` entries and `...spread` names of an object body. */
function entries(body) {
  const out = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  const push = (chunk) => {
    const text = chunk.trim();
    if (!text) return;
    const spread = text.match(/^\.\.\.\s*([A-Za-z_$][\w$]*)\s*$/);
    if (spread) {
      out.push({ spread: spread[1] });
      return;
    }
    const pair = text.match(/^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]+)$/);
    if (pair) out.push({ key: pair[1], value: pair[2].trim() });
  };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{" || ch === "[" || ch === "(") depth += 1;
    else if (ch === "}" || ch === "]" || ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      push(body.slice(start, i));
      start = i + 1;
    }
  }
  push(body.slice(start));
  return out;
}

/**
 * The last `fontSize` value reachable in an object body, expanding spreads in
 * place, plus the names that could not be resolved.
 */
function fontSizeOf(body, path, cache, unresolved, seen = new Set()) {
  let size;
  for (const entry of entries(body)) {
    if (entry.spread) {
      const found = findObject(entry.spread, path, cache);
      if (found === null) {
        unresolved.push(entry.spread);
        continue;
      }
      const nested = fontSizeOf(found.body, found.path, cache, unresolved, seen);
      if (nested !== undefined) size = nested;
      continue;
    }
    if (entry.key === "fontSize") size = entry.value;
  }
  return size;
}

/** Every branch of one `fontSize` expression; the smallest is what counts. */
function sizesIn(expr, scale, at) {
  const sizes = [];
  for (const token of expr.matchAll(/var\((--text-[a-z0-9]+)\)/g)) {
    const value = scale.get(token[1]);
    // An unknown token is not silently 16: a renamed token would otherwise pass
    // while resolving to whatever the browser defaults to.
    if (value === undefined) at.push({ expr, why: `${token[1]} is not a size token` });
    else sizes.push(value);
  }
  for (const number of expr.matchAll(/\b(\d+(?:\.\d+)?)\b/g)) sizes.push(Number(number[1]));
  return sizes;
}

const scale = textScale();
const cache = new Map();
const findings = [];

for (const file of tsxFiles(MOBILE_SRC)) {
  const src = blankComments(readFileSync(file, "utf8"));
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
    const at = [];
    let size;

    const style = tag.match(/\bstyle\s*=\s*\{/);
    if (style) {
      const open = start + style.index + style[0].length - 1;
      const close = matchBrace(src, open);
      const expr = close === -1 ? "" : src.slice(open + 1, close).trim();
      const unresolved = [];
      if (expr.startsWith("{")) {
        size = fontSizeOf(expr.slice(1, expr.lastIndexOf("}")), file, cache, unresolved);
      } else if (/^[A-Za-z_$][\w$]*$/.test(expr)) {
        const found = findObject(expr, file, cache);
        size = found === null ? undefined : fontSizeOf(found.body, found.path, cache, unresolved);
        if (found === null) unresolved.push(expr);
      } else if (expr !== "") {
        unresolved.push(expr);
      }
      for (const name of unresolved) {
        at.push({
          expr: name.length > 60 ? `${name.slice(0, 57)}...` : name,
          why: "style cannot be resolved from this tree, so its size is unknown",
        });
      }
    }
    // A literal `fontSize` written directly in the tag still counts.
    if (size === undefined) {
      const decl = [...tag.matchAll(/fontSize:\s*([^,\n}]+)/g)].pop();
      if (decl) size = decl[1];
    }

    if (size !== undefined) {
      for (const s of sizesIn(size, scale, at)) {
        if (s < FLOOR) at.push({ expr: String(size).trim(), why: `${s}px < ${FLOOR}px` });
      }
    }
    for (const finding of at) findings.push({ file, line, ...finding });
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
