// The report's own tests (node:test, no runner config).
//
// WHAT THESE HOLD. `stale` is the status the 2026-12-03 pilot was missing: four
// of its nine desktop `blocked` rows were the ROSTER being out of date, not the
// product being unverifiable, and a report that cannot say so reads as "eight of
// nine blocked" and buries the one real finding. So the fourth status has to be
// accepted, counted and rendered, and it must not gate: a walk whose only
// non-pass rows are stale has answered the question it was asked. The second
// test is the other half, because a status that is accepted without the usual
// shape checks is a hole: a malformed `stale` is `invalid`, exactly as a
// malformed `pass` is.
//
// Run with: node --test qa/agent/report.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPORT = fileURLToPath(new URL("./report.mjs", import.meta.url));

/** One client, one assigned item, one result file: the smallest report there is. */
function walk({ result, advisory = false }) {
  const root = mkdtempSync(join(tmpdir(), "qa-report-"));
  const clientDir = join(root, "android");
  mkdirSync(join(clientDir, "items"), { recursive: true });
  const item = {
    ref: "settings.panel.editor#1@android",
    entry: "settings.panel.editor",
    index: 1,
    title: "Editor panel",
    tier: advisory ? "core" : "standard",
    advisory,
    estimate_min: 8,
    see: "Open the Appearance section.",
    result_file: "qa/results/android/items/settings.panel.editor__1.json",
  };
  writeFileSync(
    join(clientDir, "assignment.json"),
    JSON.stringify({ client: "android", platform: "emulator", items: [item] }, null, 2) + "\n",
  );
  writeFileSync(
    join(clientDir, "items", "settings.panel.editor__1.json"),
    JSON.stringify({ ref: item.ref, ...result }, null, 2) + "\n",
  );

  const out = join(root, "summary");
  const run = spawnSync(process.execPath, [REPORT, "--results-dir", root, "--out", out], { encoding: "utf8" });
  return {
    status: run.status,
    stderr: run.stderr,
    summary: JSON.parse(readFileSync(join(out, "summary.json"), "utf8")),
    markdown: readFileSync(join(out, "summary.md"), "utf8"),
  };
}

test("a stale result is accepted, counted, and does not gate", () => {
  // No screenshot on disk and none cited: the item's premise moved, so there was
  // nothing to look at. That has to be a clean result, not an invalid one.
  const { status, stderr, summary, markdown } = walk({
    result: {
      status: "stale",
      evidence: [],
      notes: "settings.panel.editor#1: text size and line spacing live in Appearance now, not the Editor section.",
    },
  });

  assert.equal(status, 0, `a lone stale row must not gate the lane: ${stderr}`);
  const client = summary.clients[0];
  assert.equal(client.items[0].status, "stale");
  assert.deepEqual(client.items[0].reasons, []);
  assert.equal(client.counts.stale, 1);
  assert.equal(client.counts.invalid, 0);
  assert.equal(client.counts.pass, 0);
  assert.equal(summary.totals.stale, 1);
  assert.deepEqual(summary.gating, []);
  assert.equal(summary.exit_code, 0);

  // Rendered, in the table and in the count line, or the reader counts it as
  // blocked again.
  assert.match(markdown, /\| `settings\.panel\.editor#1@android` \| standard \| no \| stale \|/);
  assert.match(markdown, /0 pass, 0 fail, 0 blocked, 1 stale, 0 not run, 0 invalid/);
});

test("a malformed stale is invalid, not a free pass", () => {
  const { status, summary, markdown } = walk({
    result: { status: "stale", notes: "text size and line spacing live in Appearance now." },
  });

  assert.equal(status, 1, "an invalid result is what gates a lane that could not read a row");
  const item = summary.clients[0].items[0];
  assert.equal(item.status, "invalid");
  assert.match(item.reasons.join("\n"), /evidence undefined is not an array of screenshot numbers/);
  assert.equal(summary.clients[0].counts.stale, 0);
  assert.equal(summary.clients[0].counts.invalid, 1);
  assert.match(markdown, /not counted: evidence undefined/);
});
