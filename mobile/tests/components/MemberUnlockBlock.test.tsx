// @vitest-environment jsdom
//
// The mobile member unlock settings in Settings -> Vault: both the persistent
// password and the optional fast slot are visible, the fast slot can be turned
// off without removing the password, and there is no credential-wide Remove.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  soleVaultId: vi.fn(),
  memberVaultStatus: vi.fn(),
  memberUnlockStatus: vi.fn(),
  setMemberPassword: vi.fn(),
  setMemberPin: vi.fn(),
  setMemberBiometric: vi.fn(),
  clearMemberFastUnlock: vi.fn(),
}));

vi.mock("../../src/lib/vault-list", () => ({ soleVaultId: mocks.soleVaultId }));
vi.mock("../../src/lib/personAccount", () => ({
  memberVaultStatus: mocks.memberVaultStatus,
  memberUnlockStatus: mocks.memberUnlockStatus,
  setMemberPassword: mocks.setMemberPassword,
  setMemberPin: mocks.setMemberPin,
  setMemberBiometric: mocks.setMemberBiometric,
  clearMemberFastUnlock: mocks.clearMemberFastUnlock,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { MemberUnlockBlock } from "../../src/components/MemberUnlockBlock";

beforeEach(() => {
  mocks.soleVaultId.mockReset().mockResolvedValue("vault-1");
  mocks.memberVaultStatus.mockReset().mockResolvedValue(true);
  mocks.memberUnlockStatus.mockReset().mockResolvedValue({ password: true, fast: "pin" });
  mocks.setMemberPassword.mockReset().mockResolvedValue(undefined);
  mocks.setMemberPin.mockReset().mockResolvedValue(undefined);
  mocks.setMemberBiometric.mockReset().mockResolvedValue(undefined);
  mocks.clearMemberFastUnlock.mockReset().mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("MemberUnlockBlock", () => {
  it("exposes both slots and turns the fast slot off without removing the password", async () => {
    render(<MemberUnlockBlock />);

    await waitFor(() =>
      expect(screen.getByTestId("settings.member-password-status").textContent).toContain(
        "settings.memberPassword.helperConfiguredBoth",
      ),
    );
    expect(screen.queryByTestId("settings.member-password-remove")).toBeNull();
    fireEvent.click(screen.getByTestId("settings.member-password-fast-off"));
    await waitFor(() => expect(mocks.clearMemberFastUnlock).toHaveBeenCalledOnce());
    expect(mocks.setMemberPassword).not.toHaveBeenCalled();
  });

  it("sets the password and the PIN separately", async () => {
    render(<MemberUnlockBlock />);
    fireEvent.click(await screen.findByTestId("settings.member-password-set"));
    fireEvent.change(screen.getByTestId("settings.member-password-input"), {
      target: { value: "correct horse battery" },
    });
    fireEvent.click(screen.getByTestId("settings.member-password-save"));
    await waitFor(() =>
      expect(mocks.setMemberPassword).toHaveBeenCalledWith("correct horse battery"),
    );

    fireEvent.click(await screen.findByTestId("settings.member-password-to-pin"));
    fireEvent.change(screen.getByTestId("settings.member-pin-input"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByTestId("settings.member-pin-save"));
    await waitFor(() => expect(mocks.setMemberPin).toHaveBeenCalledWith("123456"));
  });

  it("keeps a legacy fast-only store on its fast method and offers only password Set", async () => {
    mocks.memberUnlockStatus.mockResolvedValue({ password: false, fast: "pin" });
    render(<MemberUnlockBlock />);

    await waitFor(() =>
      expect(screen.getByTestId("settings.member-password-status").textContent).toContain(
        "settings.memberPassword.helperConfigured",
      ),
    );
    expect(screen.getByTestId("settings.member-password-legacy").textContent).toContain(
      "settings.memberPassword.setPasswordFirst",
    );
    expect(screen.getByTestId("settings.member-password-set").textContent).toBe(
      "settings.memberPassword.set",
    );
    expect(screen.queryByTestId("settings.member-password-to-pin")).toBeNull();
    expect(screen.queryByTestId("settings.member-password-biometric")).toBeNull();
    expect(screen.queryByTestId("settings.member-password-fast-off")).toBeNull();
  });

  it("renders nothing on an owner vault", async () => {
    mocks.memberVaultStatus.mockResolvedValue(false);
    const { container } = render(<MemberUnlockBlock />);
    await waitFor(() => expect(mocks.memberVaultStatus).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });
});
