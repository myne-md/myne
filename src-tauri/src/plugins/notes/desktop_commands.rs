// SPDX-License-Identifier: AGPL-3.0-only
//! Desktop-only `notes` plugin commands.
//!
//! These commands reach into desktop-only subsystems that do NOT live in
//! `myne-core` — the in-RAM full-text search index (`crate::search`), the
//! per-note snapshot store (`crate::snapshot_store` / `crate::snapshot_policy`),
//! the export-naming helpers (`crate::export_naming`), and the attachments
//! plugin (`crate::plugins::attachments`). The platform-agnostic CRUD core
//! (`note_create` / `note_read` / `note_update` / `note_delete` / `note_list` /
//! `note_titles_batch` / `note_write_batch_transactional`) lives in
//! `myne_core::plugins::notes::commands`; this module hosts:
//!
//! - **export**: `note_export_as_markdown`, `note_export_html`,
//!   `note_export_attachments`, `note_export_html_attachments` (+ their
//!   `_with_root` / `_with_dir` inners and error-kind helpers),
//! - **snapshot flush**: `flush_snapshot_for_note`, `note_snapshot_flush`
//!   (+ `_with_dir`) — the on-close / lock force-flush entry points that reuse
//!   the shared `myne_core::snapshot_store::capture_snapshot_best_effort`
//!   write-path the core `note_update` also reaches via the hooks seam,
//! - **search**: `note_search` (+ `note_search_core`), `SearchResult`,
//! - **attachment-reference scan**: `collect_referenced_attachment_ids` +
//!   `ReferencedScanError` moved to `myne_core::plugins::attachments::ref_scan`.
//!
//! See: ../../AGENTS.md "Secret-handling logging discipline".

use crate::export_naming::{
    rewrite_embeds_to_final_names, rewrite_html_attachment_srcs, sanitize_export_component,
    suffixed_filename, DEDUP_RETRY_CAP,
};
use crate::io_failure_kind::from_io_error_kind;
use crate::paths;
use crate::plugins::export_guard::{guard_destination, guarded_roots};
use crate::search::SearchIndexState;
use std::path::PathBuf;
use std::time::Instant;
use tauri::{AppHandle, Emitter, Runtime, State};
use zeroize::Zeroizing;

use super::SNAPSHOT_WRITE_FAILED_EVENT;
use crate::plugins::vault_unlock::state::{Slot, VaultRuntimeState};
use myne_core::atomic_write;
use myne_core::host::HostCtx;
// `enumerate_notes_dir` is now consumed only by this module's tests (the
// non-test caller, `collect_referenced_attachment_ids`, moved to
// `myne_core::plugins::attachments::ref_scan`).
#[cfg(test)]
use myne_core::plugins::notes::commands::enumerate_notes_dir;
use myne_core::plugins::notes::error::{
    NoteExportAttachmentsError, NoteExportError, NoteUpdateError,
};
use myne_core::plugins::notes::note_id::NoteId;

/// Export one note's FULL decrypted plaintext — frontmatter included,
/// byte-for-byte verbatim, ZERO post-processing (no newline / BOM /
/// CRLF normalization, no embed rewriting) — to a user-chosen file
/// path (MYND-115). This is a deliberate, user-initiated plaintext
/// egress across TB3: the destination comes from the OS save dialog
/// (`threat-model.md` §3 TB3 egress exception; `decisions.md`
/// 2026-06-11 export-suite entry).
///
/// **Pipeline** (decrypt mirrors the [`note_read`] shape):
/// 1. Strict [`NoteId::parse`] — BEFORE any path use; a malformed id
///    never touches the filesystem.
/// 2. Slot read guard + `Slot::Unlocked(uv)` match (clone `items_key`
///    into `Zeroizing`; `Recovering` structurally rejected). Guard held
///    across `spawn_blocking` for `vault_lock` fair-queueing.
/// 3. `spawn_blocking { dest parent check → std::fs::read →
///    decode_note → UTF-8 boundary → atomic_write_unclobbered }` — the
///    destination write rides the export-destination variant of the
///    canonical temp + sync + rename helper (randomized `create_new`
///    temp name, so a user file at the destination can never be
///    clobbered by the temp — 115-F1); a failed write leaves no temp
///    sibling at the destination.
/// 4. Drop guard, emit `event = "note_exported"`.
///
/// **Overwrite consent travels explicitly:** `overwrite=false` maps the
/// `atomic_write(replace=false)` pre-rename `AlreadyExists` to
/// [`NoteExportError::TargetAlreadyExists`] with the existing target
/// untouched; `overwrite=true` (the OS dialog's "Replace") replaces.
///
/// **Failure mapping** (closed-enum, mirrors [`NoteReadError`] plus the
/// destination pair — see `error.rs` type-level rationale):
/// `InvalidNoteId` / `VaultNotUnlocked` / `NoteNotFound` /
/// `CannotDecrypt` / `InvalidPlaintextEncoding` (corruption is
/// surfaced, never exported as garbage bytes) / `InvalidDestination`
/// (parent missing or not a dir, backup precedent) /
/// `TargetAlreadyExists` / `Io` / `JoinFailure`.
#[tauri::command]
pub async fn note_export_as_markdown<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    note_id: String,
    target_path: String,
    overwrite: bool,
) -> Result<(), NoteExportError> {
    let notes_dir = paths::notes_dir_for(&app, state.active_vault_id().await).map_err(|e| {
        // No `NotesDirNotADirectory` variant on the export surface (see
        // `error.rs` type-level rationale) — resolution failures collapse
        // into the residual `Io` (closed `IoFailureKind`, DENY-list-safe).
        let io_kind = from_io_error_kind(e.kind());
        tracing::error!(
            stage = "notes_dir",
            error_kind = "Io",
            io_failure_kind = ?io_kind,
            "note_export notes_dir resolution failed"
        );
        NoteExportError::Io {
            io_error_kind: io_kind,
        }
    })?;
    note_export_with_dir(
        notes_dir,
        state.inner(),
        note_id,
        PathBuf::from(target_path),
        overwrite,
        guarded_roots(&app),
    )
    .await
}

/// Inner — pure-and-testable helper. Mirror of [`note_read_with_dir`];
/// takes `notes_dir` + `target_path` directly so tests exercise the
/// full pipeline (parse → slot guard → decrypt → verbatim atomic write)
/// under a `ScopedTempDir` without spinning up a Tauri runtime.
pub(crate) async fn note_export_with_dir(
    notes_dir: PathBuf,
    state: &VaultRuntimeState,
    note_id: String,
    target_path: PathBuf,
    overwrite: bool,
    guarded: Vec<Result<PathBuf, ()>>,
) -> Result<(), NoteExportError> {
    // Strict-parse FIRST — before any path concatenation or fs touch.
    // Sub-cause emits to `tracing::debug!(stage = ?cause)`; IPC sees only
    // the single `InvalidNoteId` variant per `decisions.md` 2026-05-07.
    let note_id = NoteId::parse(&note_id).map_err(|cause| {
        tracing::debug!(stage = ?cause, "note_export note_id strict-parse failed");
        NoteExportError::InvalidNoteId
    })?;
    tracing::debug!(stage = "note_id_parse", outcome = "ok");

    // Slot guard. Held across spawn_blocking so vault_lock waits for the
    // in-flight decrypt via `tokio::sync::RwLock` fair queueing — same
    // load-bearing pattern as `note_read_with_dir`.
    let slot = state.slot_read_active().await;
    let (items_key, items_key_id) = match &*slot {
        Slot::Unlocked(uv) => (uv.items_key.clone(), uv.items_key_id),
        Slot::Empty | Slot::Recovering { .. } | Slot::ImportSource { .. } => {
            tracing::debug!(
                stage = "slot_check",
                outcome = "vault_locked",
                "note_export rejected: slot is not Unlocked"
            );
            return Err(NoteExportError::VaultNotUnlocked);
        }
    };
    tracing::debug!(stage = "slot_check", outcome = "vault_unlocked");

    let path = notes_dir.join(format!("{}.myn", note_id.as_uuid()));
    let note_uuid_bytes = *note_id.as_uuid().as_bytes();

    // Destination check, read, AEAD decrypt, UTF-8 boundary, and the
    // verbatim write all run inside spawn_blocking — same bundling
    // rationale as `note_read_with_dir` (sync fs ops off the runtime
    // thread). The decrypted plaintext stays inside the closure: it goes
    // `Zeroizing<Vec<u8>>` → disk with no intermediate copy and never
    // crosses IPC.
    let started = Instant::now();
    let join_result = tokio::task::spawn_blocking(move || -> Result<(), NoteExportError> {
        // Destination validation: the parent must exist and be a directory
        // (the OS save dialog normally guarantees it, and this fires when the
        // directory vanished between confirm and write) AND the path must not
        // resolve inside the app's own data, log or config tree. The containment
        // predicate carries both arms, so there is one answer per destination
        // rather than a usable/unusable split the second arm could contradict.
        if let Err(refusal) = guard_destination(&target_path, &guarded) {
            tracing::error!(
                stage = "dest_check",
                error_kind = ?refusal,
                "note_export destination refused"
            );
            return Err(NoteExportError::InvalidDestination);
        }

        let blob = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(e) => {
                let io_kind_raw = e.kind();
                let mapped = match io_kind_raw {
                    std::io::ErrorKind::NotFound => NoteExportError::NoteNotFound,
                    _ => NoteExportError::Io {
                        io_error_kind: from_io_error_kind(io_kind_raw),
                    },
                };
                tracing::error!(
                    stage = "read_blob",
                    error_kind = note_export_error_kind(&mapped),
                    "note_export blob read failed"
                );
                return Err(mapped);
            }
        };
        // `decode_note` parameter order is (blob, note_uuid, items_key,
        // items_key_id) — note_uuid is the SECOND argument. The codec
        // emits its sub-cause via `tracing::debug!` internally; the host
        // adds a parallel non-distinguishing event (`protocol.md` §6.4).
        // Either format (myne-md/myne#432) — a single-note export is the same
        // no-lock-in escape hatch as the whole-vault one, one note at a time.
        let decrypted = myne_core::plugins::notes::decode::decode_note_any(
            &blob,
            &note_uuid_bytes,
            &items_key,
            &items_key_id,
        )
        .map_err(|_| {
            tracing::debug!(
                stage = "decode",
                outcome = "cannot_decrypt",
                "note_export decode returned CannotDecrypt"
            );
            NoteExportError::CannotDecrypt
        })?;
        // UTF-8 boundary at the command layer — mirror of `note_read`'s.
        // Validates in place (no copy); on failure the export writes
        // NOTHING: corruption is surfaced, not exported as a file of
        // garbage bytes claiming to be markdown.
        if std::str::from_utf8(&decrypted).is_err() {
            tracing::error!(
                stage = "utf8_check",
                error_kind = "InvalidPlaintextEncoding",
                "note_export post-AEAD plaintext is not valid UTF-8 — structural corruption suspected"
            );
            return Err(NoteExportError::InvalidPlaintextEncoding);
        }
        // Verbatim byte-for-byte write of the full decrypted plaintext
        // through the export-destination variant of the canonical
        // helper: same durability mechanics, randomized `create_new`
        // temp name, so a pre-existing user file shaped like a temp
        // sibling is never truncated (115-F1). The temp lives at the
        // user-chosen export destination, never inside the vault (TB3
        // egress exception; `src-tauri/AGENTS.md` "Atomic file
        // writes"). A returned error drops the partial temp on the way
        // out. `replace=false` rejects a pre-existing target BEFORE the
        // temp is created, so the existing file stays untouched.
        if let Err(e) = atomic_write::atomic_write_unclobbered(
            &target_path,
            &decrypted,
            /* replace = */ overwrite,
        ) {
            let mapped = match e.kind() {
                std::io::ErrorKind::AlreadyExists => NoteExportError::TargetAlreadyExists,
                other => NoteExportError::Io {
                    io_error_kind: from_io_error_kind(other),
                },
            };
            tracing::error!(
                stage = "atomic_write",
                error_kind = note_export_error_kind(&mapped),
                "note_export atomic_write failed"
            );
            return Err(mapped);
        }
        // mtime fidelity (SYNC-13): after the atomic rename, stamp the
        // exported file's modified time from the frontmatter `updated:`
        // field. Best-effort and structurally non-fatal — the export
        // already succeeded; absent/unparsable `updated:` keeps the
        // natural export time, and a set failure only warns (see
        // `export_mtime` module docs).
        super::export_mtime::apply_updated_mtime(&target_path, &decrypted);
        // Closure exit: `decrypted` (Zeroizing) drops, plaintext bytes
        // in RAM wipe. The on-disk copy is the user's deliberate egress.
        Ok(())
    })
    .await;
    let duration_ms = started.elapsed().as_millis() as u64;

    match join_result {
        Err(_join_err) => {
            tracing::error!(
                stage = "spawn_blocking_join",
                error_kind = "JoinFailure",
                "note_export read+decode+write panicked or runtime shutdown"
            );
            return Err(NoteExportError::JoinFailure);
        }
        Ok(Err(e)) => return Err(e),
        Ok(Ok(())) => {}
    }
    tracing::debug!(
        stage = "export_write",
        duration_ms = duration_ms,
        "note_export decrypt + verbatim atomic write succeeded"
    );

    drop(slot);

    tracing::debug!(stage = "success", event = "note_exported");
    Ok(())
}

/// Export one note as a standalone HTML document (note-export MYND-340)
/// — the no-attachments path. Unlike [`note_export_as_markdown`] (which
/// decrypts the note Rust-side and writes its verbatim plaintext), the
/// HTML projection is composed in the MAIN window (`emitStandaloneHtml`
/// — KaTeX / mermaid / highlight need a real WebView, the PDF-export
/// precedent), so this command receives the ALREADY-COMPOSED `html`
/// document string and writes it byte-for-byte to the user-chosen path
/// via the canonical export-destination atomic write — the deliberate
/// user-initiated plaintext egress across TB3 (the same posture and
/// `atomic_write_unclobbered` 115-F1 anti-clobber discipline as the
/// markdown export; egress sentence rides the OS save dialog title,
/// SYNC-6). Reuses [`NoteExportError`] (the verbatim-write error surface)
/// — the note-decrypt variants (`NoteNotFound` / `CannotDecrypt` /
/// `InvalidPlaintextEncoding` / `InvalidNoteId`) are simply never
/// produced on this string-write path.
///
/// **Overwrite consent travels explicitly:** `overwrite=false` maps the
/// pre-rename `AlreadyExists` to [`NoteExportError::TargetAlreadyExists`]
/// with the existing target untouched; `overwrite=true` (the OS dialog's
/// "Replace") replaces.
#[tauri::command]
pub async fn note_export_html<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    html: String,
    target_path: String,
    overwrite: bool,
) -> Result<(), NoteExportError> {
    note_export_text_to_path(
        state.inner(),
        html,
        PathBuf::from(target_path),
        overwrite,
        guarded_roots(&app),
    )
    .await
}

/// Inner — pure-and-testable helper of [`note_export_html`]. Writes an
/// already-composed text document (the HTML projection) verbatim to
/// `target_path` under the unlocked-slot gate, mirroring
/// [`note_export_with_dir`]'s destination-write discipline without the
/// note-read/decrypt steps (the projection is composed WebView-side).
pub(crate) async fn note_export_text_to_path(
    state: &VaultRuntimeState,
    document: String,
    target_path: PathBuf,
    overwrite: bool,
    guarded: Vec<Result<PathBuf, ()>>,
) -> Result<(), NoteExportError> {
    // Slot gate: export is an unlocked-session operation. The HTML body
    // was composed from a decrypted note, so a locked slot means a
    // routing bug — reject rather than write stale WebView state.
    let slot = state.slot_read_active().await;
    match &*slot {
        Slot::Unlocked(_) => {}
        Slot::Empty | Slot::Recovering { .. } | Slot::ImportSource { .. } => {
            tracing::debug!(
                stage = "slot_check",
                outcome = "vault_locked",
                "note_export_html rejected: slot is not Unlocked"
            );
            return Err(NoteExportError::VaultNotUnlocked);
        }
    }
    tracing::debug!(stage = "slot_check", outcome = "vault_unlocked");

    let document = Zeroizing::new(document);
    let started = Instant::now();
    let join_result = tokio::task::spawn_blocking(move || -> Result<(), NoteExportError> {
        if let Err(refusal) = guard_destination(&target_path, &guarded) {
            tracing::error!(
                stage = "dest_check",
                error_kind = ?refusal,
                "note_export_html destination refused"
            );
            return Err(NoteExportError::InvalidDestination);
        }
        if let Err(e) = atomic_write::atomic_write_unclobbered(
            &target_path,
            document.as_bytes(),
            /* replace = */ overwrite,
        ) {
            let mapped = match e.kind() {
                std::io::ErrorKind::AlreadyExists => NoteExportError::TargetAlreadyExists,
                other => NoteExportError::Io {
                    io_error_kind: from_io_error_kind(other),
                },
            };
            tracing::error!(
                stage = "atomic_write",
                error_kind = note_export_error_kind(&mapped),
                "note_export_html atomic_write failed"
            );
            return Err(mapped);
        }
        Ok(())
    })
    .await;
    let duration_ms = started.elapsed().as_millis() as u64;

    match join_result {
        Err(_join_err) => {
            tracing::error!(
                stage = "spawn_blocking_join",
                error_kind = "JoinFailure",
                "note_export_html write panicked or runtime shutdown"
            );
            return Err(NoteExportError::JoinFailure);
        }
        Ok(Err(e)) => return Err(e),
        Ok(Ok(())) => {}
    }
    drop(slot);
    tracing::debug!(
        stage = "export_write",
        duration_ms = duration_ms,
        event = "note_exported",
        "note_export_html verbatim atomic write succeeded"
    );
    Ok(())
}

/// Static-string label for [`NoteExportError`] variants — same
/// drift-detector discipline as [`note_create_error_kind`] /
/// [`note_read_error_kind`]. A new variant compile-fails this match.
fn note_export_error_kind(e: &NoteExportError) -> &'static str {
    match e {
        NoteExportError::VaultNotUnlocked => "VaultNotUnlocked",
        NoteExportError::InvalidNoteId => "InvalidNoteId",
        NoteExportError::NoteNotFound => "NoteNotFound",
        NoteExportError::CannotDecrypt => "CannotDecrypt",
        NoteExportError::InvalidPlaintextEncoding => "InvalidPlaintextEncoding",
        NoteExportError::InvalidDestination => "InvalidDestination",
        NoteExportError::TargetAlreadyExists => "TargetAlreadyExists",
        NoteExportError::Io { .. } => "Io",
        NoteExportError::JoinFailure => "JoinFailure",
    }
}

/// Export one note WITH its referenced attachments, side-by-side, into
/// a user-chosen directory (MYND-115 task 4) — the opt-in
/// attachments-included export and the first attachment-plaintext-to-
/// disk path. Returns the number of attachment files written.
///
/// **One command writes BOTH the note and its attachments** (signature
/// `note_export_attachments(note_id, target_dir, note_filename,
/// overwrite)` rather than a two-command attachments-then-note
/// composition): the note's embeds must be rewritten to the FINAL
/// (collision-suffixed) attachment filenames, so the name map and the
/// note write are one atomic unit of intent — splitting them across two
/// IPC round-trips would force the map through the WebView and invite
/// drift between what landed and what the note references. The UI
/// computes `note_filename` from the OS save dialog; `overwrite`
/// governs the NOTE file only (SYNC-2 — the dialog's "Replace" is the
/// consent source). Attachment files are NEVER overwritten: collisions
/// (with pre-existing files or between attachments) deterministically
/// retry with `" (1)"`, `" (2)"`, … suffixes before the extension.
///
/// **The sanctioned export transform** (`markdown-dialect.md` §6,
/// export side): each canonical form-C embed `![[att:<id>|name]]` in
/// the EXPORTED copy is rewritten to `![[<final-filename>]]` — the
/// inverse of the importer's form-C rewrite (which turns
/// `![[image.png]]` into form C), so import → export → import
/// round-trips. (Refs the importer ingested from markdown-image form
/// `![](img.png)` converge to the wikilink form rather than
/// byte-reverting — convergent, not byte-inverse; dialect §6.) Every byte outside the rewritten embed spans is
/// preserved; a note with no embeds exports byte-verbatim. The vault's
/// stored blob is NEVER modified.
///
/// **All-or-nothing:** every referenced attachment is catalog-resolved
/// and decrypted in memory BEFORE the first byte lands at the
/// destination — a missing/corrupt attachment (or the `overwrite=false`
/// note-target rejection) writes nothing. A residual write-phase IO
/// failure best-effort-removes the files this invocation created.
#[tauri::command]
pub async fn note_export_attachments<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    note_id: String,
    target_dir: String,
    note_filename: String,
    overwrite: bool,
) -> Result<usize, NoteExportAttachmentsError> {
    let vault_root =
        paths::active_vault_root_io(&app, state.active_vault_id().await).map_err(|e| {
            let io_kind = from_io_error_kind(e.kind());
            tracing::error!(
                stage = "vault_root",
                error_kind = "Io",
                io_failure_kind = ?io_kind,
                "note_export_attachments vault root resolution failed"
            );
            NoteExportAttachmentsError::Io {
                io_error_kind: io_kind,
            }
        })?;
    note_export_attachments_with_root(
        vault_root,
        state.inner(),
        note_id,
        PathBuf::from(target_dir),
        note_filename,
        overwrite,
        guarded_roots(&app),
    )
    .await
}

/// One decrypted-and-validated attachment held in memory between the
/// pre-write validation pass and the write pass.
struct PendingAttachment {
    /// 64-char lowercase-hex attachment-id (the rewrite-map key).
    id: String,
    /// Sanitized export filename (catalog display name, made path- and
    /// embed-grammar-safe).
    filename: String,
    /// Decrypted file bytes — `Zeroizing`, wiped on drop.
    bytes: zeroize::Zeroizing<Vec<u8>>,
}

/// Inner — pure-and-testable helper of [`note_export_attachments`].
/// Takes the vault root + destination directly so tests exercise the
/// full pipeline under a `ScopedTempDir` without a Tauri runtime.
pub(crate) async fn note_export_attachments_with_root(
    vault_root: PathBuf,
    state: &VaultRuntimeState,
    note_id: String,
    target_dir: PathBuf,
    note_filename: String,
    overwrite: bool,
    guarded: Vec<Result<PathBuf, ()>>,
) -> Result<usize, NoteExportAttachmentsError> {
    note_export_attachments_common(
        vault_root,
        state,
        note_id,
        target_dir,
        note_filename,
        overwrite,
        guarded,
        ExportAttachmentSource::Note,
        ExportAttachmentKind::Markdown,
    )
    .await
}

/// Which artifact an attachment export writes. The catalog resolution,
/// per-attachment decrypt, suffix-dedup, all-or-nothing gate and rollback are
/// identical; only the reference source, the final rewrite and the labels differ.
#[derive(Clone, Copy)]
enum ExportAttachmentKind {
    Markdown,
    Html,
}

impl ExportAttachmentKind {
    fn label(self) -> &'static str {
        match self {
            Self::Markdown => "note_export_attachments",
            Self::Html => "note_export_html_attachments",
        }
    }

    fn success_event(self) -> &'static str {
        match self {
            Self::Markdown => "note_exported_with_attachments",
            Self::Html => "note_exported_html_with_attachments",
        }
    }
}

/// Where the referenced attachment ids come from: the stored note body, or the
/// composed HTML document handed over by the WebView.
enum ExportAttachmentSource {
    Note,
    Html(Zeroizing<String>),
}

/// The artifact whose embed/src references are rewritten after its sidecars are
/// written. Kept alive across the write pass so the Zeroizing source wipes only
/// on closure exit.
enum ExportAttachmentBody {
    Note(Zeroizing<Vec<u8>>),
    Html(Zeroizing<String>),
}

/// Shared body of [`note_export_attachments_with_root`] and
/// [`note_export_html_attachments_with_root`].
#[allow(clippy::too_many_arguments)]
async fn note_export_attachments_common(
    vault_root: PathBuf,
    state: &VaultRuntimeState,
    note_id: String,
    target_dir: PathBuf,
    note_filename: String,
    overwrite: bool,
    guarded: Vec<Result<PathBuf, ()>>,
    source: ExportAttachmentSource,
    kind: ExportAttachmentKind,
) -> Result<usize, NoteExportAttachmentsError> {
    // Strict-parse FIRST — before any path concatenation or fs touch
    // (same discipline as `note_export_with_dir`).
    let note_id = NoteId::parse(&note_id).map_err(|cause| {
        tracing::debug!(
            stage = ?cause,
            export_kind = kind.label(),
            "note_id strict-parse failed",
        );
        NoteExportAttachmentsError::InvalidNoteId
    })?;
    let note_uuid_bytes = *note_id.as_uuid().as_bytes();
    // Bug-canary: the UI derives `note_filename` from the OS save
    // dialog's final path component — anything traversal-shaped is a
    // frontend regression, rejected (never sanitized) host-side.
    if note_filename.is_empty()
        || note_filename == "."
        || note_filename == ".."
        || note_filename
            .chars()
            .any(|c| c == '/' || c == '\\' || c.is_control())
    {
        tracing::error!(
            stage = "note_filename_check",
            error_kind = "InvalidNoteFilename",
            export_kind = kind.label(),
            "rejected a non-bare note filename",
        );
        return Err(NoteExportAttachmentsError::InvalidNoteFilename);
    }
    tracing::debug!(stage = "note_id_parse", outcome = "ok");

    // Slot guard — note decrypt needs `items_key`; the catalog KEK
    // derivation needs `root_key`. `hold_unlocked_attachment_material`
    // clones all three out of `Slot::Unlocked` under the read guard,
    // which is held across `spawn_blocking` for `vault_lock` fair
    // queueing (the `note_read` / `attachment_import` pattern).
    let Some((slot_guard, items_key, items_key_id, shared)) =
        state.hold_unlocked_attachment_material().await
    else {
        tracing::debug!(
            stage = "slot_check",
            outcome = "vault_locked",
            export_kind = kind.label(),
            "rejected: slot is not Unlocked",
        );
        return Err(NoteExportAttachmentsError::VaultNotUnlocked);
    };
    tracing::debug!(stage = "slot_check", outcome = "vault_unlocked");

    let started = Instant::now();
    let join_result =
        tokio::task::spawn_blocking(move || -> Result<usize, NoteExportAttachmentsError> {
            // (1) Destination validation, and it is TWO questions rather than
            //     one. The directory must still exist, because these exporters
            //     write INTO it and never create it, and the containment
            //     predicate answers a different question (whose parent is it
            //     inside), so it accepts a directory that does not exist yet the
            //     way the vault-tree export does. Keep both arms.
            if !target_dir.is_dir() {
                tracing::error!(
                    stage = "dest_check",
                    error_kind = "InvalidDestination",
                    export_kind = kind.label(),
                    "destination missing or not a directory",
                );
                return Err(NoteExportAttachmentsError::InvalidDestination);
            }
            if let Err(refusal) = guard_destination(&target_dir, &guarded) {
                tracing::error!(
                    stage = "dest_check",
                    error_kind = ?refusal,
                    export_kind = kind.label(),
                    "destination refused",
                );
                return Err(NoteExportAttachmentsError::InvalidDestination);
            }

            // (2) Resolve the referenced ids (document order) and keep the
            //     artifact that the §6 rewrite will transform.
            let (unique_ids, body) = match source {
                ExportAttachmentSource::Note => {
                    // Read + decrypt + UTF-8-check the NOTE (mirror of
                    // `note_export_with_dir`).
                    let note_path = vault_root
                        .join("notes")
                        .join(format!("{}.myn", uuid::Uuid::from_bytes(note_uuid_bytes)));
                    let blob = match std::fs::read(&note_path) {
                        Ok(bytes) => bytes,
                        Err(e) => {
                            let mapped = match e.kind() {
                                std::io::ErrorKind::NotFound => {
                                    NoteExportAttachmentsError::NoteNotFound
                                }
                                other => NoteExportAttachmentsError::Io {
                                    io_error_kind: from_io_error_kind(other),
                                },
                            };
                            tracing::error!(
                                stage = "read_blob",
                                error_kind = note_export_attachments_error_kind(&mapped),
                                export_kind = kind.label(),
                                "note blob read failed",
                            );
                            return Err(mapped);
                        }
                    };
                    let decrypted = myne_core::plugins::notes::decode::decode_note_any(
                        &blob,
                        &note_uuid_bytes,
                        &items_key,
                        &items_key_id,
                    )
                    .map_err(|_| {
                        tracing::debug!(
                            stage = "decode",
                            outcome = "cannot_decrypt",
                            export_kind = kind.label(),
                            "decode returned CannotDecrypt",
                        );
                        NoteExportAttachmentsError::CannotDecrypt
                    })?;
                    let Ok(plaintext) = std::str::from_utf8(&decrypted) else {
                        tracing::error!(
                            stage = "utf8_check",
                            error_kind = "InvalidPlaintextEncoding",
                            export_kind = kind.label(),
                            "post-AEAD plaintext is not valid UTF-8",
                        );
                        return Err(NoteExportAttachmentsError::InvalidPlaintextEncoding);
                    };

                    // Locate the canonical form-C embeds and reduce to unique
                    // ids by FIRST appearance — the deterministic
                    // processing/naming order.
                    let unique_ids: Vec<String> = {
                        let spans = crate::plugins::attachments::reconcile::extract_att_embed_spans(
                            plaintext,
                        );
                        let mut seen = std::collections::HashSet::new();
                        spans
                            .iter()
                            .filter(|span| seen.insert(span.id))
                            .map(|span| span.id.to_string())
                            .collect()
                    };
                    (unique_ids, ExportAttachmentBody::Note(decrypted))
                }
                ExportAttachmentSource::Html(html) => {
                    // The image attachments the COMPOSED HTML references, in
                    // document order (the deterministic naming order).
                    let unique_ids = html_referenced_attachment_ids(&html);
                    (unique_ids, ExportAttachmentBody::Html(html))
                }
            };

            // (3) Pre-write validation pass: catalog-resolve AND decrypt
            //     EVERY referenced attachment in memory before any write —
            //     the all-or-nothing gate (a missing/corrupt attachment
            //     fails the export with the destination untouched). Skipped
            //     entirely when there are no references (no vault.meta /
            //     catalog read on that path).
            let mut pending: Vec<PendingAttachment> = Vec::with_capacity(unique_ids.len());
            if !unique_ids.is_empty() {
                use crate::plugins::attachments::blocking_reads::load_catalog_for_export;
                use crate::plugins::attachments::commands::{hex_decode_id, CatalogLoadError};
                let catalog =
                    load_catalog_for_export(&vault_root, &shared).map_err(|e| match e {
                        CatalogLoadError::InvalidVaultMeta => {
                            tracing::error!(
                                stage = "read_meta",
                                error_kind = "InvalidVaultMeta",
                                export_kind = kind.label(),
                                "vault.meta parse failed",
                            );
                            NoteExportAttachmentsError::InvalidVaultMeta
                        }
                        CatalogLoadError::MetaIo(io_kind) => {
                            tracing::error!(
                                stage = "read_meta",
                                error_kind = "Io",
                                io_failure_kind = ?io_kind,
                                export_kind = kind.label(),
                                "vault.meta read failed",
                            );
                            NoteExportAttachmentsError::Io {
                                io_error_kind: io_kind,
                            }
                        }
                        CatalogLoadError::CatalogIo(io_kind) => {
                            tracing::error!(
                                stage = "read_catalog",
                                error_kind = "Io",
                                io_failure_kind = ?io_kind,
                                export_kind = kind.label(),
                                "catalog read failed",
                            );
                            NoteExportAttachmentsError::Io {
                                io_error_kind: io_kind,
                            }
                        }
                    })?;

                for id_hex in &unique_ids {
                    let Some(meta) = catalog.entries.get(id_hex) else {
                        tracing::error!(
                            stage = "catalog_lookup",
                            error_kind = "AttachmentMissing",
                            export_kind = kind.label(),
                            "referenced id absent from catalog",
                        );
                        return Err(NoteExportAttachmentsError::AttachmentMissing);
                    };
                    // The span scanner only yields 64-lowercase-hex ids, so
                    // this decode is structurally infallible; the defensive
                    // mapping keeps the closed surface if that ever drifts.
                    let Some(id_bytes) = hex_decode_id(id_hex) else {
                        return Err(NoteExportAttachmentsError::AttachmentMissing);
                    };
                    let blob = match std::fs::read(vault_root.join("attachments").join(id_hex)) {
                        Ok(bytes) => bytes,
                        Err(e) => {
                            let mapped = match e.kind() {
                                std::io::ErrorKind::NotFound => {
                                    NoteExportAttachmentsError::AttachmentMissing
                                }
                                other => NoteExportAttachmentsError::Io {
                                    io_error_kind: from_io_error_kind(other),
                                },
                            };
                            tracing::error!(
                                stage = "read_attachment_blob",
                                error_kind = note_export_attachments_error_kind(&mapped),
                                export_kind = kind.label(),
                                "attachment blob read failed",
                            );
                            return Err(mapped);
                        }
                    };
                    let bytes = protocol::decode_attachment_blob(
                        &blob,
                        &id_bytes,
                        meta.content_type.as_bytes(),
                        &items_key,
                        &items_key_id,
                    )
                    .map_err(|_| {
                        tracing::error!(
                            stage = "decode_attachment",
                            error_kind = "AttachmentCorrupt",
                            export_kind = kind.label(),
                            "attachment blob failed to decrypt",
                        );
                        NoteExportAttachmentsError::AttachmentCorrupt
                    })?;
                    pending.push(PendingAttachment {
                        id: id_hex.clone(),
                        filename: sanitize_export_component(&meta.filename, "attachment"),
                        bytes,
                    });
                }
            }

            // (4) Target overwrite pre-check (SYNC-2) — BEFORE any write, so
            //     `overwrite=false` + an existing artifact rejects with the
            //     destination untouched. (The final
            //     `atomic_write(replace=overwrite)` still guards the race.)
            let note_target = target_dir.join(&note_filename);
            if !overwrite && note_target.exists() {
                tracing::debug!(
                    stage = "note_target_check",
                    error_kind = "TargetAlreadyExists",
                    export_kind = kind.label(),
                    "target exists and overwrite consent is absent",
                );
                return Err(NoteExportAttachmentsError::TargetAlreadyExists);
            }

            // (5) Write the sidecars with deterministic suffix-dedup.
            //     `atomic_write_unclobbered(replace=false)` is the collision
            //     oracle for PRE-EXISTING files; `assigned` covers names
            //     taken earlier in this run plus the artifact's own filename
            //     (so an attachment can never occupy the name the artifact is
            //     about to take — `replace=overwrite` on the final write
            //     would otherwise clobber it). The unclobbered variant's
            //     randomized `create_new` temps also make the temp-vs-
            //     final-name collision structurally impossible (115-F1
            //     variant 2: an attachment finally named `x.png.tmp`
            //     written before its `x.png` sibling used to be destroyed
            //     by the later write's fixed-name temp).
            let mut written: Vec<PathBuf> = Vec::new();
            let mut final_names: std::collections::HashMap<String, String> =
                std::collections::HashMap::with_capacity(pending.len());
            let mut assigned: std::collections::HashSet<String> = std::collections::HashSet::new();
            assigned.insert(note_filename.clone());
            for p in &pending {
                let mut n: u32 = 0;
                let final_name = loop {
                    if n > DEDUP_RETRY_CAP {
                        // Pathological collision flood — bail closed.
                        rollback_written_exports(&written);
                        tracing::error!(
                            stage = "attachment_write",
                            error_kind = "Io",
                            export_kind = kind.label(),
                            "exceeded the suffix-dedup retry cap",
                        );
                        return Err(NoteExportAttachmentsError::Io {
                            io_error_kind: crate::io_failure_kind::IoFailureKind::Other,
                        });
                    }
                    let candidate = if n == 0 {
                        p.filename.clone()
                    } else {
                        suffixed_filename(&p.filename, n)
                    };
                    if assigned.contains(&candidate) {
                        n += 1;
                        continue;
                    }
                    match atomic_write::atomic_write_unclobbered(
                        &target_dir.join(&candidate),
                        &p.bytes,
                        /* replace = */ false,
                    ) {
                        Ok(()) => break candidate,
                        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => n += 1,
                        Err(e) => {
                            rollback_written_exports(&written);
                            let io_kind = from_io_error_kind(e.kind());
                            tracing::error!(
                                stage = "attachment_write",
                                error_kind = "Io",
                                io_failure_kind = ?io_kind,
                                export_kind = kind.label(),
                                "attachment write failed",
                            );
                            return Err(NoteExportAttachmentsError::Io {
                                io_error_kind: io_kind,
                            });
                        }
                    }
                };
                written.push(target_dir.join(&final_name));
                assigned.insert(final_name.clone());
                final_names.insert(p.id.clone(), final_name);
            }

            // (6) The sanctioned export transform: splice each embed span to
            //     `![[<final-filename>]]` (markdown), or rewrite each
            //     `attachment://<id>` src to its final relative sidecar name
            //     (HTML). Every byte outside the rewritten tokens is preserved.
            let rewritten: Zeroizing<String> = match body {
                ExportAttachmentBody::Note(decrypted) => {
                    let plaintext = std::str::from_utf8(&decrypted)
                        .expect("note plaintext was UTF-8 checked before catalog read");
                    let spans =
                        crate::plugins::attachments::reconcile::extract_att_embed_spans(plaintext);
                    Zeroizing::new(rewrite_embeds_to_final_names(
                        plaintext,
                        &spans,
                        &final_names,
                    ))
                }
                ExportAttachmentBody::Html(html) => {
                    Zeroizing::new(rewrite_html_attachment_srcs(&html, &final_names))
                }
            };
            if let Err(e) = atomic_write::atomic_write_unclobbered(
                &note_target,
                rewritten.as_bytes(),
                /* replace = */ overwrite,
            ) {
                rollback_written_exports(&written);
                let mapped = match e.kind() {
                    std::io::ErrorKind::AlreadyExists => {
                        NoteExportAttachmentsError::TargetAlreadyExists
                    }
                    other => NoteExportAttachmentsError::Io {
                        io_error_kind: from_io_error_kind(other),
                    },
                };
                tracing::error!(
                    stage = "note_write",
                    error_kind = note_export_attachments_error_kind(&mapped),
                    export_kind = kind.label(),
                    "write failed",
                );
                return Err(mapped);
            }

            // (7) mtime fidelity (SYNC-13) — the markdown note's FM block is
            //     untouched by the embed rewrite, so the rewritten bytes carry
            //     the same `updated:`. Best-effort, structurally non-fatal. The
            //     HTML arm carries no note FM and has no mtime to preserve.
            if matches!(kind, ExportAttachmentKind::Markdown) {
                super::export_mtime::apply_updated_mtime(&note_target, rewritten.as_bytes());
            }

            // Closure exit: `body`, `pending` bytes, and `rewritten` (all
            // Zeroizing) drop and wipe. The on-disk copies are the user's
            // deliberate egress.
            Ok(written.len())
        })
        .await;
    let duration_ms = started.elapsed().as_millis() as u64;

    let attachment_count = match join_result {
        Err(_join_err) => {
            tracing::error!(
                stage = "spawn_blocking_join",
                error_kind = "JoinFailure",
                export_kind = kind.label(),
                "worker panicked or runtime shutdown",
            );
            return Err(NoteExportAttachmentsError::JoinFailure);
        }
        Ok(Err(e)) => return Err(e),
        Ok(Ok(count)) => count,
    };
    drop(slot_guard);

    // Counts-only success event — no path, no note_id, no filenames.
    tracing::debug!(
        stage = "success",
        event = kind.success_event(),
        attachment_count = attachment_count,
        duration_ms = duration_ms,
    );
    Ok(attachment_count)
}

/// Export one note as a standalone HTML document WITH its image
/// attachments as relative sidecar files (note-export MYND-340 task 3)
/// — the HTML projection's arm of the opt-in attachments-included
/// export, mirroring [`note_export_attachments`] exactly (catalog
/// resolution, per-attachment decrypt, deterministic suffix-dedup,
/// all-or-nothing, best-effort rollback) and differing only in the
/// artifact: it writes the COMPOSED HTML document (passed from the main
/// window, the PDF-export precedent) with each `attachment://<id>`
/// `<img src>` rewritten to its final relative sidecar filename — the
/// HTML arm of the `markdown-dialect.md` §6 sanctioned export transform
/// (no new §6 entry; HTML joins the existing inverse-of-MYND-52 class).
///
/// Only the attachments the COMPOSED HTML actually references
/// (`attachment://<id>` — the emitter inlines image embeds as `<img>`,
/// while non-image embeds render as in-document placeholders, never
/// `attachment://`) are resolved and written, so every sidecar is
/// referenced and the §6 remap covers every written file. The note's
/// stored blob is never modified.
///
/// `note_filename` is the bare `.html` filename from the OS save dialog;
/// `overwrite` governs the HTML file only (the dialog's "Replace"
/// consent, SYNC-2). Returns the number of sidecar files written. Shares
/// the [`NoteExportAttachmentsError`] surface (identical failure modes).
#[tauri::command]
pub async fn note_export_html_attachments<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    note_id: String,
    html: String,
    target_dir: String,
    note_filename: String,
    overwrite: bool,
) -> Result<usize, NoteExportAttachmentsError> {
    let vault_root =
        paths::active_vault_root_io(&app, state.active_vault_id().await).map_err(|e| {
            let io_kind = from_io_error_kind(e.kind());
            tracing::error!(
                stage = "vault_root",
                error_kind = "Io",
                io_failure_kind = ?io_kind,
                "note_export_html_attachments vault root resolution failed"
            );
            NoteExportAttachmentsError::Io {
                io_error_kind: io_kind,
            }
        })?;
    note_export_html_attachments_with_root(
        vault_root,
        state.inner(),
        note_id,
        html,
        PathBuf::from(target_dir),
        note_filename,
        overwrite,
        guarded_roots(&app),
    )
    .await
}

/// The lowercase-hex `attachment://<id>` ids referenced in a composed
/// HTML document, in FIRST-appearance order (the deterministic
/// naming/dedup order, mirroring the markdown export's document-order
/// span scan). Only 64-char lowercase-hex runs are accepted — the exact
/// shape the export emitter writes (`canonicalAttachmentUrl(id)`; the
/// platform-aware runtime form never reaches this scan — MYND-519).
fn html_referenced_attachment_ids(html: &str) -> Vec<String> {
    const PREFIX: &str = "attachment://";
    let mut ids: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut rest = html;
    while let Some(pos) = rest.find(PREFIX) {
        let after = &rest[pos + PREFIX.len()..];
        let run: String = after
            .chars()
            .take_while(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            .collect();
        if run.len() == 64 && seen.insert(run.clone()) {
            ids.push(run);
        }
        // Advance past one CHARACTER of the trailer, not one byte (myne#306).
        //
        // The loop has to move to avoid spinning on a malformed (non-hex)
        // `attachment://` occurrence, and it used to do that with `&after[1..]`.
        // `after` begins on a char boundary — the prefix is ASCII — but the
        // character there need not be one byte, and slicing mid-character
        // panics. A note that merely CONTAINS the text `attachment://` followed
        // by any non-ASCII character (`attachment://…`, `attachment://画像`)
        // therefore killed the whole HTML-with-images export: the panic became a
        // `JoinFailure` whose message says "try again", and every retry failed
        // the same way. The plain-HTML arm never reaches this scanner, so the
        // note exported fine one way and never the other.
        //
        // `char_indices().nth(1)` is the boundary-safe step, and it is what the
        // twin this comment used to claim parity with already had by accident
        // (`export_naming::rewrite_html_attachment_srcs` advances by a count of
        // ASCII hex digits). `None` means `after` held at most one character, so
        // there is nothing left to scan.
        rest = after
            .char_indices()
            .nth(1)
            .map_or("", |(byte_idx, _)| &after[byte_idx..]);
    }
    ids
}

/// Inner — pure-and-testable helper of [`note_export_html_attachments`].
/// Takes the vault root + destination directly so tests exercise the
/// full pipeline under a `ScopedTempDir` without a Tauri runtime
/// (a thin wrapper over the shared attachment-export pipeline).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn note_export_html_attachments_with_root(
    vault_root: PathBuf,
    state: &VaultRuntimeState,
    note_id: String,
    html: String,
    target_dir: PathBuf,
    note_filename: String,
    overwrite: bool,
    guarded: Vec<Result<PathBuf, ()>>,
) -> Result<usize, NoteExportAttachmentsError> {
    note_export_attachments_common(
        vault_root,
        state,
        note_id,
        target_dir,
        note_filename,
        overwrite,
        guarded,
        ExportAttachmentSource::Html(Zeroizing::new(html)),
        ExportAttachmentKind::Html,
    )
    .await
}

/// Best-effort rollback of the attachment files THIS invocation
/// created (never pre-existing ones — only paths that came out of a
/// successful `atomic_write(replace=false)` above). Unlink failures
/// only warn: the export is already failing with the real error.
fn rollback_written_exports(written: &[PathBuf]) {
    for path in written {
        if let Err(e) = std::fs::remove_file(path) {
            let io_kind = from_io_error_kind(e.kind());
            tracing::warn!(
                stage = "export_rollback",
                io_failure_kind = ?io_kind,
                "note_export_attachments rollback unlink failed (best-effort)"
            );
        }
    }
}

/// Static-string label for [`NoteExportAttachmentsError`] variants —
/// same drift-detector discipline as [`note_export_error_kind`].
fn note_export_attachments_error_kind(e: &NoteExportAttachmentsError) -> &'static str {
    match e {
        NoteExportAttachmentsError::VaultNotUnlocked => "VaultNotUnlocked",
        NoteExportAttachmentsError::InvalidNoteId => "InvalidNoteId",
        NoteExportAttachmentsError::InvalidNoteFilename => "InvalidNoteFilename",
        NoteExportAttachmentsError::NoteNotFound => "NoteNotFound",
        NoteExportAttachmentsError::CannotDecrypt => "CannotDecrypt",
        NoteExportAttachmentsError::InvalidPlaintextEncoding => "InvalidPlaintextEncoding",
        NoteExportAttachmentsError::InvalidVaultMeta => "InvalidVaultMeta",
        NoteExportAttachmentsError::InvalidDestination => "InvalidDestination",
        NoteExportAttachmentsError::TargetAlreadyExists => "TargetAlreadyExists",
        NoteExportAttachmentsError::AttachmentMissing => "AttachmentMissing",
        NoteExportAttachmentsError::AttachmentCorrupt => "AttachmentCorrupt",
        NoteExportAttachmentsError::Io { .. } => "Io",
        NoteExportAttachmentsError::JoinFailure => "JoinFailure",
    }
}

/// Force-capture a snapshot of a note's CURRENT on-disk `.myn` (MYND-96
/// on-close / vault-lock flush, SYNC-3). Unlike the `note_update` hook (which
/// snapshots the OLD pre-overwrite content, gated by the window), this is the
/// **force** entry point: it bypasses the coalescing gate so the last active
/// state is recorded when an editor closes or the vault locks. Best-effort —
/// returns the snapshot-failed warning bool. A missing `.myn` is a no-op
/// (returns `false`). Reuses `capture_snapshot_best_effort`, so it shares the
/// same atomic-write + durability + eager-prune path.
fn flush_snapshot_for_note(notes_dir: &std::path::Path, note_uuid: &str, now_ms: u64) -> bool {
    let path = notes_dir.join(format!("{note_uuid}.myn"));
    let blob = match std::fs::read(&path) {
        Ok(b) => b,
        Err(_) => return false, // nothing on disk to flush
    };
    match notes_dir.parent() {
        Some(vault_root) => myne_core::snapshot_store::capture_snapshot_best_effort(
            vault_root, note_uuid, &blob, now_ms, /* force = */ true,
        ),
        None => true,
    }
}

/// Inner, testable core of [`note_snapshot_flush`]. Returns the snapshot-failed
/// warning bool (the #[command] wrapper turns it into a non-blocking event).
/// Takes its host seam, like [`note_create_with_dir`] / [`note_update_with_dir`]
/// beside it, so the wall clock comes from `HostCtx` rather than a direct
/// `SystemTime::now()`.
pub(crate) async fn note_snapshot_flush_with_dir(
    notes_dir: PathBuf,
    state: &VaultRuntimeState,
    note_id: String,
    host: &dyn HostCtx,
) -> Result<bool, NoteUpdateError> {
    let note_id = NoteId::parse(&note_id).map_err(|cause| {
        tracing::debug!(stage = ?cause, "note_snapshot_flush note_id strict-parse failed");
        NoteUpdateError::InvalidNoteId
    })?;

    // Slot read guard held across spawn_blocking — same fair-queue discipline as
    // note_update. Flush copies the sealed `.myn` verbatim, so it needs no
    // `items_key` clone (no decryption).
    let slot = state.slot_read_active().await;
    match &*slot {
        Slot::Unlocked(_) => {}
        Slot::Empty | Slot::Recovering { .. } | Slot::ImportSource { .. } => {
            return Err(NoteUpdateError::VaultNotUnlocked);
        }
    }

    let note_uuid_str = note_id.as_uuid().to_string();
    let now_ms = host.now_unix_millis();
    let warning = tokio::task::spawn_blocking(move || {
        flush_snapshot_for_note(&notes_dir, &note_uuid_str, now_ms)
    })
    .await
    .map_err(|_| NoteUpdateError::JoinFailure)?;

    drop(slot);
    Ok(warning)
}

/// `note_snapshot_flush` — force-capture a snapshot of the open note's current
/// state, bypassing the coalescing window (MYND-96, SYNC-3). Best-effort: a
/// snapshot failure surfaces the non-blocking `snapshot://write-failed` event;
/// the IPC return stays `Result<(), NoteUpdateError>`.
///
/// **No production caller (myne#389 item B).** This doc used to say "the
/// frontend calls this from its close/lock flush path (paired with the autosave
/// flush-on-blur/close already in place)", which was not true and is the kind of
/// claim that costs a reviewer an hour: `src/lib/flush-chain.ts` is the single
/// shared close/lock flush path and enumerates its writers, and this is not
/// among them. The only invokers are three E2E files
/// (`snapshots-restore.e2e.ts`, `version-diff.e2e.ts`,
/// `capture/userguide.capture.ts`), which reach it through the production ACL
/// from the page seat.
///
/// **The grant is kept deliberately, and that is a decision rather than an
/// oversight.** Moving it to a test-only seat is possible — the shape exists
/// (`permissions/pdf-export/default.toml`'s second `[[set]]`, and the
/// runtime `app.add_capability` in `plugins::local_inference`) — but it would
/// mean the E2E suite exercising a DIFFERENT capability set than the shipped
/// binary, and the capability set is precisely the thing those scenarios are
/// there to exercise. The command itself is a weak primitive to hold: it writes
/// an encrypted snapshot of a note the caller already has open, behind the
/// `Slot::Unlocked` gate — no read, no egress, no delete.
///
/// **What is genuinely unresolved** is whether the close/lock flush was meant
/// to call this at all. If it was, the step belongs in `FlushChainSteps`
/// *after* `flushAll` — a snapshot of an unflushed body is a snapshot of the
/// wrong bytes — and that is a behaviour change with its own issue, not a
/// silent addition here.
#[tauri::command]
pub async fn note_snapshot_flush<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    note_id: String,
) -> Result<(), NoteUpdateError> {
    let notes_dir =
        paths::notes_dir_for(&app, state.active_vault_id().await).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotADirectory | std::io::ErrorKind::AlreadyExists => {
                NoteUpdateError::NotesDirNotADirectory
            }
            other => NoteUpdateError::Io {
                io_error_kind: from_io_error_kind(other),
            },
        })?;
    let warning = note_snapshot_flush_with_dir(
        notes_dir,
        state.inner(),
        note_id.clone(),
        &myne_core::host::tauri_host::TauriHost::new(app.clone()),
    )
    .await?;
    if warning {
        let _ = app.emit(SNAPSHOT_WRITE_FAILED_EVENT, &note_id);
    }
    Ok(())
}

// The authoritative attachment-reference scan (`collect_referenced_attachment_ids`
// + `ReferencedScanError`) moved to `myne_core::plugins::attachments::ref_scan`
// alongside the `attachment_unused_list` / `attachment_clean_unused` cores that
// consume it (shared desktop↔mobile). It depends only on `protocol::decode_note`,
// the core note enumerator, and the shared embed tokenizer.

/// `note_search` — `Slot::Unlocked`-gated full-text search over the live
/// in-RAM index. The IPC wrapper only; the ranking core is shared.
///
/// `pass` names one ranked pass (`exact` / `folded`) for a caller that filters
/// the hits itself: a discarded exact hit must not suppress the folded pass
/// (myne-md/myne#170). Omitted, the exact-then-folded rule of
/// `note_search_core` applies unchanged.
#[tauri::command]
pub async fn note_search(
    state: tauri::State<'_, VaultRuntimeState>,
    search: tauri::State<'_, SearchIndexState>,
    query: String,
    pass: Option<String>,
) -> Result<Vec<SearchResult>, ()> {
    // Infallible in practice (the gate yields an empty vec, not an error, when
    // not unlocked; `query` is infallible). The `Result` is only here because
    // Tauri requires reference-taking async commands to return one; the `Err`
    // arm is never produced.
    let hits = match pass.as_deref() {
        Some("exact") => {
            note_search_pass_core(state.inner(), search.inner(), &query, SearchPass::Exact).await
        }
        Some("folded") => {
            note_search_pass_core(state.inner(), search.inner(), &query, SearchPass::Folded).await
        }
        _ => note_search_core(state.inner(), search.inner(), &query).await,
    };
    Ok(hits)
}

// The search result shape, the cap and the ranking core moved to
// `myne_core::plugins::notes::search_sync_core` with the index lifecycle
// (phase3-web-client tasks 14 + 83) — none of it is desktop-specific, and a web
// client with a populated index and no way to query it would have been the
// obvious half of the port to leave behind. Re-exported so the `#[tauri::command]`
// wrapper below and every existing consumer keep their paths.
pub use myne_core::plugins::notes::search_sync_core::{note_search_core, SearchResult};
use myne_core::plugins::notes::search_sync_core::{note_search_pass_core, SearchPass};
// Read only by the cap test below; the production cap lives in the core.
#[cfg(test)]
use myne_core::plugins::notes::search_sync_core::NOTE_SEARCH_RESULT_CAP;

#[cfg(test)]
#[path = "desktop_commands_tests.rs"]
mod tests;
