// @vitest-environment jsdom
//
// A biometric affordance is ABSENT where biometrics cannot work, not disabled —
// myne-md/myne#557, the `vault.quick-unlock` bullet:
//
//   > the absent-not-disabled rule is a render decision over the capability
//   > descriptor: with the Windows platform value and a `HardwareUnavailable`
//   > backend, assert no Hello row exists in any form.
//
// # The rule, and why "disabled" is the wrong answer here
//
// macOS has the Apple Keychain provider (Touch ID) and Linux has the fprintd
// fingerprint provider; Windows has no provider. A greyed "Use Touch ID" button
// is an offer the platform cannot honour: it tells a Windows user the feature
// exists for them and is merely off right now, which is false and unfixable
// from where they are standing. The component's own comment puts it plainly —
// "a button that just errors again would be a lie".
//
// So the assertion is ABSENCE, and absence in every form. A test that only
// checked `disabled` would pass on a rendered-but-greyed button, which is the
// exact defect. A test that only looked for the testid would pass on a build
// that kept the label as static text. Both are checked.
//
// # Four gates, and the reason all four are exercised
//
// The affordance renders on `has("biometricQuickUnlock") &&
// (isMacPlatform() || isLinuxPlatform()) && biometricProbed &&
// !biometricUnavailable`. Those are four genuinely different questions — does
// this CLIENT ship the path (web does not), does this OS have a provider, did
// the build probe answer at all, and did the probe (or an enrolment attempt)
// already prove it unusable on this machine. Testing them one at a time
// distinguishes "the affordance is correctly hidden" from "the affordance is
// hidden because one gate happens to be closed on the runner".
//
// The build probe is the pre-render gate: an unsigned macOS nightly refuses the
// biometry-gated Keychain write with `errSecMissingEntitlement`, so the button
// must be absent before the user clicks, not only after the enrolment fails.
//
// The last gate is the one a hand-walk on a Mac cannot reach at all: it opens
// only after a real enrolment has failed, which on a signed developer build it
// does not.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

/** `navigator.platform` this simulated host reports. */
let platform = "MacIntel";
/** Whether this simulated build ships the biometric path at all. */
let hasBiometricCapability = true;
/** What the backend says when asked to enrol a biometric. */
let enrolmentError: { kind: string } | null = null;
/** Whether this simulated build can store the biometry-gated keychain item. */
let biometricBuildAvailable = true;
/** Whether the pre-render probe's IPC rejects (non-Tauri dev/test context). */
let biometricProbeRejects = false;
let statusResponse: {
  configured: boolean;
  method: "pin" | "biometric" | "fingerprint" | null;
  available: boolean;
} = { configured: false, method: null, available: true };

vi.mock("../../src/platform/capabilities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/platform/capabilities")>();
  return {
    ...actual,
    has: (cap: string) =>
      cap === "biometricQuickUnlock" ? hasBiometricCapability : actual.has(cap as never),
  };
});

// `isMacPlatform()` reads `navigator.platform`, which jsdom makes read-only, so
// the module is stubbed rather than the global patched. The function itself is
// covered by `tests/platform/reservedChords.test.ts`; what matters here is which
// ANSWER produces which render.
vi.mock("../../src/commands/chord", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/commands/chord")>();
  return {
    ...actual,
    isMacPlatform: () => /Mac|iP(hone|[oa]d)/.test(platform),
    isLinuxPlatform: () => /Linux|X11|BSD/i.test(platform),
  };
});

vi.mock("../../src/lib/quick-unlock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/quick-unlock")>();
  return {
    ...actual,
    quickUnlockStatus: async () => statusResponse,
    quickUnlockBiometricAvailable: vi.fn(async () => {
      if (biometricProbeRejects) throw new Error("probe IPC unavailable");
      return biometricBuildAvailable;
    }),
    quickUnlockSetupPin: vi.fn(async () => {}),
    quickUnlockSetupBiometric: vi.fn(async () => {
      if (enrolmentError) throw enrolmentError;
    }),
  };
});

const { QuickUnlockSettings } = await import("../../src/components/settings/QuickUnlockSettings");
const enCatalog = (await import("../../locales/en/common.json")).default as Record<string, unknown>;

function copy(key: string): string {
  const value = key
    .split(".")
    .reduce<unknown>((acc, part) => (acc as Record<string, unknown>)?.[part], enCatalog);
  expect(typeof value, `\`${key}\` is missing from locales/en/common.json`).toBe("string");
  return value as string;
}

function copyWithMethod(key: string, methodKey: string): string {
  return copy(key).replaceAll("{{method}}", copy(methodKey));
}

/** Turn the row's switch on, which is what reveals the setup block both
 *  buttons live in. */
async function openSetup() {
  render(<QuickUnlockSettings />);
  fireEvent.click(await screen.findByTestId("settings.quick-unlock-toggle"));
  return await screen.findByTestId("settings.quick-unlock-pin-input");
}

/**
 * Assert the biometric affordance is gone in EVERY form.
 *
 * Three separate absences, because each one is a different way of shipping the
 * defect: the control itself, any element still carrying its label as text, and
 * any control that merely went disabled. The last is the one the rule is named
 * after.
 */
function expectNoBiometricAffordance(why: string) {
  expect(screen.queryByTestId("settings.quick-unlock-setup-biometric"), why).toBeNull();

  const labels = ["methodTouchId", "methodFingerprint"].map((key) =>
    copy("settings.quickUnlock.useBiometric").replace(
      "{{method}}",
      copy(`settings.quickUnlock.${key}`),
    ),
  );
  for (const label of labels) {
    expect(
      screen.queryByText(label, { exact: false }),
      `${why} — the control is gone but its label "${label}" is still on screen, ` +
        `which tells the user the feature exists here just as effectively`,
    ).toBeNull();
  }

  const disabled = Array.from(document.querySelectorAll("button[disabled]")).map(
    (b) => b.textContent ?? "",
  );
  for (const label of labels) {
    expect(
      disabled.filter((text) => text.includes(label)),
      `${why} — a DISABLED biometric button is rendered. Absent, not disabled: on a ` +
        `platform with no provider the greyed button says the feature exists for ` +
        `this user and is merely off, which is false and not fixable from where ` +
        `they are standing.`,
    ).toEqual([]);
  }
}

beforeEach(() => {
  platform = "MacIntel";
  hasBiometricCapability = true;
  enrolmentError = null;
  biometricBuildAvailable = true;
  biometricProbeRejects = false;
  statusResponse = { configured: false, method: null, available: true };
});

afterEach(cleanup);

describe("the biometric affordance is absent wherever it cannot work", () => {
  it("renders it on a mac build that ships the path and can store the item", async () => {
    // Non-vacuity first. Without this, every absence below could be the
    // component failing to render anything at all. Wait for the build probe to
    // answer, because the button is gated on that answer.
    await openSetup();
    const button = await screen.findByTestId("settings.quick-unlock-setup-biometric");
    expect(
      button.textContent,
      "the positive case does not render, so the absences below prove nothing",
    ).toBe("Use Touch ID");
    expect(screen.getByText(copy("settings.quickUnlock.setupHelper"))).toBeTruthy();
  });

  it("omits it on a mac when the build probe says the item cannot be stored", async () => {
    // The unsigned-nightly case the probe exists for: `errSecMissingEntitlement`
    // makes the biometry-gated write impossible, so the button is never offered.
    biometricBuildAvailable = false;
    await openSetup();
    await waitFor(() =>
      expectNoBiometricAffordance(
        "this build cannot store the biometry-gated keychain item",
      ),
    );
    // The PIN path is unaffected: it stores no OS secret.
    expect(
      await screen.findByTestId("settings.quick-unlock-pin-input"),
      "the PIN input must survive the biometric probe's false answer",
    ).toBeTruthy();
    expect(
      await screen.findByTestId("settings.quick-unlock-setup-pin"),
      "the Set PIN button must survive the biometric probe's false answer",
    ).toBeTruthy();
  });

  it("keeps it visible when the probe IPC rejects, which is not an unsigned-build verdict", async () => {
    // A dev/test context has no Tauri IPC. That is a failure to ask the
    // question, not an answer of "no": the existing setup error must still be
    // free to report the real problem.
    biometricProbeRejects = true;
    await openSetup();
    expect(
      await screen.findByTestId("settings.quick-unlock-setup-biometric"),
      "an IPC failure must not be read as this build being unsigned",
    ).toBeTruthy();
  });

  it("omits it on Windows", async () => {
    platform = "Win32";
    await openSetup();
    expectNoBiometricAffordance("Windows has no biometric provider");
  });

  it("renders the fingerprint affordance on Linux", async () => {
    platform = "Linux x86_64";
    await openSetup();
    const button = await screen.findByTestId("settings.quick-unlock-setup-biometric");
    expect(button.textContent).toBe("Use Fingerprint");
    expect(screen.getByText(copy("settings.quickUnlock.helperNotConfiguredFingerprint"))).toBeTruthy();
    expect(screen.getByText(copy("settings.quickUnlock.setupHelperLinux"))).toBeTruthy();
    expect(screen.getByTestId("settings.quick-unlock-setup-pin")).toBeTruthy();
  });

  it("keeps the Linux fingerprint affordance when the probe resolves false", async () => {
    platform = "Linux x86_64";
    biometricBuildAvailable = false;
    await openSetup();
    const button = await screen.findByTestId("settings.quick-unlock-setup-biometric");
    expect(button.textContent).toBe("Use Fingerprint");
    expect(screen.getByText(copy("settings.quickUnlock.helperNotConfiguredFingerprint"))).toBeTruthy();
    expect(screen.getByText(copy("settings.quickUnlock.setupHelperLinux"))).toBeTruthy();
  });

  it("uses no fingerprint copy on Linux without the capability", async () => {
    platform = "Linux x86_64";
    hasBiometricCapability = false;
    await openSetup();
    expectNoBiometricAffordance("this Linux build does not ship the fingerprint path");
    expect(screen.getByText(copy("settings.quickUnlock.helperNotConfigured"))).toBeTruthy();
    expect(screen.getByText(copy("settings.quickUnlock.setupHelper"))).toBeTruthy();
    expect(screen.queryByText(copy("settings.quickUnlock.helperNotConfiguredFingerprint"))).toBeNull();
    expect(screen.queryByText(copy("settings.quickUnlock.setupHelperLinux"))).toBeNull();
  });

  it("omits it on a build without the capability, even on a mac", async () => {
    // The web client: same OS, same `navigator.platform`, no keychain path. The
    // capability and the platform are separate questions and this is the case
    // that shows it — a platform-only gate would render the button here.
    hasBiometricCapability = false;
    await openSetup();
    expectNoBiometricAffordance("this build does not ship the biometric path");
  });

  it("stops offering it once an enrolment has answered HardwareUnavailable", async () => {
    // The gate no hand-walk reaches: an unsigned build, or a machine whose
    // biometric set changed. Retrying cannot succeed, so the button goes rather
    // than staying and erroring.
    enrolmentError = { kind: "HardwareUnavailable" };
    await openSetup();
    fireEvent.click(await screen.findByTestId("settings.quick-unlock-setup-biometric"));
    await waitFor(() =>
      expect(screen.queryByTestId("settings.quick-unlock-setup-biometric")).toBeNull(),
    );
    expectNoBiometricAffordance("enrolment proved the hardware unusable on this machine");
  });

  it("keeps the PIN path on every one of those", async () => {
    // The other half, and the reason the two are separate capabilities: the PIN
    // path is Argon2id plus three files under the vault root, with no OS secret
    // involved, so it is genuinely portable. Removing the biometric affordance
    // must not take quick unlock away with it.
    for (const [label, apply] of [
      ["Windows", () => void (platform = "Win32")],
      ["Linux", () => void (platform = "Linux x86_64")],
      ["no capability", () => void (hasBiometricCapability = false)],
    ] as const) {
      platform = "MacIntel";
      hasBiometricCapability = true;
      apply();
      await openSetup();
      expect(await screen.findByTestId("settings.quick-unlock-setup-pin"), label).toBeTruthy();
      cleanup();
    }
  });
});

describe("configured quick-unlock copy names the real restart behaviour", () => {
  it("uses session-only wording for a Linux vault configured with a PIN", async () => {
    platform = "Linux x86_64";
    statusResponse = { configured: true, method: "pin", available: true };
    render(<QuickUnlockSettings />);
    expect(
      await screen.findByText(
        copyWithMethod("settings.quickUnlock.helperConfiguredFingerprint", "settings.quickUnlock.methodPin"),
      ),
    ).toBeTruthy();
    expect(
      screen.queryByText(copy("settings.quickUnlock.helperConfigured").replaceAll("{{method}}", "PIN")),
    ).toBeNull();
  });

  it("keeps the Apple restart wording on macOS biometric", async () => {
    platform = "MacIntel";
    statusResponse = { configured: true, method: "biometric", available: true };
    render(<QuickUnlockSettings />);
    expect(
      await screen.findByText(
        copyWithMethod("settings.quickUnlock.helperConfigured", "settings.quickUnlock.methodTouchId"),
      ),
    ).toBeTruthy();
  });
});

describe("a biometric enrolment failure names its real cause", () => {
  it("offers enrolment as the remedy, not the generic error, and keeps the affordance", async () => {
    // macOS returns errSecAuthFailed from SecItemAdd when it cannot create the
    // biometric item, most often because no fingerprint is enrolled. Before
    // myne-md/myne#830 that fell through to the opaque backend error, so the
    // feature read as broken with no explanation. The button must STAY here
    // (unlike HardwareUnavailable): enrolling a fingerprint makes a retry
    // succeed.
    enrolmentError = { kind: "BiometricAuthFailed" };
    await openSetup();
    fireEvent.click(await screen.findByTestId("settings.quick-unlock-setup-biometric"));

    expect(
      await screen.findByText(copy("settings.quickUnlock.errorBiometricAuthFailed")),
      "the real cause (make sure a fingerprint is enrolled) is not shown",
    ).toBeTruthy();
    expect(
      screen.queryByText(copy("settings.quickUnlock.errorGeneric")),
      "the generic 'Could not configure quick unlock' must not be the answer here",
    ).toBeNull();
    expect(
      screen.queryByTestId("settings.quick-unlock-setup-biometric"),
      "the affordance is gone, but enrolling a fingerprint would make a retry work",
    ).not.toBeNull();
  });
});

describe("Linux fingerprint setup errors name the fprintd remedy", () => {
  it("maps HardwareUnavailable to the Linux copy and hides the affordance", async () => {
    platform = "Linux x86_64";
    enrolmentError = { kind: "HardwareUnavailable" };
    await openSetup();
    fireEvent.click(await screen.findByTestId("settings.quick-unlock-setup-biometric"));

    expect(
      await screen.findByText(copy("settings.quickUnlock.errorHardwareUnavailableLinux")),
    ).toBeTruthy();
    expect(screen.queryByText(copy("settings.quickUnlock.errorHardwareUnavailable"))).toBeNull();
    await waitFor(() =>
      expect(screen.queryByTestId("settings.quick-unlock-setup-biometric")).toBeNull(),
    );
  });

  it("maps BiometricAuthFailed to the Linux copy and keeps the affordance", async () => {
    platform = "Linux x86_64";
    enrolmentError = { kind: "BiometricAuthFailed" };
    await openSetup();
    fireEvent.click(await screen.findByTestId("settings.quick-unlock-setup-biometric"));

    expect(
      await screen.findByText(copy("settings.quickUnlock.errorBiometricAuthFailedLinux")),
    ).toBeTruthy();
    expect(screen.queryByText(copy("settings.quickUnlock.errorBiometricAuthFailed"))).toBeNull();
    expect(screen.queryByTestId("settings.quick-unlock-setup-biometric")).not.toBeNull();
  });
});
