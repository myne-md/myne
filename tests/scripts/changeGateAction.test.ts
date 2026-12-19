// The scheduled change gate decides whether nine publishing, TestFlight and e2e
// workflows run. Its skip verdict is silent when it is wrong, so the shell
// script is exercised with a stub gh that returns controlled payloads and
// records the requests it receives.
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../.github/actions/change-gate/gate.sh", import.meta.url));
const HEAD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PREVIOUS = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const IGNORE = [
  "docs/**",
  "mobile/docs/**",
  "README.md",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "LICENSING.md",
  "SECURITY.md",
  "SUPPORT.md",
  "TRADEMARK.md",
  "CODE_OF_CONDUCT.md",
  ".github/ISSUE_TEMPLATE/**",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/pull_request_template.md",
  ".github/CODEOWNERS",
].join("\n") + "\n";

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stubGh(dir: string): { bin: string; log: string } {
  const bin = join(dir, "bin");
  const log = join(dir, "gh.log");
  mkdirSync(bin, { recursive: true });
  const gh = join(bin, "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STUB_GH_LOG"
if [[ "$*" == *"/actions/workflows/"* ]]; then
  if [ "\${STUB_RUNS_FAIL:-0}" = "1" ]; then exit 1; fi
  printf '%s' "\${STUB_RUN_OUTPUT:-}"
  exit 0
fi
if [[ "$*" == *"/compare/"* ]]; then
  if [ "\${STUB_COMPARE_FAIL:-0}" = "1" ]; then exit 1; fi
  printf '%b' "\${STUB_COMPARE_OUTPUT:-}"
  exit 0
fi
exit 1
`,
  );
  chmodSync(gh, 0o755);
  return { bin, log };
}

function runGate(env: Record<string, string> = {}): { run: boolean; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "myne-change-gate-"));
  scratch.push(dir);
  const out = join(dir, "github-output");
  writeFileSync(out, "");
  const { bin, log } = stubGh(dir);
  writeFileSync(log, "");
  const result = spawnSync("bash", [SCRIPT], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GITHUB_OUTPUT: out,
      GITHUB_EVENT_NAME: "schedule",
      GITHUB_WORKFLOW_REF: "myne-md/myne/.github/workflows/nightly-build.yml@refs/heads/develop",
      GITHUB_REF_NAME: "develop",
      GITHUB_REPOSITORY: "myne-md/myne",
      GITHUB_SHA: HEAD,
      IGNORE_PATHS: IGNORE,
      STUB_GH_LOG: log,
      STUB_RUN_OUTPUT: PREVIOUS,
      STUB_COMPARE_OUTPUT: "ahead\\nREADME.md\\n",
      ...env,
    },
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
  const line = readFileSync(out, "utf8").trim().split("\n").find((l) => l.startsWith("run="));
  expect(line).toBeDefined();
  return { run: line === "run=true", log: readFileSync(log, "utf8") };
}

describe("change-gate composite action", () => {
  it("runs for a non-schedule event without asking the API", () => {
    const { run, log } = runGate({ GITHUB_EVENT_NAME: "workflow_dispatch", STUB_RUNS_FAIL: "1" });
    expect(run).toBe(true);
    expect(log).toBe("");
  });

  it("asks only for successful scheduled runs as the baseline", () => {
    const { run, log } = runGate();
    expect(run).toBe(false);
    expect(log).toContain("event=schedule");
    expect(log).toContain("status=success");
  });

  it("runs when there is no earlier scheduled success", () => {
    expect(runGate({ STUB_RUN_OUTPUT: "" }).run).toBe(true);
  });

  it("skips when the scheduled workflow already succeeded on this commit", () => {
    expect(runGate({ STUB_RUN_OUTPUT: HEAD }).run).toBe(false);
  });

  it("skips a docs-only change", () => {
    expect(runGate({ STUB_COMPARE_OUTPUT: "ahead\\ndocs/readme.md\\nREADME.md\\n" }).run).toBe(false);
  });

  it("runs for a code change", () => {
    expect(runGate({ STUB_COMPARE_OUTPUT: "ahead\\nsrc/app.ts\\n" }).run).toBe(true);
  });

  it("runs when a source file is renamed into an ignored path", () => {
    expect(runGate({ STUB_COMPARE_OUTPUT: "ahead\\ndocs/foo.md\\nsrc/foo.ts\\n" }).run).toBe(true);
  });

  it("runs when the compare status is behind or diverged", () => {
    expect(runGate({ STUB_COMPARE_OUTPUT: "behind\\ndocs/readme.md\\n" }).run).toBe(true);
    expect(runGate({ STUB_COMPARE_OUTPUT: "diverged\\nREADME.md\\n" }).run).toBe(true);
  });

  it("runs when the file list reaches the truncation limit", () => {
    const files = Array.from({ length: 300 }, (_, i) => `docs/file-${i}.md`).join("\\n");
    expect(runGate({ STUB_COMPARE_OUTPUT: `ahead\\n${files}\\n` }).run).toBe(true);
  });

  it("fails open when either API call fails", () => {
    expect(runGate({ STUB_RUNS_FAIL: "1" }).run).toBe(true);
    expect(runGate({ STUB_COMPARE_FAIL: "1" }).run).toBe(true);
  });

  it("rebuilds when a packaged legal text changes", () => {
    expect(runGate({ STUB_COMPARE_OUTPUT: "ahead\\nLICENSE\\n" }).run).toBe(true);
    expect(runGate({ STUB_COMPARE_OUTPUT: "ahead\\nNOTICE\\n" }).run).toBe(true);
  });
});
