// SPDX-License-Identifier: AGPL-3.0-only
//! `commands` submodule: the unused-list, clean-unused and stray-reclaim pass (audit 8.1 #35).
//!
//! Wired from `commands/mod.rs`, which owns the shared catalog layer and the
//! re-export surface every caller imports through.

use super::super::text_cache;
use super::*;

/// Grace window (7 days) during which a freshly-added but never-referenced
/// attachment is withheld from the "unused" list (share-import ledger SYNC-10):
/// a file shared via the OS share sheet lands in the library UNATTACHED (zero
/// note references), which would otherwise place it in the Clean-Unused
/// cryptographic-erase set the instant it arrives. Excluding recent additions
/// keeps a just-shared, not-yet-filed file out of the erase review until the
/// user has had a week to file it; a genuinely-old unfiled attachment becomes
/// cleanable again after the window (accepted as correct). Uses the catalog's
/// existing `created_at` — no on-disk format change (SYNC-10). Since the
/// Clean-Unused dialog only ever erases ids it was shown from this list, the
/// list guard is the effective protection; a direct `attachment_clean_unused`
/// call with a hand-picked recent id is not covered (defense-in-depth follow-up).
pub const UNUSED_CLEANUP_GRACE_SECS: u64 = 7 * 24 * 60 * 60;

/// `Slot::Unlocked`-gated read of the **unused** attachments — catalog
/// entries referenced by ZERO live notes (MYND-171, attachment cleanup).
/// The backing query for the "Clean unused attachments" review dialog.
///
/// Computed **authoritatively**: every `.myn` is decrypted host-side and
/// scanned for canonical `![[att:<id>]]` embeds (the union is the
/// referenced set); the catalog minus that set is "unused". It does NOT
/// trust the best-effort in-RAM reconcile graph — a swallowed `apply` there
/// would under-count references and risk listing a still-referenced
/// attachment for deletion. "Unused" deliberately includes a
/// never-inserted import (zero references is zero references); shared/
/// deduped attachments referenced by any remaining note are never listed.
///
/// **Fail-closed**: if any note cannot be read / decrypted / UTF-8-decoded
/// the whole list fails (`NoteScanFailed`) — better to refuse cleanup than
/// to under-report references. Returns the unused rows in catalog id order
/// (the `BTreeMap` iteration order), each a [`CatalogEntry`] the dialog
/// renders (thumbnail / filename / size).
pub async fn attachment_unused_list_from_host(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
) -> Result<Vec<CatalogEntry>, AttachmentUnusedListError> {
    let dir = vault_dir_from_host(host, state.active_vault_id().await)
        .map_err(AttachmentUnusedListError::from)?;
    attachment_unused_list_with_dir(io, &dir, state, host.now_unix_secs()).await
}

/// IPC wrapper. Delegates; the command name and payload the frontend
/// sends are unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn attachment_unused_list<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
) -> Result<Vec<CatalogEntry>, AttachmentUnusedListError> {
    attachment_unused_list_from_host(
        &TauriHost::new(app),
        &crate::vault_io::StdVaultIo,
        state.inner(),
    )
    .await
}

/// Whether this vault's conversations may live in a store the running session
/// cannot read (myne-md/myne#913, review round seven).
///
/// **A chat-scoped attachment's only reference is a conversation turn, and on a
/// B2B vault the conversations are person-scoped**: a member's live in their
/// private container, and an owner cannot read any member's. So the reference
/// scan proves completeness for ONE person, while the catalog row and the blob
/// it protects are shared (the catalog decodes under the group key both tiers
/// derive). A sweep that treats a successful partial scan as authoritative would
/// offer, and then crypto-erase, a file another person's conversation still
/// names, with no confirmation that person ever sees.
///
/// Any `vault.meta` that carries a membership is therefore treated as
/// possibly-shared, and every chat-scoped row is withheld from the sweep. The
/// cost is stated rather than hidden: on a B2B vault a chat-scoped attachment is
/// not offered for cleanup until the sweep can enumerate every participant's
/// conversations. A meta that is ABSENT answers `None` rather than "shared",
/// because an absent one means a locked or absent vault and the caller's slot
/// check owns that answer; a meta that is present but does not parse also answers
/// `None`, and the catalog read on the same bytes refuses a line later.
pub(crate) async fn vault_conversations_may_be_person_scoped(
    io: &dyn VaultIo,
    vault_dir: &Path,
) -> Option<bool> {
    // `None` means "no vault.meta to read", which is a LOCKED or absent vault
    // rather than a shared one: the caller's slot guard answers that with
    // `Locked`, and turning it into "refuse because shared" would replace the
    // one error that tells the user what to do (review round eight).
    let bytes = io.read(&vault_dir.join("vault.meta")).await.ok()?;
    // **`NTV6` FIRST, and this is the half that was missing** (review round
    // eight): the B2B frame is the one generation whose conversations are
    // person-private, and its base prefix carries `membership: None` by
    // construction (`serialize_vault_meta_ntv6` REJECTS a base with one), so
    // asking `membership.is_some()` answered `false` on exactly the vaults this
    // predicate exists for. A test seeded with an `NTV5` meta could never have
    // caught it.
    if bytes.get(0..4) == Some(protocol::VAULT_META_NTV6_MAGIC.as_slice()) {
        return Some(true);
    }
    match protocol::parse_vault_meta_any(&bytes) {
        Ok(meta) => Some(meta.membership.is_some()),
        // A meta that does not parse is not evidence of sharing; the caller's
        // catalog read refuses on the same bytes a line later.
        Err(_) => None,
    }
}

/// Testable core of [`attachment_unused_list`]. `now` is the current UNIX time
/// (the wrapper passes [`now_unix_secs`]); entries added within
/// [`UNUSED_CLEANUP_GRACE_SECS`] of it are withheld (SYNC-10). Pass
/// `u64::MAX` to disable the grace window (unbounded "now" ⇒ nothing is recent).
pub(crate) async fn attachment_unused_list_with_dir(
    io: &dyn VaultIo,
    vault_dir: &Path,
    state: &VaultRuntimeState,
    now: u64,
) -> Result<Vec<CatalogEntry>, AttachmentUnusedListError> {
    // Corpus-completeness gate (phase3-web-client task 89). BEFORE the scan, not
    // after: computing an unused set the caller must not act on is work whose
    // only possible use is to be ignored, and an implementation that computed it
    // first would invite a later "just show it, greyed out" change that hands the
    // user a wrong list.
    //
    // In `core/`, not the UI, so no caller can bypass it — and so a DESKTOP that
    // enrolled and has never finished its first sync gets the same protection.
    if !crate::plugins::sync::corpus::corpus_state(io, vault_dir)
        .await
        .permits_whole_corpus_sweep()
    {
        tracing::info!(
            stage = "corpus_gate",
            event = "unused_list_refused",
            "attachment_unused_list refused: corpus not proven complete"
        );
        return Err(AttachmentUnusedListError::CorpusIncomplete);
    }

    // **The conversation scan runs BEFORE the slot guard is taken** (myne-md/myne#913,
    // review round seven). The chats read takes its own `slots.read()`, and
    // re-entering this `RwLock`'s read side while `hold_unlocked_attachment_material`
    // holds a guard is the reentrant-lock hazard this file already documents on the
    // import path: with a writer queued between the two, the second read waits
    // behind it and the writer waits for the first guard, which cannot drop. A hang,
    // not an error. Nothing here needs the attachment material, so it moves up.
    //
    // The result is a superset of ids (every 64-hex run in a live
    // conversation), which is fine: its only use is "do not offer this id".
    // **A shared vault cannot produce a correct list at all**, and returning an
    // empty one would read as "nothing to clean" (review round eight). A LIBRARY
    // attachment picked with `+` is referenced only by a turn as well, and on an
    // `NTV6` vault a member's turns live in their private container, so no row can
    // be shown to be unused by this session. Refused, with a reason the UI can
    // say out loud, rather than silently narrowed to the chat rows.
    if vault_conversations_may_be_person_scoped(io, vault_dir).await == Some(true) {
        return Err(AttachmentUnusedListError::ConversationsNotProvable);
    }
    let chat_refs =
        crate::plugins::chats::commands::referenced_attachment_ids_with_dir(io, vault_dir, state)
            .await;

    // Hold the slot guard across the whole compute (catalog read + note
    // scan) — the import/delete writer-guard pattern. Clone the material
    // once: root_key derives the catalog KEK; items_key + items_key_id
    // decrypt the notes.
    let (_slots_guard, items_key, items_key_id, shared) = state
        .hold_unlocked_attachment_material()
        .await
        .ok_or(AttachmentUnusedListError::Locked)?;

    let (meta_version, account_number_hash) =
        match read_account_number_hash(io, &vault_dir.join("vault.meta")).await? {
            Ok((v, h)) => (v, h),
            Err(MetaParseFailed) => return Err(AttachmentUnusedListError::InvalidVaultMeta),
        };

    // Hard-IO surfaces (`read_catalog`, not `read_catalog_or_empty`): a
    // masked-empty catalog would report a populated vault as "nothing to
    // clean". Absent catalog → empty → empty unused list (correct).
    let catalog_key = shared.derive(meta_version, SubkeyRole::AttachmentsCatalogKey);
    let catalog = read_catalog(
        io,
        &vault_dir.join("vault.attachments"),
        &catalog_key,
        &account_number_hash,
        meta_version,
    )
    .await
    .map_err(AttachmentUnusedListError::from)?;

    // Authoritative reference scan over ALL notes, fail-closed. Decrypts
    // every note → CPU/IO-bound → spawn_blocking. `items_key` +
    // `items_key_id` move into the closure (Zeroizing wipes on exit).
    let notes_dir = vault_dir.join("notes");
    // `run_blocking` is gone from this path rather than moved (task 44): the
    // scan's reads dispatch their own blocking through the seam, and its decodes
    // stay inline for the reason recorded on `collect_referenced_attachment_ids`.
    let referenced = crate::plugins::attachments::ref_scan::collect_referenced_attachment_ids(
        io,
        &notes_dir,
        &items_key,
        &items_key_id,
    )
    .await?;
    // **The conversation references are older than the note references by the
    // length of the note scan**, because they had to be read before the slot guard
    // (the reentrancy hazard above). A file attached to a conversation inside that
    // window is in `requested` and would be erased. The note half documents the
    // same class of residual as sub-millisecond; this one is wider and is stated
    // rather than left to be discovered (myne-md/myne#913, review round ten).
    // Closing it needs the conversation scan to be re-runnable under the guard,
    // which means giving it a seal the sweep already holds instead of acquiring
    // one.

    // **Conversations are the second reference source** (myne-md/myne#913). A
    // chat-scoped row's reference is a conversation turn, which the note scan
    // cannot see; reading only notes made every pasted file look unreferenced
    // seven days later, and the first version of this fix answered that by
    // refusing to offer chat rows AT ALL, which turned an over-eager erase into
    // a file with no erasure path: a discarded paste, or a file whose
    // conversation was deleted, stayed on disk, in the backup and on the sync
    // server forever. Counting the reference is the honest middle, and a read
    // failure falls back to the conservative side (offer none).
    let mut referenced = referenced;
    match chat_refs {
        Ok(chat_ids) => referenced.extend(chat_ids),
        Err(error) => {
            // Fail SAFE rather than open: an unreadable conversation proves
            // nothing about what it names, so every chat-scoped row stays out of
            // the list.
            tracing::debug!(
                target: "myne_core::attachments",
                event = "unused_list_chat_scan_failed",
                error_kind = ?error
            );
            referenced.extend(
                catalog
                    .entries
                    .iter()
                    .filter(|(_, meta)| meta.scope == AttachmentScope::Chat)
                    .map(|(id, _)| id.clone()),
            );
        }
    }

    let rows: Vec<CatalogEntry> = catalog
        .entries
        .into_iter()
        // A tombstone is already deleted — never offered for cleanup (MYND-468).
        .filter(|(_, meta)| !meta.is_tombstone())
        .filter(|(id, _meta)| !referenced.contains(id))
        // SYNC-10 grace: withhold a freshly-added, never-referenced attachment
        // (e.g. a just-shared, not-yet-filed file) from the erase review for
        // UNUSED_CLEANUP_GRACE_SECS so it cannot be cleaned before the user
        // files it. `now.saturating_sub` guards a created_at ahead of `now`.
        .filter(|(_, meta)| now.saturating_sub(meta.created_at) >= UNUSED_CLEANUP_GRACE_SECS)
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
        event = "attachment_unused_listed",
        count = rows.len()
    );
    Ok(rows)
}

// ---- attachment_clean_unused --------------------------------------------

/// The outcome of an [`attachment_clean_unused`] sweep, surfaced to the
/// post-confirm summary. Hand-mirrored on the TS side.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct CleanResult {
    /// Number of attachments removed from the catalog (logically deleted).
    pub deleted: usize,
    /// Number of requested ids NOT removed — either now referenced by a
    /// note (TOCTOU re-verify caught it) or already absent from the catalog.
    pub skipped: usize,
    /// Total bytes freed by the blob unlinks that succeeded this call. A
    /// blob whose unlink failed / was already gone contributes 0 (its bytes
    /// are reclaimed by the unlock-time stray-file scan instead).
    pub bytes_reclaimed: u64,
}

/// Decide the survivor set and rewrite the catalog **catalog-first**
/// (MYND-171 Q5): drop every requested id that is present in the catalog
/// AND not in `referenced` (re-verified zero references), then atomic-write
/// the catalog ONCE. Returns the survivors (id + size, for the subsequent
/// blob unlinks) and the skipped count. The caller holds the catalog write
/// mutex across this call + the unlinks.
///
/// Catalog-first is deliberate and the OPPOSITE of single `attachment_delete`
/// (which unlinks first): a crash after this returns but before the unlinks
/// leaves catalog-less *stray blob files* — invisible to the user and swept
/// by the unlock-time scan — rather than dangling catalog entries that would
/// fail to open. `pub(crate)` so the crash-ordering test can stop here and
/// assert "catalog updated, blob still present".
#[allow(clippy::too_many_arguments)]
pub(crate) async fn rewrite_catalog_dropping_unused(
    io: &dyn VaultIo,
    host: &dyn HostCtx,
    catalog_path: &Path,
    catalog_key: &[u8; 32],
    account_number_hash: &[u8; CATALOG_BLOB_ACCOUNT_HASH_LEN],
    version: MetaVersion,
    catalog: &mut AttachmentsCatalog,
    requested: &[String],
    referenced: &std::collections::HashSet<String>,
) -> Result<(Vec<(String, u64)>, usize), AttachmentCleanUnusedError> {
    let mut survivors: Vec<(String, u64)> = Vec::new();
    let mut skipped = 0usize;
    for id in requested {
        match catalog.entries.get(id) {
            // Present, live, still zero-reference → erase. (Capture size
            // before the scrub so the summary can report bytes freed.)
            Some(meta) if !meta.is_tombstone() && !referenced.contains(id) => {
                survivors.push((id.clone(), meta.size))
            }
            // Absent / already tombstoned (gone) / now referenced (TOCTOU) →
            // skip. **`referenced` is the whole guard** (myne-md/myne#913): the
            // ids arrive from the caller, so this re-reads the live references
            // itself. A chat-scoped id reaches here only when its conversations
            // were read and none of them names it.
            _ => skipped += 1,
        }
    }

    if !survivors.is_empty() {
        // MYND-468 (`sync-protocol.md` §11.4): swept entries become catalog
        // TOMBSTONES (not removals) so the deletion propagates to the fleet
        // and a stale catalog cannot resurrect them.
        let deleted_at = host.now_unix_secs();
        for (id, _) in &survivors {
            if let Some(meta) = catalog.entries.get(id).cloned() {
                catalog
                    .entries
                    .insert(id.clone(), meta.into_tombstone(deleted_at));
            }
        }
        let catalog_bytes = encode_attachments_catalog_versioned(
            version,
            catalog_key,
            account_number_hash,
            catalog,
        )
        .map_err(|_| AttachmentCleanUnusedError::EncodeFailed)?;
        io.write(catalog_path, &catalog_bytes, WriteOpts::default())
            .await
            .map_err(AttachmentCleanUnusedError::from)?;
    }

    Ok((survivors, skipped))
}

/// `Slot::Unlocked`-gated batched erase of unused attachments — the
/// confirm step of "Clean unused attachments" (MYND-171). For each id the
/// user confirmed: re-verify it is STILL referenced by zero notes (the
/// authoritative, fail-closed scan — a note edited since the review list
/// was shown can have re-referenced it), drop the survivors from the
/// catalog in ONE atomic rewrite (catalog-first), then unlink their blobs.
///
/// Irreversible cryptographic erase (no trash tier). A requested id that
/// became referenced, or is already gone, is counted in `skipped`, not
/// erased. A note that cannot be read/decrypted during the re-verify aborts
/// the whole sweep (`NoteScanFailed`) with nothing deleted — fail-closed,
/// the same safety posture as `attachment_unused_list`.
pub async fn attachment_clean_unused_from_host(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    ids: Vec<String>,
) -> Result<CleanResult, AttachmentCleanUnusedError> {
    let dir = vault_dir_from_host(host, state.active_vault_id().await)
        .map_err(AttachmentCleanUnusedError::from)?;
    let result = attachment_clean_unused_with_dir(io, host, &dir, state, ids).await;
    // MYND-468: swept tombstones (catalog + queued records) must push.
    if matches!(&result, Ok(r) if r.deleted > 0) {
        hooks.bump_local_change();
    }
    result
}

/// IPC wrapper. Delegates; the command name and payload the frontend
/// sends are unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn attachment_clean_unused<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    hooks: State<'_, crate::hooks::Hooks>,
    ids: Vec<String>,
) -> Result<CleanResult, AttachmentCleanUnusedError> {
    attachment_clean_unused_from_host(
        &TauriHost::new(app),
        &crate::vault_io::StdVaultIo,
        state.inner(),
        hooks.inner(),
        ids,
    )
    .await
}

/// Testable core of [`attachment_clean_unused`].
pub async fn attachment_clean_unused_with_dir(
    io: &dyn VaultIo,
    host: &dyn HostCtx,
    vault_dir: &Path,
    state: &VaultRuntimeState,
    ids: Vec<String>,
) -> Result<CleanResult, AttachmentCleanUnusedError> {
    // Canonicalize + strict-validate every id FIRST (bug-canary; the UI
    // only passes catalog ids). Reject the whole batch on any malformation
    // — a partial erase from a malformed set would be worse than a loud no-op.
    let mut requested: Vec<String> = Vec::with_capacity(ids.len());
    for id in &ids {
        let bytes = hex_decode_id(id).ok_or(AttachmentCleanUnusedError::InvalidId)?;
        requested.push(hex_encode(&bytes)); // canonical lowercase
    }

    // The same gate as `attachment_unused_list`, repeated here rather than
    // trusted from there (phase3-web-client task 89). The list is advisory and
    // this is the irreversible half: a browser tab that fetched the list while
    // complete, then lost storage, then confirmed, would erase against a corpus
    // that shrank underneath it. Re-checking at the destructive step is the same
    // reason this command re-runs the whole reference scan instead of trusting
    // the ids it was handed.
    if !crate::plugins::sync::corpus::corpus_state(io, vault_dir)
        .await
        .permits_whole_corpus_sweep()
    {
        tracing::warn!(
            stage = "corpus_gate",
            event = "clean_unused_refused",
            "attachment_clean_unused refused: corpus not proven complete"
        );
        return Err(AttachmentCleanUnusedError::CorpusIncomplete);
    }

    // **The conversation scan runs BEFORE the slot guard is taken**
    // (myne-md/myne#913, review round seven): the chats read takes its own
    // `slots.read()`, and re-entering that `RwLock` under a held guard deadlocks
    // against a queued writer. A conversation that cannot be read aborts the whole
    // sweep, before anything is held or written.
    // **The session first**: a locked NTV6 vault has a `vault.meta` on disk, so
    // the shared-vault predicate below would answer "shared" and the user would be
    // told the conversations could not be read instead of being asked to unlock
    // (review round ten).
    if !matches!(
        &*state.slot_read_active().await,
        crate::plugins::vault_unlock::state::Slot::Unlocked(_)
    ) {
        return Err(AttachmentCleanUnusedError::Locked);
    }
    // **A shared vault refuses the sweep** (myne-md/myne#913, review round
    // eight): a LIBRARY row can be referenced only by a turn too, and another
    // person's turns are unreadable here, so no row can be shown to be unused.
    // Refusing is the only safe side; the library half is NOT still correct,
    // which is what the narrower withhold got wrong.
    if vault_conversations_may_be_person_scoped(io, vault_dir).await == Some(true) {
        return Err(AttachmentCleanUnusedError::ConversationScanFailed);
    }
    let chat_refs = match crate::plugins::chats::commands::referenced_attachment_ids_with_dir(
        io, vault_dir, state,
    )
    .await
    {
        Ok(ids) => ids,
        Err(error) => {
            tracing::debug!(
                target: "myne_core::attachments",
                event = "clean_unused_chat_scan_failed",
                error_kind = ?error
            );
            return Err(AttachmentCleanUnusedError::ConversationScanFailed);
        }
    };

    let (_slots_guard, items_key, items_key_id, shared) = state
        .hold_unlocked_attachment_material()
        .await
        .ok_or(AttachmentCleanUnusedError::Locked)?;

    let (meta_version, account_number_hash) =
        match read_account_number_hash(io, &vault_dir.join("vault.meta")).await? {
            Ok((v, h)) => (v, h),
            Err(MetaParseFailed) => return Err(AttachmentCleanUnusedError::InvalidVaultMeta),
        };

    // Authoritative re-verify scan over ALL notes (fail-closed). Decrypts
    // every note → spawn_blocking. This closes the review→confirm TOCTOU:
    // an id re-referenced since the list was shown is in `referenced` and
    // gets skipped below. (Residual: a note save landing in the sub-ms
    // window between this scan and the catalog write below is not covered —
    // there is no vault-wide write lock in v0.1; Phase 2 sync revisit.)
    let notes_dir = vault_dir.join("notes");
    let mut referenced = crate::plugins::attachments::ref_scan::collect_referenced_attachment_ids(
        io,
        &notes_dir,
        &items_key,
        &items_key_id,
    )
    .await?;
    // The conversation half, read before the guard above.
    referenced.extend(chat_refs);

    // Serialize the catalog RMW + unlinks against concurrent import/delete.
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
                AttachmentCleanUnusedError::Io { io_error_kind }
            }
            CatalogWriteRefusal::Undecodable => AttachmentCleanUnusedError::CatalogUndecodable,
        },
    )
    .await?;

    // Catalog-first: drop survivors + rewrite the catalog, THEN unlink.
    let (survivors, skipped) = rewrite_catalog_dropping_unused(
        io,
        host,
        &catalog_path,
        &catalog_key,
        &account_number_hash,
        meta_version,
        &mut catalog,
        &requested,
        &referenced,
    )
    .await?;

    // Queue each swept id's §11.4 blob-plane tombstone record (idempotent).
    // Best-effort per id — a failed queue write leaves the catalog tombstone
    // (which still propagates the deletion) and logs; the server-side body
    // reclaim then waits for a later re-delete or the horizon.
    for (id, _) in &survivors {
        if let Some(idb) = hex_decode_id(id) {
            if crate::plugins::sync::orchestrator::add_pending_attachment_tombstone(
                io, vault_dir, &idb,
            )
            .await
            .is_err()
            {
                tracing::warn!(
                    stage = "tombstone_queue",
                    "attachment_clean_unused tombstone queue write failed"
                );
            }
        }
    }

    let attachments_dir = vault_dir.join("attachments");
    let mut bytes_reclaimed = 0u64;
    for (id, size) in &survivors {
        // Crypto-erase parity with the single-delete path (§9.15.4): the MYE1
        // extracted-text cache lives under a persistent root_key-derived key (NOT
        // the per-attachment key destroyed with the blob), so dropping only the
        // MYA1 blob would leave a "permanently deleted" attachment's searchable
        // plaintext recoverable. Best-effort-remove the MYE1 cache too.
        if let Some(idb) = hex_decode_id(id) {
            if let Err(io_failure_kind) = text_cache::remove_extracted(io, vault_dir, &idb).await {
                tracing::warn!(
                    stage = "text_cache_unlink",
                    io_failure_kind = ?io_failure_kind,
                    "attachment_clean_unused MYE1 cache unlink failed; left as a stray"
                );
            }
        }
        match io.remove_file(&attachments_dir.join(id)).await {
            Ok(()) => bytes_reclaimed += *size,
            // Already gone: the catalog entry is dropped regardless (still
            // "deleted"); no bytes to count (reclaimed earlier).
            Err(IoFailureKind::NotFound) => {}
            // Unlink failed AFTER the catalog commit: the attachment is
            // logically deleted (catalog entry gone); the blob is now a
            // catalog-less stray file the unlock-time scan reclaims. Don't
            // fail the sweep over a cleanup remnant — log + carry on.
            Err(io_failure_kind) => {
                tracing::warn!(
                    stage = "blob_unlink",
                    io_failure_kind = ?io_failure_kind,
                    "attachment_clean_unused blob unlink failed post-catalog-commit; \
                     left as a stray file for the unlock-time scan"
                );
            }
        }
    }

    tracing::info!(
        stage = "success",
        event = "attachment_cleanup_done",
        deleted = survivors.len(),
        skipped = skipped
    );
    Ok(CleanResult {
        deleted: survivors.len(),
        skipped,
        bytes_reclaimed,
    })
}

// ---- unlock-time stray-blob reclaim (MYND-171) --------------------------

/// Outcome of the unlock-time stray-blob reclaim. Logged (not surfaced to
/// the WebView — this runs inside the unlock pipeline, best-effort).
pub(crate) enum StrayReclaimOutcome {
    /// `n` catalog-less hex blobs were unlinked (`n` may be 0).
    Removed(usize),
    /// The catalog file exists but did not decode — the valid-id set is
    /// untrustworthy, so the scan was **skipped** (nothing removed). The
    /// load-bearing fail-closed branch: a corrupt/tampered catalog must NOT
    /// make every blob look "stray" and trigger a mass deletion on unlock.
    SkipUndecodableCatalog,
    /// Filesystem error reading the catalog or scanning the dir.
    Io(IoFailureKind),
}

/// Remove catalog-less attachment blobs from `attachments_dir` — the pure
/// directory scan. A file is removed ONLY when its name is a canonical
/// 64-char lowercase-hex id (a final blob name) AND absent from `valid_ids`.
/// A cataloged id (incl. a zero-reference orphan the user has not swept) is
/// NEVER removed; a non-hex name (`.tmp`, `.DS_Store`, an interrupted-import
/// temp) is left untouched. Returns the count removed.
pub(crate) async fn reclaim_stray_blobs_in_dir(
    io: &dyn VaultIo,
    attachments_dir: &Path,
    valid_ids: &std::collections::HashSet<String>,
) -> Result<usize, IoFailureKind> {
    let entries = match io.read_dir(attachments_dir).await {
        Ok(e) => e,
        // No attachments dir yet → nothing to reclaim.
        Err(IoFailureKind::NotFound) => return Ok(0),
        Err(kind) => return Err(kind),
    };
    let mut removed = 0usize;
    for entry in entries {
        // Non-UTF-8 names cannot reach here — the seam's `DirEntry::name` is a
        // `String`, lossy-converted at the boundary — and a lossy-mangled name
        // simply fails the canonical-hex check below, which is what the old
        // `to_str()` arm did too.
        let name = entry.name.as_str();
        // Touch ONLY canonical 64-char lowercase-hex final blob names.
        // `hex_decode_id` enforces exactly that (rejects uppercase, wrong
        // length, non-hex, and any suffix like `.tmp`).
        if hex_decode_id(name).is_none() {
            continue;
        }
        // A cataloged id — including a zero-reference orphan awaiting the
        // user's explicit sweep — is never auto-removed. This is the guard
        // that keeps this scan from becoming the auto-GC the design rejects.
        if valid_ids.contains(name) {
            continue;
        }
        match io.remove_file(&attachments_dir.join(name)).await {
            Ok(()) => removed += 1,
            Err(IoFailureKind::NotFound) => {}
            Err(kind) => return Err(kind),
        }
    }
    Ok(removed)
}

/// Build the valid-id set from the catalog (fail-closed on an **undecodable**
/// catalog) and reclaim catalog-less stray blobs. Sync; testable without a
/// Tauri runtime. Uses [`decode_attachments_catalog`] directly (NOT
/// `read_or_empty`): a present-but-undecodable catalog yields
/// [`StrayReclaimOutcome::SkipUndecodableCatalog`] rather than an empty set —
/// otherwise a transiently-corrupt catalog would mark every blob stray and
/// delete the whole attachment store on unlock. A genuinely absent catalog
/// (`NotFound`) is the empty set: any hex blob is then a true orphan.
pub(crate) async fn reclaim_stray_blobs(
    io: &dyn VaultIo,
    vault_dir: &Path,
    catalog_key: &[u8; 32],
    account_number_hash: &[u8; CATALOG_BLOB_ACCOUNT_HASH_LEN],
) -> StrayReclaimOutcome {
    // Through `open_newest` (task 18/44): on the web store the catalog is two
    // alternating copies, and the fail-closed branch below is only sound if
    // "undecodable" means EVERY copy failed rather than "the newest file did".
    // Getting that wrong here is the expensive direction — it would mark every
    // blob stray and mass-delete the attachment store on unlock.
    let valid_ids: std::collections::HashSet<String> =
        match crate::singleton::open_newest(io, &vault_dir.join("vault.attachments"), |bytes| {
            decode_attachments_catalog(catalog_key, account_number_hash, bytes)
        })
        .await
        {
            // Only LIVE entries protect a blob (MYND-468): a blob whose entry is a
            // tombstone is a crypto-erased leftover (e.g. a crash between the
            // catalog tombstone write and the unlink) and is reclaimed like any
            // stray.
            Ok(catalog) => catalog
                .entries
                .into_iter()
                .filter(|(_, meta)| !meta.is_tombstone())
                .map(|(id, _)| id)
                .collect(),
            Err(crate::singleton::OpenOutcome::Absent) => std::collections::HashSet::new(),
            Err(crate::singleton::OpenOutcome::Undecodable(_)) => {
                return StrayReclaimOutcome::SkipUndecodableCatalog
            }
            Err(crate::singleton::OpenOutcome::Io(kind)) => return StrayReclaimOutcome::Io(kind),
        };
    match reclaim_stray_blobs_in_dir(io, &vault_dir.join("attachments"), &valid_ids).await {
        Ok(n) => StrayReclaimOutcome::Removed(n),
        Err(kind) => StrayReclaimOutcome::Io(kind),
    }
}

/// Unlock-time orchestration of [`reclaim_stray_blobs`] — wired into the
/// unlock pipeline after `recover_pending_rename_on_unlock`. Best-effort:
/// any failure is logged with a bounded reason and never blocks unlock. Holds
/// the catalog write mutex across the read+scan so it cannot race a
/// concurrent import/delete catalog RMW (none can occur at unlock time in
/// Phase 1's single window, but the guard keeps the invariant explicit).
pub async fn reclaim_stray_attachment_blobs(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
) {
    let Ok(vault_dir) =
        crate::paths::active_vault_root_io_from_host(host, state.active_vault_id().await)
    else {
        tracing::warn!(
            event = "stray_scan_skipped",
            reason = "vault_dir_resolution_failed"
        );
        return;
    };
    let Some(shared) = state.peek_unlocked_shared_singleton_key().await else {
        // A concurrent lock raced (Phase 2 only) — skip.
        tracing::warn!(event = "stray_scan_skipped", reason = "slot_not_unlocked");
        return;
    };
    let (meta_version, account_number_hash) =
        match read_account_number_hash(io, &vault_dir.join("vault.meta")).await {
            Ok(Ok((v, h))) => (v, h),
            Ok(Err(MetaParseFailed)) => {
                tracing::warn!(event = "stray_scan_skipped", reason = "invalid_vault_meta");
                return;
            }
            Err(io_failure_kind) => {
                tracing::warn!(
                    event = "stray_scan_skipped",
                    reason = "meta_io",
                    io_failure_kind = ?io_failure_kind,
                );
                return;
            }
        };
    let catalog_key = shared.derive(meta_version, SubkeyRole::AttachmentsCatalogKey);

    let _write_guard = catalog_write_mutex().lock().await;
    let _quiesce = crate::singleton_quiesce::shared().await;
    // No `run_blocking` wrapper any more: what this does is a catalog read, a
    // directory walk and N unlinks — all IO, all dispatching their own blocking
    // on the native arm. The one piece of CPU work, the catalog AEAD decode, is
    // a single small blob.
    match reclaim_stray_blobs(io, &vault_dir, &catalog_key, &account_number_hash).await {
        StrayReclaimOutcome::Removed(n) if n > 0 => {
            tracing::info!(event = "stray_blobs_reclaimed", count = n);
        }
        StrayReclaimOutcome::Removed(_) => {}
        StrayReclaimOutcome::SkipUndecodableCatalog => {
            tracing::warn!(event = "stray_scan_skipped", reason = "catalog_undecodable");
        }
        StrayReclaimOutcome::Io(io_failure_kind) => {
            tracing::warn!(event = "stray_scan_io", io_failure_kind = ?io_failure_kind);
        }
    }
}

// ---- attachment_delete --------------------------------------------------
