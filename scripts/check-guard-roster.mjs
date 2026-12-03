#!/usr/bin/env node
// Every row in `scripts/repo-guards.md` that says "CI gates this" must name a
// guard something in CI actually runs.
//
// # The failure this prevents, measured
//
// The roster is the authority a reader consults to answer "is this rule enforced
// on my pull request?", and it was answering yes for rows nothing invoked. The
// audit that produced this guard counted 26 rows claiming a CI gate against
// `scripts/ci-guards.sh` plus the workflow files and finding nothing: the rows
// had been written against the Woodpecker pipeline, and when that pipeline left
// the public tree (myne-md/myne#1133) the roster kept its claims. A gate nobody
// runs and a gate that runs are the same line of markdown, which is exactly the
// class of lie the rest of this directory exists to catch — and it was the one
// guard nobody had written a guard for.
//
// # What counts as coverage
//
// Four shapes, because the roster contains four:
//
//   * **Direct** — the file is named in `scripts/ci-guards.sh` or in any
//     `.github/workflows/*.yml`. This is the common case and the strongest one.
//   * **Indirect** — the file is named by a `package.json` script that CI invokes
//     (`pnpm build`, `pnpm test`, `pnpm stories:test`, …), or by a file one of
//     those scripts runs. `check-desktop-payload-budget.mjs` is reached that way,
//     through the build lane, and it is genuinely gated.
//   * **Test rows** (`tests/…`) — covered by a CI step that runs `vitest`, not by
//     a filename: a spec is collected by the runner's glob, so naming it in a
//     workflow would be the odd thing.
//   * **Library rows** (`scripts/lib/…`) — never invoked directly. Covered when at
//     least one of the guards that imports it is covered, which is what the row's
//     own description claims ("the roster behind X, Y").
//
// A row whose `Fires in` cell says `never in CI`, `by hand`, `private tree` or
// `companion` makes no CI claim and is skipped — the roster is allowed to
// describe a by-hand step, it is not allowed to describe a by-hand step as a CI
// gate.
//
// # Why it fails by name
//
// A count cannot be acted on: "3 mismatches" sends the reader back to a 90-row
// table to guess which. Every failure below names the row, the file it claims and
// what was searched, so the fix is one edit rather than an investigation.
//
// Zero dependencies, node built-ins only.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { readCiWorkflows } from "./lib/ci-workflows.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROSTER = join(ROOT, "scripts", "repo-guards.md");
const CI_GUARDS = join(ROOT, "scripts", "ci-guards.sh");
const PACKAGE_JSON = join(ROOT, "package.json");

/** Phrases that make a `Fires in` cell a NON-claim. Lower-cased before matching. */
export const NOT_CI_MARKERS = ["never in ci", "not in ci", "by hand", "private tree", "companion"];

/**
 * The rows of the roster table, as `{ name, files, fires, line }`.
 *
 * `files` is every backticked path in the first cell, reduced to its first
 * whitespace-separated token, because two rows are composites
 * (`check-web-screens.mjs` / `check-web-surfaces.mjs`) and one is a library with a
 * parenthetical description (`scripts/lib/ci-workflows.mjs` (the roster behind …)).
 */
export function parseRoster(markdown) {
  const rows = [];
  markdown.split("\n").forEach((line, index) => {
    if (!line.startsWith("| `")) return;
    const cells = line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());
    if (cells.length < 3) return;
    const nameCell = cells[0];
    const files = [...nameCell.matchAll(/`([^`]+)`/g)]
      .map((m) => m[1].split(/\s+/)[0])
      .filter(Boolean);
    if (files.length === 0) return;
    rows.push({ name: nameCell, files, fires: cells[cells.length - 1], line: index + 1 });
  });
  return rows;
}

/** Whether a `Fires in` cell claims a CI gate at all.
 *
 * Three shapes make a claim, in this order, because the order is what stops a
 * qualifier from swallowing the claim it qualifies:
 *
 * 1. an explicit CI step (`CI `pnpm-build``, `CI `web-build``) — even when the
 *    same cell also says something is **by hand**. `check-bundle-record.mjs`
 *    claims the `bundle-record` step AND says its `--has` precondition is by
 *    hand, and reading that row as "no CI claim" is how its step went missing;
 * 2. a workflow file path, which names where the gate lives rather than a step
 *    name (`check-e2e-floor.mjs` reads that way);
 * 3. otherwise the plain word `CI`, unless the cell says the guard is
 *    `never in CI`, is `by hand`, lives in the `private tree`, or needs a
 *    `companion`. A row is allowed to describe a by-hand step; it is not allowed
 *    to describe one as a CI gate.
 */
export function claimsCi(fires) {
  if (/CI\s+`[a-z]/i.test(fires)) return true;
  if (/\.github\/workflows\/[\w.-]+\.ya?ml/.test(fires)) return true;
  const lower = fires.toLowerCase();
  if (NOT_CI_MARKERS.some((marker) => lower.includes(marker))) return false;
  return /\bCI\b/.test(fires);
}

/**
 * Whether `haystack` names `file` as a whole path token.
 *
 * Substring matching is not enough and is not safe in either direction:
 * `check-twin-drift.mjs` is a prefix of `check-twin-drift-ratchet.mjs`, so a plain
 * `includes` would report the drifted one as covered by its neighbour's line. The
 * boundaries refuse a match inside a longer path segment.
 */
export function mentions(haystack, file) {
  const base = file.includes("/") ? file : `scripts/${file}`;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[\\s"'\`(=])(\\./)?${escaped}(?![\\w.-])`, "m").test(haystack);
}

/** Whether a roster file is a library, a test spec, or an invoked guard. */
export function rowKind(file) {
  if (file.startsWith("scripts/lib/")) return "library";
  if (/^(tests|e2e|e2e-web)\//.test(file) || /\.test\.tsx?$/.test(file)) return "test";
  return "guard";
}

/** Every `scripts/**` file that imports `libFile`, as repo-relative paths. */
export function importersOf(libFile, root = ROOT) {
  const target = libFile.replace(/^scripts\//, "");
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.mjs$/.test(name)) continue;
      const rel = relative(root, full).split("\\").join("/");
      if (rel === libFile) continue;
      const text = readFileSync(full, "utf8");
      const importRe = /from\s+"(\.[^"]+)"/g;
      for (const m of text.matchAll(importRe)) {
        const resolved = join(dirname(rel), m[1]).split("\\").join("/");
        if (resolved === target || resolved === libFile) {
          found.push(rel);
          break;
        }
      }
    }
  };
  const scripts = join(root, "scripts");
  if (existsSync(scripts)) walk(scripts);
  return found;
}

/**
 * The corpus CI is, read from disk: what the shared battery runs, what every
 * workflow names, and what the `pnpm` scripts those two invoke reach one hop
 * further.
 */
export function buildCorpus(root = ROOT) {
  const ciGuardsText = existsSync(join(root, "scripts", "ci-guards.sh"))
    ? readFileSync(join(root, "scripts", "ci-guards.sh"), "utf8")
    : "";
  const workflows = readCiWorkflows(root);
  const workflowText = workflows.map(({ text }) => text).join("\n");

  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const scripts = pkg.scripts ?? {};
  const invoked = new Set(
    [...`${ciGuardsText}\n${workflowText}`.matchAll(/pnpm (?:--filter \S+ )?([\w:-]+)/g)].map(
      (m) => m[1],
    ),
  );
  // One hop, because a script is allowed to delegate: `build` runs
  // `scripts/build-notices.mjs`, and a guard named inside that file is reached by
  // the same step. Two hops would start reporting coverage through chains nobody
  // would follow by hand.
  const bodies = [];
  const visited = new Set();
  const expand = (name) => {
    if (visited.has(name)) return;
    visited.add(name);
    const body = scripts[name];
    if (!body) return;
    bodies.push(body);
    for (const m of body.matchAll(/(?:node|bash|sh)\s+(\S+\.(?:mjs|sh))/g)) {
      const file = join(root, m[1]);
      if (!existsSync(file)) continue;
      bodies.push(readFileSync(file, "utf8"));
    }
  };
  for (const name of invoked) expand(name);

  return {
    ciGuardsText,
    workflowText,
    workflowCount: workflows.length,
    indirectText: bodies.join("\n"),
    invokedScripts: [...invoked].sort(),
    runsVitest: bodies.some((b) => /\bvitest\b/.test(b)),
    importers: (libFile) => importersOf(libFile, root),
  };
}

/**
 * Verify every CI-claiming row against `corpus`, returning the failures by name.
 *
 * Pure over `{ rows, corpus }` so the test can inject a roster and a corpus
 * instead of mutating the repository.
 */
export function audit({ rows, corpus }) {
  const failures = [];
  const verified = [];
  const skipped = [];

  const directCovered = (file) =>
    mentions(corpus.ciGuardsText, file) || mentions(corpus.workflowText, file);
  const indirectCovered = (file) =>
    file !== undefined && mentions(corpus.indirectText, file);

  for (const row of rows) {
    if (!claimsCi(row.fires)) {
      skipped.push(row);
      continue;
    }

    const uncovered = [];
    for (const file of row.files) {
      const kind = rowKind(file);
      if (kind === "library") {
        const importers = corpus.importers(file);
        if (importers.some((importer) => directCovered(importer) || indirectCovered(importer))) {
          continue;
        }
        uncovered.push(
          `${file} (library: no importer of it is CI-covered; importers found: ${
            importers.length > 0 ? importers.join(", ") : "none"
          })`,
        );
        continue;
      }
      if (kind === "test") {
        if (corpus.runsVitest) continue;
        uncovered.push(`${file} (test row: no CI-invoked script runs vitest)`);
        continue;
      }
      if (directCovered(file)) continue;
      if (indirectCovered(file)) continue;
      uncovered.push(
        `${file} (not named in scripts/ci-guards.sh, in any .github/workflows/*.yml, ` +
          "or in a package.json script CI invokes)",
      );
    }

    if (uncovered.length > 0) {
      failures.push(
        `repo-guards.md:${row.line} ${row.files.join(" / ")} claims CI (` +
          `${row.fires.replace(/\s+/g, " ").slice(0, 90)}) but ${uncovered.join("; ")}`,
      );
    } else {
      verified.push(row);
    }
  }

  return { failures, verified, skipped };
}

function main() {
  const rows = parseRoster(readFileSync(ROSTER, "utf8"));
  const corpus = buildCorpus(ROOT);
  const { failures, verified, skipped } = audit({ rows, corpus });

  if (rows.length === 0) {
    console.error(
      "guard-roster: FAIL — parsed no rows from scripts/repo-guards.md. The table " +
        "moved or its shape changed; fix the parser rather than the roster.",
    );
    process.exit(1);
  }

  if (failures.length > 0) {
    console.error(
      `guard-roster: FAIL — ${failures.length} row(s) claim a CI gate that nothing runs:`,
    );
    for (const f of failures) console.error(`  - ${f}`);
    console.error(
      "\n  A row is a promise about the pull request. Either add the guard to\n" +
        "  `scripts/ci-guards.sh` (only if it is public-tree-safe and fast), or say\n" +
        "  `pre-commit` in the `Fires in` cell and put the real reason next to it.",
    );
    process.exit(1);
  }

  console.log(
    `guard-roster: ok (${verified.length} CI claim(s) verified against scripts/ci-guards.sh, ` +
      `${corpus.workflowCount} workflow file(s) and ${corpus.invokedScripts.length} ` +
      `CI-invoked pnpm script(s); ${skipped.length} row(s) make no CI claim)`,
  );
}

if (process.argv[1] && process.argv[1].endsWith("check-guard-roster.mjs")) {
  main();
}
