// The pre-walk resolver's own tests (node:test, no runner config).
//
// WHAT THESE HOLD. Every failing case here is a way an agent would walk the
// wrong thing and report a pass: a ref nothing pins, a ref curated for the other
// client, an instruction that changed after it was curated, and a core gate
// walked as advice. The valid case runs the real `qa/agent-scope.json` against
// the real roster, so a roster edit that outdares a pin fails here before an
// agent reads it.
//
// Run with: node --test qa/agent/plan.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { ROSTER } from "../../scripts/manual-test-roster.mjs";
import { buildPlan, hashSee, parseRef, readScope, SCOPE_PATH, validateScope } from "./plan.mjs";

const read = readScope();

/** A deep copy of the real scope, for one test to break. */
const fixture = () => structuredClone(read.scope);

/** Every error, as one string, so a test can match across all of them. */
const joined = (errors) => errors.join("\n");

test("the scope file parses, and both scoped clients resolve", () => {
  assert.deepEqual(read.errors, []);
  assert.equal(read.scope.version, 1);
  for (const [client, count] of [
    ["desktop-linux", 9],
    ["android", 13],
  ]) {
    const { errors, items } = validateScope({ scope: read.scope, roster: ROSTER, client });
    assert.deepEqual(errors, [], `${client} should validate cleanly`);
    assert.equal(items.length, count, `${client} should resolve ${count} items`);
  }
});

test("a plan carries the documented fields, in the scope file's order", () => {
  const now = new Date("2026-12-02T00:00:00Z");
  const { errors, plan } = buildPlan({ scope: read.scope, roster: ROSTER, client: "android", now });
  assert.deepEqual(errors, []);
  assert.equal(plan.client, "android");
  assert.equal(plan.generated_at, "2026-12-02T00:00:00.000Z");
  assert.deepEqual(
    plan.items.map((i) => i.ref),
    read.scope.clients.android.map((r) => r.ref),
  );
  for (const item of plan.items) {
    assert.deepEqual(Object.keys(item), ["ref", "entry", "title", "tier", "advisory", "estimate_min", "see"]);
    assert.equal(typeof item.estimate_min, "number");
  }
});

test("hashSee is the SHA-256 of the UTF-8 text, with no trim", () => {
  assert.equal(hashSee("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.notEqual(hashSee(" two "), hashSee("two"));
});

test("parseRef accepts the one ref form and refuses the rest", () => {
  assert.deepEqual(parseRef("vault.creation#0@desktop-linux"), {
    entry: "vault.creation",
    index: 0,
    client: "desktop-linux",
  });
  for (const bad of ["vault.creation@desktop-linux", "vault.creation#0", "#0@android", "vault.creation#x@android", 7]) {
    assert.equal(parseRef(bad), null, `${String(bad)} is not a ref`);
  }
});

test("an unknown entry fails by name", () => {
  const scope = fixture();
  scope.clients["desktop-linux"][0].ref = "no.such.entry#0@desktop-linux";
  const { errors } = validateScope({ scope, roster: ROSTER, client: "desktop-linux" });
  assert.match(joined(errors), /no\.such\.entry#0@desktop-linux names no entry in scripts\/manual-test-roster\.mjs/);
});

test("an index the entry does not hold fails by name", () => {
  const scope = fixture();
  scope.clients["desktop-linux"][0].ref = "vault.creation#99@desktop-linux";
  const { errors } = validateScope({ scope, roster: ROSTER, client: "desktop-linux" });
  assert.match(joined(errors), /vault\.creation#99@desktop-linux names item 99, and vault\.creation has \d+/);
});

test("a ref curated for the wrong client fails, both ways it can be wrong", () => {
  const scope = fixture();
  // The ref says android inside the desktop-linux list.
  scope.clients["desktop-linux"][0].ref = "vault.creation#0@android";
  const mismatched = validateScope({ scope, roster: ROSTER, client: "desktop-linux" });
  assert.match(joined(mismatched.errors), /names client android, but it is listed under desktop-linux/);

  // The ref names this client, and the item is not walked on it.
  const other = fixture();
  other.clients["desktop-linux"][0].ref = "navigation.back-gesture#1@desktop-linux";
  const unoffered = validateScope({ scope: other, roster: ROSTER, client: "desktop-linux" });
  assert.match(joined(unoffered.errors), /is not walked on desktop-linux; the item offers android/);
});

test("a hash that no longer matches the see text fails and says how to fix it", () => {
  const scope = fixture();
  scope.clients.android[0].see_sha256 = "0".repeat(64);
  const { errors } = validateScope({ scope, roster: ROSTER, client: "android" });
  const text = joined(errors);
  assert.match(text, /see text changed since it was pinned/);
  assert.match(text, /re-pin it in qa\/agent-scope\.json/);
});

test("editing a roster item breaks the pin rather than the walk", () => {
  // The mechanism under test: the hash binds to the TEXT a human must read, so a
  // roster edit stops the walk until somebody re-curates it.
  const edited = ROSTER.map((entry) =>
    entry.id === "editor.tags"
      ? { ...entry, manual: entry.manual.map((item, index) => (index === 3 ? { ...item, see: `${item.see} ` } : item)) }
      : entry,
  );
  const { errors } = validateScope({ scope: read.scope, roster: edited, client: "android" });
  assert.deepEqual(errors.length, 1);
  assert.match(joined(errors), /editor\.tags#3@android see text changed since it was pinned/);
});

test("a core item walked as advice fails", () => {
  const scope = fixture();
  // identity.first-run#0 is the core item at desktop-linux[1] in walk order.
  scope.clients["desktop-linux"][1].advisory = false;
  const { errors } = validateScope({ scope, roster: ROSTER, client: "desktop-linux" });
  assert.match(joined(errors), /identity\.first-run#0@desktop-linux is tier core, so it must be marked "advisory": true/);
});

test("a missing advisory flag fails rather than defaulting to false", () => {
  const scope = fixture();
  delete scope.clients.android[0].advisory;
  const { errors } = validateScope({ scope, roster: ROSTER, client: "android" });
  assert.match(joined(errors), /needs "advisory": true or false/);
});

test("a client the scope does not name is an error, not an empty plan", () => {
  const { errors, items } = validateScope({ scope: read.scope, roster: ROSTER, client: "ios" });
  assert.deepEqual(items, []);
  assert.equal(errors.length, 1);
  assert.match(joined(errors), /ios: no scope in qa\/agent-scope\.json/);

  const built = buildPlan({ scope: read.scope, roster: ROSTER, client: "ios" });
  assert.equal(built.plan, null);
  assert.match(joined(built.errors), /no plan to walk/);
});

test("a named client with an empty scope is an error, not zero items", () => {
  const scope = fixture();
  scope.clients["desktop-linux"] = [];
  const { errors, items } = validateScope({ scope, roster: ROSTER, client: "desktop-linux" });
  assert.deepEqual(items, []);
  assert.equal(errors.length, 1);
  assert.match(joined(errors), /desktop-linux: the scope is an empty list in qa\/agent-scope\.json/);
});

test("the scope path the CLI reads is the one this file reads", () => {
  assert.equal(SCOPE_PATH, "qa/agent-scope.json");
});
