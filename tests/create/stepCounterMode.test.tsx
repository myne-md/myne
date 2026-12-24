// @vitest-environment jsdom
//
// The step counter promises the length the flow actually has (myne-md/myne#123 N1).
//
// The 2026-12-03 QA pilot caught this from the outside: screen 12 read "Schritt 2
// von 4" and the next screen was the ready state. An identity-first creation has no
// vault phrase, so the backend returns none and the reducer never reaches kit and
// confirm — the counter was promising two screens nobody would see.
//
// It cannot be derived from `state.phrase` at the steps that render it: that is
// `null` in both flows until `begin` returns, which is after the password. So the
// mode is passed in from `CreateVault`, and these are the two ways that can go
// wrong: the totals disagreeing with the roster, and the mode not reaching the
// counter.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock("../../src/lib/app-window", () => ({ HAS_TAURI: false }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }),
}));

import {
  IDENTITY_FIRST_TOTAL,
  NUMBERED_STEPS,
  numberedTotal,
  stepPosition,
} from "../../src/screens/vault-creation/stepOrder";
import { NameStep } from "../../src/screens/vault-creation/NameStep";
import { PasswordStep } from "../../src/screens/vault-creation/PasswordStep";

afterEach(cleanup);

describe("the total follows the mode", () => {
  it("an identity-first creation walks two steps, a phrase-bearing one four", () => {
    expect(numberedTotal(false)).toBe(IDENTITY_FIRST_TOTAL);
    expect(IDENTITY_FIRST_TOTAL).toBe(2);
    expect(numberedTotal(true)).toBe(NUMBERED_STEPS.length);
    expect(NUMBERED_STEPS.length).toBe(4);
  });

  it("an unknown mode keeps the four-step total", () => {
    // Every caller that predates the flag passes nothing, and must keep the value
    // it had: `undefined` is not "identity-first".
    expect(numberedTotal(undefined)).toBe(NUMBERED_STEPS.length);
  });

  it("both identity-first steps keep their roster position", () => {
    // Only the TOTAL changes. The name step stays 1 and the password step stays 2,
    // so the sentence reads 1 of 2 then 2 of 2 rather than renumbering the flow.
    expect(stepPosition("name").n).toBe(1);
    expect(stepPosition("password").n).toBe(2);
  });
});

describe("the rendered counter carries the mode", () => {
  it("the name step says 1 of 2 for an identity-first creation", () => {
    render(
      <NameStep
        value=""
        onChange={() => {}}
        onSubmit={() => {}}
        onBack={() => {}}
        expectsPhrase={false}
      />,
    );
    expect(screen.getByText(/1\b.*\b2\b/)).toBeTruthy();
    // …and one filled segment out of two, not one out of four.
    expect(screen.queryByText(/of 4|1\b.*\b4\b/)).toBeNull();
  });

  it("the password step says 2 of 2 for an identity-first creation", () => {
    render(
      <PasswordStep
        error={null}
        onBack={() => {}}
        onSubmit={() => {}}
        expectsPhrase={false}
      />,
    );
    expect(screen.getByText(/2\b.*\b2\b/)).toBeTruthy();
  });

  it("the phrase-bearing default is still four", () => {
    render(
      <NameStep value="" onChange={() => {}} onSubmit={() => {}} onBack={() => {}} />,
    );
    const { n, total } = stepPosition("name");
    expect(screen.getByText(new RegExp(`${n}\\b.*\\b${total}\\b`))).toBeTruthy();
  });
});

describe("CreateVault passes the mode down", () => {
  it("hands `expectsPhrase` to both numbered steps", async () => {
    // The wiring rather than the arithmetic: a flag that reaches `CreateVault` and
    // stops there leaves the counter promising four. Read from the source because
    // the flow's own mount needs the full IPC backend, which is what
    // `tests/create/person-born-vault.test.tsx` mocks for the reducer half.
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const code = readFileSync(resolve(process.cwd(), "src/screens/CreateVault.tsx"), "utf8");
    expect(code).toContain("expectsPhrase = true");
    expect(code.match(/expectsPhrase=\{expectsPhrase\}/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it("App decides it from the stage's personBorn flag and the boot probe", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const app = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
    expect(app).toContain("expectsVaultPhrase(stage.personBorn, personEnrolled, personIdentity)");
    expect(app).toContain("usePersonIdentityState()");
    const stage = readFileSync(resolve(process.cwd(), "src/lib/stage.ts"), "utf8");
    // The first-run arm is the one entry that knows, and it is the only one that
    // sets it: the picker and editor "create another" entries land here with an
    // open vault, where the boot probe answers.
    expect(stage.match(/personBorn: true/g)?.length).toBe(1);
  });
});
