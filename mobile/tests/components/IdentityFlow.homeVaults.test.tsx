// @vitest-environment jsdom
//
// The identity home's vault list is read-only, and bringing server-bound vaults
// onto the phone is an explicit act (myne-md/myne#123).
//
// Three properties:
//
//   1. A binding with no local container (`vault_id: null`) shows the "on the
//      server, not on this phone yet" banner and a bring button, and merely
//      mounting the home never calls the materialising command.
//   2. Pressing the button calls it, disables while in flight, and lands through
//      `onAccepted` with the vaults that arrived; a refusal shows the failure
//      copy beside the banner.
//   3. A forget failure maps `VaultsPresent` to its own sentence and anything
//      else to the desktop `identityHome.forgetError`, never the create sentence.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const personStatus = vi.hoisted(() => vi.fn());
const personListInvites = vi.hoisted(() => vi.fn());
const personListVaults = vi.hoisted(() => vi.fn());
const personMaterialiseVaults = vi.hoisted(() => vi.fn());
const personAccountNumber = vi.hoisted(() => vi.fn());
const personLock = vi.hoisted(() => vi.fn());

const IDENTITY_CODE = `MYNE-PERSON-1:${"55".repeat(16)}:${"66".repeat(32)}:${"77".repeat(32)}:${"88".repeat(48)}`;

vi.mock("../../src/lib/app-window", () => ({ HAS_TAURI: true }));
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
  personLock,
}));
vi.mock("../../src/lib/sync", () => ({
  errKind: (e: unknown) => (e as { kind?: string } | null)?.kind ?? "Internal",
  syncSetEndpoint: vi.fn(),
  syncGetEndpoint: vi.fn().mockResolvedValue({ endpoint_url: "", invite_code: "" }),
  listRoster: vi.fn().mockResolvedValue({ members: [], authority: "owner", group_key_epoch: 1 }),
}));
vi.mock("../../src/lib/memberNames", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/memberNames")>()),
  setMyMemberName: vi.fn(),
}));
vi.mock("../../src/lib/clipboardTransport", () => ({
  canHoldSecretOnClipboard: vi.fn().mockResolvedValue(false),
  writeText: vi.fn(),
  writeSecret: vi.fn(),
}));
vi.mock("../../src/components/ToastHost", () => ({ showToast: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { IdentityFlow } from "../../src/app/flows/IdentityFlow";
import enCatalog from "@myne/locales-en";

const EN_CATALOG = enCatalog as Record<string, unknown>;

function localeValue(key: string): unknown {
  let node: unknown = EN_CATALOG;
  for (const part of key.split(".")) {
    if (typeof node !== "object" || node === null || !(part in node)) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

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

beforeEach(() => {
  personStatus.mockReset().mockResolvedValue(enrolledStatus());
  personListInvites.mockReset().mockResolvedValue([]);
  personListVaults.mockReset().mockResolvedValue([]);
  personMaterialiseVaults.mockReset().mockResolvedValue([]);
  personAccountNumber.mockReset().mockResolvedValue(null);
  personLock.mockReset().mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("identity home vaults stay read-only until asked to bring them", () => {
  it("shows the on-server banner and bring button without materialising on mount", async () => {
    personListVaults.mockResolvedValue([
      { vault_id: null, account_hash_hex: "a".repeat(64), role: "owner" },
    ]);

    render(<IdentityFlow onCancel={() => {}} onAccepted={() => {}} />);

    const issue = await screen.findByTestId("identity-flow.home-vault-issue");
    expect(issue.textContent).toContain("identityFlow.personJoin.vaultsNotHere");
    const bring = await screen.findByTestId("identity-flow.home-bring-vaults");
    expect(bring.textContent).toBe("identityFlow.home.bringVaults");
    expect(personListVaults).toHaveBeenCalled();
    expect(personMaterialiseVaults).not.toHaveBeenCalled();
  });

  it("brings the vaults on press, disables while in flight, and lands on the arrived vaults", async () => {
    personListVaults.mockResolvedValue([
      { vault_id: null, account_hash_hex: "a".repeat(64), role: "owner" },
    ]);
    let resolveMaterialise: (rows: unknown[]) => void = () => {};
    personMaterialiseVaults.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveMaterialise = resolve;
        }),
    );
    const onAccepted = vi.fn();
    render(<IdentityFlow onCancel={() => {}} onAccepted={onAccepted} />);

    const bring = await screen.findByTestId("identity-flow.home-bring-vaults");
    fireEvent.click(bring);

    await waitFor(() => expect(personMaterialiseVaults).toHaveBeenCalledTimes(1));
    const inFlight = screen.getByTestId("identity-flow.home-bring-vaults") as HTMLButtonElement;
    expect(inFlight.disabled).toBe(true);
    expect(inFlight.textContent).toBe("identityFlow.home.bringVaultsWorking");

    resolveMaterialise([
      { vault_id: "vault-a", account_hash_hex: "a".repeat(64), role: "owner" },
      { vault_id: null, account_hash_hex: "b".repeat(64), role: "member" },
    ]);

    await waitFor(() =>
      expect(onAccepted).toHaveBeenCalledWith({
        vaultIds: ["vault-a"],
        holding: "locked",
        approvalWait: false,
      }),
    );
  });

  it("shows the failure copy when materialisation rejects or lands nothing", async () => {
    personListVaults.mockResolvedValue([
      { vault_id: null, account_hash_hex: "a".repeat(64), role: "owner" },
    ]);
    personMaterialiseVaults.mockRejectedValueOnce({ kind: "Transport" });
    const onAccepted = vi.fn();
    render(<IdentityFlow onCancel={() => {}} onAccepted={onAccepted} />);

    fireEvent.click(await screen.findByTestId("identity-flow.home-bring-vaults"));
    expect(
      (await screen.findByTestId("identity-flow.home-bring-vaults-error")).textContent,
    ).toBe("identityFlow.home.bringVaultsFailed");
    expect(onAccepted).not.toHaveBeenCalled();

    personMaterialiseVaults.mockResolvedValueOnce([
      { vault_id: null, account_hash_hex: "a".repeat(64), role: "owner" },
    ]);
    fireEvent.click(screen.getByTestId("identity-flow.home-bring-vaults"));
    await waitFor(() => expect(personMaterialiseVaults).toHaveBeenCalledTimes(2));
    expect(
      (await screen.findByTestId("identity-flow.home-bring-vaults-error")).textContent,
    ).toBe("identityFlow.home.bringVaultsFailed");
    expect(onAccepted).not.toHaveBeenCalled();
  });
});

describe("forget failures show the real reason", () => {
  beforeEach(() => {
    personStatus.mockResolvedValue({
      enrolled: false,
      identity_unlocked: false,
      person_id_hex: null,
      identity_code: null,
      sealed_keypair_present: true,
      state: null,
    });
  });

  async function clickForgetHeld() {
    render(
      <IdentityFlow allowForgetIdentity onCancel={() => {}} onAccepted={() => {}} />,
    );
    fireEvent.click(await screen.findByTestId("identity-flow.held-forget"));
  }

  it("maps VaultsPresent to the vault-present sentence, never createFailed", async () => {
    personLock.mockRejectedValueOnce({ kind: "VaultsPresent" });
    await clickForgetHeld();

    expect(await screen.findByText("identityFlow.forget.vaultsPresent")).toBeTruthy();
    expect(screen.queryByText("identityFlow.createFailed")).toBeNull();
  });

  it("maps any other failure to identityHome.forgetError", async () => {
    personLock.mockRejectedValueOnce({ kind: "Internal" });
    await clickForgetHeld();

    expect(await screen.findByText("identityHome.forgetError")).toBeTruthy();
    expect(screen.queryByText("identityFlow.createFailed")).toBeNull();
  });
});

describe("the catalog carries the new and reworded keys", () => {
  it.each([
    "identityFlow.forget.vaultsPresent",
    "identityFlow.home.bringVaults",
    "identityFlow.home.bringVaultsWorking",
    "identityFlow.home.bringVaultsFailed",
    "identityFlow.personJoin.vaultsNotHere_one",
    "identityFlow.personJoin.vaultsNotHere_other",
    "identityFlow.createFailed",
  ])("%s", (key) => {
    expect(typeof localeValue(key)).toBe("string");
  });

  it("uses the corrected sentences", () => {
    expect(localeValue("identityFlow.forget.vaultsPresent")).toBe(
      "This device still holds a vault. Delete it first, then forget the identity.",
    );
    expect(localeValue("identityFlow.createFailed")).toBe(
      "Could not create the identity on this device. Try again.",
    );
    expect(localeValue("identityFlow.home.bringVaults")).toBe("Bring them onto this phone");
  });
});
