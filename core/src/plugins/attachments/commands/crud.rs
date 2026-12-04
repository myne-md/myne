// SPDX-License-Identifier: AGPL-3.0-only
//! `commands` submodule: delete, rename and folder assignment (audit 8.1 #35).
//!
//! Wired from `commands/mod.rs`, which owns the shared catalog layer and the
//! re-export surface every caller imports through.

use super::super::text_cache;
use super::*;

/// `Slot::Unlocked`-gated explicit delete of one attachment: removes the
/// blob file and the catalog entry. NO auto-GC — the reference graph is
/// the UI's concern; this is a deliberate user action. Deleting an
/// absent id is idempotent `Ok(())`.
pub async fn attachment_delete_from_host(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    id: String,
) -> Result<(), AttachmentDeleteError> {
    let dir = vault_dir_from_host(host, state.active_vault_id().await)
        .map_err(AttachmentDeleteError::from)?;
    let result = attachment_delete_with_dir(io, host, &dir, state, id).await;
    // MYND-468: the catalog tombstone + queued blob-plane tombstone must push.
    if result.is_ok() {
        hooks.bump_local_change();
    }
    result
}

/// IPC wrapper. Delegates; the command name and payload the frontend
/// sends are unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn attachment_delete<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    hooks: State<'_, crate::hooks::Hooks>,
    id: String,
) -> Result<(), AttachmentDeleteError> {
    attachment_delete_from_host(
        &TauriHost::new(app),
        &crate::vault_io::StdVaultIo,
        state.inner(),
        hooks.inner(),
        id,
    )
    .await
}

/// Testable core of [`attachment_delete`].
pub async fn attachment_delete_with_dir(
    io: &dyn VaultIo,
    host: &dyn HostCtx,
    vault_dir: &Path,
    state: &VaultRuntimeState,
    id: String,
) -> Result<(), AttachmentDeleteError> {
    // Strict id parse FIRST — bug-canary (the UI only hands back catalog
    // ids). The id string itself is DENY-listed; never logged.
    let attachment_id = hex_decode_id(&id).ok_or_else(|| {
        tracing::debug!(stage = "id_parse", error_kind = "InvalidId");
        AttachmentDeleteError::InvalidId
    })?;
    let id_hex = hex_encode(&attachment_id); // canonical lowercase re-encode

    // SYNC-6 writer-guard (MYND-32): guard bound across the catalog
    // atomic_write below.
    let (_slots_guard, shared, _vmh) = state
        .hold_unlocked_shared_singleton_material()
        .await
        .ok_or(AttachmentDeleteError::Locked)?;

    let (meta_version, account_number_hash) =
        match read_account_number_hash(io, &vault_dir.join("vault.meta")).await? {
            Ok((v, h)) => (v, h),
            Err(MetaParseFailed) => return Err(AttachmentDeleteError::InvalidVaultMeta),
        };

    let CatalogWriteSession {
        _write_guard,
        _quiesce,
        catalog_key,
        catalog_path,
        mut catalog,
    } = begin_catalog_write(
        io,
        vault_dir,
        &shared,
        meta_version,
        &account_number_hash,
        |e| match e {
            CatalogWriteRefusal::Io(io_error_kind) => AttachmentDeleteError::Io { io_error_kind },
            CatalogWriteRefusal::Undecodable => AttachmentDeleteError::CatalogUndecodable,
        },
    )
    .await?;

    // Deletion under sync (MYND-468, `sync-protocol.md` §11.4): the entry is
    // NOT removed — it becomes an **attachment catalog tombstone** (`deleted_at`
    // set, descriptive metadata scrubbed), the multi-device deletion marker
    // that defeats stale-catalog resurrection. Order is catalog-first, then
    // the tombstone queue, then the local erase — every crash window between
    // them is retry-recoverable (a re-delete of a tombstoned id re-queues).
    let (was_present, needs_queue) = match catalog.entries.get(&id_hex) {
        Some(e) if !e.is_tombstone() => {
            let tomb = e.clone().into_tombstone(host.now_unix_secs());
            catalog.entries.insert(id_hex.clone(), tomb);
            let catalog_bytes = encode_attachments_catalog_versioned(
                meta_version,
                &catalog_key,
                &account_number_hash,
                &catalog,
            )
            .map_err(|_| AttachmentDeleteError::EncodeFailed)?;
            io.write(&catalog_path, &catalog_bytes, WriteOpts::default())
                .await
                .map_err(AttachmentDeleteError::from)?;
            (true, true)
        }
        // Already tombstoned — an interrupted earlier delete; re-queue + re-erase.
        Some(_) => (false, true),
        None => (false, false),
    };

    // Queue the §11.4 blob-plane tombstone record for the next push cycle
    // (idempotent per id). A failure surfaces — without the queue entry the
    // server would never reclaim the body.
    if needs_queue {
        crate::plugins::sync::orchestrator::add_pending_attachment_tombstone(
            io,
            vault_dir,
            &attachment_id,
        )
        .await
        .map_err(|_| {
            AttachmentDeleteError::from(std::io::Error::other(
                "attachment tombstone queue write failed",
            ))
        })?;
    }

    // Remove the blob file (idempotent on NotFound).
    let blob_path = vault_dir.join("attachments").join(&id_hex);
    match io.remove_file(&blob_path).await {
        Ok(()) => {}
        Err(IoFailureKind::NotFound) => {}
        Err(io_error_kind) => {
            tracing::error!(
                stage = "blob_unlink",
                error_kind = "Io",
                io_failure_kind = ?io_error_kind,
                "attachment_delete blob unlink failed"
            );
            return Err(AttachmentDeleteError::Io { io_error_kind });
        }
    }

    // MYND-328: remove the extracted-text cache blob too. It holds plaintext-
    // derived text under a `root_key` subkey (NOT the erased per-attachment
    // key), so leaving it behind is decryptable residue of a deleted file —
    // delete it for cryptographic-erase parity with the MYA1 source (§9.15.4).
    if let Err(io_error_kind) = text_cache::remove_extracted(io, vault_dir, &attachment_id).await {
        tracing::error!(
            stage = "text_cache_unlink",
            error_kind = "Io",
            io_failure_kind = ?io_error_kind,
            "attachment_delete extracted-text cache unlink failed"
        );
        return Err(AttachmentDeleteError::Io { io_error_kind });
    }

    tracing::info!(
        stage = "success",
        event = "attachment_deleted",
        was_present = was_present
    );
    Ok(())
}

// ---- attachment_rename --------------------------------------------------

/// `Slot::Unlocked`-gated free-form rename of one attachment's catalog
/// display filename (MYND-170). Duplicates are allowed — the content-
/// addressed id is the key, the filename is a cosmetic display label, so
/// two entries may carry the same name. Only the `MYC1` catalog entry's
/// `filename` field changes; the blob, the id, and the on-disk filename
/// (the id hex) are untouched. Renaming an absent id is `AttachmentNotFound`
/// (a bug-canary — the UI only hands back catalog ids).
pub async fn attachment_rename_from_host(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    id: String,
    filename: String,
) -> Result<(), AttachmentRenameError> {
    let dir = vault_dir_from_host(host, state.active_vault_id().await)
        .map_err(AttachmentRenameError::from)?;
    let result = attachment_rename_with_dir(io, host, &dir, state, id, filename).await;
    // MYND-468: the catalog's filename-LWW change must push.
    if result.is_ok() {
        hooks.bump_local_change();
    }
    result
}

/// IPC wrapper. Delegates; the command name and payload the frontend
/// sends are unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn attachment_rename<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    hooks: State<'_, crate::hooks::Hooks>,
    id: String,
    filename: String,
) -> Result<(), AttachmentRenameError> {
    attachment_rename_from_host(
        &TauriHost::new(app),
        &crate::vault_io::StdVaultIo,
        state.inner(),
        hooks.inner(),
        id,
        filename,
    )
    .await
}

/// Testable core of [`attachment_rename`].
pub(crate) async fn attachment_rename_with_dir(
    io: &dyn VaultIo,
    host: &dyn HostCtx,
    vault_dir: &Path,
    state: &VaultRuntimeState,
    id: String,
    filename: String,
) -> Result<(), AttachmentRenameError> {
    // Strict id parse FIRST — bug-canary (the UI only hands back catalog
    // ids). The id string itself is DENY-listed; never logged.
    let attachment_id = hex_decode_id(&id).ok_or_else(|| {
        tracing::debug!(stage = "id_parse", error_kind = "InvalidId");
        AttachmentRenameError::InvalidId
    })?;
    let id_hex = hex_encode(&attachment_id); // canonical lowercase re-encode

    // Reject an empty / whitespace-only name — a blank display label is a
    // UX error the UI prevents, so this is a bug-canary too. (The catalog
    // can structurally hold any name; the product rule is "non-empty".)
    let filename = filename.trim().to_string();
    if filename.is_empty() {
        return Err(AttachmentRenameError::EmptyFilename);
    }

    // SYNC-6 writer-guard (MYND-32): guard bound across the catalog
    // atomic_write below.
    let (_slots_guard, shared, _vmh) = state
        .hold_unlocked_shared_singleton_material()
        .await
        .ok_or(AttachmentRenameError::Locked)?;

    let (meta_version, account_number_hash) =
        match read_account_number_hash(io, &vault_dir.join("vault.meta")).await? {
            Ok((v, h)) => (v, h),
            Err(MetaParseFailed) => return Err(AttachmentRenameError::InvalidVaultMeta),
        };

    let CatalogWriteSession {
        _write_guard,
        _quiesce,
        catalog_key,
        catalog_path,
        mut catalog,
    } = begin_catalog_write(
        io,
        vault_dir,
        &shared,
        meta_version,
        &account_number_hash,
        |e| match e {
            CatalogWriteRefusal::Io(io_error_kind) => AttachmentRenameError::Io { io_error_kind },
            CatalogWriteRefusal::Undecodable => AttachmentRenameError::CatalogUndecodable,
        },
    )
    .await?;

    // A tombstoned entry is deleted — renaming it is NotFound (bug-canary;
    // the UI never lists tombstones).
    let Some(entry) = catalog
        .entries
        .get_mut(&id_hex)
        .filter(|e| !e.is_tombstone())
    else {
        return Err(AttachmentRenameError::AttachmentNotFound);
    };
    entry.filename = filename;
    // The filename-LWW discriminator for the sync merge (§11.4 rule 4).
    entry.updated_at = Some(host.now_unix_secs());
    // Causal bump (myne-md/myne#405): a rename is a mutation of the id, so it
    // outranks a stale copy — including on a spec-conformant peer (`protocol.md`
    // §9.10.2: "import / rename / delete"). Matches the themes twin, where a
    // palette edit bumps `version` in `apply_import`.
    entry.version += 1;

    let catalog_bytes = encode_attachments_catalog_versioned(
        meta_version,
        &catalog_key,
        &account_number_hash,
        &catalog,
    )
    .map_err(|_| AttachmentRenameError::EncodeFailed)?;
    io.write(&catalog_path, &catalog_bytes, WriteOpts::default())
        .await
        .map_err(AttachmentRenameError::from)?;

    tracing::info!(stage = "success", event = "attachment_renamed");
    Ok(())
}

// ---- attachment_set_folders (myne-md/myne#1075) --------------------------

/// One assignment in an [`attachment_set_folders`] batch: file this attachment
/// under this folder. An empty `folder` is the vault root.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentFolderAssignment {
    /// Attachment-id, lowercase hex (the `attachment://<id>` path).
    pub id: String,
    /// Canonical folder path with a trailing `/`, or empty for the root.
    pub folder: String,
}

/// The canonical form of a folder as this field stores it: NFC, no empty
/// segments, a trailing `/` on every non-empty result, and **display case
/// preserved**.
///
/// Not [`crate::folder_key::canonical_folder`], and the difference is the whole
/// reason this function exists: that one lowercases, because it produces a
/// MATCHING KEY (`Private/` and `private/` must not be two exclusions). This one
/// produces a value a person sees, so `Ders Notları/` keeps its capitalisation.
///
/// `None` means the string is not a folder path at all: a `.` or `..` segment (it
/// would name a parent the vault does not have), a backslash (a segment
/// separator on a platform this vault may be opened on, and never one here), or a
/// NUL. The caller reports that as `InvalidFolder` rather than repairing it,
/// because silently dropping a `..` segment turns one path into another one.
fn canonical_display_folder(folder: &str) -> Option<String> {
    let trimmed = folder.trim();
    if trimmed.is_empty() {
        return Some(String::new());
    }
    if trimmed.contains('\0') || trimmed.contains('\\') {
        return None;
    }
    let mut out = String::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() {
            continue;
        }
        if segment == "." || segment == ".." {
            return None;
        }
        if !out.is_empty() {
            out.push('/');
        }
        out.push_str(segment);
    }
    if out.is_empty() {
        return Some(String::new());
    }
    out.push('/');
    Some(out.nfc().collect::<String>())
}

/// File a batch of attachments into vault folders.
///
/// **One command for two acts**, because they are the same write: the
/// multi-select move in the library hands several ids one destination, and a
/// folder rename hands each row under the old path its rewritten one. A single
/// destination would not express the second, and two commands would duplicate
/// the guard, the version bump and the write.
///
/// All-or-nothing on validation: every id and every folder is checked before the
/// catalog is touched, so a batch with one bad row writes nothing. Assignments
/// that would not change anything are skipped, so a no-op move does not churn a
/// `version` and does not bump the local-change hook.
pub async fn attachment_set_folders_from_host(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    assignments: Vec<AttachmentFolderAssignment>,
) -> Result<(), AttachmentPlacementError> {
    let dir = vault_dir_from_host(host, state.active_vault_id().await)
        .map_err(AttachmentPlacementError::from)?;
    let result = attachment_set_folders_with_dir(io, host, &dir, state, assignments).await;
    // §11.4: a placement change is a catalog mutation and must push.
    if result.is_ok() {
        hooks.bump_local_change();
    }
    result
}

/// IPC wrapper. Delegates; `attachmentSetFolders` is the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn attachment_set_folders<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    hooks: State<'_, crate::hooks::Hooks>,
    assignments: Vec<AttachmentFolderAssignment>,
) -> Result<(), AttachmentPlacementError> {
    attachment_set_folders_from_host(
        &TauriHost::new(app),
        &crate::vault_io::StdVaultIo,
        state.inner(),
        hooks.inner(),
        assignments,
    )
    .await
}

/// Testable core of [`attachment_set_folders`].
pub(crate) async fn attachment_set_folders_with_dir(
    io: &dyn VaultIo,
    host: &dyn HostCtx,
    vault_dir: &Path,
    state: &VaultRuntimeState,
    assignments: Vec<AttachmentFolderAssignment>,
) -> Result<(), AttachmentPlacementError> {
    // Validate the WHOLE batch first: a folder path that cannot be stored must
    // not leave half a move behind.
    let mut wanted: Vec<(String, String)> = Vec::with_capacity(assignments.len());
    for assignment in &assignments {
        let attachment_id = hex_decode_id(&assignment.id).ok_or_else(|| {
            tracing::debug!(stage = "id_parse", error_kind = "InvalidId");
            AttachmentPlacementError::InvalidId
        })?;
        let folder = canonical_display_folder(&assignment.folder).ok_or_else(|| {
            tracing::debug!(stage = "folder_parse", error_kind = "InvalidFolder");
            AttachmentPlacementError::InvalidFolder
        })?;
        wanted.push((hex_encode(&attachment_id), folder));
    }
    if wanted.is_empty() {
        return Ok(());
    }

    // SYNC-6 writer-guard (MYND-32): bound across the catalog write below.
    let (_slots_guard, shared, _vmh) = state
        .hold_unlocked_shared_singleton_material()
        .await
        .ok_or(AttachmentPlacementError::Locked)?;

    let (meta_version, account_number_hash) =
        match read_account_number_hash(io, &vault_dir.join("vault.meta")).await? {
            Ok((v, h)) => (v, h),
            Err(MetaParseFailed) => return Err(AttachmentPlacementError::InvalidVaultMeta),
        };

    let CatalogWriteSession {
        _write_guard,
        _quiesce,
        catalog_key,
        catalog_path,
        mut catalog,
    } = begin_catalog_write(
        io,
        vault_dir,
        &shared,
        meta_version,
        &account_number_hash,
        |e| match e {
            CatalogWriteRefusal::Io(io_error_kind) => {
                AttachmentPlacementError::Io { io_error_kind }
            }
            CatalogWriteRefusal::Undecodable => AttachmentPlacementError::CatalogUndecodable,
        },
    )
    .await?;

    let now = host.now_unix_secs();
    let mut changed = 0usize;
    for (id_hex, folder) in &wanted {
        let Some(entry) = catalog
            .entries
            .get_mut(id_hex)
            .filter(|e| !e.is_tombstone())
        else {
            return Err(AttachmentPlacementError::AttachmentNotFound);
        };
        if entry.folder == *folder {
            continue;
        }
        entry.folder = folder.clone();
        // The filename-LWW discriminator is not what orders this field, but a
        // placement change moves the entry's wall-clock stamp the way a rename
        // does, and a peer that only understands `updated_at` then still sees a
        // mutation.
        entry.updated_at = Some(now);
        // Causal bump (§9.10.2): a move is a mutation of the id, so it outranks a
        // stale copy that predates it.
        entry.version += 1;
        changed += 1;
    }
    if changed == 0 {
        return Ok(());
    }

    let catalog_bytes = encode_attachments_catalog_versioned(
        meta_version,
        &catalog_key,
        &account_number_hash,
        &catalog,
    )
    .map_err(|_| AttachmentPlacementError::EncodeFailed)?;
    io.write(&catalog_path, &catalog_bytes, WriteOpts::default())
        .await
        .map_err(AttachmentPlacementError::from)?;

    tracing::info!(stage = "success", event = "attachments_placed", changed);
    Ok(())
}

// ---- attachment_serve (phase3-web-client task 44) ------------------------
