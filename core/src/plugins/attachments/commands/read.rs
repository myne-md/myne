// SPDX-License-Identifier: AGPL-3.0-only
//! `commands` submodule: catalog listing, the serve core and the export family (audit 8.1 #35).
//!
//! Wired from `commands/mod.rs`, which owns the shared catalog layer and the
//! re-export surface every caller imports through.

use super::super::sniff;
use super::*;

/// `Slot::Unlocked`-gated read of the full attachments catalog for the
/// library UI. Fall-back-to-empty on any catalog decode failure
/// (§ 9.10.4) — only the slot gate + the `vault.meta` read surface as
/// errors. Returns the rows sorted by id (the catalog's `BTreeMap`
/// iteration order).
pub async fn catalog_list_from_host(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
) -> Result<Vec<CatalogEntry>, CatalogListError> {
    let dir =
        vault_dir_from_host(host, state.active_vault_id().await).map_err(CatalogListError::from)?;
    catalog_list_with_dir(io, &dir, state).await
}

/// One attachment's extracted text, for a caller inside the app rather than the
/// IPC surface (myne-md/myne#1075).
///
/// **A separate entry point rather than a widened command**, because what the
/// agent needs is not what the library needs: no bytes, no metadata, only the
/// text a search or a summary would use, and `None` when nothing was extracted
/// (a video, an unsupported type) so the caller can tell that from an empty
/// file. The keys are derived here, under the vault's own generation, exactly as
/// the import path derives them: reading under a hardcoded generation is the
/// bug that made the cache write-only for every v0.2 vault.
#[cfg(not(target_arch = "wasm32"))]
pub async fn extracted_text_from_host(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
    attachment_id_hex: &str,
) -> Result<Option<String>, CatalogListError> {
    let Some(attachment_id) = hex_decode_id(attachment_id_hex) else {
        return Ok(None);
    };
    let dir =
        vault_dir_from_host(host, state.active_vault_id().await).map_err(CatalogListError::from)?;
    let shared = state
        .peek_unlocked_shared_singleton_key()
        .await
        .ok_or(CatalogListError::Locked)?;
    let (meta_version, account_number_hash) =
        match read_account_number_hash(io, &dir.join("vault.meta")).await? {
            Ok((v, h)) => (v, h),
            Err(MetaParseFailed) => return Err(CatalogListError::InvalidVaultMeta),
        };
    let text_key = shared.derive(meta_version, SubkeyRole::AttachmentTextKey);
    Ok(crate::plugins::attachments::text_cache::read_extracted(
        &dir,
        &text_key,
        &account_number_hash,
        &attachment_id,
    )
    .map(|extracted| extracted.text))
}

/// IPC wrapper. Delegates; the command name and payload the frontend
/// sends are unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn catalog_list<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
) -> Result<Vec<CatalogEntry>, CatalogListError> {
    catalog_list_from_host(
        &TauriHost::new(app),
        &crate::vault_io::StdVaultIo,
        state.inner(),
    )
    .await
}

/// Testable core of [`catalog_list`].
pub(crate) async fn catalog_list_with_dir(
    io: &dyn VaultIo,
    vault_dir: &Path,
    state: &VaultRuntimeState,
) -> Result<Vec<CatalogEntry>, CatalogListError> {
    let shared = state
        .peek_unlocked_shared_singleton_key()
        .await
        .ok_or(CatalogListError::Locked)?;

    let (meta_version, account_number_hash) =
        match read_account_number_hash(io, &vault_dir.join("vault.meta")).await? {
            Ok((v, h)) => (v, h),
            Err(MetaParseFailed) => return Err(CatalogListError::InvalidVaultMeta),
        };

    let catalog_key = shared.derive(meta_version, SubkeyRole::AttachmentsCatalogKey);
    let catalog_path = vault_dir.join("vault.attachments");
    let catalog = read_catalog_or_empty(
        io,
        &catalog_path,
        &catalog_key,
        &account_number_hash,
        meta_version,
    )
    .await;

    let rows: Vec<CatalogEntry> = catalog
        .entries
        .into_iter()
        // A tombstoned entry is a sync deletion marker (MYND-468), not a
        // library item, never listed. And a chat attachment belongs to the
        // conversation that owns it (myne-md/myne#913): it is stored, encrypted
        // and synced like any other, and it is not one of the files the user
        // curated into their library.
        .filter(|(_, meta)| !meta.is_tombstone() && meta.scope == AttachmentScope::Library)
        .map(|(id, meta)| CatalogEntry {
            id,
            content_type: meta.content_type,
            created_at: meta.created_at,
            filename: meta.filename,
            folder: meta.folder,
            size: meta.size,
        })
        .collect();

    tracing::debug!(
        stage = "success",
        event = "catalog_listed",
        count = rows.len()
    );
    Ok(rows)
}

// ---- attachment_unused_list ---------------------------------------------

/// One attachment's decrypted bytes plus the type they may be SERVED as.
///
/// The desktop equivalent is an `http::Response`; a browser has no HTTP layer
/// between the vault and the `<img>`, so the same two fields cross as a value
/// and the caller mints an object URL from them.
#[derive(Debug)]
pub struct ServedAttachment {
    /// The RE-SNIFFED, allowlist-fenced type — never the catalog hint, never
    /// `text/html`. Comes from [`sniff::served_content_type`], the one
    /// place that decision is written down.
    pub content_type: &'static str,
    /// The decrypted bytes.
    ///
    /// **Not `Zeroizing`, and that is the honest shape rather than a slip.**
    /// These are going straight into a `Blob` the browser owns and this process
    /// cannot wipe; wrapping the Rust-side copy would zero one of two copies and
    /// read as a guarantee that does not hold. Same reasoning the desktop serve
    /// path already applies to its response body, under the V8-leak-dominance
    /// argument in `src-tauri/AGENTS.md`.
    pub bytes: Vec<u8>,
}

/// Decrypt one attachment and return its bytes with a safe served type.
///
/// The browser half of `protocol.md` §9.9's serve path. Same decode as the
/// desktop `attachment://` handler — id parse → catalog `content_type` (the
/// inner AAD, so decode needs the SAME bytes) → blob read → AEAD open — and the
/// same re-sniff afterwards, through the shared
/// [`served_content_type`](sniff::served_content_type).
///
/// Every failure that could distinguish a tampered blob from a wrong-key one
/// collapses to [`AttachmentServeError::Denied`] (§6.4).
pub async fn attachment_serve_with_dir(
    io: &dyn VaultIo,
    vault_dir: &Path,
    state: &VaultRuntimeState,
    id: &str,
) -> Result<ServedAttachment, AttachmentServeError> {
    // Strict id parse first — a bug canary; the UI only serves ids it rendered.
    let attachment_id = hex_decode_id(id).ok_or(AttachmentServeError::Denied)?;
    let id_hex = hex_encode(&attachment_id);

    let Some((items_key, items_key_id, shared)) = state.peek_unlocked_attachment_material().await
    else {
        return Err(AttachmentServeError::Locked);
    };

    let (meta_version, account_number_hash) =
        match read_account_number_hash(io, &vault_dir.join("vault.meta")).await? {
            Ok((v, h)) => (v, h),
            Err(MetaParseFailed) => return Err(AttachmentServeError::InvalidVaultMeta),
        };

    // The catalog carries the `content_type` bound into the blob's inner AAD at
    // encode time, so a missing entry means the blob cannot be decoded at all —
    // reported as not-found rather than denied, matching the desktop handler.
    let catalog_key = shared.derive(meta_version, SubkeyRole::AttachmentsCatalogKey);
    let catalog = read_catalog(
        io,
        &vault_dir.join("vault.attachments"),
        &catalog_key,
        &account_number_hash,
        meta_version,
    )
    .await?;
    let content_type_hint = catalog
        .entries
        .get(&id_hex)
        .filter(|meta| !meta.is_tombstone())
        .map(|meta| meta.content_type.clone())
        .ok_or(AttachmentServeError::NotFound)?;

    let blob = match io.read(&vault_dir.join("attachments").join(&id_hex)).await {
        Ok(b) => b,
        Err(IoFailureKind::NotFound) => return Err(AttachmentServeError::NotFound),
        Err(io_error_kind) => return Err(AttachmentServeError::Io { io_error_kind }),
    };

    // AEAD open is the CPU work and stays on the pool where there is one.
    let join = crate::task::run_blocking(move || {
        decode_attachment_blob(
            &blob,
            &attachment_id,
            content_type_hint.as_bytes(),
            &items_key,
            &items_key_id,
        )
        .map_err(|_| AttachmentServeError::Denied)
    })
    .await;
    let plaintext = match join {
        Ok(Ok(p)) => p,
        Ok(Err(e)) => {
            // Non-distinguishing per §6.4 — tampered / cross-vault / wrong-key
            // all arrive here as one outcome and leave as one.
            tracing::debug!(stage = "serve_decode", outcome = "denied");
            return Err(e);
        }
        Err(_join) => {
            tracing::error!(stage = "spawn_blocking_join", error_kind = "JoinFailure");
            return Err(AttachmentServeError::Denied);
        }
    };

    let content_type = sniff::served_content_type(&plaintext);
    let bytes = plaintext.to_vec();
    drop(plaintext); // explicit wipe of the Zeroizing source

    tracing::debug!(stage = "serve", outcome = "ok", content_type = content_type);
    Ok(ServedAttachment {
        content_type,
        bytes,
    })
}

/// Host-resolving wrapper for [`attachment_serve_with_dir`].
pub async fn attachment_serve_from_host(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
    id: &str,
) -> Result<ServedAttachment, AttachmentServeError> {
    let dir = vault_dir_from_host(host, state.active_vault_id().await).map_err(|e| {
        AttachmentServeError::Io {
            io_error_kind: crate::io_failure_kind::from_io_error_kind(e.kind()),
        }
    })?;
    attachment_serve_with_dir(io, &dir, state, id).await
}

// ---- shared catalog read helpers ----------------------------------------

/// The full catalog-for-export ritual, owned by the attachments
/// plugin: read `vault.meta`'s `account_number_hash` (the catalog AAD
/// identity, §9.10.3), derive the catalog KEK from the session's shared
/// singleton tier, and [`read_catalog`]. Shared by the per-note attachments
/// export (`plugins::notes`) and the whole-vault tree export
/// (`plugins::export`) — both read-only consumers where a
/// masked-empty catalog would mis-report referenced attachments as
/// missing, so the hard-IO-error surface is the right one.
pub async fn load_catalog_for_export(
    io: &dyn VaultIo,
    vault_root: &Path,
    shared: &crate::plugins::vault_unlock::state::SharedSingletonKey,
) -> Result<AttachmentsCatalog, CatalogLoadError> {
    let (meta_version, account_number_hash) =
        match read_account_number_hash(io, &vault_root.join("vault.meta")).await {
            Ok(Ok((v, h))) => (v, h),
            Ok(Err(MetaParseFailed)) => return Err(CatalogLoadError::InvalidVaultMeta),
            Err(kind) => return Err(CatalogLoadError::MetaIo(kind)),
        };
    let catalog_key = shared.derive(meta_version, SubkeyRole::AttachmentsCatalogKey);
    read_catalog(
        io,
        &vault_root.join("vault.attachments"),
        &catalog_key,
        &account_number_hash,
        meta_version,
    )
    .await
    .map_err(CatalogLoadError::CatalogIo)
}

// ---- attachment_export --------------------------------------------------

/// `Slot::Unlocked`-gated export of one attachment's decrypted bytes to a
/// user-chosen `destination` (MYND-173). The frontend opens the native
/// Save dialog — the established export-suite convention (`pdf_export` /
/// `vault_export_markdown` also receive the chosen path) — and passes the
/// path plus the overwrite consent. The plaintext is decrypted in Rust
/// RAM and written via `atomic_write_unclobbered`; it never crosses back
/// into the WebView. This is the TB3 user-initiated-egress exception: the
/// destination is plaintext by the user's own intent.
pub async fn attachment_export_from_host(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
    id: String,
    destination: String,
    overwrite: bool,
) -> Result<(), AttachmentExportError> {
    let dir = vault_dir_from_host(host, state.active_vault_id().await)
        .map_err(AttachmentExportError::from)?;
    // The guarded roots: the whole app-data tree — which covers a SIBLING
    // vault's blobs, a target this vault's own root does not — plus this vault's
    // root. An `app_data_dir` resolution failure is passed through as an
    // unresolved root rather than dropped, because the containment predicate
    // refuses that state instead of skipping the comparison.
    let guarded_roots: Vec<crate::paths::ResolvedRoot> =
        vec![host.app_data_dir().map_err(|_| ()), Ok(dir.clone())];
    attachment_export_with_dir(
        io,
        &dir,
        &guarded_roots,
        state,
        &id,
        PathBuf::from(destination),
        overwrite,
    )
    .await
}

/// IPC wrapper. Delegates; the command name and payload the frontend
/// sends are unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn attachment_export<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    id: String,
    destination: String,
    overwrite: bool,
) -> Result<(), AttachmentExportError> {
    attachment_export_from_host(
        &TauriHost::new(app),
        &crate::vault_io::StdVaultIo,
        state.inner(),
        id,
        destination,
        overwrite,
    )
    .await
}

/// Testable core of [`attachment_export`]. Type-agnostic: works for any
/// attachment (image / PDF / opaque generic) — the chip's Export action
/// and the image/PDF Save-As affordance both call it.
pub(crate) async fn attachment_export_with_dir(
    io: &dyn VaultIo,
    vault_dir: &Path,
    guarded_roots: &[crate::paths::ResolvedRoot],
    state: &VaultRuntimeState,
    id: &str,
    destination: PathBuf,
    overwrite: bool,
) -> Result<(), AttachmentExportError> {
    // (1) Decode the id (64 lowercase-hex → 32 bytes). A malformed id is
    //     a bug-canary — the UI only exports ids it rendered.
    let id_bytes = hex_decode_id(id).ok_or(AttachmentExportError::InvalidId)?;

    // (1b) Destination sanity (export-suite parity with
    //      `vault_export::validate_destination`): the parent must exist and be
    //      a directory, the destination must not itself be an existing
    //      directory, and it must resolve outside every guarded root. Reject a
    //      malformed or hostile target cleanly rather than surfacing a raw
    //      filesystem error deep in the write.
    //
    //      The containment half was MISSING here while this comment claimed
    //      parity: `destination` is WebView-supplied and the writer renames
    //      over an existing path, so a page that skipped the save dialog could
    //      overwrite `vault.meta` — in this vault or a sibling one — with
    //      attachment bytes (TB6, the same arbitrary-write the removed fs scope
    //      allowed). It is the ONE shared predicate now
    //      (`myne_format::dest_guard`), not a fourth copy.
    if destination.is_dir() {
        tracing::debug!(stage = "dest_check", error_kind = "InvalidDestination");
        return Err(AttachmentExportError::InvalidDestination);
    }
    if crate::paths::containment_refused(&destination, guarded_roots).is_err() {
        tracing::debug!(stage = "dest_check", error_kind = "InvalidDestination");
        return Err(AttachmentExportError::InvalidDestination);
    }

    // (2) Slot peek: items_key + items_key_id decrypt the blob; root_key
    //     derives the catalog KEK (for the content_type bound into the
    //     blob AAD). All three wipe on drop.
    let Some((items_key, items_key_id, shared)) = state.peek_unlocked_attachment_material().await
    else {
        tracing::debug!(stage = "slot_check", outcome = "vault_locked");
        return Err(AttachmentExportError::Locked);
    };

    // (3) Catalog lookup → the content_type (AAD) + existence check.
    let catalog = load_catalog_for_export(io, vault_dir, &shared)
        .await
        .map_err(|e| match e {
            CatalogLoadError::InvalidVaultMeta => AttachmentExportError::InvalidVaultMeta,
            CatalogLoadError::MetaIo(io_error_kind)
            | CatalogLoadError::CatalogIo(io_error_kind) => {
                AttachmentExportError::Io { io_error_kind }
            }
        })?;
    let Some(meta) = catalog.entries.get(id) else {
        tracing::debug!(stage = "catalog_lookup", outcome = "not_found");
        return Err(AttachmentExportError::NotFound);
    };
    let content_type = meta.content_type.clone();

    // (4) Read + decode the immutable blob on a blocking thread, then
    //     write the plaintext to the destination. The decrypted bytes are
    //     `Zeroizing` (wiped on closure exit); the on-disk copy is the
    //     user's deliberate egress (TB3). `atomic_write_unclobbered` keeps
    //     a pre-existing user file shaped like its own temp sibling safe
    //     (115-F1); `overwrite=false` rejects an existing target untouched.
    let blob_path = vault_dir.join("attachments").join(id);
    // The blob read moved OUT of `run_blocking` and onto the IO seam (task 44);
    // the AEAD decode and the destination write stay inside it. That split is
    // what the export path needs anyway: the DESTINATION is a user-chosen path
    // outside the vault, and `atomic_write_unclobbered`'s temp-file dance is a
    // host filesystem affordance with no OPFS analogue — which is exactly why
    // task 48 decides web's export shape separately rather than porting this.
    let blob = match io.read(&blob_path).await {
        Ok(b) => b,
        Err(IoFailureKind::NotFound) => return Err(AttachmentExportError::NotFound),
        Err(io_error_kind) => return Err(AttachmentExportError::Io { io_error_kind }),
    };
    let join = crate::task::run_blocking(move || -> Result<(), AttachmentExportError> {
        let bytes = decode_attachment_blob(
            &blob,
            &id_bytes,
            content_type.as_bytes(),
            &items_key,
            &items_key_id,
        )
        .map_err(|_| AttachmentExportError::Corrupt)?;
        match crate::atomic_write::atomic_write_unclobbered(&destination, &bytes, overwrite) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                Err(AttachmentExportError::TargetAlreadyExists)
            }
            Err(e) => Err(AttachmentExportError::from(e)),
        }
        // `bytes` (Zeroizing) + `items_key` drop here.
    })
    .await;

    let result = match join {
        Err(_join) => {
            tracing::error!(stage = "spawn_blocking_join", error_kind = "JoinFailure");
            return Err(AttachmentExportError::JoinFailure);
        }
        Ok(r) => r,
    };
    match &result {
        Ok(()) => tracing::info!(stage = "success", event = "attachment_exported"),
        Err(e) => tracing::warn!(
            stage = "export",
            error_kind = attachment_export_error_kind(e)
        ),
    }
    result
}

/// Static-string label for [`AttachmentExportError`] variants — emitted
/// via `tracing` without crossing IPC or dragging DENY-listed payloads.
/// A new variant compile-fails this match.
pub(super) fn attachment_export_error_kind(e: &AttachmentExportError) -> &'static str {
    match e {
        AttachmentExportError::Locked => "Locked",
        AttachmentExportError::InvalidId => "InvalidId",
        AttachmentExportError::NotFound => "NotFound",
        AttachmentExportError::Corrupt => "Corrupt",
        AttachmentExportError::TargetAlreadyExists => "TargetAlreadyExists",
        AttachmentExportError::InvalidDestination => "InvalidDestination",
        AttachmentExportError::InvalidVaultMeta => "InvalidVaultMeta",
        AttachmentExportError::Io { .. } => "Io",
        AttachmentExportError::JoinFailure => "JoinFailure",
    }
}
