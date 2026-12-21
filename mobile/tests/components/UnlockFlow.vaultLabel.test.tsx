// @vitest-environment jsdom
//
// The lock screen names the vault it is asking for (K30), and the show-password
// toggle keeps the shared pointer-target floor (K24).
//
// The title used to be the unconditional `unlock.vaultTitleFallback` ("Your
// vault") even for a vault whose label this device already holds. It now goes
// through `vaultDisplayLabel`, the same helper every other surface uses, with the
// device-wide hide-names flag applied. `hide_vault_names` is read asynchronously
// and starts UNKNOWN, so the assertions below also pin that a real name is never
// painted before the privacy answer arrives.

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());

vi.mock("../../src/platform/core", () => ({ invoke }));
vi.mock("../../src/lib/app-window", () => ({ HAS_TAURI: true, closeApp: vi.fn() }));
vi.mock("../../src/lib/personAccount", () => ({
  memberVaultStatus: vi.fn().mockResolvedValue(false),
  memberUnlockStatus: vi.fn().mockResolvedValue({ password: false, fast: null }),
  personUnlockMemberVault: vi.fn(),
  personUnlockMemberVaultWithBiometric: vi.fn(),
  personUnlockMemberVaultWithPassword: vi.fn(),
  personUnlockMemberVaultWithPin: vi.fn(),
}));
vi.mock("../../src/lib/quick-unlock", () => ({
  quickUnlockStatus: vi.fn().mockResolvedValue({ available: false }),
  quickUnlockWithPin: vi.fn(),
  quickUnlockWithBiometric: vi.fn(),
}));
vi.mock("../../src/lib/vault-delete", () => ({ deleteVault: vi.fn() }));
vi.mock("../../src/lib/vault-list", () => ({ soleVaultId: vi.fn().mockResolvedValue("vault-1") }));
vi.mock("../../src/lib/commands", () => ({ unlockWithPassword: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { UnlockFlow } from "../../src/app/flows/UnlockFlow";

const VAULT_ID = "vault-1";
const LABEL = "Personal";

const VAULTS = [
  {
    id: VAULT_ID,
    status: { kind: "Exists" },
    label: LABEL,
    icon: null,
    last_unlock: 1,
    published: false,
  },
];

beforeEach(() => {
  invoke.mockReset();
});

afterEach(cleanup);

function hideNames(hidden: boolean | Promise<{ hidden: boolean }>) {
  invoke.mockImplementation((cmd: string) => {
    if (cmd === "plugin:vault-unlock|vault_list") return Promise.resolve(VAULTS);
    if (cmd === "plugin:vault-label|hide_vault_names") {
      return typeof hidden === "boolean" ? Promise.resolve({ hidden }) : hidden;
    }
    return Promise.resolve(undefined);
  });
}

function renderUnlock() {
  return render(
    <UnlockFlow
      initialStatus={{ kind: "Exists" }}
      vaultId={VAULT_ID}
      onUnlocked={() => {}}
      onStartRecovery={() => {}}
      onDeleteVaultSuccess={() => {}}
    />,
  );
}

describe("UnlockFlow vault label", () => {
  it("shows the vault's own label when names are visible", async () => {
    hideNames(false);
    renderUnlock();
    expect(await screen.findByText(LABEL)).toBeTruthy();
  });

  it("shows the neutral fallback when hide-vault-names is on", async () => {
    hideNames(true);
    renderUnlock();
    expect(await screen.findByText("Vault")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(LABEL)).toBeNull());
  });

  it("does not paint the label while the hide-names answer is still unknown", async () => {
    let resolveHidden: (value: { hidden: boolean }) => void = () => {};
    const pending = new Promise<{ hidden: boolean }>((resolve) => {
      resolveHidden = resolve;
    });
    hideNames(pending);
    renderUnlock();

    // The label read may settle first; the flag has not, so the name stays off.
    expect(await screen.findByText("Vault")).toBeTruthy();
    expect(screen.queryByText(LABEL)).toBeNull();

    resolveHidden({ hidden: false });
    expect(await screen.findByText(LABEL)).toBeTruthy();
  });

  it("gives the show-password toggle the 24px pointer floor", () => {
    hideNames(false);
    renderUnlock();
    const toggle = screen.getByLabelText("password.input.show");
    expect(toggle.style.minWidth).toBe("var(--target-min)");
    expect(toggle.style.minHeight).toBe("var(--target-min)");
  });
});
