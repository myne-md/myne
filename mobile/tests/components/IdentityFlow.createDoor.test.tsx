// @vitest-environment jsdom
//
// The identity fork's create door (K26) and the recover step's way back (K27).
//
// "I already have an identity" offered exactly two credentials: the 24 words and
// a scan from another device. A person who reached it by mistake had no third
// row back to the create step. And the recover step hardcoded its Back to the
// gate, so a user who opened recover FROM the fork was dropped onto a menu they
// had never seen.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const personStatus = vi.hoisted(() => vi.fn());

vi.mock("../../src/lib/app-window", () => ({ HAS_TAURI: true }));
vi.mock("../../src/lib/personAccount", () => ({
  personSetup: vi.fn(),
  personStatus,
  personUnlock: vi.fn(),
  personAccountNumber: vi.fn().mockResolvedValue("MY-ABCD-EFGH-JKMN-PQRS-TUVW"),
  personRegister: vi.fn(),
  personListInvites: vi.fn().mockResolvedValue([]),
  personAcceptInvite: vi.fn(),
  personJoinVault: vi.fn(),
  personJoinDevice: vi.fn(),
  personClaimDevice: vi.fn(),
  personListVaults: vi.fn(),
  personMaterialiseVaults: vi.fn(),
  personLock: vi.fn(),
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
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { IdentityFlow } from "../../src/app/flows/IdentityFlow";

beforeEach(() => {
  personStatus.mockReset().mockResolvedValue({
    enrolled: false,
    identity_unlocked: false,
    person_id_hex: null,
    identity_code: null,
    sealed_keypair_present: false,
    state: null,
  });
});

afterEach(cleanup);

function renderFork() {
  return render(
    <IdentityFlow
      initialStep="join-fork"
      onCancel={() => {}}
      onAccepted={() => {}}
      onScanCode={() => {}}
    />,
  );
}

describe("IdentityFlow join fork", () => {
  it("offers a create row that opens the create step", async () => {
    renderFork();
    fireEvent.click(await screen.findByTestId("identity-flow.fork-create"));
    expect(await screen.findByTestId("identity-flow.create")).toBeTruthy();
  });

  it("returns to the fork, not the gate, when Back leaves the recover step", async () => {
    renderFork();
    fireEvent.click(await screen.findByTestId("identity-flow.fork-words"));
    await screen.findByTestId("identity-flow.recover-phrase-label");

    fireEvent.click(screen.getByTestId("flow-header.back"));

    // The fork's own controls, not the gate's create/recover menu.
    expect(await screen.findByTestId("identity-flow.fork-create")).toBeTruthy();
    expect(screen.queryByTestId("identity-flow.start")).toBeNull();
  });

  it("returns a directly-mounted recover step to the gate", async () => {
    render(
      <IdentityFlow initialStep="recover" onCancel={() => {}} onAccepted={() => {}} />,
    );
    await screen.findByTestId("identity-flow.recover-phrase-label");
    fireEvent.click(screen.getByTestId("flow-header.back"));
    expect(await screen.findByTestId("identity-flow.start")).toBeTruthy();
  });
});
