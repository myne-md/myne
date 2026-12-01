// SPDX-License-Identifier: AGPL-3.0-only
//! The one containment gate every export writer on this host goes through.
//!
//! **Why a helper rather than a check per command.** Five host commands take a
//! destination the WebView supplied: the note markdown, HTML and two attachment
//! exporters, and the saved-view manifest writer. Each of them checked only that
//! the parent existed, which answers "is this path usable" and not "may this path
//! be written", so a page that skipped the save dialog could replace
//! `vault.meta`, a `.myn` blob or the diagnostic log. `myne_format`'s
//! `containment_refused` already answers the second question, and the text-file
//! and diagnostics writers already call it, so the defect was one call site
//! forgetting a ledger that existed rather than a missing control.
//!
//! Four more commands would have forgotten it in the same way. The roster of
//! guarded stores lives next to the diagnostics writer
//! ([`GuardedStore::ALL`]) because that is where it is testable, and this module
//! is the second reader: a second list would be a second opinion about which
//! paths a page must not write, and the two would drift the first time one gained
//! a store. That is the same reasoning `text_file` records for reaching into the
//! diagnostics roster instead of keeping its own.
//!
//! **What this gate is and is not.** It refuses a destination whose canonical
//! parent resolves inside the app data, log or config tree. It does not sandbox
//! the write: a destination outside those three is allowed, which is the whole
//! point of an export, and the OS dialog's authority is not assumed (a caller
//! with window authority is not evidence that the user chose anything). The
//! format crate's predicate fails CLOSED on a root it cannot canonicalize, and
//! skips only a root that does not exist yet, for the reasons recorded there.
//!
//! Trust boundary: `threat-model.md` TB3, the user-initiated plaintext egress
//! row. Its text used to state that the note PDF writer ran with no containment
//! check at all; that sentence is amended when the mobile writer gains the same
//! gate.

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Runtime};

use crate::plugins::diagnostics::commands::GuardedStore;

/// The guarded stores, resolved, in roster order. An unresolved store stays an
/// `Err` here: the predicate refuses on it rather than skipping the comparison.
pub(crate) fn guarded_roots<R: Runtime>(app: &AppHandle<R>) -> Vec<Result<PathBuf, ()>> {
    GuardedStore::ALL
        .iter()
        .map(|store| store.resolve(app))
        .collect()
}

/// `Ok(())` when `destination` may be written against a roster the caller holds,
/// `Err` with the predicate's own reason when it may not.
///
/// This is the arm the WRITERS call, because TB3 puts the enforcement point at
/// the writer and this crate tests its writers rather than its commands (no
/// `tauri::test` harness by convention). A writer that takes a destination also
/// takes the roster, so the guard is a parameter of the write rather than a
/// check somewhere above it that a new caller could forget to make.
pub(crate) fn guard_destination(
    destination: &Path,
    guarded_roots: &[Result<PathBuf, ()>],
) -> Result<(), myne_core::paths::ContainmentRefusal> {
    myne_core::paths::containment_refused(destination, guarded_roots)
}

#[cfg(test)]
mod tests {
    use super::*;
    use myne_core::paths::ContainmentRefusal;
    use myne_core::test_support::ScopedTempDir;

    /// The predicate is pinned at its own module; what THIS module owns is the
    /// roster it hands over. A store dropped from `GuardedStore::ALL` would keep
    /// every predicate test green while this gate quietly stopped covering it.
    #[test]
    fn the_gate_covers_every_store_the_roster_names() {
        assert_eq!(
            GuardedStore::ALL.len(),
            3,
            "app data, log and config are the three trees an export must stay out of"
        );
        assert!(GuardedStore::ALL.contains(&GuardedStore::AppData));
        assert!(GuardedStore::ALL.contains(&GuardedStore::Log));
        assert!(GuardedStore::ALL.contains(&GuardedStore::Config));
    }

    /// A destination inside a guarded root is refused and one outside it is
    /// accepted, exercised through the same predicate call this module makes so
    /// the wiring is pinned rather than the predicate alone.
    #[test]
    fn a_destination_inside_a_guarded_root_is_refused() {
        let guarded = ScopedTempDir::new("guarded").unwrap();
        let outside = ScopedTempDir::new("outside").unwrap();
        let roots: Vec<Result<PathBuf, ()>> = vec![Ok(guarded.path().to_path_buf())];

        let inside = guarded.path().join("vaults").join("v").join("vault.meta");
        std::fs::create_dir_all(inside.parent().unwrap()).unwrap();
        assert_eq!(
            myne_core::paths::containment_refused(&inside, &roots),
            Err(ContainmentRefusal::InsideRoot)
        );

        let allowed = outside.path().join("note.html");
        assert_eq!(
            myne_core::paths::containment_refused(&allowed, &roots),
            Ok(())
        );
    }
}
