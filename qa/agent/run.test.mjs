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

import { permissions } from "./run.mjs";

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
