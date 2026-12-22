// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock("../../src/lib/app-window", () => ({
  HAS_TAURI: false,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }),
}));

import { BriefingStep } from "../../src/screens/vault-creation/BriefingStep";
import { PasswordStep } from "../../src/screens/vault-creation/PasswordStep";
import { ProvisioningStep } from "../../src/screens/vault-creation/ProvisioningStep";
import { ReadyStep } from "../../src/screens/vault-creation/ReadyStep";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("PasswordStep copy follows the birth path", () => {
  it("uses password-only copy when there is no vault phrase", () => {
    const { container } = render(
      <PasswordStep
        error={null}
        onBack={() => {}}
        onSubmit={() => {}}
        expectsPhrase={false}
      />,
    );
    const submit = screen.getByTestId("create.submit") as HTMLButtonElement;
    expect(submit.textContent).toBe("Create vault");
    const text = container.textContent ?? "";
    expect(text).toContain("Myne does not store your password.");
    expect(text).toContain("no recovery phrase");
    expect(text).not.toContain("Generate recovery phrase");
    expect(text).not.toContain("lose both");
  });

  it("keeps the phrase-bearing copy by default", () => {
    const { container } = render(
      <PasswordStep error={null} onBack={() => {}} onSubmit={() => {}} />,
    );
    const submit = screen.getByTestId("create.submit") as HTMLButtonElement;
    expect(submit.textContent).toBe("Generate recovery phrase");
    const text = container.textContent ?? "";
    expect(text).toContain(
      "Myne does not store your password or recovery phrase.",
    );
    expect(text).toContain("lose both");
  });
});

describe("ReadyStep copy follows the birth path", () => {
  it("uses password-only copy when there is no vault phrase", () => {
    const { container } = render(
      <ReadyStep onDone={() => {}} expectsPhrase={false} />,
    );
    const text = container.textContent ?? "";
    expect(text).toContain("Keep your password somewhere safe");
    expect(text).not.toContain("recovery kit");
  });

  it("keeps the recovery-kit copy by default", () => {
    const { container } = render(<ReadyStep onDone={() => {}} />);
    expect(container.textContent ?? "").toContain("recovery kit");
  });
});

describe("ProvisioningStep copy follows the birth path", () => {
  it("uses the no-phrase heading and caption when there is no vault phrase", () => {
    render(<ProvisioningStep expectsPhrase={false} />);
    expect(screen.getByText("Registering your vault")).toBeTruthy();
    expect(
      screen.getByText(
        "Registering this vault with the sync server. This takes a moment.",
      ),
    ).toBeTruthy();
  });

  it("keeps the phrase-bearing heading and caption by default", () => {
    render(<ProvisioningStep expectsPhrase={true} />);
    expect(screen.getByText("Creating your account")).toBeTruthy();
    expect(
      screen.getByText(
        "Registering this vault with the sync server. Your recovery phrase comes next.",
      ),
    ).toBeTruthy();
  });
});

describe("BriefingStep copy follows the birth path", () => {
  it("states the password-only contract when there is no vault phrase", () => {
    const { container } = render(
      <BriefingStep
        onBack={() => {}}
        onContinue={() => {}}
        expectsPhrase={false}
      />,
    );
    expect(
      screen.getByText("Your password is the only way into this vault."),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "I understand there is no recovery phrase for this vault.",
      ),
    ).toBeTruthy();

    const why = container.querySelector(
      '[data-testid="create.briefing-why"][data-ack-id="phrase-backup"]',
    ) as HTMLButtonElement;
    fireEvent.click(why);
    const whyText = screen.getByTestId("create.briefing-why-text").textContent ?? "";
    expect(whyText).toContain(
      "A vault created while your identity is unlocked opens with its password alone. Your identity phrase proves who you are on a new device, and it does not open a vault, so your password is the only way back into this one. Keep it somewhere safe.",
    );
    expect(whyText).not.toContain("device with no identity");
  });

  it("keeps the phrase-bearing statement by default", () => {
    render(<BriefingStep onBack={() => {}} onContinue={() => {}} />);
    expect(
      screen.getByText(
        "Keep whatever Myne shows you. Nothing else gets you back in.",
      ),
    ).toBeTruthy();
  });
});
