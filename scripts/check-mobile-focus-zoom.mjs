#!/usr/bin/env node
// Every text-entry control in the mobile client renders at 16px or larger.
//
// WHY THIS IS A GATE AND NOT A STYLE PREFERENCE. iOS WKWebView ZOOMS the whole
// page when a control takes focus while its font-size is under 16px, and the
// zoom outlives the keyboard: the app is left magnified with its right edge cut
// off, and the only way back is a pinch. `mobile/index.html` records why the
// usual `maximum-scale=1` / `user-scalable=no` workaround is not available here
// (pinch zoom is this client's only text-enlargement path, WCAG 2.2 AA 1.4.4;
// the meta clamps only `minimum-scale=1.0` so zoom-IN survives), so the
// control's own size is the fix. `mobile/src/styles/mobile.css` carries the floor for controls that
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

/**
 * Blank comments so a documented `<textarea>` is not read as a control, with a
 * scanner rather than a regex pair: the file input's accept list holds a
 * slash-star glob inside a string, and the regex form opened a block comment on
 * it that swallowed every control until the next star-slash. That is how the AI
 * composer's 14px textarea stayed invisible while the gate reported OK.
 */
function blankComments(src) {
  const out = [];
  let mode = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (mode === "line") {
      if (ch === "\n") {
        mode = null;
        out.push(ch);
      } else out.push(" ");
      continue;
    }
    if (mode === "block") {
      if (ch === "*" && next === "/") {
        out.push("  ");
        i += 1;
        mode = null;
      } else out.push(ch === "\n" ? "\n" : " ");
      continue;
    }
    if (mode !== null) {
      out.push(ch);
      if (ch === "\\") {
        out.push(next ?? "");
        i += 1;
      } else if (ch === mode) mode = null;
      continue;
    }
    if (ch === "/" && next === "/") {
      mode = "line";
      out.push("  ");
      i += 1;
    } else if (ch === "/" && next === "*") {
      mode = "block";
      out.push("  ");
      i += 1;
    } else {
      if (ch === '"' || ch === "'" || ch === "`") mode = ch;
      out.push(ch);
    }
  }
  return out.join("");
}

/**
 * Local `const NAME = { ... }` object literals and the relative modules that can
 * carry a style constant in from another module, through an `import` and through
 * a barrel's `export { … } from`.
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
  const record = (names, from) => {
    for (const part of names.split(",")) {
      const piece = part.trim();
      if (!piece) continue;
      const renamed = piece.split(/\s+as\s+/);
      const imported = renamed[0].trim();
      const local = (renamed[1] ?? renamed[0]).trim();
      imports.set(local, { name: imported, from });
    }
  };
  for (const m of src.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"([.][^"]*)"/g)) {
    record(m[1], m[2]);
  }
  // A BARREL re-exports rather than imports: `mobile/src/components/index.ts`
  // carries `SHEET_FIELD` to every flow with `export { … } from "./sheetText"`.
  // Reading only imports left those constants unresolvable, so the three
  // `<input style={SHEET_FIELD}>` call sites were reported as "size unknown"
  // while the 16px answer sat one hop away — a finding about this scanner, not
  // about the control. A re-export is the same hop as an import, `X as Y`
  // rename included, so it resolves through the same table.
  for (const m of src.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"([.][^"]*)"/g)) {
    record(m[1], m[2]);
  }
  const mod = { objects, imports, src };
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

/**
 * The object literal a local function returns, for `style={selectStyle(96)}`.
 * Only a `return { ... }` body is followed; anything else is unresolvable.
 */
function findFunctionObject(name, path, cache) {
  const mod = loadModule(path, cache);
  const src = mod.src;
  const decl = new RegExp(
    `(?:function\\s+${name}\\s*\\([^)]*\\)[^{]*\\{|const\\s+${name}\\s*=\\s*\\([^)]*\\)\\s*=>\\s*\\()`,
  );
  const m = decl.exec(src);
  if (m === null) return null;
  let open = m.index + m[0].length - 1;
  if (src[open] !== "{") open = src.indexOf("{", m.index + m[0].length);
  if (open === -1) return null;
  const close = matchBrace(src, open);
  if (close === -1) return null;
  const body = src.slice(open, close);
  const ret = body.match(/return\s*\{/);
  if (ret === null) return null;
  const retOpen = open + ret.index + ret[0].length - 1;
  const retClose = matchBrace(src, retOpen);
  if (retClose === -1) return null;
  return { body: src.slice(retOpen + 1, retClose), path };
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
    const spreadCall = text.match(/^\.\.\.\s*([A-Za-z_$][\w$]*)\s*\(/);
    if (spreadCall) {
      out.push({ spreadCall: spreadCall[1] });
      return;
    }
    if (text.startsWith("...")) {
      out.push({ spreadUnknown: text.slice(0, 60) });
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
    if (entry.spreadUnknown) {
      // A spread we cannot name (`...(width ? base : {})`) is only a finding
      // when it could carry a size: a spread whose text sets no `fontSize` cannot
      // lower the floor this guard enforces.
      if (/fontSize\s*:/.test(entry.spreadUnknown)) unresolved.push(entry.spreadUnknown);
      continue;
    }
    if (entry.spread || entry.spreadCall) {
      const name = entry.spread ?? entry.spreadCall;
      const found = entry.spread
        ? findObject(name, path, cache)
        : findFunctionObject(name, path, cache);
      if (found === null) {
        unresolved.push(name);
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
  const re = /<(input|textarea|select)\b/g;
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
    if (process.env.DEBUG_FOCUS && String(file).includes("AiChatFlow")) {
      console.error("TAG", line, JSON.stringify(tag.slice(0, 120)), "style?", style?.index);
    }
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
      } else if (/^[A-Za-z_$][\w$]*\s*\(/.test(expr)) {
        const name = expr.slice(0, expr.indexOf("(")).trim();
        const found = findFunctionObject(name, file, cache);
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
