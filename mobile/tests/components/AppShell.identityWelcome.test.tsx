// @vitest-environment jsdom
//
// A zero-vault device that already holds an identity opens the identity home
// directly on the welcome stage, the way desktop does (myne-md/myne#123).
//
// WelcomeFlow's two doors both mount IdentityFlow, whose probe lands on the
// identity home, so showing WelcomeFlow there dead-ended both buttons. With no
// identity the welcome screen and its two doors stay exactly as they were.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listVaults = vi.hoisted(() => vi.fn());
const probeSlotKind = vi.hoisted(() => vi.fn());
const activeVaultId = vi.hoisted(() => vi.fn());
const personStatus = vi.hoisted(() => vi.fn());
const personListInvites = vi.hoisted(() => vi.fn());
const personListVaults = vi.hoisted(() => vi.fn());
const personMaterialiseVaults = vi.hoisted(() => vi.fn());
const personAccountNumber = vi.hoisted(() => vi.fn());

vi.mock("../../src/lib/app-window", () => ({ HAS_TAURI: true }));
vi.mock("../../src/lib/vault-list", () => ({ listVaults, activeVaultId }));
vi.mock("../../src/lib/vault-slot-kind", () => ({ probeSlotKind }));
vi.mock("../../src/lib/vault-unlock", () => ({ lockVault: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../src/lib/personAccount", () => ({
  personStatus,
  personListInvites,
  personListVaults,
  personMaterialiseVaults,
  personAccountNumber,
  personSetup: vi.fn(),
  personUnlock: vi.fn(),
  personRegister: vi.fn(),
  personAcceptInvite: vi.fn(),
  personJoinVault: vi.fn(),
  personJoinDevice: vi.fn(),
  personClaimDevice: vi.fn(),
  personLock: vi.fn(),
}));
vi.mock("../../src/lib/sync", () => ({
  errKind: (e: unknown) => (e as { kind?: string } | null)?.kind ?? "Internal",
  scanQr: vi.fn(),
  syncDecodeJoinQr: vi.fn(),
  syncSetEndpoint: vi.fn(),
  syncGetEndpoint: vi.fn().mockResolvedValue({ endpoint_url: "", invite_code: "" }),
  listRoster: vi.fn().mockResolvedValue({ members: [], authority: "owner", group_key_epoch: 1 }),
}));
vi.mock("../../src/lib/memberNames", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/memberNames")>()),
  setMyMemberName: vi.fn(),
}));
vi.mock("../../src/lib/vault-repair", () => ({
  vaultResidueScan: vi.fn().mockResolvedValue([]),
  vaultRepair: vi.fn().mockResolvedValue(0),
}));
vi.mock("../../src/lib/vault-delete", () => ({ deleteVault: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../src/lib/clipboardTransport", () => ({
  canHoldSecretOnClipboard: vi.fn().mockResolvedValue(false),
  writeText: vi.fn(),
  writeSecret: vi.fn(),
}));
vi.mock("../../src/components/ToastHost", () => ({
  ToastHost: () => null,
  showToast: vi.fn(),
}));
vi.mock("../../src/lib/useDateTimeDisplaySync", () => ({ useDateTimeDisplaySync: () => {} }));
vi.mock("../../src/lib/back-button", () => ({
  listenBackButton: vi.fn().mockResolvedValue(async () => {}),
  finishActivity: vi.fn(),
}));
vi.mock("../../src/lib/customTheme", () => ({
  clearCustomTheme: vi.fn(),
  paintSelectedCustomTheme: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/lib/pending-approval", () => ({
  awaitingApprovalVerdict: vi.fn().mockResolvedValue(false),
}));
vi.mock("../../src/app/vaultHandoff", () => ({ clearHandoffCaches: vi.fn() }));
vi.mock("@myne/awareness-store", () => ({ clearAwareness: vi.fn() }));
vi.mock("@myne/client-core/approval-wait", () => ({
  clearApprovalWait: vi.fn(),
  markApprovalWait: vi.fn(),
}));
vi.mock("../../src/app/flows/ApprovalWaitFlow", () => ({ ApprovalWaitFlow: () => null }));
vi.mock("../../src/app/flows/CreateVaultFlow", () => ({ CreateVaultFlow: () => null }));
vi.mock("../../src/app/flows/UnlockFlow", () => ({ UnlockFlow: () => null }));
vi.mock("../../src/app/flows/RecoverFlow", () => ({ RecoverFlow: () => null }));
vi.mock("../../src/app/flows/EditorFlow", () => ({ EditorFlow: () => null }));
vi.mock("../../src/app/flows/PickerFlow", () => ({ PickerFlow: () => null }));
vi.mock("../../src/app/flows/RestoreBackupFlow", () => ({ RestoreBackupFlow: () => null }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { AppShell } from "../../src/app/AppShell";

const IDENTITY_CODE = `MYNE-PERSON-1:${"55".repeat(16)}:${"66".repeat(32)}:${"77".repeat(32)}:${"88".repeat(48)}`;

function enrolledStatus() {
  return {
    enrolled: true,
    identity_unlocked: true,
    person_id_hex: "person",
    identity_code: IDENTITY_CODE,
    sealed_keypair_present: true,
    state: "enrolled",
  };
}

function noIdentityStatus() {
  return {
    enrolled: false,
    identity_unlocked: false,
    person_id_hex: null,
    identity_code: null,
    sealed_keypair_present: false,
    state: null,
  };
}

beforeEach(() => {
  listVaults.mockReset().mockResolvedValue({ ok: [] });
  probeSlotKind.mockReset().mockResolvedValue("Empty");
  activeVaultId.mockReset().mockResolvedValue(null);
  personStatus.mockReset().mockResolvedValue(noIdentityStatus());
  personListInvites.mockReset().mockResolvedValue([]);
  personListVaults.mockReset().mockResolvedValue([]);
  personMaterialiseVaults.mockReset().mockResolvedValue([]);
  personAccountNumber.mockReset().mockResolvedValue(null);
});

afterEach(cleanup);

describe("welcome stage routing by identity presence", () => {
  it("renders the identity home when an identity exists, without the welcome doors", async () => {
    personStatus.mockResolvedValue(enrolledStatus());
    render(<AppShell />);

    await screen.findByTestId("identity-flow.home-code");
    expect(screen.getByText("common.youridentity")).toBeTruthy();
    expect(screen.queryByTestId("welcome.create-cta")).toBeNull();
    expect(screen.queryByTestId("welcome.have-identity-cta")).toBeNull();
  });

  it("renders WelcomeFlow with both doors when there is no identity", async () => {
    render(<AppShell />);

    expect(await screen.findByTestId("welcome.create-cta")).toBeTruthy();
    expect(screen.getByTestId("welcome.have-identity-cta")).toBeTruthy();
    expect(screen.queryByTestId("identity-flow.home-code")).toBeNull();
  });

  it("reprobes on back from the root identity home and reveals WelcomeFlow once the identity is gone", async () => {
    personStatus.mockResolvedValue(enrolledStatus());
    render(<AppShell />);
    await screen.findByTestId("identity-flow.home-code");
    expect(screen.queryByTestId("welcome.create-cta")).toBeNull();

    // Back while the identity still exists lands on the same identity home.
    fireEvent.click(screen.getByTestId("flow-header.back"));
    await waitFor(() => expect(personStatus.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(await screen.findByTestId("identity-flow.home-code")).toBeTruthy();
    expect(screen.queryByTestId("welcome.create-cta")).toBeNull();

    // Forget means the next probe answers "no identity", so WelcomeFlow returns.
    personStatus.mockResolvedValue(noIdentityStatus());
    fireEvent.click(screen.getByTestId("flow-header.back"));
    expect(await screen.findByTestId("welcome.create-cta")).toBeTruthy();
    expect(screen.queryByTestId("identity-flow.home-code")).toBeNull();
  });
});
