// Tauri IPC wrappers for the `quick-unlock` plugin (MYND-329).
//
// Quick-unlock lets a re-lock be reversed with a PIN, an Apple biometric
// (Touch ID / Face ID), or a Linux fingerprint instead of the full master
// password. The backend stores a third wrapped copy of `root_key` in a
// device-local `vault.quickunlock` blob; these wrappers are
// the thin TS surface over the plugin's six commands. PIN material crosses
// IPC as a plain string (best-effort JS-side lifetime; the load-bearing
// zeroize is the Rust-side first-line `Zeroizing<String>` wrap, same posture
// as `vault-unlock.ts` / `vault-change-password.ts`).
//
// Capability ACL `quick-unlock:default` is already in
// `src-tauri/capabilities/default.json`.
//
// Provider kinds mirror the Rust `provider_kind`: `biometric` is the Apple
// Keychain provider (0x01), `fingerprint` is the Linux fprintd provider (0x03)
// whose wrap key lives only in process memory for the session and is released
// only after a fingerprint match, and `pin` is the Argon2id provider (0x02).

import { invoke } from "../platform/core";

/**
 * The credential kinds a quick-unlock blob can be sealed under — the TS mirror
 * of the Rust `provider_kind`. Lives here, next to the IPC surface it comes
 * from, so a third method added on the Rust side has exactly one place to land.
 */
export type QuickUnlockMethod = "pin" | "biometric" | "fingerprint";

/** Mirror of the Rust `QuickUnlockStatus` (`commands.rs`). */
export interface QuickUnlockStatus {
  /** A credential blob exists on disk. Settings uses this to show the configured method. */
  configured: boolean;
  /** The configured method when `configured`, else null. */
  method: QuickUnlockMethod | null;
  /**
   * Quick-unlock can be redeemed *right now*. For a PIN that means a full
   * master-password unlock happened this process session; for Linux fingerprint
   * it means the process-memory session key is present (re-armed after that
   * unlock); Apple biometric is available on a cold start. `false` hides the
   * quick-unlock surface rather than offering a credential that would reject.
   */
  available: boolean;
}

/**
 * Is quick-unlock configured, and by which method?
 *
 * `vaultId` names the target vault explicitly. The Unlock screen MUST pass it:
 * at that point no vault is unlocked, so the backend cannot infer the target
 * from the active slot and its sole-vault disk fallback resolves to the wrong
 * directory once more than one vault exists (the credential then looks absent
 * and the PIN field self-hides). The Settings panel omits it — a vault is
 * unlocked there, so the active-vault path is correct.
 */
export function quickUnlockStatus(vaultId?: string): Promise<QuickUnlockStatus> {
  return invoke<QuickUnlockStatus>("plugin:quick-unlock|quick_unlock_status", { vaultId });
}

/**
 * Pre-render build probe: can THIS build store the biometric keychain item?
 *
 * This is not a capability answer (the `biometricQuickUnlock` descriptor says
 * whether the client ships the path) and not a user gesture (no prompt is
 * shown). On macOS it performs the same biometry-gated Keychain write the
 * provider would, under a throwaway account it deletes again, so Settings can
 * hide "Use Touch ID" before the user clicks on a build that cannot store it
 * (`errSecMissingEntitlement` on an unsigned nightly). Off Apple targets the
 * backend answers `false` without touching the Keychain.
 */
export function quickUnlockBiometricAvailable(): Promise<boolean> {
  return invoke<boolean>("plugin:quick-unlock|quick_unlock_biometric_available");
}

/**
 * Configure PIN quick-unlock for the active (unlocked) vault. Rejects with a
 * `QuickUnlockError` — `PinTooShort` / `PinNotDigits` (form-level),
 * `NotUnlocked`, `Backend`, etc.
 */
export function quickUnlockSetupPin(pin: string): Promise<void> {
  return invoke("plugin:quick-unlock|quick_unlock_setup_pin", { pin });
}

/**
 * Attempt a PIN quick-unlock of the active vault. Rejects with a
 * `QuickUnlockError` — `WrongCredential { remaining }`, `AttemptsExhausted`,
 * `RequiresFullPassword`, `NotConfigured`, …
 */
export function quickUnlockWithPin(pin: string, vaultId?: string): Promise<void> {
  return invoke("plugin:quick-unlock|quick_unlock_with_pin", { pin, vaultId });
}

/** Configure biometric / fingerprint quick-unlock: Apple Keychain Touch ID /
 *  Face ID, or Linux fprintd fingerprint with a session-scoped memory key.
 *  Unsupported targets answer `HardwareUnavailable`. */
export function quickUnlockSetupBiometric(): Promise<void> {
  return invoke("plugin:quick-unlock|quick_unlock_setup_biometric");
}

/** Attempt a biometric / fingerprint quick-unlock. `vaultId` — see
 *  {@link quickUnlockStatus}. */
export function quickUnlockWithBiometric(vaultId?: string): Promise<void> {
  return invoke("plugin:quick-unlock|quick_unlock_with_biometric", { vaultId });
}

/** Remove the device-local quick-unlock credential for the active vault. */
export function quickUnlockDisable(): Promise<void> {
  return invoke("plugin:quick-unlock|quick_unlock_disable");
}
