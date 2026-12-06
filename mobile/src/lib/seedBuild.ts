// TEST-BUILD ONLY: provision and fill a demo vault with no human at the screen.
//
// Why this exists
// ---------------
// A simulator has no keyboard and no scriptable touch, so a seeded test vault
// could not be produced from the outside: creating one is five screens of typing
// (name, password, recovery-phrase type-back) and this build has nobody to type
// it. So the build does it itself, once, on first launch, through the SAME three
// IPC calls `CreateVaultFlow` makes — `begin`, `commit`, `unlock` — and then hands
// the empty vault to the existing dev seeder (`lib/seed.ts`).
//
// What keeps it out of a shipped build
// ------------------------------------
// `import.meta.env.VITE_SEED_TEST_DATA` is a BUILD-TIME constant: it is inlined
// by Vite, so with the variable unset the whole module folds to `false` and the
// bundler drops it. A release build cannot reach this code — it is not a runtime
// flag somebody could set on a device.
//
// What it writes
// --------------
// One vault, `Myne Test Vault`, with the password below. The password is not a
// secret: the vault holds generated demo content and nothing of the owner's, and
// the same string is printed in the handover note so the build can be unlocked
// again after a relaunch (a fresh launch lands on the unlock screen, because the
// vault now exists and provisioning does not run a second time).

import { beginVaultCreation, commitVaultCreation, unlockWithPassword } from "./commands";
import { listVaults } from "./vault-list";
import { setVaultLabel } from "./prefs";
import { seedExampleVault } from "./exampleVault";
import { maybeSeedTestData } from "./seed";
import { HAS_TAURI } from "./app-window";

/** The demo vault's name and password. Both are printed in the handover note. */
export const SEED_VAULT_NAME = "Myne Test Vault";
export const SEED_VAULT_PASSWORD = "myne-demo-2026";

/** True only in a build made with `VITE_SEED_TEST_DATA=1`. */
export const seedBuild = import.meta.env.VITE_SEED_TEST_DATA === "1";

/**
 * Create + unlock + fill the demo vault when this device has none.
 *
 * Best effort by design: a failure leaves the normal first-run experience, which
 * is worse for the tester and honest about what happened (the console says why)
 * but is never a half-created vault behind a spinner.
 */
export async function provisionTestVault(): Promise<void> {
  if (!seedBuild || !HAS_TAURI) return;
  try {
    const existing = await listVaults();
    if ("ok" in existing && existing.ok.length > 0) return;
    // `begin` derives the keys and mints the account number. Its phrase is what
    // the create flow shows for a type-back; a test build does not need the user
    // to prove they wrote it down, so `commit` follows directly — the same arm
    // the flow takes for a person-born vault.
    const begun = await beginVaultCreation(SEED_VAULT_PASSWORD);
    const id = await commitVaultCreation(begun.session_token);
    await unlockWithPassword(SEED_VAULT_PASSWORD, id ?? undefined);
    await setVaultLabel(SEED_VAULT_NAME).catch(() => {});
    // The first-run example set, then the dev spread: the same two calls a
    // hand-made vault gets, in the same order, so what the tester sees is what a
    // fresh vault would look like after a week of use.
    await seedExampleVault();
    await maybeSeedTestData();
  } catch (error) {
    console.error("[seed-build] could not provision the demo vault:", error);
  }
}
