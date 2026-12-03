// SPDX-License-Identifier: AGPL-3.0-only
//! The two IPC commands the crash record has, named exactly as the desktop's
//! (`src-tauri/src/plugins/diagnostics/commands.rs`, `crash_record_state` and
//! `crash_record_clear`).
//!
//! The names, the argument list and the reply shape are the desktop's so the
//! two clients' surfaces can be diffed and the phone is not a second dialect of
//! the same record. What differs is where they are registered: the desktop keeps
//! them in its `diagnostics` plugin, and mobile has no such plugin (no log sink,
//! no report bundle, no folder to reveal), so they are registered as
//! APPLICATION commands in `lib.rs` and granted by their own identifiers in
//! `permissions/crash-record.toml`.
//!
//! Both bodies stay thin and delegate to the pure helpers in `super::crash`, so
//! the tests need no Tauri runtime (the plugin pattern both crates' AGENTS.md
//! files state).
//!
//! # What must never cross this surface
//!
//! The record's BYTES. `crash_record_state` answers when the record was written
//! and nothing else, which is the desktop contract and is also the smallest
//! thing that satisfies "its existence is visible and its lifetime is bounded".
//! No path crosses either: the directory is resolved host-side and never named
//! in a reply or an error.

use super::record::{self, CrashState};
use super::LogDir;
use crate::io_failure_kind::{from_io_error_kind, IoFailureKind};
use tauri::State;

/// The command's one error surface.
///
/// Closed, and mirrors the desktop `DiagnosticLogError::Io` arm field for field:
/// a `std::io::Error`'s `Display` (kernel-dependent, and on some platforms
/// carrying a path) is dropped at the `from_io_error_kind` boundary, so the
/// WebView receives a variant name and nothing else.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, thiserror::Error)]
#[serde(tag = "kind", content = "detail")]
pub enum CrashRecordError {
    /// Filesystem error reading or deleting the record.
    #[error("filesystem error on the crash record")]
    Io {
        /// Closed-enum mapping of `std::io::Error::kind()`.
        io_error_kind: IoFailureKind,
    },
}

/// The crash record's presence and date, or `None` when there is none.
///
/// Read from the same managed directory the hook writes into, so the surface and
/// the writer can never disagree about where the record lives.
#[tauri::command]
pub async fn crash_record_state(
    state: State<'_, LogDir>,
) -> Result<Option<CrashState>, CrashRecordError> {
    Ok(record::read_state(state.dir()))
}

/// Delete the crash record. Absent is success, because the caller's intent is
/// "no record".
///
/// Offered because privacy requires a no-consent artefact's existence to be
/// visible and its lifetime bounded. The desktop also clears it once a report
/// that included it has been saved; mobile has no report bundle, so Delete is
/// the only closer here, which makes its availability part of the property
/// rather than a convenience.
#[tauri::command]
pub async fn crash_record_clear(state: State<'_, LogDir>) -> Result<(), CrashRecordError> {
    record::clear(state.dir()).map_err(|e| CrashRecordError::Io {
        io_error_kind: from_io_error_kind(e.kind()),
    })
}
