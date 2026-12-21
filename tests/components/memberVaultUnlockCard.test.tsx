// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  unlockWithPassword: vi.fn(),
  unlockWithPin: vi.fn(),
  unlockWithBiometric: vi.fn(),
  unlockStatus: vi.fn(),
  status: vi.fn(),
  setState: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("../../src/lib/personAccount", () => ({
  personUnlockMemberVaultWithPassword: mocks.unlockWithPassword,
  personUnlockMemberVaultWithPin: mocks.unlockWithPin,
  personUnlockMemberVaultWithBiometric: mocks.unlockWithBiometric,
  memberUnlockStatus: mocks.unlockStatus,
  personStatus: mocks.status,
}));

vi.mock("../../src/components/sync/personIdentityState", () => ({
  setPersonIdentityState: mocks.setState,
}));

import { MemberVaultUnlockCard } from "../../src/components/sync/MemberVaultUnlockCard";

beforeEach(() => {
  mocks.unlockWithPassword.mockReset();
  mocks.unlockWithPin.mockReset();
  mocks.unlockWithBiometric.mockReset();
  mocks.unlockStatus.mockReset();
  mocks.unlockStatus.mockResolvedValue({ password: false, fast: null });
  mocks.status.mockReset();
  mocks.setState.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("MemberVaultUnlockCard", () => {
  // The phrase arm is GONE (myne-md/myne#938 task 12, `0763`): `vault.member-key`
  // is retired, so the surface must not offer a second way in.
  it("offers no recovery-phrase arm at all", async () => {
    mocks.unlockStatus.mockResolvedValue({ password: true, fast: null });
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={vi.fn()} />);

    const input = await screen.findByTestId("unlock.member-password");
    expect(input.getAttribute("placeholder")).toBe("unlock.passwordPlaceholder");
    expect(input.getAttribute("aria-label")).toBe("unlock.passwordLabel");
    expect(screen.getByTestId("unlock.member-submit").getAttribute("aria-label")).toBe(
      "unlock.submit",
    );
    expect(screen.getByTestId("unlock.member-password-reveal").getAttribute("aria-label")).toBe(
      "password.input.show",
    );
    expect(screen.queryByTestId("unlock.member-phrase-grid")).toBeNull();
    expect(screen.queryByTestId("unlock.member-toggle-credential")).toBeNull();
    expect(screen.queryByTestId("unlock.member-use-password")).toBeNull();
    expect(screen.queryByTestId("unlock.recovery-link")).toBeNull();
    expect(screen.queryByTestId("unlock.password-only-note")).toBeNull();
  });

  it("says a fresh invite is needed when this device holds no credential", async () => {
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByTestId("unlock.member-no-credential")).toBeTruthy(),
    );
    expect(screen.queryByTestId("unlock.member-submit")).toBeNull();
    expect(screen.queryByTestId("unlock.member-password")).toBeNull();
    expect(screen.queryByTestId("unlock.member-hint")).toBeNull();
    expect(screen.queryByTestId("unlock.member-use-password")).toBeNull();
  });

  it("hints the credential the device actually holds", async () => {
    mocks.unlockStatus.mockResolvedValue({ password: true, fast: null });
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={vi.fn()} />);

    const hint = await screen.findByTestId("unlock.member-hint");
    expect(hint.textContent).toBe("unlock.memberPasswordHint");
  });

  it("hydrates identity state from the successful unlock and status probe", async () => {
    mocks.unlockStatus.mockResolvedValue({ password: true, fast: null });
    mocks.unlockWithPassword.mockResolvedValue(undefined);
    mocks.status.mockResolvedValue({
      enrolled: true,
      identity_unlocked: true,
      identity_code: "runtime-code",
    });
    const onUnlocked = vi.fn();
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={onUnlocked} />);

    const input = await screen.findByTestId("unlock.member-password");
    fireEvent.change(input, { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByTestId("unlock.member-submit"));

    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(mocks.unlockWithPassword).toHaveBeenCalledWith("vault-1", "correct horse battery");

    expect(mocks.status).toHaveBeenCalledOnce();
    expect(mocks.setState).toHaveBeenCalledWith({ ready: true, ownerCode: "runtime-code" });
    expect((input as HTMLInputElement).value).toBe("");
  });

  it("does not claim readiness when the status probe fails", async () => {
    mocks.unlockStatus.mockResolvedValue({ password: true, fast: null });
    mocks.unlockWithPassword.mockResolvedValue(undefined);
    mocks.status.mockRejectedValue(new Error("status unavailable"));
    const onUnlocked = vi.fn();
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={onUnlocked} />);

    const input = await screen.findByTestId("unlock.member-password");
    fireEvent.change(input, { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByTestId("unlock.member-submit"));

    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(mocks.setState).toHaveBeenCalledWith({ ready: false, ownerCode: null });
  });

  it("shows an unlock failure without reporting success", async () => {
    mocks.unlockStatus.mockResolvedValue({ password: true, fast: null });
    mocks.unlockWithPassword.mockRejectedValue(new Error("bad password"));
    const onUnlocked = vi.fn();
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={onUnlocked} />);

    const input = await screen.findByTestId("unlock.member-password");
    fireEvent.change(input, { target: { value: "wrong password" } });
    fireEvent.click(screen.getByTestId("unlock.member-submit"));

    await waitFor(() => expect(screen.getByTestId("unlock.member-error")).toBeTruthy());
    expect(onUnlocked).not.toHaveBeenCalled();
    expect(mocks.setState).not.toHaveBeenCalled();
  });

  it("opens on the PIN field when a PIN fast slot is configured", async () => {
    mocks.unlockStatus.mockResolvedValue({ password: false, fast: "pin" });
    mocks.unlockWithPin.mockResolvedValue(undefined);
    mocks.status.mockResolvedValue({ enrolled: true, identity_unlocked: true, identity_code: null });
    const onUnlocked = vi.fn();
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={onUnlocked} />);

    const input = await screen.findByTestId("unlock.member-pin");
    expect(input.getAttribute("placeholder")).toBe("unlock.quickUnlock.pinPlaceholder");
    expect(input.getAttribute("aria-label")).toBe("unlock.quickUnlock.pinAriaLabel");
    expect(screen.getByTestId("unlock.member-pin-reveal").getAttribute("aria-label")).toBe(
      "unlock.quickUnlock.showPin",
    );
    expect(screen.getByTestId("unlock.member-submit").getAttribute("aria-label")).toBe(
      "unlock.quickUnlock.unlockWithPin",
    );
    fireEvent.change(input, { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("unlock.member-submit"));

    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(mocks.unlockWithPin).toHaveBeenCalledWith("vault-1", "123456");
    expect(mocks.unlockWithPassword).not.toHaveBeenCalled();
    // A v1 fast-only store has no password slot, so there is no fallback link.
    expect(screen.queryByTestId("unlock.member-use-password")).toBeNull();
  });

  it("offers the password fallback beside a fast slot and unlocks with it", async () => {
    mocks.unlockStatus.mockResolvedValue({ password: true, fast: "pin" });
    mocks.unlockWithPassword.mockResolvedValue(undefined);
    mocks.status.mockResolvedValue({ enrolled: true, identity_unlocked: true, identity_code: null });
    const onUnlocked = vi.fn();
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={onUnlocked} />);

    await screen.findByTestId("unlock.member-pin");
    fireEvent.click(screen.getByTestId("unlock.member-use-password"));
    expect(await screen.findByTestId("unlock.member-password")).toBeTruthy();
    expect(screen.queryByTestId("unlock.member-use-password")).toBeNull();
    const fast = screen.getByTestId("unlock.member-use-fast");
    expect(fast.textContent).toBe("unlock.unlockWithPinInstead");
    fireEvent.click(fast);
    await screen.findByTestId("unlock.member-pin");
    expect(screen.getByTestId("unlock.member-use-password")).toBeTruthy();
    expect(screen.queryByTestId("unlock.member-use-fast")).toBeNull();

    fireEvent.click(screen.getByTestId("unlock.member-use-password"));
    const input = await screen.findByTestId("unlock.member-password");
    fireEvent.change(input, { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByTestId("unlock.member-submit"));

    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(mocks.unlockWithPassword).toHaveBeenCalledWith("vault-1", "correct horse battery");
    expect(mocks.unlockWithPin).not.toHaveBeenCalled();
  });

  it("uses the Touch ID CTA shape for a biometric fast slot", async () => {
    mocks.unlockStatus.mockResolvedValue({ password: true, fast: "biometric" });
    mocks.unlockWithBiometric.mockResolvedValue(undefined);
    mocks.status.mockResolvedValue({ enrolled: true, identity_unlocked: true, identity_code: null });
    const onUnlocked = vi.fn();
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={onUnlocked} />);

    const submit = await screen.findByTestId("unlock.member-submit");
    expect(submit.textContent).toBe("unlock.quickUnlock.unlockWithTouchId");
    expect(screen.getByTestId("unlock.member-hint").textContent).toBe(
      "unlock.memberBiometricHint",
    );
    fireEvent.click(submit);

    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(mocks.unlockWithBiometric).toHaveBeenCalledWith("vault-1");
  });

  it("offers the password link as the owner alt-row text link", async () => {
    mocks.unlockStatus.mockResolvedValue({ password: true, fast: "biometric" });
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={vi.fn()} />);

    const link = await screen.findByTestId("unlock.member-use-password");
    expect(link.tagName).toBe("BUTTON");
    expect(link.className).toBe("myne-text-link");
    expect(link.textContent).toBe("unlock.usePasswordInstead");
    fireEvent.click(link);
    expect(await screen.findByTestId("unlock.member-password")).toBeTruthy();
    expect(screen.queryByTestId("unlock.member-use-password")).toBeNull();
    const fast = screen.getByTestId("unlock.member-use-fast");
    expect(fast.textContent).toBe("unlock.useBiometricInstead");
    fireEvent.click(fast);
    await screen.findByTestId("unlock.member-use-password");
    expect(screen.queryByTestId("unlock.member-use-fast")).toBeNull();
  });

  it("keeps the PIN submit disabled until six digits are typed", async () => {
    mocks.unlockStatus.mockResolvedValue({ password: false, fast: "pin" });
    mocks.unlockWithPin.mockResolvedValue(undefined);
    mocks.status.mockResolvedValue({ enrolled: true, identity_unlocked: true, identity_code: null });
    const onUnlocked = vi.fn();
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={onUnlocked} />);

    const input = await screen.findByTestId("unlock.member-pin");
    const submit = screen.getByTestId("unlock.member-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "12345" } });
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(mocks.unlockWithPin).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "123456" } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(mocks.unlockWithPin).toHaveBeenCalledWith("vault-1", "123456");
  });

  it("resets the reveal state when switching from password to PIN", async () => {
    mocks.unlockStatus.mockResolvedValue({ password: true, fast: "pin" });
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={vi.fn()} />);

    await screen.findByTestId("unlock.member-pin");
    fireEvent.click(screen.getByTestId("unlock.member-use-password"));
    const password = await screen.findByTestId("unlock.member-password");
    fireEvent.click(screen.getByTestId("unlock.member-password-reveal"));
    expect(password.getAttribute("type")).toBe("text");
    fireEvent.click(screen.getByTestId("unlock.member-use-fast"));
    const pin = await screen.findByTestId("unlock.member-pin");
    expect(pin.getAttribute("type")).toBe("password");
    expect(screen.getByTestId("unlock.member-pin-reveal").getAttribute("aria-label")).toBe(
      "unlock.quickUnlock.showPin",
    );
  });

  it("uses the generic error copy for a PIN failure", async () => {
    mocks.unlockStatus.mockResolvedValue({ password: false, fast: "pin" });
    mocks.unlockWithPin.mockRejectedValue(new Error("bad pin"));
    render(<MemberVaultUnlockCard vaultId="vault-1" onUnlocked={vi.fn()} />);

    const input = await screen.findByTestId("unlock.member-pin");
    fireEvent.change(input, { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("unlock.member-submit"));

    const error = await screen.findByTestId("unlock.member-error");
    expect(error.textContent).toBe("unlock.unlockFailedGeneric");
  });
});
