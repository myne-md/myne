#!/usr/bin/env node
// The agent pre-walk for one client: the curated roster refs, resolved against
// the roster itself.
//
// WHY THIS EXISTS. Every item in `scripts/manual-test-roster.mjs` is a ship
// gate a human walks on release day. An agent can take part of that walk early:
// open the screen, follow the instruction, report what it saw. That is worth
// nothing if the agent walks an instruction the roster no longer contains, so
// this file resolves every ref against `ROSTER` and refuses a ref whose `see`
// text has changed since the ref was curated.
//
// `qa/agent-scope.json` holds the curated half: which refs, in which order, for
// which client, and which of them a walk reports rather than gates. It is not a
// release plan. `scripts/manual-test-plan.mjs` builds that, from the whole
// roster, for every client a release ships on. This builds one client's
// pre-walk, and it emits only what the scope file names.
//
// THE HASH IS THE POINT. `see_sha256` pins the instruction text. An edit to a
// roster item an agent must see again therefore fails here by name, and the
// agent reads the new text only after somebody re-pins the ref in this
// repository. Re-pinning is a deliberate edit, in the diff, beside the new
// text.
//
// A MUST NOT BECOME AN EMPTY PLAN. A client the scope file does not name is an
// error (`ios` today), never a plan with zero items. An empty walk reads like a
// finished walk, and this is the one place that would be silent about it.
//
// Zero dependencies, node built-ins only: `scripts/manual-test-roster.mjs` is
// data, and reading it needs nothing else.
//
// USAGE
//   node qa/agent/plan.mjs --client desktop-linux --check
//   node qa/agent/plan.mjs --client android --out /tmp/prewalk.json

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ROSTER } from "../../scripts/manual-test-roster.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

/** The curated refs this file resolves. Repo-relative, so a failure message reads as a path. */
export const SCOPE_PATH = "qa/agent-scope.json";

/** `entry#index@client`, the one ref form. */
const REF = /^([a-z0-9][a-z0-9.-]*)#(\d+)@([a-z][a-z0-9-]*)$/;

/** SHA-256 of a `see` text, UTF-8, exactly as the roster holds it. */
export function hashSee(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Split a ref, or `null` when it is not one. */
export function parseRef(ref) {
  const m = typeof ref === "string" ? REF.exec(ref) : null;
  return m ? { entry: m[1], index: Number(m[2]), client: m[3] } : null;
}

/**
 * Resolve one client's scope against the roster.
 *
 * Returns every error rather than the first, because a curated file with one
 * stale ref usually has two, and a report that names one ref per run means one
 * fix per run.
 *
 * @param {object}   input
 * @param {object}   input.scope    the parsed scope file
 * @param {Array}    input.roster   the entries, as `scripts/manual-test-roster.mjs` exports them
 * @param {string}   input.client   the client to resolve
 * @returns {{errors: string[], items: object[]}}
 */
export function validateScope({ scope, roster = ROSTER, client }) {
  const errors = [];
  const items = [];
  const clients = (scope && scope.clients) || {};

  if (!scope || scope.version !== 1) {
    errors.push(`${SCOPE_PATH}: version must be 1, and it reads ${JSON.stringify(scope && scope.version)}.`);
  }

  const refs = clients[client];
  if (!Array.isArray(refs) || refs.length === 0) {
    const why = Array.isArray(refs) ? "the scope is an empty list" : "no scope";
    errors.push(
      `${client}: ${why} in ${SCOPE_PATH}, so there is no plan to walk. ` +
        `It names ${Object.keys(clients).join(", ") || "no client at all"}.`,
    );
    return { errors, items };
  }

  const byId = new Map(roster.map((e) => [e.id, e]));

  refs.forEach((row, position) => {
    const where = `${client}[${position}]`;
    const ref = row && row.ref;
    const parsed = parseRef(ref);
    if (!parsed) {
      errors.push(`${where}: ${JSON.stringify(ref)} is not a ref of the form entry#index@client.`);
      return;
    }
    if (parsed.client !== client) {
      errors.push(`${where}: ${ref} names client ${parsed.client}, but it is listed under ${client}.`);
    }
    if (typeof row.advisory !== "boolean") {
      errors.push(`${where}: ${ref} needs "advisory": true or false, and it reads ${JSON.stringify(row.advisory)}.`);
    }

    const entry = byId.get(parsed.entry);
    if (!entry) {
      errors.push(`${where}: ${ref} names no entry in scripts/manual-test-roster.mjs.`);
      return;
    }
    const manual = entry.manual || [];
    const item = manual[parsed.index];
    if (!item) {
      errors.push(`${where}: ${ref} names item ${parsed.index}, and ${entry.id} has ${manual.length}.`);
      return;
    }

    const offered = item.clients || [];
    if (!offered.includes(client)) {
      errors.push(`${where}: ${ref} is not walked on ${client}; the item offers ${offered.join(", ") || "no client"}.`);
    }

    const digest = hashSee(item.see);
    if (digest !== row.see_sha256) {
      errors.push(
        `${where}: ${ref} see text changed since it was pinned (sha256 ${digest}, pinned ${JSON.stringify(row.see_sha256)}). ` +
          `Read the item, then re-pin it in ${SCOPE_PATH}.`,
      );
    }

    if (item.tier !== "standard" && row.advisory !== true) {
      errors.push(
        `${where}: ${ref} is tier ${item.tier}, so it must be marked "advisory": true. ` +
          "A core item is a ship gate, and an agent reports on it rather than passing it.",
      );
    }

    items.push({
      ref,
      entry: entry.id,
      title: entry.title,
      tier: item.tier,
      advisory: row.advisory === true,
      estimate_min: item.estimateMin,
      see: item.see,
    });
  });

  return { errors, items };
}

/** The emitted document, or the errors that stop it. */
export function buildPlan({ scope, roster = ROSTER, client, now = new Date() }) {
  const { errors, items } = validateScope({ scope, roster, client });
  if (errors.length) return { errors, plan: null };
  return { errors, plan: { client, generated_at: now.toISOString(), items } };
}

/** The parsed scope file. A file that cannot be read is an error, not an empty scope. */
export function readScope(path = join(ROOT, SCOPE_PATH)) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    return { errors: [`${SCOPE_PATH}: cannot be read (${err.code || err.message}).`], scope: null };
  }
  try {
    return { errors: [], scope: JSON.parse(raw) };
  } catch (err) {
    return { errors: [`${SCOPE_PATH}: is not JSON (${err.message}).`], scope: null };
  }
}

/** The value after a flag, or `null`. */
function flagValue(argv, name) {
  const at = argv.indexOf(name);
  return at === -1 || argv[at + 1] === undefined ? null : argv[at + 1];
}

const FLAGS = new Set(["--client", "--out", "--check"]);

function main(argv) {
  const unknown = argv.filter((a) => a.startsWith("--") && !FLAGS.has(a));
  if (unknown.length) {
    console.error(`usage: node qa/agent/plan.mjs --client <client> [--out <path>] [--check]\nunknown flag(s): ${unknown.join(", ")}`);
    return 2;
  }

  const client = flagValue(argv, "--client");
  if (!client) {
    console.error("usage: node qa/agent/plan.mjs --client <client> [--out <path>] [--check]");
    return 2;
  }
  const out = flagValue(argv, "--out");
  const check = argv.includes("--check");

  const read = readScope();
  const errors = [...read.errors];
  let items = [];
  if (read.scope) {
    const result = validateScope({ scope: read.scope, client });
    errors.push(...result.errors);
    items = result.items;
  }

  if (errors.length) {
    for (const error of errors) console.error(`plan: ${error}`);
    return 1;
  }

  const summary = `${client}: ${items.length} items`;
  if (check) {
    console.log(summary);
    return 0;
  }

  const plan = { client, generated_at: new Date().toISOString(), items };
  const body = JSON.stringify(plan, null, 2) + "\n";
  if (out) writeFileSync(out, body);
  else process.stdout.write(body);
  console.log(summary);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
