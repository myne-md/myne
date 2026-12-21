// @vitest-environment jsdom
//
// Member shared-vault unlock lives in the Vault settings panel, replacing the
// owner Change password row, and is absent from Privacy (myne-md/myne#31).

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  memberVaultStatus: vi.fn(),
  memberUnlockStatus: vi.fn(),
  soleVaultId: vi.fn(),
  personAccountNumber: vi.fn(),
  listVaults: vi.fn(),
}));

vi.mock("../../src/hooks/useMemberVault", () => ({ useMemberVault: () => "member" }));
vi.mock("../../src/lib/use-sync-status", () => ({
  useSyncStatus: () => ({
    status: null,
    reconciling: false,
    dismissReconcile: () => {},
    integrityAlert: false,
    syncNow: async () => {},
    busy: false,
  }),
}));
vi.mock("../../src/lib/use-prefs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/lib/use-prefs")>();
  return {
    ...real,
    usePrefs: () => ({ prefs: real.DEFAULT_PREFS, loading: false, error: false, reload: () => {} }),
  };
});
vi.mock("../../src/lib/personAccount", () => ({
  personAccountNumber: mocks.personAccountNumber,
  memberVaultStatus: mocks.memberVaultStatus,
  memberUnlockStatus: mocks.memberUnlockStatus,
  setMemberPassword: vi.fn(),
  setMemberPin: vi.fn(),
  setMemberBiometric: vi.fn(),
  clearMemberFastUnlock: vi.fn(),
}));
vi.mock("../../src/lib/vault-list", () => ({
  soleVaultId: mocks.soleVaultId,
  listVaults: mocks.listVaults,
  activeVaultId: mocks.soleVaultId,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", resolvedLanguage: "en" },
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { SettingsSheet } from "../../src/app/flows/SettingsSheet";

beforeEach(() => {
  mocks.memberVaultStatus.mockReset().mockResolvedValue(true);
  mocks.memberUnlockStatus.mockReset().mockResolvedValue({ password: true, fast: null });
  mocks.soleVaultId.mockReset().mockResolvedValue("vault-id-hex");
  mocks.personAccountNumber.mockReset().mockResolvedValue(null);
  mocks.listVaults.mockReset().mockResolvedValue({ ok: [] });
});

afterEach(cleanup);

describe("SettingsSheet member unlock placement", () => {
  it("shows the member unlock block in Vault and hides the owner Change password row", async () => {
    render(
      <SettingsSheet
        vaultId={"vault-id-hex"}
        onClose={() => {}}
        onLock={() => {}}
        onDeleteVaultSuccess={() => {}}
        initialPanel="vault"
      />,
    );
    expect(await screen.findByTestId("settings.member-password")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId("settings.member-password-status").textContent).toContain(
        "settings.memberPassword.helperConfigured",
      ),
    );
    expect(screen.queryByText("common.changepassword")).toBeNull();
  });

  it("does not show the member unlock block in Privacy", async () => {
    render(
      <SettingsSheet
        vaultId={"vault-id-hex"}
        onClose={() => {}}
        onLock={() => {}}
        onDeleteVaultSuccess={() => {}}
        initialPanel="privacy"
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("settings.transcription-toggle")).toBeTruthy(),
    );
    expect(screen.queryByTestId("settings.member-password")).toBeNull();
  });
});
