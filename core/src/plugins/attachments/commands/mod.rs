// SPDX-License-Identifier: AGPL-3.0-only
//! `attachments` Tauri command handlers (MYND-169 — the
//! `attachments-crypto-pipeline` sub-feature, SYNC-8).
//!
//! - [`attachment_import`] — `Slot::Unlocked`-gated import of inline
//!   bytes (paste/drop) or a path (picker). Sniffs + validates type
//!   against the allowlist, enforces the 64 MiB cap, computes the
//!   content-addressed `attachment_id`, **dedups** (id-existence check),
//!   else encrypts the `MYA1` blob + upserts the `MYC1` catalog. Returns
//!   the id (hex) + the stored metadata.
//! - [`catalog_list`] — `Slot::Unlocked`-gated read of the full
//!   catalog metadata for the library UI (fall-back-to-empty per
//!   § 9.10.4).
//! - [`attachment_delete`] — `Slot::Unlocked`-gated explicit delete of
//!   one attachment (blob + catalog entry). NO auto-GC; the reference
//!   graph is the UI's concern.
//!
//! All crypto is host-side: `items_key` (from the unlocked slot) and the
//! catalog KEK (`DeriveSubkey(root_key, AttachmentsCatalogKey)`) never
//! cross IPC. The import path first-line-`Zeroizing`-wraps the source
//! bytes per the Plaintext-IPC pattern.
//!
//! See: ../../AGENTS.md "Secret-handling logging discipline".

use super::compress::{self, CompressOutcome};
use super::error::{
    AttachmentCleanUnusedError, AttachmentDeleteError, AttachmentExportError,
    AttachmentImportError, AttachmentPlacementError, AttachmentRenameError, AttachmentServeError,
    AttachmentUnusedListError, CatalogListError,
};
use super::extract_types::ExtractedText;
use super::sniff::sniff_content_type;
use crate::host::HostCtx;
use crate::io_failure_kind::IoFailureKind;
use crate::plugins::vault_unlock::state::VaultRuntimeState;
use crate::vault_io::{VaultIo, WriteOpts};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use protocol::{
    compute_attachment_id, decode_attachment_blob, decode_attachments_catalog,
    encode_attachments_catalog_versioned, meta_version_of, parse_vault_meta_any,
    read_or_empty_versioned, AttachmentMeta, AttachmentScope, AttachmentsCatalog, MetaVersion,
    SubkeyRole, ATTACHMENT_ID_LEN, CATALOG_BLOB_ACCOUNT_HASH_LEN, MAX_ATTACHMENT_LEN,
    VAULT_META_ACCOUNT_HASH_LEN,
};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;
// Tauri types serve only the cfg-gated IPC wrappers (task 79, Option B).
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
use crate::host::tauri_host::TauriHost;
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
use tauri::{AppHandle, Runtime, State};
use tokio::sync::Mutex;
use zeroize::Zeroizing;

mod cleanup;
mod crud;
mod import;
mod read;

// The re-export surface. Every caller reaches these as `commands::<name>`, the
// path it had before the split, so this list is the module's whole public face and
// the submodules stay free to organise themselves. A name missing here is a
// compile error at the call site, not a silent second copy.
//
// The `#[tauri::command]` wrappers are re-exported under the SAME cfg their
// definitions carry: an IPC wrapper does not exist in a wasm build, so an
// unconditional re-export would fail to resolve there rather than vanish with it.
//
// Each wrapper travels with its `__cmd__` companion macro. `generate_handler!`
// resolves `commands::<name>` by also looking for `commands::__cmd__<name>`, so
// re-exporting the function alone compiles the core crate and then leaves every
// shell that registers it (`src-tauri`, `mobile/src-tauri`) with `E0433: cannot
// find __cmd__<name>`, which no crate-local test sees.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
pub use cleanup::{
    __cmd__attachment_clean_unused, __cmd__attachment_unused_list,
    __tauri_command_name_attachment_clean_unused, __tauri_command_name_attachment_unused_list,
    attachment_clean_unused, attachment_unused_list,
};
pub use cleanup::{
    attachment_clean_unused_from_host, attachment_clean_unused_with_dir,
    attachment_unused_list_from_host, reclaim_stray_attachment_blobs, CleanResult,
    UNUSED_CLEANUP_GRACE_SECS,
};
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
pub use crud::{
    __cmd__attachment_delete, __cmd__attachment_rename, __cmd__attachment_set_folders,
    __tauri_command_name_attachment_delete, __tauri_command_name_attachment_rename,
    __tauri_command_name_attachment_set_folders, attachment_delete, attachment_rename,
    attachment_set_folders,
};
pub use crud::{
    attachment_delete_from_host, attachment_delete_with_dir, attachment_rename_from_host,
    attachment_set_folders_from_host, AttachmentFolderAssignment,
};
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
pub use import::attachment_import;
pub use import::{
    attachment_import_from_host, attachment_import_with_dir, attachment_import_with_dir_ext,
    scope_for_wire, ImportSource, ImportedAttachment, IngestCompression, IngestPolicy,
};
#[cfg(not(target_arch = "wasm32"))]
pub use read::extracted_text_from_host;
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
pub use read::{
    __cmd__attachment_export, __cmd__catalog_list, __tauri_command_name_attachment_export,
    __tauri_command_name_catalog_list, attachment_export, catalog_list,
};
pub use read::{
    attachment_export_from_host, attachment_serve_from_host, attachment_serve_with_dir,
    catalog_list_from_host, load_catalog_for_export, ServedAttachment,
};

/// The inclusive 64 MiB import cap, surfaced in the `Oversize` error so
/// the UI can render the limit without hardcoding it. Equal to
/// [`protocol::MAX_ATTACHMENT_LEN`].
pub const MAX_ATTACHMENT_IMPORT_LEN: usize = MAX_ATTACHMENT_LEN;

/// Per-plugin catalog write serialization. The catalog is a vault
/// singleton (`vault.attachments`); concurrent imports/deletes
/// read-modify-write it, so they must serialize to avoid a lost update.
/// `OnceLock<Mutex<()>>`, lazily initialized — same shape as
/// `prefs::commands::write_mutex`.
pub(crate) fn catalog_write_mutex() -> &'static Mutex<()> {
    static M: OnceLock<Mutex<()>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(()))
}

struct CatalogWriteSession {
    _write_guard: tokio::sync::MutexGuard<'static, ()>,
    _quiesce: tokio::sync::OwnedRwLockReadGuard<()>,
    catalog_key: Zeroizing<[u8; 32]>,
    catalog_path: PathBuf,
    catalog: AttachmentsCatalog,
}

/// Acquire the write guards, derive the catalog KEK and read for write.
async fn begin_catalog_write<E, F>(
    io: &dyn VaultIo,
    vault_dir: &Path,
    shared: &crate::plugins::vault_unlock::state::SharedSingletonKey,
    meta_version: MetaVersion,
    account_number_hash: &[u8; CATALOG_BLOB_ACCOUNT_HASH_LEN],
    map_refusal: F,
) -> Result<CatalogWriteSession, E>
where
    F: FnOnce(CatalogWriteRefusal) -> E,
{
    // Serialize the catalog read-modify-write under the per-plugin mutex so a
    // concurrent import/delete cannot lose an update.
    let write_guard = catalog_write_mutex().lock().await;
    let quiesce = crate::singleton_quiesce::shared().await;
    let catalog_key = shared.derive(meta_version, SubkeyRole::AttachmentsCatalogKey);
    let catalog_path = vault_dir.join("vault.attachments");
    // `_for_write`, not `read_catalog` (myne#308): this path REWRITES the
    // catalog, and rebuilding it from the empty base an undecodable file reads
    // as would destroy every other entry.
    let catalog = read_catalog_for_write(io, &catalog_path, &catalog_key, account_number_hash)
        .await
        .map_err(map_refusal)?;
    Ok(CatalogWriteSession {
        _write_guard: write_guard,
        _quiesce: quiesce,
        catalog_key,
        catalog_path,
        catalog,
    })
}

/// Resolve the ACTIVE vault root. `active_id` is read from the runtime state by
/// the calling command (`state.active_vault_id().await`) — the only place with
/// `.await` access to the slot map. SYNC-6: attachment import/list/delete/rename
/// all operate on the unlocked vault, so resolving via the active id (not the
/// transitional sole-vault disk heuristic) keeps the blob and catalog targeting
/// the correct vault once two or more exist.
///
/// One line over the pure resolver in `crate::paths`; the Tauri-shaped twin is
/// gone once every wrapper delegates (task 79).
fn vault_dir_from_host(
    host: &dyn HostCtx,
    active_id: Option<crate::vault_id::VaultId>,
) -> std::io::Result<PathBuf> {
    crate::paths::active_vault_root_io_from_host(host, active_id)
}

/// Lowercase-hex-encode a byte slice (no separators). Used for the
/// on-disk attachment filename + the catalog key + the IPC id string.
/// `pub(crate)` for cross-module reuse (e.g. `text_cache` for the
/// `attachments-text/<id-hex>` cache path), mirroring `hex_decode_id`.
pub fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(char::from_digit((b >> 4) as u32, 16).expect("high nibble < 16"));
        s.push(char::from_digit((b & 0x0F) as u32, 16).expect("low nibble < 16"));
    }
    s
}

/// Decode a 64-char lowercase-hex attachment-id string into its 32-byte
/// value. Returns `None` on any malformation (wrong length, non-hex, or
/// uppercase — the canonical form is lowercase). Strict: this is the
/// inverse of [`hex_encode`] for an [`ATTACHMENT_ID_LEN`]-byte id, and
/// `protocol::hex::decode_lower` is the one implementation of that policy
/// (R1.2; the attachment id is a filename this client minted).
/// `pub(crate)`: also consumed by the notes plugin's
/// `note_export_attachments` (MYND-115 task 4 — cross-plugin reuse, the
/// `VaultRuntimeState`-borrow precedent).
pub fn hex_decode_id(s: &str) -> Option<[u8; ATTACHMENT_ID_LEN]> {
    protocol::hex::decode_lower(s)
}

/// Read `vault.meta` and return its 16-byte `account_number_hash`
/// (offset 6), the binding identity for the catalog AAD (§ 9.10.3).
/// Generic over the caller's error type via the two `From` impls.
/// `pub(crate)`: also consumed by the notes plugin's
/// `note_export_attachments` (MYND-115 task 4).
pub async fn read_account_number_hash(
    io: &dyn VaultIo,
    vault_meta_path: &Path,
) -> Result<Result<(MetaVersion, [u8; VAULT_META_ACCOUNT_HASH_LEN]), MetaParseFailed>, IoFailureKind>
{
    // `vault.meta` is a double-buffered singleton on the web store (task 18), so
    // "read it" means "the newest copy that PARSES" — `parse_vault_meta_any` is the
    // verifier `open_newest` wants (it accepts both `MYV1` and a migrated `NTV5`).
    // Desktop and mobile are unchanged by construction: `read_candidates` defaults
    // to a one-element list there. The generation travels with the hash so the
    // catalog KEK derives under the vault's OWN generation (#420) — a migrated
    // vault's `MYC5` catalog needs `derive_subkey_v0_2`.
    match crate::singleton::open_newest(io, vault_meta_path, |candidate| {
        parse_vault_meta_any(candidate).map(|m| {
            (
                meta_version_of(candidate).unwrap_or(MetaVersion::V0_1),
                m.account_number_hash,
            )
        })
    })
    .await
    {
        Ok(pair) => Ok(Ok(pair)),
        // Absence stays an IO answer rather than a parse failure — that is what
        // `std::fs::read` reported here before, and the callers' `Io`/
        // `InvalidVaultMeta` split is built on the distinction.
        Err(crate::singleton::OpenOutcome::Absent) => Err(IoFailureKind::NotFound),
        Err(crate::singleton::OpenOutcome::Io(kind)) => Err(kind),
        Err(crate::singleton::OpenOutcome::Undecodable(_)) => Ok(Err(MetaParseFailed)),
    }
}

/// Zero-sized marker for a `vault.meta` parse failure, mapped to each
/// command's `InvalidVaultMeta` variant at the call site.
pub struct MetaParseFailed;

/// One catalog row returned by [`catalog_list`] — the id (hex) plus its
/// metadata. The catalog is keyed by id internally; the IPC shape is a
/// flat list so the TS side renders the library directly.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct CatalogEntry {
    /// Attachment-id, lowercase hex (the `attachment://<id>` path).
    pub id: String,
    /// Import-time MIME hint (the handler re-sniffs at serve time; this
    /// is a display hint only, NOT the served header).
    pub content_type: String,
    /// Creation timestamp (UNIX seconds).
    pub created_at: u64,
    /// Display filename.
    pub filename: String,
    /// The vault folder this attachment is filed in, canonical with a trailing
    /// `/`, or empty for the vault root (myne-md/myne#1075).
    pub folder: String,
    /// File size in bytes.
    pub size: u64,
}

/// Read + decode the catalog, returning a HARD error on any IO failure
/// other than absence (absent file → empty catalog, the § 9.10.4 base
/// case). AEAD / parse failures collapse to empty via
/// [`protocol::read_or_empty`]. Used by the import + delete paths where a
/// genuine IO failure (permission denied) must surface rather than be
/// masked as an empty catalog (which would then be overwritten on the
/// subsequent atomic_write, silently destroying the real catalog).
/// `pub(crate)`: also consumed (read-only) by the notes plugin's
/// `note_export_attachments` (MYND-115 task 4) — there a masked-empty
/// catalog would mis-report every referenced attachment as missing, so
/// the hard-IO-error surface is the right one for it too.
pub async fn read_catalog(
    io: &dyn VaultIo,
    catalog_path: &Path,
    catalog_key: &[u8; 32],
    account_number_hash: &[u8; CATALOG_BLOB_ACCOUNT_HASH_LEN],
    version: MetaVersion,
) -> Result<AttachmentsCatalog, IoFailureKind> {
    // `read_candidates`, not `read`, and the difference is only visible on the
    // web store: a corrupt NEWEST copy of a double-buffered catalog must fall
    // back to the older intact one rather than collapsing to the empty catalog
    // that `read_or_empty` would produce — because the very next thing several
    // callers do is write the catalog back, which would make an empty read
    // permanent. Native is unchanged: the default `read_candidates` yields one
    // element there, so this is the same read followed by the same decode.
    let candidates = io.read_candidates(catalog_path).await?;
    for bytes in &candidates {
        if let Ok(catalog) = decode_attachments_catalog(catalog_key, account_number_hash, bytes) {
            return Ok(catalog);
        }
    }
    // Absent, or present and undecodable: § 9.10.4's fall-back-to-empty. The
    // `read_or_empty` call is kept for the present-but-undecodable arm so this
    // stays the protocol crate's decision rather than a second copy of it.
    Ok(read_or_empty_versioned(
        version,
        catalog_key,
        account_number_hash,
        candidates.first().map(|b| b.as_slice()),
    ))
}

/// Why a catalog cannot be read for a path that is about to WRITE it back.
///
/// The distinction [`read_catalog`] does not draw (myne#308): "the file is
/// absent" and "the file is there and nothing decoded it" collapse to the same
/// empty catalog, which is correct for a reader and destructive for a writer.
pub enum CatalogWriteRefusal {
    /// A genuine store failure — permission denied, device gone.
    Io(IoFailureKind),
    /// The catalog file EXISTS and no candidate copy decoded. The ciphertext is
    /// still the only record of every entry, so it must not be overwritten.
    Undecodable,
}

/// [`read_catalog`] for a caller that will write the catalog back.
///
/// # Why this is a separate function
///
/// `read_catalog` maps a present-but-undecodable catalog to the empty one, per
/// §9.10.4. For a READER that is right: the library shows empty until the file
/// is repaired, and nothing is lost. For a WRITER it is destructive, and the
/// sequence is short (myne#308):
///
/// 1. `vault.attachments` becomes undecodable — one flipped ciphertext byte is
///    enough (bit rot, a hand-copied vault directory, a torn write on a store
///    with no atomic-rename contract, or both double-buffer copies failing on
///    web). The library reads empty; the ciphertext and every blob are intact,
///    and the file is still recoverable from a backup or by a sync peer's
///    §11.4 union merge.
/// 2. The user imports ONE attachment. Import reads the catalog as empty and
///    writes back a valid, single-entry catalog — destroying the only remaining
///    record of every other attachment's `content_type` (the inner AAD needed
///    to serve or export it), `filename`, `size` and `created_at`.
/// 3. The next unlock runs the stray-blob reclaim. The catalog decodes now, so
///    every `attachments/<64-hex>` file it does not name is classified stray and
///    unlinked — no grace window, `tracing::info!` only. On a vault with no sync
///    peer the bytes are gone.
///
/// So a writer refuses instead. This is the same fail-closed posture
/// `reclaim_stray_blobs` already takes for itself with
/// `StrayReclaimOutcome::SkipUndecodableCatalog`, and for the same stated
/// reason — it just was not applied to the paths that rewrite the file.
///
/// Read-only consumers (`catalog_list`, the `attachment://` scheme, export)
/// keep `read_catalog` and its fall-back-to-empty: showing an empty library is
/// the recoverable answer, and refusing to render would help nobody.
pub async fn read_catalog_for_write(
    io: &dyn VaultIo,
    catalog_path: &Path,
    catalog_key: &[u8; 32],
    account_number_hash: &[u8; CATALOG_BLOB_ACCOUNT_HASH_LEN],
) -> Result<AttachmentsCatalog, CatalogWriteRefusal> {
    let candidates = io
        .read_candidates(catalog_path)
        .await
        .map_err(CatalogWriteRefusal::Io)?;
    for bytes in &candidates {
        if let Ok(catalog) = decode_attachments_catalog(catalog_key, account_number_hash, bytes) {
            return Ok(catalog);
        }
    }
    if candidates.is_empty() {
        // Genuinely absent — §9.10.4's base case. A first import into a vault
        // that has never had one must still work.
        return Ok(AttachmentsCatalog::empty());
    }
    tracing::error!(
        stage = "read_catalog_for_write",
        outcome = "undecodable",
        candidates = candidates.len(),
        "refusing to rewrite a catalog that exists and did not decode"
    );
    Err(CatalogWriteRefusal::Undecodable)
}

/// Closed failure surface of [`load_catalog_for_export`] — the two
/// export callers map each variant onto their own error enums (with
/// their own stage-tagged tracing), keeping the closed-enum logging
/// discipline at the call sites.
pub enum CatalogLoadError {
    /// `vault.meta` exists but does not parse — the catalog AAD
    /// identity cannot be derived.
    InvalidVaultMeta,
    /// IO failure reading `vault.meta`.
    MetaIo(IoFailureKind),
    /// Hard IO failure reading `vault.attachments` (absence is NOT an
    /// error — it decodes to the empty catalog per [`read_catalog`]).
    CatalogIo(IoFailureKind),
}

/// Read + decode the catalog, collapsing ANY failure (including IO) to
/// the empty catalog — the read-only `catalog_list` path, where a
/// transient IO error showing an empty library is acceptable (the next
/// list retries) and where no destructive write follows.
async fn read_catalog_or_empty(
    io: &dyn VaultIo,
    catalog_path: &Path,
    catalog_key: &[u8; 32],
    account_number_hash: &[u8; CATALOG_BLOB_ACCOUNT_HASH_LEN],
    version: MetaVersion,
) -> AttachmentsCatalog {
    read_catalog(io, catalog_path, catalog_key, account_number_hash, version)
        .await
        .unwrap_or_else(|_| AttachmentsCatalog::empty())
}

/// Rebuild the attachment reference graph from the notes on disk.
///
/// **Why this runs at all.** The graph is RAM-only: `zeroize_attachment_refs`
/// wipes it on every lock, and it was only ever written by
/// `attachment_refs_apply` as a note is SAVED. Nothing rebuilt it on the way
/// back in — `reconcile.rs` says so in its own header ("the live note lifecycle
/// plus the unlock-time full rebuild is NOT wired here"). The visible result
/// was that after every app start each attachment reported "used in 0 notes",
/// on every client, until its referencing note happened to be re-saved. Unlike
/// `vault.indices` (persisted, MYI1), this graph has no disk form to reload, so
/// the rebuild has to read the notes.
///
/// Best-effort and silent on failure, like the sibling hydrates: a graph that
/// cannot be rebuilt is left as empty as it already was, and an unlock the user
/// completed must never fail because of it. `collect_note_attachment_refs` is
/// fail-closed, so a partial walk aborts rather than installing an
/// under-reporting graph — under-reporting is what would make a delete warning
/// lie about which notes it breaks.
pub async fn hydrate_attachment_refs_core(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
    refs: &crate::plugins::attachments::reconcile::AttachmentRefsState,
) {
    let Ok(vault_dir) =
        crate::paths::active_vault_root_io_from_host(host, state.active_vault_id().await)
    else {
        tracing::warn!(
            event = "attachment_refs_rebuild_skipped",
            reason = "vault_dir_resolution_failed"
        );
        return;
    };
    let Some((items_key, items_key_id, _shared)) = state.peek_unlocked_attachment_material().await
    else {
        // A concurrent lock raced — skip; the next unlock rebuilds.
        tracing::warn!(
            event = "attachment_refs_rebuild_skipped",
            reason = "slot_not_unlocked"
        );
        return;
    };

    match crate::plugins::attachments::ref_scan::collect_note_attachment_refs(
        io,
        &vault_dir.join("notes"),
        &items_key,
        &items_key_id,
    )
    .await
    {
        Ok(pairs) => {
            let notes = pairs.len();
            for (note_id, ids) in pairs {
                refs.apply(&note_id, ids);
            }
            // Counts only — a note-id is a per-vault correlation tag and an
            // attachment-id is another, so neither goes in a log line.
            tracing::info!(event = "attachment_refs_rebuilt", notes);
        }
        Err(_) => {
            tracing::warn!(
                event = "attachment_refs_rebuild_skipped",
                reason = "scan_failed"
            );
        }
    }
}

#[cfg(test)]
#[path = "commands_tests.rs"]
mod tests;
