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
    const fallback = await screen.findByTestId("unlock-member-use-password");
    fireEvent.click(fallback);

    fireEvent.change(input, { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByTestId("unlock-member-submit"));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(mocks.unlockWithPassword).toHaveBeenCalledWith(VAULT_ID, "correct horse battery");
    expect(mocks.unlockWithPin).not.toHaveBeenCalled();
  });

  it("shows no fallback link for a fast-only store", async () => {
    mocks.memberUnlockStatus.mockResolvedValue({ password: false, fast: "pin" });
    renderUnlock();
    await screen.findByTestId("unlock-member-input");
    expect(screen.queryByTestId("unlock-member-use-password")).toBeNull();
  });
});
