// @vitest-environment jsdom
//
// A member vault with both a persistent password and a fast slot opens on the
// fast slot and offers "Use password instead"; a v1 fast-only store has no
// password slot and therefore no fallback link.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  memberVaultStatus: vi.fn(),
  memberUnlockStatus: vi.fn(),
  unlockWithPassword: vi.fn(),
  unlockWithPin: vi.fn(),
  unlockWithBiometric: vi.fn(),
  quickUnlockStatus: vi.fn(),
  soleVaultId: vi.fn(),
  deleteVault: vi.fn(),
}));

vi.mock("../../src/lib/app-window", () => ({ HAS_TAURI: true, closeApp: vi.fn() }));
vi.mock("../../src/lib/personAccount", () => ({
  memberVaultStatus: mocks.memberVaultStatus,
  memberUnlockStatus: mocks.memberUnlockStatus,
  personUnlockMemberVaultWithPassword: mocks.unlockWithPassword,
  personUnlockMemberVaultWithPin: mocks.unlockWithPin,
  personUnlockMemberVaultWithBiometric: mocks.unlockWithBiometric,
}));
vi.mock("../../src/lib/quick-unlock", () => ({
  quickUnlockStatus: mocks.quickUnlockStatus,
  quickUnlockWithPin: vi.fn(),
  quickUnlockWithBiometric: vi.fn(),
}));
vi.mock("../../src/lib/vault-delete", () => ({ deleteVault: mocks.deleteVault }));
vi.mock("../../src/lib/vault-list", () => ({ soleVaultId: mocks.soleVaultId }));
vi.mock("../../src/lib/commands", () => ({ unlockWithPassword: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { UnlockFlow } from "../../src/app/flows/UnlockFlow";

const VAULT_ID = "vault-id-hex";

beforeEach(() => {
  mocks.memberVaultStatus.mockReset().mockResolvedValue(true);
  mocks.memberUnlockStatus.mockReset().mockResolvedValue({ password: true, fast: "pin" });
  mocks.unlockWithPassword.mockReset().mockResolvedValue(undefined);
  mocks.unlockWithPin.mockReset().mockResolvedValue(undefined);
  mocks.unlockWithBiometric.mockReset().mockResolvedValue(undefined);
  mocks.quickUnlockStatus.mockReset().mockResolvedValue({ available: false });
  mocks.soleVaultId.mockReset().mockResolvedValue(VAULT_ID);
  mocks.deleteVault.mockReset().mockResolvedValue(undefined);
});

afterEach(cleanup);

function renderUnlock(onUnlocked = vi.fn()) {
  render(
    <UnlockFlow
      initialStatus={{ kind: "Exists" }}
      vaultId={VAULT_ID}
      onUnlocked={onUnlocked}
      onStartRecovery={() => {}}
      onDeleteVaultSuccess={() => {}}
    />,
  );
  return onUnlocked;
}

describe("UnlockFlow member password fallback", () => {
  it("offers the fast slot first and switches to the password slot", async () => {
    const onUnlocked = renderUnlock();
    const input = await screen.findByTestId("unlock-member-input");
    expect(input.getAttribute("aria-label")).toBe("unlock.quickUnlock.pinPlaceholder");
    expect(screen.getByText("unlock.quickUnlock.pinPlaceholder")).toBeTruthy();
    expect(screen.getByTestId("unlock-member-submit").textContent).toBe(
      "unlock.quickUnlock.unlockWithPin",
    );
    expect(screen.getByTestId("unlock-member-hint").textContent).toBe("unlock.memberPinHint");
    expect(screen.queryByTestId("unlock-recovery-link")).toBeNull();
    const fallback = await screen.findByTestId("unlock-member-use-password");
    fireEvent.click(fallback);

    const passwordInput = await screen.findByTestId("unlock-member-input");
    expect(passwordInput.getAttribute("aria-label")).toBe("unlock.passwordLabel");
    expect(screen.getByText("unlock.passwordLabel")).toBeTruthy();
    expect(screen.getByTestId("unlock-member-submit").textContent).toBe("unlock.submit");
    expect(screen.getByTestId("unlock-member-hint").textContent).toBe(
      "unlock.memberPasswordHint",
    );
    expect(screen.queryByTestId("unlock-member-use-password")).toBeNull();
    const fast = screen.getByTestId("unlock-member-use-fast");
    expect(fast.textContent).toBe("unlock.unlockWithPinInstead");
    fireEvent.click(fast);
    const pinInput = await screen.findByTestId("unlock-member-input");
    expect(pinInput.getAttribute("aria-label")).toBe("unlock.quickUnlock.pinPlaceholder");
    expect(screen.getByTestId("unlock-member-submit").textContent).toBe(
      "unlock.quickUnlock.unlockWithPin",
    );
    expect(screen.getByTestId("unlock-member-use-password")).toBeTruthy();
    expect(screen.queryByTestId("unlock-member-use-fast")).toBeNull();

    fireEvent.click(screen.getByTestId("unlock-member-use-password"));
    const passwordAgain = await screen.findByTestId("unlock-member-input");
    fireEvent.change(passwordAgain, { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByTestId("unlock-member-submit"));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(mocks.unlockWithPassword).toHaveBeenCalledWith(VAULT_ID, "correct horse battery");
    expect(mocks.unlockWithPin).not.toHaveBeenCalled();
  });

  it("shows no fallback link for a fast-only store", async () => {
    mocks.memberUnlockStatus.mockResolvedValue({ password: false, fast: "pin" });
    renderUnlock();
    const input = await screen.findByTestId("unlock-member-input");
    expect(input.getAttribute("aria-label")).toBe("unlock.quickUnlock.pinPlaceholder");
    expect(screen.getByTestId("unlock-member-hint").textContent).toBe("unlock.memberPinHint");
    expect(screen.queryByTestId("unlock-member-use-password")).toBeNull();
    expect(screen.queryByTestId("unlock-recovery-link")).toBeNull();
  });

  it("shows the member error banner beside the field", async () => {
    mocks.memberUnlockStatus.mockResolvedValue({ password: true, fast: null });
    mocks.unlockWithPassword.mockRejectedValue(new Error("bad password"));
    renderUnlock();
    const input = await screen.findByTestId("unlock-member-input");
    fireEvent.change(input, { target: { value: "wrong password" } });
    fireEvent.click(screen.getByTestId("unlock-member-submit"));
    const error = await screen.findByTestId("unlock-member-error");
    expect(error.textContent).toContain("unlock.memberPasswordError");
  });

  it("reuses the biometric surface and calls the member biometric command", async () => {
    mocks.memberUnlockStatus.mockResolvedValue({ password: true, fast: "biometric" });
    mocks.unlockWithBiometric
      .mockRejectedValueOnce(new Error("no match"))
      .mockResolvedValueOnce(undefined);
    const onUnlocked = renderUnlock();

    await screen.findByText("unlock.lookToUnlock");
    expect(screen.getByTestId("unlock-member-hint").textContent).toBe(
      "unlock.memberBiometricHint",
    );
    expect(screen.getByTestId("unlock-member-use-password")).toBeTruthy();
    fireEvent.click(screen.getByTestId("unlock-member-use-password"));
    const passwordInput = await screen.findByTestId("unlock-member-input");
    expect(passwordInput.getAttribute("aria-label")).toBe("unlock.passwordLabel");
    expect(screen.queryByTestId("unlock-member-use-password")).toBeNull();
    const fast = screen.getByTestId("unlock-member-use-fast");
    expect(fast.textContent).toBe("unlock.useBiometricInstead");
    fireEvent.click(fast);
    await screen.findByText("unlock.lookToUnlock");
    fireEvent.click(screen.getByTestId("unlock-biometric-prompt"));
    await screen.findByText("unlock.biometricFailed");
    fireEvent.click(screen.getByTestId("unlock-biometric-retry"));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(mocks.unlockWithBiometric).toHaveBeenCalledWith(VAULT_ID);
  });

  it("uses the generic error copy for a member PIN failure", async () => {
    mocks.memberUnlockStatus.mockResolvedValue({ password: true, fast: "pin" });
    mocks.unlockWithPin.mockRejectedValue(new Error("bad pin"));
    renderUnlock();
    const input = await screen.findByTestId("unlock-member-input");
    fireEvent.change(input, { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("unlock-member-submit"));
    const error = await screen.findByTestId("unlock-member-error");
    expect(error.textContent).toContain("unlock.unlockFailedGeneric");
  });
  it("masks the PIN again after revealing the member password", async () => {
    renderUnlock();
    await screen.findByTestId("unlock-member-input");
    fireEvent.click(await screen.findByTestId("unlock-member-use-password"));
    const passwordInput = await screen.findByTestId("unlock-member-input");
    fireEvent.click(screen.getByLabelText("password.input.show"));
    expect(passwordInput.getAttribute("type")).toBe("text");

    fireEvent.click(screen.getByTestId("unlock-member-use-fast"));
    const pinInput = await screen.findByTestId("unlock-member-input");
    expect(pinInput.getAttribute("type")).toBe("password");
    expect(screen.getByLabelText("password.input.show")).toBeTruthy();
  });

});
