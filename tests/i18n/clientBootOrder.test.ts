// The i18n boot order, on every client that has an entry point
// (myne-md/myne#112 review, D1).
//
// # What went wrong
//
// `src/i18n/index.ts` used to carry a top-level await for the stored/OS
// language's catalog, and that is the mechanism `src/AGENTS.md` used to describe.
// It had to go: the same source compiles into the mobile bundle, whose WebView
// 74-era floor cannot parse top-level await (ES2022, and no bundler can downlevel
// it), so the module stayed and the bundle did not. The wait moved to the clients
// — and the web client was never given it. `web/src/main.tsx` kept a
// side-effect-only `import "../../src/i18n"`, so it mounted before the catalog
// installed: English first, then a switch, or English for the session on a cold
// cache, while the rule in `src/AGENTS.md` still claimed a blocking boot.
//
// # Why this is a source test
//
// The property is a statement ORDER inside three entry modules, each of which
// boots a whole app: rendering `web/src/main.tsx` in a test would mean stubbing
// the environment gate, the Web Locks reservation, the wasm Worker and two
// stylesheet layers, and the assertion would then be about the stubs. The
// ordering is what regressed, so the ordering is what this reads. Each of the
// three is checked against its own render call because that call is the thing
// that must not happen early — and `src/i18n/index.ts` is checked in the other
// direction, because "fix" it by putting the await back and mobile stops parsing.
//
// `tests/unlock/unlockBackLinkPlacement.test.tsx` and `tests/desktop-csp.test.ts`
// read source for the same kind of reason: the defect is invisible to any
// behavioural assertion the suite can afford.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repo = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

/** Index of the first match, or a failure that names the file rather than -1. */
function firstIndexOf(source: string, needle: RegExp | string, label: string): number {
  const index = typeof needle === "string" ? source.indexOf(needle) : source.search(needle);
  expect(index, `${label} not found`).toBeGreaterThanOrEqual(0);
  return index;
}

const CLIENTS = [
  {
    file: "src/main.tsx",
    render: /ReactDOM\.createRoot\([\s\S]*?\)\.render\(/,
    renderLabel: "ReactDOM.createRoot(...).render(...)",
  },
  {
    file: "web/src/main.tsx",
    render: /root\.render\(/,
    renderLabel: "root.render(...)",
  },
  {
    file: "mobile/src/main.tsx",
    render: /ReactDOM\.createRoot\([\s\S]*?\)\.render\(/,
    renderLabel: "ReactDOM.createRoot(...).render(...)",
  },
] as const;

describe("the i18n boot order", () => {
  for (const client of CLIENTS) {
    it(`${client.file} awaits i18nReady before its first render`, () => {
      const source = repo(client.file);
      expect(source).toContain("await i18nReady");
      const awaited = firstIndexOf(source, "await i18nReady", "await i18nReady");
      const rendered = firstIndexOf(source, client.render, client.renderLabel);
      // Not "the await exists" — every one of these files had the import. The
      // await must come FIRST, or the first painted frame is in English.
      expect(awaited).toBeLessThan(rendered);
    });
  }

  it("every client imports the promise rather than the module for its side effect", () => {
    for (const client of CLIENTS) {
      const source = repo(client.file);
      expect(source, `${client.file} imports i18nReady`).toMatch(
        /import\s*\{[^}]*i18nReady[^}]*\}\s*from\s*["'][^"']*i18n["']/,
      );
    }
  });

  it("the shared module carries no top-level await, which mobile cannot parse", () => {
    const source = repo("src/i18n/index.ts");
    // The await has to be inside the IIFE that builds `i18nReady`, so every
    // occurrence is indented. A column-0 `await` is a top-level await: it stays
    // in the emitted module and the whole mobile bundle fails to parse on the
    // WebView floor, before a line of it runs.
    const topLevel = source.split("\n").filter((line) => /^await\b/.test(line));
    expect(topLevel, `top-level await in src/i18n/index.ts: ${topLevel.join(" | ")}`).toEqual([]);
    expect(source).toContain("export { i18nReady };");
  });
});
