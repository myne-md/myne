// The pre-walk sandbox's own tests (node:test, no runner config).
//
// WHAT THESE HOLD. The permission list is the opencode V2 shape and the adb
// allowlist never widens back to the wildcard. A regression here is silent:
// opencode would accept the config, the walk would run, and only the absence of
// a denial would show that the confinement was gone.
//
// Run with: node --test qa/agent/run.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { readScope, validateScope } from "./plan.mjs";
import { buildAssignment, permissions, renderPrompt, SCREENSHOTS_PER_ITEM, screenshotBudget } from "./run.mjs";

test("the sandbox is the opencode V2 permission shape", () => {
  const rules = permissions();

  assert.deepEqual(rules[0], { action: "*", resource: "*", effect: "deny" });
  assert.ok(
    rules.every((rule) => rule.action !== "bash" && rule.action !== "permission"),
    "V1 actions/keys must not appear: V2 uses permissions, shell and subagent",
  );
  assert.deepEqual(
    rules.find((rule) => rule.action === "edit"),
    { action: "edit", resource: "qa/results/*", effect: "allow" },
  );
  assert.ok(!rules.some((rule) => rule.action === "webfetch" || rule.action === "websearch"));
});

test("the adb allowlist is enumerated and keeps the wildcard out", () => {
  const shell = permissions()
    .filter((rule) => rule.action === "shell")
    .map((rule) => rule.resource);

  for (const needed of [
    "adb shell input *",
    "adb shell settings put secure navigation_mode *",
    "adb shell dumpsys window *",
    "adb logcat -d *",
    "python3 qa/harness/android/screen.py *",
    "python3 qa/harness/android/type.py *",
    "python3 qa/harness/desktop/screen.py *",
    "python3 qa/harness/desktop/type.py *",
  ]) {
    assert.ok(shell.includes(needed), `missing ${needed}`);
  }

  assert.ok(!shell.includes("adb *"), "the adb wildcard must not return");
  assert.ok(!shell.some((resource) => resource.startsWith("adb pull")));
  assert.ok(!shell.some((resource) => resource.startsWith("adb push")));
});

test("the navigation-mode examples match Android's values", () => {
  const prompt = readFileSync(new URL("./prompt.md", import.meta.url), "utf8");

  // Android: 0 is three-button, 1 is two-button, 2 is gesture. The back-gesture
  // item walks gesture then three-button, so the prompt must say 2 then 0.
  assert.match(prompt, /navigation_mode 2` \(gesture\)/);
  assert.match(prompt, /navigation_mode 0` \(three-button\)/);
  assert.doesNotMatch(prompt, /navigation_mode 1/);
});

// The 2026-12-03 pilot spent its 70 screenshots across 17 items and never reached
// the last one, so the budget moved to a per-item cap plus a total. Both halves are
// asserted: a total alone is what failed, and a per-item cap alone leaves a long
// list unable to finish.
test("the screenshot budget is six per item, floored at 120", () => {
  assert.equal(SCREENSHOTS_PER_ITEM, 6);
  assert.equal(screenshotBudget(1), 120, "a short assignment still gets the floor");
  assert.equal(screenshotBudget(0), 120);
  assert.equal(screenshotBudget(20), 120, "20 items at six each is still the floor");
  assert.equal(screenshotBudget(21), 126);
  assert.equal(screenshotBudget(50), 300);
  for (const count of [1, 9, 13, 40]) {
    assert.ok(screenshotBudget(count) >= count * SCREENSHOTS_PER_ITEM, `${count} items must afford six each`);
  }
});

test("the rendered prompt carries the budget and leaves no placeholder behind", () => {
  const template = readFileSync(new URL("./prompt.md", import.meta.url), "utf8");
  const read = readScope();
  assert.deepEqual(read.errors, []);

  for (const client of ["desktop-linux", "android"]) {
    const { errors, items } = validateScope({ scope: read.scope, client });
    assert.deepEqual(errors, []);
    const assignment = buildAssignment({ client, plan: { items } });
    const prompt = renderPrompt({ template, client, assignment });
    const budget = screenshotBudget(items.length);

    assert.ok(
      prompt.includes(`**${budget}** across the`),
      `${client}: the walk must be told its ${budget}-screenshot total`,
    );
    assert.match(prompt, /\*\*6 screenshots on any one item\*\*/);
    assert.doesNotMatch(prompt, /\{\{[A-Z_]+\}\}/, `${client}: an unreplaced placeholder reached the walker`);
    assert.doesNotMatch(prompt, /70 screenshots/, "the single total is gone");
  }
});
