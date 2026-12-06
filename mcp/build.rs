// SPDX-License-Identifier: AGPL-3.0-only
//! The helper's own identity: the version of the app it was built beside.
//!
//! ## Why this is not `env!("CARGO_PKG_VERSION")`
//!
//! A client is told to compare this helper's `serverInfo.version` with the
//! running app's `vault_state` `appVersion`, and the helper refuses every verb
//! but `vault_state` when the two differ (myne-md/myne#85). Both numbers describe
//! ONE bundle: `myne-mcp` is a Tauri `externalBin` staged inside the desktop
//! bundle by `scripts/build-mcp-sidecar.mjs`, so the version a client reads and
//! the version an update installs are the same release.
//!
//! The crate's own version is not that number. `mcp/` sits at `0.1.0` while the
//! app is at `0.19.0`, and nothing bumps the crate: it is `publish = false` and
//! ships only as a sidecar. Comparing against it would report every helper as
//! stale against every app and refuse every call, which is a worse failure than
//! the silent skew this check exists to end.
//!
//! ## The source, and why a parse failure fails the build
//!
//! `src-tauri/tauri.conf.json`'s `version`: the field the bundle, the installer
//! and the updater read, and one of the declarations `tests/lib/versionAgreement.test.ts`
//! already holds equal to the rest. Reading it here is what keeps a seventh copy
//! from existing to drift.
//!
//! A file that cannot be read or carries no version-shaped `version` PANICS
//! rather than falling back to a default. A helper that cannot say which app it
//! belongs to is a helper whose refusals are guesses, and the fallback would look
//! like a working build.

use std::path::Path;

fn main() {
    const CONFIG: &str = "../src-tauri/tauri.conf.json";
    println!("cargo:rerun-if-changed={CONFIG}");

    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(CONFIG);
    let source = std::fs::read_to_string(&path).unwrap_or_else(|error| {
        panic!(
            "myne-mcp: cannot read {} ({error}). The helper's version comes from the app \
             bundle's own manifest, so this crate builds only inside a whole workspace \
             checkout: it ships as that bundle's sidecar and cannot pick a version of its own.",
            path.display()
        )
    });
    let version = app_version(&source).unwrap_or_else(|| {
        panic!(
            "myne-mcp: {} declares no top-level `\"version\": \"x.y.z\"`, so this helper cannot \
             say which app it was built beside and cannot tell a stale client from a current \
             one.",
            path.display()
        )
    });
    println!("cargo:rustc-env=MYNE_APP_VERSION={version}");
}

/// The document's first `version` member whose value is a full dotted version.
///
/// A member whose value is NOT version-shaped is skipped rather than accepted, so
/// a nested `"version": "2"` (a schema dialect, a plugin's own field) cannot be
/// mistaken for the app's. The document is JSON that this build script does not
/// link a parser for, so the scan is positional; a wrong result fails the build
/// loudly below rather than shipping a number nobody checked.
fn app_version(source: &str) -> Option<&str> {
    const KEY: &str = "\"version\"";
    let mut rest = source;
    while let Some(at) = rest.find(KEY) {
        let after_key = &rest[at + KEY.len()..];
        if let Some(value) = member_value(after_key) {
            return Some(value);
        }
        rest = after_key;
    }
    None
}

/// The string value of a member whose key was just consumed: a colon, then a
/// double-quoted string, kept only when it looks like `x.y.z`.
fn member_value(after_key: &str) -> Option<&str> {
    let after_colon = after_key.trim_start().strip_prefix(':')?.trim_start();
    let quoted = after_colon.strip_prefix('"')?;
    let value = &quoted[..quoted.find('"')?];
    looks_like_a_version(value).then_some(value)
}

/// At least `major.minor.patch`, each segment non-empty and numeric, with an
/// optional `-`/`+` suffix.
fn looks_like_a_version(value: &str) -> bool {
    let core = value.split(['-', '+']).next().unwrap_or_default();
    let mut segments = 0;
    for segment in core.split('.') {
        if segment.is_empty() || !segment.bytes().all(|byte| byte.is_ascii_digit()) {
            return false;
        }
        segments += 1;
    }
    segments >= 3
}
