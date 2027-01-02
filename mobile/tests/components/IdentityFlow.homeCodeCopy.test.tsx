// @vitest-environment jsdom
//
// The identity code on the home, wrapped and copyable (card K20).
//
// The code was drawn with `MonoBox`: one 52px line at `--text-xs`, so at rest it
// was CUT mid-string with no ellipsis and nothing to read the rest of it with,
// while the accept step one branch over rendered the same kind of string wrapped
// and the desktop's own card had a copy button beside it. A code nobody can read
// to the end is a code that gets retyped off a phone screen by hand.
//
// Three properties are pinned here, and the third is the one a refactor quietly
// drops:
//
//   1. The display WRAPS (`textarea`), is explicitly `dir="ltr"` and still holds
//      the exact bytes. The direction is not typography: the code is a
//      colon-separated monospace identifier and the ORDER of its halves is the
//      value.
//   2. Copy hands over the displayed bytes through the shared clipboard policy,
//      and the confirmation lands ON THE BUTTON, with the same sentence in a live
//      region because a tick reaches nobody with a screen reader.
//   3. A refusal is REPORTED, not dressed as success.
//
// `useTranslation` echoes keys, so the copy assertions read as the catalog keys
// (`personIdentityCode.*`). An echoed key passes even if the catalog never
// carried it, so the last spec checks the shipped English catalog really holds
// every key this screen renders through them.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const personStatus = vi.hoisted(() => vi.fn());
const personListInvites = vi.hoisted(() => vi.fn());
const personListVaults = vi.hoisted(() => vi.fn());
const personMaterialiseVaults = vi.hoisted(() => vi.fn());
const personAccountNumber = vi.hoisted(() => vi.fn());
const canHoldSecretOnClipboard = vi.hoisted(() => vi.fn());
const writeText = vi.hoisted(() => vi.fn());
const showToast = vi.hoisted(() => vi.fn());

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
vi.mock("../../src/lib/clipboardTransport", () => ({
  canHoldSecretOnClipboard,
  writeText,
  // `secret-export` reaches for the secret write through this module; the phrase
  // screens are not under test here.
  writeSecret: vi.fn(),
}));
vi.mock("../../src/components/ToastHost", () => ({ showToast }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { IdentityFlow } from "../../src/app/flows/IdentityFlow";
import enCatalog from "@myne/locales-en";

/** The English catalog this client ships, through the same alias the app uses. */
const EN_CATALOG = enCatalog as Record<string, unknown>;

function localeValue(key: string): unknown {
  let node: unknown = EN_CATALOG;
  for (const part of key.split(".")) {
    if (typeof node !== "object" || node === null || !(part in node)) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

beforeEach(() => {
  personStatus.mockReset().mockResolvedValue({
    enrolled: true,
    identity_unlocked: true,
    person_id_hex: "person",
    identity_code: IDENTITY_CODE,
    sealed_keypair_present: true,
    state: "enrolled",
  });
  personListInvites.mockReset().mockResolvedValue([]);
  personListVaults.mockReset().mockResolvedValue([]);
  personMaterialiseVaults.mockReset().mockResolvedValue([]);
  personAccountNumber.mockReset().mockResolvedValue(null);
  canHoldSecretOnClipboard.mockReset().mockResolvedValue(false);
  writeText.mockReset().mockResolvedValue(undefined);
  showToast.mockReset();
});

afterEach(cleanup);

/** Land on the identity home with the code on screen. */
async function renderHome() {
  render(<IdentityFlow onCancel={() => {}} onAccepted={() => {}} />);
  return screen.findByTestId("identity-flow.home-code");
}

describe("identity code display (card K20)", () => {
  it("wraps the whole code in an LTR field instead of clipping one line", async () => {
    const code = (await renderHome()) as HTMLTextAreaElement;

    expect(code.tagName).toBe("TEXTAREA");
    expect(code.value).toBe(IDENTITY_CODE);
    expect(code.readOnly).toBe(true);
    // Explicit, and not inherited: an RTL locale must not reverse the order of
    // the colon-separated halves that ARE the value.
    expect(code.getAttribute("dir")).toBe("ltr");
    expect(code.getAttribute("rows")).toBe("4");
  });

  it("copies the displayed bytes and confirms on the button", async () => {
    await renderHome();

    fireEvent.click(screen.getByTestId("identity-flow.home-copy-code"));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(IDENTITY_CODE));
    // Nothing is raised as a toast on success: the report is the tick, and the
    // same sentence in the visually hidden live region.
    expect(showToast).not.toHaveBeenCalled();
    expect(screen.getByTestId("identity-flow.home-copy-code").getAttribute("data-confirmed")).toBe(
      "true",
    );
    await waitFor(() =>
      expect(screen.getByTestId("identity-flow.home-code-status").textContent).toBe(
        "personIdentityCode.copied",
      ),
    );
    // The control is icon-only, so its accessible label is the only thing that
    // says what it copies.
    expect(screen.getByTestId("identity-flow.home-copy-code").getAttribute("aria-label")).toBe(
      "personIdentityCode.copy",
    );
  });

  it("reports a clipboard refusal instead of presenting it as success", async () => {
    writeText.mockRejectedValueOnce(new Error("clipboard unavailable"));
    await renderHome();

    fireEvent.click(screen.getByTestId("identity-flow.home-copy-code"));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith("personIdentityCode.copyFailed"));
    expect(
      screen.getByTestId("identity-flow.home-copy-code").getAttribute("data-confirmed"),
    ).toBeNull();
    expect(screen.getByTestId("identity-flow.home-code-status").textContent).toBe("");
  });
});

describe("the keys that spec asserts are really in the catalog", () => {
  // `useTranslation` echoes its keys above, so a key that no catalog ever carried
  // would pass every assertion in this file while the shipped screen rendered the
  // raw identifier. This is the assertion that reaches past the double.
  it.each([
    "personIdentityCode.copy",
    "personIdentityCode.copied",
    "personIdentityCode.copyFailed",
    "common.youridentitycode",
  ])("%s", (key) => {
    expect(typeof localeValue(key)).toBe("string");
  });
});
