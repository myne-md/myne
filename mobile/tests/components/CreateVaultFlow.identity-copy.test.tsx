// @vitest-environment jsdom
//
// The mobile briefing copy is gated on the identity-born `birthPath` probe.
// The real English catalog is loaded here, because the assertion is about the
// exact strings the two paths render and the absent strings the identity path
// must not show.

import "@myne/i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const personStatus = vi.hoisted(() => vi.fn());

vi.mock("../../src/lib/app-window", () => ({ HAS_TAURI: true }));
vi.mock("../../src/lib/personAccount", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/personAccount")>()),
  personStatus,
}));

import { CreateVaultFlow } from "../../src/app/flows/CreateVaultFlow";

const noop = () => {};

beforeEach(() => {
  personStatus.mockReset();
});
afterEach(cleanup);

function renderFlow() {
  return render(
    <CreateVaultFlow
      briefing
      onCancel={noop}
      onAutoUnlockSuccess={noop}
      onAutoUnlockFailed={noop}
    />,
  );
}

function openPhraseBackupWhy(): HTMLElement {
  const why = document.querySelector(
    '[data-testid="create-vault.briefing-why"][data-ack-id="phrase-backup"]',
  ) as HTMLButtonElement;
  expect(why).toBeTruthy();
  fireEvent.click(why);
  return screen.getByTestId("create-vault.briefing-why-text");
}

describe("mobile CreateVaultFlow briefing copy follows the birth path", () => {
  it("renders the identity-born statement, why body, and no phrase copy", async () => {
    personStatus.mockResolvedValue({
      enrolled: true,
      state: "enrolled",
      identity_unlocked: true,
      person_id_hex: "cd".repeat(16),
      identity_code: "MYNE-PERSON-1:" + "cd".repeat(16),
      sealed_keypair_present: true,
    });
    renderFlow();

    expect(
      await screen.findByText(
        "This vault opens with its password only. There is no recovery phrase for it.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("Your password is the only way into this vault."),
    ).toBeTruthy();

    const whyText = openPhraseBackupWhy().textContent ?? "";
    expect(whyText).toContain(
      "A vault created while your identity is unlocked opens with its password alone. Your identity phrase proves who you are on a new device, and it does not open a vault, so your password is the only way back into this one. Keep it somewhere safe.",
    );
    expect(whyText).not.toContain("device with no identity");

    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Keep whatever Myne shows you. Nothing else gets you back in.");
    expect(text).not.toContain("If you lose both your password and recovery phrase");
  });

  it("renders the phrase-bearing banner, statement, and lost-both-secrets why body", async () => {
    personStatus.mockResolvedValue({
      enrolled: false,
      state: null,
      identity_unlocked: false,
      person_id_hex: null,
      identity_code: null,
      sealed_keypair_present: false,
    });
    renderFlow();

    expect(
      await screen.findByText(
        "If you lose both your password and recovery phrase, your notes are unrecoverable. We cannot help.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("Keep whatever Myne shows you. Nothing else gets you back in."),
    ).toBeTruthy();
    expect(
      openPhraseBackupWhy().textContent ?? "",
    ).toContain(
      "If you lose both your password and recovery phrase, your notes are unrecoverable. We cannot help.",
    );
  });
});
