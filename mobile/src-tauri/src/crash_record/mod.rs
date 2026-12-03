// SPDX-License-Identifier: AGPL-3.0-only
//! The mobile host's crash record (defect K03), and the IPC surface over it.
//!
//! The desktop twin is `src-tauri/src/logging/`, which is a whole diagnostic
//! subsystem: an opt-in file sink, a rotating writer and a `tracing` subscriber
//! with two layers. **None of that is ported here.** Mobile installs one
//! stdout-only `tracing_subscriber` in `run()` and answers `diagnosticLog: false`
//! (`mobile/src/platform/capabilities.ts`), so there is no file sink, no toggle
//! and no log directory owner. What mobile was missing is the one piece that is
//! not a `tracing` call site at all: the panic hook.
//!
//! # Why the hook, and only the hook
//!
//! A Rust panic on the phone used to reach the user as a `SIGABRT` and leave
//! nothing behind: not in the app, not in logcat, not in the Xcode console. One
//! tester reported exactly that during vault creation ("the app vanished"), and
//! there was no artefact anywhere to read. The hook writes one small record into
//! the platform log directory, which is a path the app already resolves
//! (`pdf_export.rs` uses `app_log_dir()`), so nothing new is asked of the
//! platform.
//!
//! # Startup ordering, and the one boundary this has
//!
//! `install` runs in `Builder::setup`, which is the earliest hook holding an
//! `AppHandle`, and an `AppHandle` is what the platform path resolver needs. A
//! panic BEFORE setup (during builder construction or a plugin's own `init`)
//! therefore still leaves no record. That is the same boundary the desktop has,
//! because its `logging::init` is a setup hook too, and it is stated rather than
//! implied: closing it would mean resolving the log directory without an
//! `AppHandle`, which no shipped platform path API here offers.
//!
//! Setup also runs BEFORE any vault is unlocked, so nothing here waits on
//! plaintext, and nothing here reads or writes vault state.
//!
//! # A failure here must not stop the app
//!
//! Same rule as the desktop module: an unresolvable log directory leaves the
//! app running with no crash record and a warning on stdout. Logging is a
//! diagnostic aid, and refusing to start over it would be the worse failure.
//! When that happens the two commands below have no managed directory and
//! answer with a refusal rather than a guess at a path.

pub mod commands;
pub mod record;

use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, Runtime};

/// The log directory the crash record lives in, as managed state.
///
/// The desktop commands read from the process-wide `LogSink`'s directory for
/// the reason stated there: the surface and the writer must not be able to
/// disagree about where the record is. Mobile has no sink, so this is the one
/// owner of that path, and `install` is its only writer.
///
/// No secret and no path in `Debug`: the struct is never printed, and the path
/// is the platform's own log directory rather than anything the user chose.
#[derive(Debug, Clone)]
pub struct LogDir(PathBuf);

impl LogDir {
    /// The directory the crash record is written into.
    pub fn dir(&self) -> &Path {
        &self.0
    }
}

/// Install the panic hook and publish the directory the commands read.
///
/// Called once, from `Builder::setup`. Idempotent at the hook (`record::install`
/// is `Once`-guarded); a second call would only re-manage the same directory,
/// which `AppHandle::manage` rejects at runtime rather than at compile time, so
/// the host calls it exactly once.
pub fn install<R: Runtime>(app: &AppHandle<R>) {
    let dir = match app.path().app_log_dir() {
        Ok(dir) => dir,
        Err(_) => {
            // No path in the message (`src-tauri/AGENTS.md` DENY list), and no
            // state managed: the commands refuse rather than resolve a second,
            // possibly different directory of their own.
            tracing::warn!(
                event = "crash_record_dir_unresolved",
                "the platform log directory could not be resolved; a panic will leave no record"
            );
            return;
        }
    };
    // The hook is installed with the directory it writes into, before any
    // command can run, so the surface can never read a stale location.
    record::install(dir.clone());
    app.manage(LogDir(dir));
}
