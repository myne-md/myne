// Settings-search suite (MYND-536). Drives the Settings-panel search through the
// REAL editor UI:
//
//   ss1 — CROSS-PANEL JUMP: open Settings on the default Account panel, type a
//         query that matches a PRIVACY setting, assert it appears in the results
//         list, activate it, and assert the modal switched to the Privacy panel
//         AND scrolled the target setting (its `data-setting-anchor`) into the
//         content pane.
//   ss2 — EMPTY STATE: type a query that matches nothing and assert the explicit
//         "no settings match" state renders.
//
// The search index is a static registry (src/components/settings/search/), so
// matching never mounts the other nine panels; only the selected jump mounts one.
//
// # Why ss1's target is `privacy.hide-vault-names` and not the screen-capture row
//
// It was `privacy.screen-capture`, and that entry is GATED TWICE in a way this
// lane cannot see. `PrivacyPanel` omits the row where the host reports it cannot
// honour capture exclusion (`override?.supported !== false`, PrivacyPanel.tsx),
// and the host answers `supported: cfg!(any(macos, windows))`
// (src-tauri/src/plugins/screen_capture/commands.rs) — so on THIS lane, which is
// Linux, the row never renders. `SettingsModal` threads the same fact into
// `searchSettings` (`captureOverride?.supported !== false`), so the entry leaves
// the result list for the same reason the anchor leaves the panel: the index
// entry carries `hostSupportedGated`. The scenario then waited 45 s for a row
// that no code path could render, while its claim (a cross-panel jump that lands
// on the setting) was never exercised.
//
// `privacy.hide-vault-names` is the row BESIDE it in the same Privacy `access`
// topic, is gated only on `lockedVaultNames` (which the desktop capability set
// always carries), and carries a real `data-setting-anchor`. So the claim below
// is the one ss1 was written for, asserted on a row every platform renders.
//
// AUTHORED ON A NON-HARNESS HOST (macOS) — pending green-3× verification on the
// Linux tauri-driver container (the e2e DoD; `./scripts/e2e-local.sh`).
//
// KDF: weak generator fixtures (SYNC-9 — params are vault.meta-resident).

import { it } from "vitest";
import { describeE2E, scenario } from "./support/scenario";
import { seedVault } from "./support/fixtures";
import {
  closeSettings,
  dismissImporterOffer,
  openSettings,
  unlockToEditor,
} from "./support/flows";
import { testIdSelector, type Session } from "./support/webdriver";

/** The index entry ss1 jumps to: a Privacy row every platform renders, so the
 *  cross-panel claim is observable on the Linux lane. See the header for why the
 *  screen-capture row beside it is not this scenario's subject. */
const TARGET_ID = "privacy.hide-vault-names";
/** A query whose literal appears as a PREFIX of the entry's title ("Hide vault
 *  names on the lock screen"), which is the scorer's 500-point arm — an exact
 *  enough anchor that the row's presence is about the index, not the ranking. */
const TARGET_QUERY = "hide vault names";

/** Type `text` into the Settings search box (sending keys focuses it first). */
async function typeSearch(session: Session, text: string): Promise<void> {
  await (await session.byTestId("settings.search-input")).replaceText(text);
}

// ── ss1: cross-panel search → jump + scroll to the target setting ────────────

describeE2E("ss1 settings search cross-panel jump (MYND-536)", () => {
  // Vault-count precondition: 1 (weak KDF).
  it("searches from Account and jumps to the matched Privacy setting", async () => {
    let password = "";
    await scenario(
      "ss1-cross-panel-jump",
      { seed: (dir) => void (password = seedVault(dir).password) },
      async (app) => {
        const s = app.session;
        await unlockToEditor(s, password);
        await dismissImporterOffer(s);

        // Open Settings on the default Account panel, and MEASURE that rather
        // than assume it: the claim is that the jump crosses panels, which is
        // only true if the rail starts somewhere else.
        await openSettings(s);
        await s.byTestId("settings.search-input");
        await s.waitUntil(
          async () =>
            (await (await s.byTestId("settings.tab-account")).attribute("aria-selected")) === "true"
              ? true
              : null,
          { label: "the rail starts on the Account panel" },
        );

        // Type a query that matches a setting living in the PRIVACY panel.
        await typeSearch(s, TARGET_QUERY);

        // The results list surfaces the entry. The list is one listbox
        // (`settings.search-results`) whose rows are grouped by panel and
        // ordered by score, and each row carries its index id in
        // `data-setting-id` (SettingsSearchResults.tsx) — read the entry through
        // that rather than through a position.
        const resultSel = testIdSelector("settings.search-result", {
          "data-setting-id": TARGET_ID,
        });
        const row = await s.waitForElement(resultSel);
        if ((await row.attribute("data-panel")) !== "privacy") {
          throw new Error("the hide-vault-names result is not tagged with the privacy panel");
        }

        // Activate it → switch to Privacy + scroll/flash the target setting.
        await row.click();

        // The rail now marks Privacy selected.
        await s.waitUntil(
          async () =>
            (await (await s.byTestId("settings.tab-privacy")).attribute("aria-selected")) === "true"
              ? true
              : null,
          { label: "privacy tab becomes selected after result select" },
        );

        // And the target setting's anchor is present in the (now Privacy) content
        // pane — proving the jump landed on the setting, not just the panel.
        await s.waitForElement(`[data-setting-anchor="${TARGET_ID}"]`);

        await closeSettings(s);
      },
    );
  });
});

// ── ss2: no-match query → explicit empty state ───────────────────────────────

describeE2E("ss2 settings search empty state (MYND-536)", () => {
  // Vault-count precondition: 1 (weak KDF).
  it("shows the empty state when the query matches nothing", async () => {
    let password = "";
    await scenario(
      "ss2-empty-state",
      { seed: (dir) => void (password = seedVault(dir).password) },
      async (app) => {
        const s = app.session;
        await unlockToEditor(s, password);
        await dismissImporterOffer(s);

        await openSettings(s);
        // A single lowercase-alnum token that matches no setting title/desc/keyword.
        await typeSearch(s, "zzzzznope42");

        await s.waitForElement(testIdSelector("settings.search-empty"));

        await closeSettings(s);
      },
    );
  });
});
