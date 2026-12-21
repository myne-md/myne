// @vitest-environment jsdom
//
// Settings -> Vault -> Shared vault unlock: the persistent device password plus
// the optional PIN/biometric fast slot, the reminder for a member with no
// credential, and the safe fast-slot turn-off that keeps the password. There is
// no credential-wide Remove action.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const activeVaultId = vi.hoisted(() => vi.fn());
const memberVaultStatus = vi.hoisted(() => vi.fn());
const memberUnlockStatus = vi.hoisted(() => vi.fn());
const setMemberPassword = vi.hoisted(() => vi.fn());
const setMemberPin = vi.hoisted(() => vi.fn());
const clearMemberFastUnlock = vi.hoisted(() => vi.fn());

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("../../src/i18n", () => ({ default: { t: (key: string) => key } }));

vi.mock("../../src/lib/vault-list", () => ({ activeVaultId }));

vi.mock("../../src/lib/personAccount", () => ({
  memberVaultStatus,
  memberUnlockStatus,
  setMemberPassword,
  setMemberPin,
  setMemberBiometric: vi.fn(),
  clearMemberFastUnlock,
}));

vi.mock("../../src/platform/capabilities", () => ({
  has: () => true,
  get: () => true,
}));

vi.mock("../../src/commands/chord", () => ({ isMacPlatform: () => false }));

const { MemberPasswordSettings } = await import(
  "../../src/components/settings/MemberPasswordSettings"
);

afterEach(() => {
  cleanup();
  activeVaultId.mockReset();
  memberVaultStatus.mockReset();
  memberUnlockStatus.mockReset();
  setMemberPassword.mockReset();
  setMemberPin.mockReset();
  clearMemberFastUnlock.mockReset();
});

const reminder = () => screen.queryByTestId("settings.member-password-reminder");

describe("MemberPasswordSettings reminder", () => {
  it("reminds a member with no credential, and stops once one exists", async () => {
    activeVaultId.mockResolvedValue("vault-1");
    memberVaultStatus.mockResolvedValue(true);
    memberUnlockStatus.mockResolvedValue({ password: false, fast: null });
    const { unmount } = render(<MemberPasswordSettings />);
    expect(await screen.findByTestId("settings.member-password-reminder")).toBeTruthy();
    expect(screen.queryByTestId("settings.member-password-to-pin")).toBeNull();
    expect(screen.queryByTestId("settings.member-password-biometric")).toBeNull();
    unmount();

    memberUnlockStatus.mockResolvedValue({ password: true, fast: null });
    render(<MemberPasswordSettings />);
    await waitFor(() =>
      expect(screen.getByTestId("settings.member-password-status").textContent).toContain(
        "settings.memberPassword.helperConfigured",
      ),
    );
    expect(reminder()).toBeNull();
  });

  it("does not flash the reminder before the status probe resolves", async () => {
    activeVaultId.mockResolvedValue("vault-1");
    memberVaultStatus.mockResolvedValue(true);
    let settle: (method: { password: boolean; fast: "pin" | null }) => void = () => {};
    memberUnlockStatus.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    render(<MemberPasswordSettings />);
    await waitFor(() => expect(memberUnlockStatus).toHaveBeenCalled());
    expect(reminder()).toBeNull();

    settle({ password: true, fast: null });
    await waitFor(() =>
      expect(screen.getByTestId("settings.member-password-status").textContent).toContain(
        "settings.memberPassword.helperConfigured",
      ),
    );
    expect(reminder()).toBeNull();
  });

  it("dismisses without writing anything", async () => {
    activeVaultId.mockResolvedValue("vault-1");
    memberVaultStatus.mockResolvedValue(true);
    memberUnlockStatus.mockResolvedValue({ password: false, fast: null });
    render(<MemberPasswordSettings />);

    fireEvent.click(await screen.findByTestId("settings.member-password-reminder-dismiss"));
    expect(reminder()).toBeNull();
    expect(setMemberPassword).not.toHaveBeenCalled();
    expect(screen.getByTestId("settings.member-password-set")).toBeTruthy();
  });

  it("keeps a legacy fast-only store on its fast method and offers only password Set", async () => {
    activeVaultId.mockResolvedValue("vault-1");
    memberVaultStatus.mockResolvedValue(true);
    memberUnlockStatus.mockResolvedValue({ password: false, fast: "pin" });
    render(<MemberPasswordSettings />);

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
    expect(reminder()).toBeNull();
  });

  it("says nothing at all on a vault that is not a member vault", async () => {
    activeVaultId.mockResolvedValue("vault-1");
    memberVaultStatus.mockResolvedValue(false);
    const { container } = render(<MemberPasswordSettings />);
    await waitFor(() => expect(memberVaultStatus).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
    expect(reminder()).toBeNull();
  });
});

describe("MemberPasswordSettings slots", () => {
  it("exposes both slots, turns the fast slot off, and never offers a credential-wide Remove", async () => {
    activeVaultId.mockResolvedValue("vault-1");
    memberVaultStatus.mockResolvedValue(true);
    memberUnlockStatus.mockResolvedValue({ password: true, fast: "pin" });
    clearMemberFastUnlock.mockResolvedValue(undefined);
    render(<MemberPasswordSettings />);

    await waitFor(() =>
      expect(screen.getByTestId("settings.member-password-status").textContent).toContain(
        "settings.memberPassword.helperConfiguredBoth",
      ),
    );
    expect(screen.queryByTestId("settings.member-password-remove")).toBeNull();
    const fastOff = screen.getByTestId("settings.member-password-fast-off");
    fireEvent.click(fastOff);
    await waitFor(() => expect(clearMemberFastUnlock).toHaveBeenCalledOnce());
    expect(setMemberPassword).not.toHaveBeenCalled();
  });

  it("sets the password and sets a PIN without removing the password", async () => {
    activeVaultId.mockResolvedValue("vault-1");
    memberVaultStatus.mockResolvedValue(true);
    memberUnlockStatus.mockResolvedValue({ password: true, fast: null });
    setMemberPassword.mockResolvedValue(undefined);
    setMemberPin.mockResolvedValue(undefined);
    render(<MemberPasswordSettings />);

    fireEvent.click(await screen.findByTestId("settings.member-password-set"));
    fireEvent.change(screen.getByTestId("settings.member-password-input"), {
      target: { value: "correct horse battery" },
    });
    fireEvent.click(screen.getByTestId("settings.member-password-save"));
    await waitFor(() =>
      expect(setMemberPassword).toHaveBeenCalledWith("correct horse battery"),
    );

    fireEvent.click(await screen.findByTestId("settings.member-password-to-pin"));
    fireEvent.change(screen.getByTestId("settings.member-pin-input"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByTestId("settings.member-pin-save"));
    await waitFor(() => expect(setMemberPin).toHaveBeenCalledWith("123456"));
  });
});
