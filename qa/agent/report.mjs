#!/usr/bin/env node
// The pre-walk report: one table per client, built from the result files the
// agent wrote, with a status of its own for what is missing.
//
// THIS IS NOT A RELEASE GATE. It never writes `scripts/manual-test-verified.json`
// and never marks an item verified. A missing result is `not_run`, which is the
// honest reading of "nobody looked": it is not a pass, and this file never turns
// one into a pass.
//
// WHAT IT TRUSTS, AND WHAT IT CHECKS. Every claim on disk is checked before it
// is counted: the `ref` must be one the assignment named, the `status` must be
// one of four, and the `evidence` must be screenshot numbers. A result file
// that fails those checks is `invalid`, not silently dropped and not counted as
// a pass, because a report that accepts a malformed claim is worse than no
// report: it looks like evidence.
//
// `stale` IS THE FOURTH STATUS, and it is not a product verdict: it says the
// ITEM's premise is gone (a control removed by an owner decision, a step the
// product no longer has). Counting it beside `blocked` is what turned the
// 2026-12-03 pilot's report into "8/9 blocked" when four of those were the
// roster's own drift. It needs no screenshot and it never gates.
//
// EXIT CODE. 1 when a non-advisory item is `fail`, `not_run` or `invalid`; 0
// otherwise. Advisory items are reported and never gate this lane, `blocked` is a
// legitimate outcome (the walker reached the limit of what a headless agent can
// do, which is exactly the part the human still walks), and `stale` reports a
// roster defect to fix rather than a ship gate that failed.
//
// Zero dependencies, node built-ins only.
//
// USAGE
//   node qa/agent/report.mjs --results-dir qa/results --out qa-summary
//   node qa/agent/report.mjs --results-dir /tmp/qa-fixture --out /tmp/qa-summary

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STATUSES = new Set(["pass", "fail", "blocked", "stale"]);
const FLAGS = new Set(["--results-dir", "--out"]);

/** The value after a flag, or `null`. */
function flagValue(argv, name) {
  const at = argv.indexOf(name);
  return at === -1 || argv[at + 1] === undefined ? null : argv[at + 1];
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Directories under `resultsDir`, in a stable order, that look like a client run. */
function clientDirs(resultsDir) {
  if (!existsSync(resultsDir)) return [];
  return readdirSync(resultsDir)
    .map((name) => join(resultsDir, name))
    .filter((path) => statSync(path).isDirectory() && existsSync(join(path, "assignment.json")))
    .sort();
}

/** A screenshot the walker cited, by number, allowing the zero-padded file name. */
function screenshotExists(clientDir, number) {
  const names = [`${number}.png`, `${String(number).padStart(2, "0")}.png`, `${String(number).padStart(3, "0")}.png`];
  return names.some((name) => existsSync(join(clientDir, name)));
}

/**
 * One result file, checked against the assignment.
 *
 * Returns `{ status, evidence, notes, reasons }`; `status` is `invalid` when a
 * check failed, and `reasons` says which one, in the words of the rule.
 */
function checkResult({ result, item, clientDir }) {
  const reasons = [];
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { status: "invalid", evidence: [], notes: "", reasons: ["the file is not a JSON object"] };
  }
  if (result.ref !== item.ref) {
    reasons.push(`ref ${JSON.stringify(result.ref)} is not the assigned ${item.ref}`);
  }
  const status = typeof result.status === "string" ? result.status : "";
  if (!STATUSES.has(status)) {
    reasons.push(`status ${JSON.stringify(result.status)} is not one of pass, fail, blocked, stale`);
  }
  const evidence = result.evidence;
  if (!Array.isArray(evidence) || !evidence.every((n) => Number.isInteger(n) && n >= 0)) {
    reasons.push(`evidence ${JSON.stringify(evidence)} is not an array of screenshot numbers`);
  }
  const notes = typeof result.notes === "string" ? result.notes : "";
  if (typeof result.notes !== "string") {
    reasons.push("notes is missing or is not a string");
  }
  const numbers = Array.isArray(evidence) ? evidence.filter((n) => Number.isInteger(n) && n >= 0) : [];
  if ((status === "fail" || status === "pass") && numbers.length === 0) {
    reasons.push(`a ${status} needs at least one screenshot number`);
  }
  const missing = numbers.filter((n) => !screenshotExists(clientDir, n));
  if (missing.length) reasons.push(`screenshot(s) not on disk: ${missing.join(", ")}`);

  // A screenshot that is not on disk is a reason to distrust the claim, the
  // same way a malformed ref is. A blocked or stale item with no evidence is
  // not: the walker may have been unable to take one, and a stale item has
  // nothing to look at.
  if (reasons.length) return { status: "invalid", evidence: numbers, notes, reasons };
  return { status, evidence: numbers, notes, reasons: [] };
}

/** One client's section: every assigned item, its result, and the counts. */
function readClient(dir, problems) {
  const assignment = readJson(join(dir, "assignment.json"));
  const client = typeof assignment.client === "string" ? assignment.client : basename(dir);
  const assigned = Array.isArray(assignment.items) ? assignment.items : [];
  if (!assigned.length) problems.push(`${client}: the assignment names no items, so nothing was walked.`);

  const itemsDir = join(dir, "items");
  const files = existsSync(itemsDir) ? readdirSync(itemsDir).filter((f) => f.endsWith(".json")).sort() : [];
  const parsed = new Map();
  for (const file of files) {
    try {
      parsed.set(file, { result: readJson(join(itemsDir, file)) });
    } catch (err) {
      parsed.set(file, { error: err.message });
    }
  }

  // A file whose name and ref both match no assigned item is reported rather
  // than mapped: an unassigned result is a sign the walk left the list.
  // The name is derived from the ref, not from `result_file`: that field is
  // repo-relative for the agent (`qa/results/<client>/items/...`), while the
  // report walks one client directory, so the two roots differ.
  const resultName = (item) => `${item.entry}__${item.index}.json`;
  const knownFiles = new Set(assigned.map(resultName));
  const knownRefs = new Set(assigned.map((item) => item.ref));
  for (const [file, entry] of parsed) {
    if (knownFiles.has(file)) continue;
    const ref = entry.result && entry.result.ref;
    if (knownRefs.has(ref)) continue;
    problems.push(
      `${client}: ${file} carries ref ${JSON.stringify(ref)}, which no assigned item names` +
        (entry.error ? `, and it is not JSON (${entry.error})` : "") +
        ".",
    );
  }

  const items = assigned.map((item) => {
    const file = resultName(item);
    const base = {
      ref: item.ref,
      title: item.title,
      tier: item.tier,
      advisory: item.advisory === true,
      result_file: `items/${file}`,
    };
    const entry = parsed.get(file);
    if (!entry) {
      return { ...base, status: "not_run", evidence: [], notes: "", reasons: ["no result file was written"] };
    }
    if (entry.error) {
      problems.push(`${client}: ${item.ref}: ${file} is not JSON (${entry.error}).`);
      return { ...base, status: "invalid", evidence: [], notes: "", reasons: [`not JSON: ${entry.error}`] };
    }
    const checked = checkResult({ result: entry.result, item, clientDir: dir });
    for (const reason of checked.reasons) problems.push(`${client}: ${item.ref}: ${reason}`);
    return { ...base, ...checked };
  });

  const counts = { total: items.length, pass: 0, fail: 0, blocked: 0, stale: 0, not_run: 0, invalid: 0, advisory: 0 };
  for (const item of items) {
    counts[item.status] += 1;
    if (item.advisory) counts.advisory += 1;
  }

  const outputPath = join(dir, "agent-output.json");
  let agent = null;
  if (existsSync(outputPath)) {
    try {
      const out = readJson(outputPath);
      agent = {
        model: out.model ?? null,
        exit_code: out.exit_code ?? null,
        timed_out: out.timed_out === true,
        duration_ms: out.duration_ms ?? null,
        item_results: out.item_results ?? null,
        usage: out.usage ?? null,
      };
    } catch (err) {
      problems.push(`${client}: agent-output.json is not JSON (${err.message}).`);
    }
  }

  return {
    client: assignment.client ?? client,
    platform: assignment.platform ?? null,
    assignment_generated_at: assignment.generated_at ?? null,
    fixture: assignment.fixture ?? null,
    agent,
    counts,
    items,
  };
}

/** A cell that cannot break the table. */
function cell(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  // Backslash first: escaping only the pipe leaves `\|` in the note able to
  // terminate the cell, which is the incomplete-sanitization shape CodeQL flags.
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|") || "—";
}

function usageLine(agent) {
  if (!agent) return "Model usage: no agent-output.json, so no usage was recorded.";
  const usage = agent.usage || {};
  const tokens = usage.tokens || {};
  const parts = [];
  if (usage.available && usage.cost_usd !== null && usage.cost_usd !== undefined) parts.push(`cost $${usage.cost_usd}`);
  if (usage.available) {
    const counts = ["input", "output", "reasoning", "cache_read", "cache_write"]
      .filter((k) => typeof tokens[k] === "number" && tokens[k] > 0)
      .map((k) => `${k} ${tokens[k]}`);
    if (counts.length) parts.push(counts.join(", "));
  }
  if (!parts.length) parts.push("the model reported no usage or cost");
  const meta = [
    agent.model ? `model \`${agent.model}\`` : null,
    `exit ${agent.exit_code}`,
    agent.timed_out ? "TIMED OUT" : null,
    typeof agent.duration_ms === "number" ? `${Math.round(agent.duration_ms / 1000)} s` : null,
  ].filter(Boolean);
  return `Model usage: ${parts.join("; ")} (${meta.join(", ")}).`;
}

function renderMarkdown(report) {
  const lines = [
    "# QA agent pre-walk report",
    "",
    `Generated ${report.generated_at} from \`${report.results_dir}\`.`,
    "",
    "This is a pre-walk, not a release gate. Nothing here marks a roster item verified, and a human still walks the release gate.",
    "",
  ];
  for (const client of report.clients) {
    lines.push(`## ${client.client}`, "");
    const { counts } = client;
    lines.push(
      `${counts.total} item(s), ${counts.advisory} advisory. ` +
        `${counts.pass} pass, ${counts.fail} fail, ${counts.blocked} blocked, ${counts.stale} stale, ` +
        `${counts.not_run} not run, ${counts.invalid} invalid.`,
      "",
      "| Item | Tier | Advisory | Status | Evidence | Notes |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const item of client.items) {
      const evidence = item.evidence && item.evidence.length ? item.evidence.join(", ") : "—";
      const notes = item.reasons && item.reasons.length && item.status === "invalid"
        ? `not counted: ${item.reasons.join("; ")}`
        : item.notes;
      lines.push(
        `| \`${cell(item.ref)}\` | ${cell(item.tier)} | ${item.advisory ? "yes" : "no"} | ${cell(item.status)} | ${cell(evidence)} | ${cell(notes)} |`,
      );
    }
    lines.push("", usageLine(client.agent), "");
  }
  if (report.problems.length) {
    lines.push("## Problems", "");
    for (const problem of report.problems) lines.push(`- ${problem}`);
    lines.push("");
  }
  if (!report.clients.length) {
    lines.push("No client produced an `assignment.json`, so there is nothing to report.", "");
  }
  lines.push(`Exit code: ${report.exit_code}.`, "");
  return lines.join("\n");
}

function main(argv) {
  const unknown = argv.filter((a) => a.startsWith("--") && !FLAGS.has(a));
  if (unknown.length) {
    console.error(`usage: node qa/agent/report.mjs --results-dir <dir> --out <dir>\nunknown flag(s): ${unknown.join(", ")}`);
    return 2;
  }
  const resultsDir = resolve(flagValue(argv, "--results-dir") || "qa/results");
  const outDir = resolve(flagValue(argv, "--out") || "qa-summary");

  const problems = [];
  const clients = [];
  for (const dir of clientDirs(resultsDir)) {
    try {
      clients.push(readClient(dir, problems));
    } catch (err) {
      problems.push(`${relative(resultsDir, dir)}: cannot be read (${err.message}).`);
    }
  }

  const gating = clients.flatMap((client) =>
    client.items.filter((item) => !item.advisory && (item.status === "fail" || item.status === "not_run" || item.status === "invalid")),
  );
  const exitCode = !clients.length || gating.length ? 1 : 0;

  const totals = { clients: clients.length, total: 0, pass: 0, fail: 0, blocked: 0, stale: 0, not_run: 0, invalid: 0 };
  for (const client of clients) {
    for (const key of ["total", "pass", "fail", "blocked", "stale", "not_run", "invalid"]) totals[key] += client.counts[key];
  }

  const report = {
    generated_at: new Date().toISOString(),
    results_dir: resultsDir,
    prewalk: true,
    release_gate: false,
    verifies_roster_items: false,
    clients,
    totals,
    gating,
    problems,
    exit_code: exitCode,
  };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "summary.json"), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(join(outDir, "summary.md"), renderMarkdown(report));

  if (!clients.length) {
    console.error(`report: no assignment.json under ${resultsDir}; nothing ran, nothing to report.`);
    return 1;
  }
  console.log(
    `report: ${clients.map((c) => `${c.client} ${c.counts.pass}/${c.counts.total} pass`).join(", ")}` +
      `; ${gating.length} gating item(s) not passing`,
  );
  console.log(`report: wrote ${join(outDir, "summary.json")} and ${join(outDir, "summary.md")}`);
  for (const item of gating) console.error(`report: ${item.ref} is ${item.status}`);
  return exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
