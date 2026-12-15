// SPDX-License-Identifier: AGPL-3.0-only
//! Quick-unlock plugin core (MYND-329) — the shared PIN + biometric paths.
//!
//! Extracted from the desktop crate (shared desktop↔mobile). Holds the wrap-key
//! provider trait (`provider`), the PIN (Argon2id) provider (`pin`), the
//! Apple-Keychain biometric provider (`apple`, macOS Touch ID / iOS Face ID +
//! Touch ID — decisions.md 2026-07-12), the Linux fprintd session-scoped
//! fingerprint provider (`linux`), the failed-attempt counter (`attempt`), the
//! error enum (`error`), and the OS-free `*_with_dir` cores + all six
//! `#[tauri::command]` wrappers (`commands` — PIN, biometric, status, disable;
//! the biometric pair returns `HardwareUnavailable` on unsupported targets).
//!
//! Like `notes`, `init()` is per-client — each host builds its own plugin and
//! registers the shared commands from this module's paths.

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub mod apple;
pub mod attempt;
pub mod commands;
/// The per-vault device-local secrets that live in the OS keychain (the one
/// address the owner quick-unlock and member-vault biometric wrap keys share).
/// All-target on purpose: the erase path and its tests compile without a
/// keychain, and the non-Apple backend is an explicit `Unavailable`.
pub mod device_secret;
pub mod error;
#[cfg(all(target_os = "linux", not(target_arch = "wasm32")))]
pub mod linux;
pub mod pin;
pub mod provider;
