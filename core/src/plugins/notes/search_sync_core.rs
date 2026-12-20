// SPDX-License-Identifier: AGPL-3.0-only
//! The `MYS1` search-index lifecycle, shared by every client
//! (phase3-web-client tasks 14 + 83).
//!
//! # What moved here, and what deliberately did not
//!
//! `src-tauri/src/plugins/notes/search_sync.rs` owned the whole thing: load
//! `vault.search`, reconcile it against the notes directory's `.myn` header
//! nonces, decrypt only what changed, and write the snapshot back. None of that
//! is desktop-specific — it is AEAD, a directory scan and a reconcile, all of
//! which a browser does identically.
//!
//! One part **is** desktop-specific, and it is the reason this is an extraction
//! with a seam rather than a file move: the **attachment documents**. A note's
//! embedded attachments become their own search docs, built from the `MYE1`
//! extracted-text cache — and `text_cache`'s producers are
//! `#[cfg(not(target_arch = "wasm32"))]` by construction (task 90 owns the web
//! verdict for `MYE1`, and the extractors behind it are bound to `lopdf` / `zip`
//! / `quick-xml`, which are desktop dependencies).
//!
//! So the attachment layer is **injected** ([`AttachmentDocs`]), exactly like
//! the extractor injection in `attachment_import_with_dir_ext`. Desktop passes
//! an implementation that reads the catalog and the cache; web passes
//! [`NoAttachmentDocs`].
//!
//! # What that means for search on web, stated plainly
//!
//! **A browser's search index covers note bodies and nothing else.** An
//! attachment's text is not searchable there. That is a capability boundary, not
//! a bug and not a gap to be closed by a fallback: the extraction that produces
//! the text cannot run in a browser, so a web index containing `att:` documents
//! could only contain STALE ones, synced from a desktop that built them. Stale
//! attachment hits are worse than absent ones — they point at text this client
//! cannot re-derive or verify.
//!
//! The absence is structural rather than argued: `collect_attachment_texts` does
//! not exist on `wasm32`, so there is no code path that could produce a dangling
//! `att:` doc even by mistake.
//!
//! # Best-effort, at every call site
//!
//! Neither function may block unlock, lock or quit, and neither surfaces a
//! user-facing error. A stale or empty index degrades search until the next
//! reconcile; it never degrades findability of the notes themselves, and never
//! touches note data. The `Result` exists so these are unit-testable — every
//! caller logs and swallows.
//!
//! # The manifest is re-derived at BOTH ends, never held
//!
//! Hydrate scans the notes directory for current header nonces; persist scans it
//! again before writing. Holding the manifest in state would let it drift from
//! disk, and a drifted manifest makes the next unlock re-decrypt everything (the
//! cheap failure) or skip a changed note (the expensive one). The `.myn` headers
//! are the single source of truth for staleness, and reading them costs a short
//! prefix read per note — no decrypt.

use crate::host::HostCtx;
use crate::plugins::vault_unlock::state::VaultRuntimeState;
#[cfg(test)]
use crate::search::persist::encode_snapshot;
use crate::search::persist::{decode_snapshot, reconcile};
use crate::search::SearchIndexState;
use crate::vault_io::VaultIo;
#[cfg(test)]
use crate::vault_io::WriteOpts;
use protocol::{parse_vault_meta_any, SubkeyRole, VAULT_META_ACCOUNT_HASH_LEN};
use std::collections::HashMap;
use std::path::Path;

/// Relative name of the append-only delta log beside `vault.search`
/// (`protocol.md` §9.6.6, myne-md/myne#87).
pub const SEARCH_DELTA_FILE: &str = "vault.search.delta";

/// One note rebuilt by hydrate, in the shape the first flush needs it: the id,
/// the title, the body and the note's attachment documents.
type ReindexedInput = (String, String, String, Vec<(String, String, String)>);

/// The delta log's path inside a vault.
///
/// One builder for the FILE, used by both the replay side and the append side:
/// the first landing handed `replay_log` the vault DIRECTORY, which read as a
/// failure and made replay return `None` — the same answer as "there is no log"
/// — so the log was never replayed anywhere and nothing failed loudly (myne#173).
fn delta_log_path(vault_dir: &Path) -> std::path::PathBuf {
    vault_dir.join(SEARCH_DELTA_FILE)
}

/// Why a hydrate / persist did not complete. No payload — the variant name is
/// the whole message, which keeps it DENY-list-safe for tracing.
#[derive(Debug)]
pub enum SearchSyncError {
    /// The slot was not `Unlocked` (the `root_key` peek failed). Hydrate has
    /// nothing to load into; persist has no key.
    SlotNotUnlocked,
    /// `vault.meta` missing or unreadable — needed for the `account_number_hash`
    /// AAD binding.
    InvalidVaultMeta,
    /// A store failure: reading `vault.meta`, scanning headers, or writing
    /// `vault.search`.
    Io,
    /// `encode_snapshot` failed (structurally unreachable under v0.1's fixed
    /// AEAD params; mapped defensively).
    Encode,
    /// The blocking encode task did not complete.
    Join,
}

/// Static label for tracing. A new variant compile-fails the match, which is the
/// point — a silently unlabelled failure is one nobody can grep for.
pub fn search_sync_error_kind(e: &SearchSyncError) -> &'static str {
    match e {
        SearchSyncError::SlotNotUnlocked => "slot_not_unlocked",
        SearchSyncError::InvalidVaultMeta => "invalid_vault_meta",
        SearchSyncError::Io => "io",
        SearchSyncError::Encode => "encode",
        SearchSyncError::Join => "join",
    }
}

/// Emit the skip event for a failed hydrate / persist.
///
/// Lives here rather than at the call site because the wasm entry crate carries
/// no `tracing` dependency — and adding one there to write two `warn!`s would be
/// a dependency decision made sideways, for logging. The event names and the
/// error labels belong next to the error type anyway, so a new variant is
/// labelled once.
///
/// `op` is `"hydrate"` or `"persist"`; both are `&'static str` so nothing
/// caller-supplied can reach the log.
pub fn log_search_sync_skip(op: &'static str, e: &SearchSyncError) {
    tracing::warn!(
        event = "search_index_skipped",
        op,
        reason = search_sync_error_kind(e),
    );
}

/// The per-note attachment-document layer, injected because it cannot exist on
/// every target.
///
/// Called once per note the hydrate actually decrypted — never for an unchanged
/// note, whose docs are already in the loaded snapshot. Returning an EMPTY
/// vector is meaningful and is not the same as not being called: it clears the
/// attachment docs of a note that no longer embeds any.
///
/// `Send` unconditionally: the native hook drives this from a `Send` future, and
/// on wasm32 the bound costs nothing (every implementation there is a unit
/// struct). Gating it per-target would be two trait definitions for one
/// contract, which is the shape the whole seam design exists to avoid.
pub trait AttachmentDocs: Send {
    /// `(attachment_id_hex, title, extracted_text)` for one note's embeds.
    fn for_note(
        &mut self,
        note_id: &str,
        title: &str,
        plaintext: &str,
    ) -> Vec<(String, String, String)>;
}

/// The web (and mobile) answer: no attachment documents at all.
///
/// Not a stub for something owed. The producer that would build these is absent
/// from this target's binary by `cfg`, so there is nothing to call — and an
/// index carrying `att:` docs it cannot re-derive would be worse than one
/// without them. See the module header.
pub struct NoAttachmentDocs;

impl AttachmentDocs for NoAttachmentDocs {
    fn for_note(&mut self, _: &str, _: &str, _: &str) -> Vec<(String, String, String)> {
        Vec::new()
    }
}

async fn account_number_hash(
    io: &dyn VaultIo,
    vault_dir: &Path,
) -> Result<(protocol::MetaVersion, [u8; VAULT_META_ACCOUNT_HASH_LEN]), SearchSyncError> {
    let bytes = io
        .read(&vault_dir.join("vault.meta"))
        .await
        .map_err(|_| SearchSyncError::Io)?;
    let version = protocol::meta_version_of(&bytes).unwrap_or(protocol::MetaVersion::V0_1);
    let meta = parse_vault_meta_any(&bytes).map_err(|_| SearchSyncError::InvalidVaultMeta)?;
    Ok((version, meta.account_number_hash))
}

/// Load `vault.search`, reconcile it against the notes directory, and swap the
/// result into `search`.
///
/// A note is decrypted **only** when its `content_nonce` differs from — or is
/// absent in — the loaded manifest, OR when the manifest certifies it at that
/// nonce but the index holds no document for it (myne#124: a snapshot written
/// before the writer-side coverage filter certified notes nothing had indexed).
/// An absent, AEAD-failing or schema-stale blob
/// decodes to an empty pair, which makes the reconcile a full rebuild rather
/// than an error: there is no state in which this refuses to produce an index.
pub async fn hydrate_search_index_core(
    io: &dyn VaultIo,
    host: &dyn HostCtx,
    vault_dir: &Path,
    state: &VaultRuntimeState,
    search: &SearchIndexState,
    attachments: &mut dyn AttachmentDocs,
) -> Result<(), SearchSyncError> {
    let shared = state
        .peek_unlocked_shared_singleton_key()
        .await
        .ok_or(SearchSyncError::SlotNotUnlocked)?;
    let (meta_version, account_hash) = account_number_hash(io, vault_dir).await?;
    let search_index_key = shared.derive(meta_version, SubkeyRole::SearchIndexKey);
    // Through the IO seam, NOT `notes_dir_under` (myne#303): that helper's root
    // check is a `std::fs` `Path::is_dir`, which on wasm32 is the
    // unsupported-platform stub and answers `false` for every path — so on the
    // web client this line returned `NotFound` before `vault.search` was ever
    // touched, and the best-effort caller swallowed it as a warning. The MYS1
    // index therefore never hydrated and never persisted there: every session
    // started empty, and only notes created or edited in THAT session were
    // findable. Notes pulled by sync were invisible to the palette entirely.
    let notes_dir = crate::paths::notes_dir_under_io(io, vault_dir)
        .await
        .map_err(|_| SearchSyncError::Io)?;

    // Decryption-free staleness scan: a short header prefix per note.
    let on_disk = crate::note_nonce::scan_on_disk_manifest_io(io, &notes_dir)
        .await
        .unwrap_or_default();

    // Through the SINGLETON fallback (myne#301). A rebuildable cache, so a lost
    // snapshot is not data loss — but on the web client a torn slot threw away
    // an intact copy and made every note stale, which is a full re-decrypt of
    // the vault on a path that exists to avoid exactly that.
    let base = crate::singleton::open_newest_and_sweep(
        io,
        &vault_dir.join("vault.search"),
        |blob: &[u8]| decode_snapshot(&search_index_key, &account_hash, blob).ok_or(()),
    )
    .await;
    // §9.6.9: a log extends only a base that DECODED. `Absent` and `Undecodable`
    // both ask for the rebuild, and replaying into a rejected base would
    // re-certify the bodies that gate exists to drop (the replayed nonce matches
    // the unchanged note, so reconcile never re-decrypts it).
    let base_decoded = base.is_ok();
    let (mut manifest, mut index) = base.unwrap_or_default();

    // Replay `vault.search.delta` (§9.6.8). The base above is loaded exactly as
    // before; the log only adds what a previous session appended to it, so a vault
    // that has no log takes the pre-delta path unchanged.
    let base_header = io
        .read_prefix(
            &vault_dir.join("vault.search"),
            protocol::SEARCH_BLOB_HEADER_LEN,
        )
        .await
        .ok();
    search.set_delta_cursor(match base_header.as_deref() {
        Some(header) if base_decoded && header.len() == protocol::SEARCH_BLOB_HEADER_LEN => {
            crate::search::persist::replay_log(
                io,
                &delta_log_path(vault_dir),
                &search_index_key,
                &account_hash,
                header,
                &mut index,
                &mut manifest,
            )
            .await
        }
        // No readable base header, or a base the gate rejected: there is
        // nothing for a log to extend, and the rebuild below is the answer
        // (§9.6.9).
        _ => None,
    });

    // Notes that vanished from disk: reconcile drops their body doc, and their
    // separate attachment docs are dropped explicitly below.
    let deleted_note_ids: Vec<String> = manifest
        .keys()
        .filter(|id| !on_disk.contains_key(*id))
        .cloned()
        .collect();

    let mut fetched: HashMap<String, (String, String)> = HashMap::new();
    let mut note_attachments: HashMap<String, Vec<(String, String, String)>> = HashMap::new();
    for (id, nonce) in &on_disk {
        // Skip only a note the manifest certifies AND the loaded index can
        // serve (myne#124). This loop decides what gets decrypted, so the
        // coverage test lives here as well as in `reconcile`: a fetch closure
        // can only hand back what this loop read.
        if manifest.get(id) == Some(nonce) && index.contains_doc(id) {
            continue; // unchanged — never decrypted
        }
        let Ok(plaintext) = crate::plugins::notes::commands::note_read_with_dir(
            notes_dir.clone(),
            state,
            id.clone(),
            io,
            host,
        )
        .await
        else {
            // Unreadable (locked mid-hydrate, corrupt, non-UTF-8): leave it for
            // the next pass. No id or cause logged — reconcile leaves the prior
            // index entry intact, so this degrades to staleness, never to loss.
            continue;
        };
        let title = crate::plugins::notes::title_extract::resolve_note_title(plaintext.as_bytes())
            .unwrap_or_default();

        // A drawing note has no markdown embeds: its body doc is the PROJECTED
        // scene text, never the raw ```excalidraw JSON, and it gets no
        // attachment docs. Parity with the incremental path — without it the
        // projection would survive one session and be replaced by JSON at the
        // next unlock.
        if crate::plugins::notes::drawing_text::is_drawing(plaintext.as_bytes()) {
            let body =
                crate::plugins::notes::drawing_text::project_drawing_text(plaintext.as_bytes())
                    .unwrap_or_default();
            fetched.insert(id.clone(), (title, body));
            continue;
        }

        note_attachments.insert(id.clone(), attachments.for_note(id, &title, &plaintext));
        fetched.insert(id.clone(), (title, plaintext.to_string()));
    }
    let reindexed = fetched.len();
    // The notes this pass rebuilt, kept so the first flush of the session can
    // describe exactly them (a delta record, not a whole-snapshot rewrite). It is
    // a transient clone of what was just decrypted, dropped once `replace` has
    // taken the index and the marks are in.
    let reindexed_inputs: Vec<ReindexedInput> = fetched
        .iter()
        .map(|(note_id, (title, body))| {
            (
                note_id.clone(),
                title.clone(),
                body.clone(),
                note_attachments.get(note_id).cloned().unwrap_or_default(),
            )
        })
        .collect();

    reconcile(&mut index, &mut manifest, &on_disk, |id| fetched.remove(id));
    for id in &deleted_note_ids {
        index.remove_note_attachments(id);
    }
    for (note_id, atts) in &note_attachments {
        index.set_note_attachments(note_id, atts);
    }
    search.replace(index);
    // `replace` starts a fresh dirty set, and hydrate is the writer here, so it
    // marks what it changed. Without this the reconcile would be persisted by
    // nothing and every unlock would decrypt the same notes again.
    for (note_id, title, body, atts) in &reindexed_inputs {
        search.note_reindexed(note_id, title, body, atts);
    }
    for note_id in &deleted_note_ids {
        search.note_removed(note_id);
    }

    tracing::info!(
        event = "search_index_hydrated",
        reindexed,
        total = on_disk.len(),
    );
    Ok(())
}

/// Snapshot the live index, pair it with a freshly-scanned nonce manifest, and
/// write the encrypted `vault.search` blob.
///
/// The manifest is re-derived from disk here rather than carried, so the
/// persisted snapshot matches the notes directory exactly and the next unlock
/// takes the skip-everything path. MUST run while the slot is still `Unlocked`.
pub async fn persist_search_index_core(
    io: &dyn VaultIo,
    vault_dir: &Path,
    state: &VaultRuntimeState,
    search: &SearchIndexState,
) -> Result<(), SearchSyncError> {
    // The dirty gate (myne-md/myne#81): an unchanged vault writes NOTHING, no
    // record and no base. Checked before the key work so an idle tick costs a
    // counter read.
    let dirty = search.dirty_snapshot();
    if dirty.notes.is_empty() && !dirty.requires_compaction {
        // Nothing to describe. Record the revision so the timer stops asking, and
        // leave every byte on disk alone.
        search.settle_persisted(dirty.revision, &[]);
        return Ok(());
    }

    // The writer guard is held across the write below, so a concurrent lock
    // cannot zeroize the key underneath it.
    let (_slots_guard, shared, _vmh) = state
        .hold_unlocked_shared_singleton_material()
        .await
        .ok_or(SearchSyncError::SlotNotUnlocked)?;
    // Hold off a shared-singleton reseal across this read-modify-write
    // (myne-md/myne#711 task 15).
    let _quiesce = crate::singleton_quiesce::shared().await;
    let (meta_version, account_hash) = account_number_hash(io, vault_dir).await?;
    let search_index_key = shared.derive(meta_version, SubkeyRole::SearchIndexKey);
    // Through the IO seam, NOT `notes_dir_under` (myne#303): that helper's root
    // check is a `std::fs` `Path::is_dir`, which on wasm32 is the
    // unsupported-platform stub and answers `false` for every path — so on the
    // web client this line returned `NotFound` before `vault.search` was ever
    // touched, and the best-effort caller swallowed it as a warning. The MYS1
    // index therefore never hydrated and never persisted there: every session
    // started empty, and only notes created or edited in THAT session were
    // findable. Notes pulled by sync were invisible to the palette entirely.
    let notes_dir = crate::paths::notes_dir_under_io(io, vault_dir)
        .await
        .map_err(|_| SearchSyncError::Io)?;

    let scanned = crate::note_nonce::scan_on_disk_manifest_io(io, &notes_dir)
        .await
        .unwrap_or_default();
    let total = scanned.len();
    let index = search.snapshot();

    // Persist a manifest entry ONLY for a note the index actually holds a
    // document for (myne#305).
    //
    // The manifest is not a description of the notes directory — it is a claim
    // that the index shipped beside it already covers each listed note AT that
    // content nonce, and the next hydrate reads it exactly that way (a matching
    // nonce skips a note only when the index also holds a document for it —
    // never decrypted). Pairing a freshly-scanned manifest with whatever the
    // index happened to hold made that claim about notes nobody had indexed.
    //
    // Sync is how they get there: `apply_pulled_note_blob` writes another
    // device's note straight to disk with no index side effect, so the note is
    // absent from the live index for the rest of the session — and then the
    // 120 s flush timer certified it. From that point search reported the note
    // did not contain text it does contain, permanently, across restarts. The
    // only escapes were editing it locally (a new nonce) or the blob failing to
    // decode.
    //
    // Filtering here does not index anything; it makes the omission SELF-
    // HEALING instead of self-sealing. An unindexed note simply stays stale, so
    // the next hydrate decrypts and indexes it like any changed note.
    let on_disk: crate::note_nonce::NonceManifest = scanned
        .into_iter()
        .filter(|(id, _)| index.contains_doc(id))
        .collect();
    let certified = on_disk.len();
    if certified < total {
        tracing::debug!(
            stage = "persist_search_index",
            omitted = total - certified,
            "notes on disk that the index does not cover are left out of the manifest"
        );
    }

    // The delta/log half lives in `search::persist` so it can be tested over a
    // memory store without a Tauri runtime. Everything above is the key and state
    // plumbing; everything below is one decision and its IO.
    let base_path = vault_dir.join("vault.search");
    let log_path = delta_log_path(vault_dir);
    let cursor = search.delta_cursor();
    let dirty_ids: Vec<String> = dirty.notes.iter().map(|n| n.note_id.clone()).collect();

    let outcome = crate::search::persist::run_flush(
        io,
        &base_path,
        &log_path,
        &search_index_key,
        &account_hash,
        &index,
        &on_disk,
        &dirty.notes,
        dirty.requires_compaction,
        cursor,
    )
    .await
    .map_err(|e| match e {
        crate::search::persist::FlushError::Io => SearchSyncError::Io,
        crate::search::persist::FlushError::Join => SearchSyncError::Join,
        crate::search::persist::FlushError::Encode => SearchSyncError::Encode,
    })?;
    search.set_delta_cursor(Some(outcome.cursor));
    search.settle_persisted(dirty.revision, &dirty_ids);

    tracing::info!(
        event = "search_index_persisted",
        total,
        mode = if outcome.wrote_nothing {
            "none"
        } else {
            "delta"
        },
    );
    Ok(())
}

// ── the query side (tasks 14 + 83) ─────────────────────────────────────────
//
// Moved here from `src-tauri/src/plugins/notes/desktop_commands.rs` with the
// lifecycle above. Nothing about ranking a query against an in-RAM index is
// platform-specific — it is a gate, a `query`, and a shape change — and leaving
// it behind would have meant a web client with a populated index and no way to
// ask it anything.

/// One ranked hit, as the WebView renders it.
///
/// `matched_in` drives the palette's "matched in body" badge: a body-only hit is
/// a note whose title does not contain the query. Snippets are deliberately
/// absent — the index stores postings and titles, not bodies, and decrypting per
/// hit to build one was rejected on threat-model grounds.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SearchResult {
    pub note_id: String,
    pub title: String,
    pub score: f32,
    pub matched_in: crate::search::MatchedIn,
    /// `None` for a note-body hit; `Some(attachment_id_hex)` when the hit is an
    /// embedded attachment's extracted text (its own doc,
    /// `att:<attachment_id>:<note_id>`). `note_id` is the embedding note either
    /// way, so the palette opens the same note; a `Some` badges the row.
    ///
    /// **Always `None` on a browser**, and structurally so: that client's index
    /// carries no `att:` documents because the producer does not exist there.
    pub attachment_id: Option<String>,
    /// The index terms the ranker matched on this note, best first.
    ///
    /// `#[serde(skip)]` because the palette does not read it: it exists so a
    /// consumer that anchors an excerpt on the match can ask the ranker instead of
    /// re-searching the note body for the raw query, which misses the moment the
    /// query is more than one adjacent word or matched through a stem
    /// (myne-md/myne#83). Keeping it off the wire also keeps the palette's payload
    /// exactly as large as it was.
    #[serde(skip)]
    pub matched_terms: Vec<String>,
}

/// Upper bound on results returned per query.
///
/// The index returns the full BM25-ranked match set, and a broad type-ahead
/// prefix on a large vault can match thousands of notes. The palette renders
/// ~10–20 rows, so an unbounded set is wasted IPC and render. Result-shaping
/// only — the index data model and the `MYS1` blob are untouched.
pub const NOTE_SEARCH_RESULT_CAP: usize = 50;

/// Which of the index's two ranked passes a caller wants (myne-md/myne#170).
///
/// [`Self::Exact`] matches raw tokens, their stems, and the bare folded keys an
/// attachment doc carries; [`Self::Folded`] matches the folded family, which is what
/// reaches a body that spells the word with different accents. They are separate
/// calls because the choice between them is an ELIGIBILITY question: an exact hit a
/// caller is about to discard must not suppress the folded pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchPass {
    Exact,
    Folded,
}

/// Rank `query` against the live index.
///
/// Gated on `Slot::Unlocked` and returns an EMPTY vector when it is not — not an
/// error. A locked vault has nothing to say about its contents, and an index
/// that has not yet been zeroized must not answer through this door.
///
/// The exact pass first, the folded pass only when it found NOTHING. That is the
/// right rule for a caller that renders every hit (the palette) and the wrong one
/// for a caller that discards hits afterwards; see [`note_search_pass_core`].
pub async fn note_search_core(
    state: &VaultRuntimeState,
    search: &SearchIndexState,
    query: &str,
) -> Vec<SearchResult> {
    let exact = note_search_pass_core(state, search, query, SearchPass::Exact).await;
    if !exact.is_empty() {
        return exact;
    }
    note_search_pass_core(state, search, query, SearchPass::Folded).await
}

/// One named pass of [`note_search_core`]: the same gate, cap and wire shape, with
/// the exact/folded choice left to the caller.
///
/// A caller that filters ranked hits (the MCP door) needs the passes apart, because
/// "the exact pass found something" and "the exact pass found something the caller
/// may SEE" are different questions (myne-md/myne#170).
pub async fn note_search_pass_core(
    state: &VaultRuntimeState,
    search: &SearchIndexState,
    query: &str,
    pass: SearchPass,
) -> Vec<SearchResult> {
    note_search_pass_core_bounded(state, search, query, pass, Some(NOTE_SEARCH_RESULT_CAP)).await
}

/// One ranked pass without the palette's result cap. The MCP door filters by
/// liveness, grant and folder BEFORE shaping its own page, so capping the global
/// ranking first would hide eligible hits below the cap and falsify its count.
/// Palette and CLI callers keep using [`note_search_pass_core`].
pub async fn note_search_pass_core_uncapped(
    state: &VaultRuntimeState,
    search: &SearchIndexState,
    query: &str,
    pass: SearchPass,
) -> Vec<SearchResult> {
    note_search_pass_core_bounded(state, search, query, pass, None).await
}

async fn note_search_pass_core_bounded(
    state: &VaultRuntimeState,
    search: &SearchIndexState,
    query: &str,
    pass: SearchPass,
    cap: Option<usize>,
) -> Vec<SearchResult> {
    use crate::plugins::vault_unlock::state::SlotKind;
    if !matches!(state.slot_kind_active().await, SlotKind::Unlocked) {
        return Vec::new();
    }
    let hits = match pass {
        SearchPass::Exact => search.query_exact(query),
        SearchPass::Folded => search.query_folded(query),
    };
    let hits = match cap {
        Some(cap) => hits.into_iter().take(cap).collect::<Vec<_>>(),
        None => hits,
    };
    hits.into_iter()
        .map(|hit| {
            // An attachment doc's id carries its provenance
            // (`att:<attachment>:<note>`); decode it so the WebView opens the
            // embedding note and can badge an attachment-content match.
            let (note_id, attachment_id) = match crate::search::doc_id::parse_search_doc_id(&hit.id)
            {
                crate::search::doc_id::SearchDocId::Attachment {
                    attachment_id,
                    note_id,
                } => (note_id.to_string(), Some(attachment_id.to_string())),
                crate::search::doc_id::SearchDocId::Note { note_id } => (note_id.to_string(), None),
            };
            SearchResult {
                note_id,
                title: hit.title,
                score: hit.score,
                matched_in: hit.matched_in,
                matched_terms: hit.matched_terms,
                attachment_id,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::vault_unlock::state::{fixture_unlocked_with_keys, test_vault_id};
    use crate::search::SearchIndexState;
    use crate::test_support::{block_on, seed_real_vault_meta, ScopedTempDir};

    /// A vault directory with a parseable `vault.meta` and an unlocked slot.
    async fn seeded() -> (ScopedTempDir, VaultRuntimeState) {
        let dir = ScopedTempDir::new("search-persist").unwrap();
        seed_real_vault_meta(dir.path(), 0x5a);
        std::fs::create_dir_all(dir.path().join("notes")).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(test_vault_id(), fixture_unlocked_with_keys(7, 9, 1))
            .await;
        (dir, state)
    }

    async fn create(dir: &Path, state: &VaultRuntimeState, body: &str) -> String {
        crate::plugins::notes::commands::note_create_with_dir(
            dir.join("notes"),
            state,
            body.to_string(),
            &crate::vault_io::StdVaultIo,
            &crate::host::NoopHost,
        )
        .await
        .expect("create note")
    }

    // ── myne#305: the manifest is a claim about the INDEX, not about disk ───
    //
    // `apply_pulled_note_blob` writes another device's note straight to disk
    // with no index side effect, so the note is absent from the live index for
    // the rest of the session. The 120 s flush timer then persisted a
    // freshly-scanned manifest beside that index — certifying the note as
    // covered at its current content nonce. The next hydrate read the manifest
    // as authoritative and skipped it, and every later persist re-certified it:
    // search reported the note did not contain text it does contain, forever,
    // across restarts.
    //
    // The escape was editing the note locally (a new nonce) or the blob failing
    // to decode. Filtering the manifest to what the index actually holds turns
    // that from self-SEALING into self-HEALING.
    #[test]
    fn persist_does_not_certify_a_note_the_index_never_saw() {
        block_on(async {
            let (dir, state) = seeded().await;
            let indexed = create(dir.path(), &state, "# Indexed\nlocal body\n").await;
            let pulled = create(dir.path(), &state, "# Pulled\nsynchrotron\n").await;

            // Only the local note reached the index — the pulled one is on disk
            // and nothing told the index about it.
            let search = SearchIndexState::default();
            search.upsert(&indexed, "Indexed", "local body");

            persist_search_index_core(&crate::vault_io::StdVaultIo, dir.path(), &state, &search)
                .await
                .expect("persist");

            // A fresh session: hydrate from the blob just written.
            let rehydrated = SearchIndexState::default();
            hydrate_search_index_core(
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
                dir.path(),
                &state,
                &rehydrated,
                &mut NoAttachmentDocs,
            )
            .await
            .expect("hydrate");

            let hits = rehydrated.query("synchrotron");
            assert!(
                hits.iter().any(|h| h.id == pulled),
                "the un-indexed note must be treated as STALE and re-indexed, \
                 not certified as covered"
            );
            // The note that WAS indexed is still there — the filter must not
            // throw away a legitimate certification.
            assert!(!rehydrated.query("local").is_empty());
        });
    }

    #[test]
    fn persist_still_certifies_everything_the_index_holds() {
        // The other direction: with a complete index, nothing is dropped, so a
        // clean unlock still takes the skip-everything path rather than
        // re-decrypting the whole vault.
        block_on(async {
            let (dir, state) = seeded().await;
            let a = create(dir.path(), &state, "# A\nalpha\n").await;
            let b = create(dir.path(), &state, "# B\nbeta\n").await;
            let search = SearchIndexState::default();
            search.upsert(&a, "A", "alpha");
            search.upsert(&b, "B", "beta");
            persist_search_index_core(&crate::vault_io::StdVaultIo, dir.path(), &state, &search)
                .await
                .expect("persist");

            // Delete the bodies: a hydrate that re-decrypts would now FAIL to
            // find them, so surviving hits prove the skip path was taken.
            std::fs::remove_file(dir.path().join("notes").join(format!("{a}.myn"))).unwrap();
            std::fs::remove_file(dir.path().join("notes").join(format!("{b}.myn"))).unwrap();
            let rehydrated = SearchIndexState::default();
            hydrate_search_index_core(
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
                dir.path(),
                &state,
                &rehydrated,
                &mut NoAttachmentDocs,
            )
            .await
            .expect("hydrate");
            // Both notes are gone from disk, so reconcile drops them — which is
            // the correct answer and also proves the manifest carried them.
            assert!(rehydrated.query("alpha").is_empty());
            assert!(rehydrated.query("beta").is_empty());
        });
    }

    // ── myne#173: hydrate replays the log, from the log FILE ────────
    //
    // `replay_log` was handed the vault DIRECTORY. `io.read` on a directory
    // fails, replay answered `None`, and `None` is also the answer for "this
    // vault has no log" — so the feature was inert on every host and nothing
    // failed loudly. The codec tests could not catch it: they build the path
    // themselves, so only a drive through hydrate exercises the call site.
    #[test]
    fn hydrate_replays_the_record_a_flush_appended() {
        block_on(async {
            let io = crate::vault_io::StdVaultIo;
            let (dir, state) = seeded().await;
            let note = create(dir.path(), &state, "# Note\nalpha\n").await;

            // Flush 1: there is no base on disk yet, so this writes the base AND
            // the first record, and leaves the cursor the next flush appends
            // after.
            let search = SearchIndexState::default();
            search.upsert(&note, "Note", "alpha");
            persist_search_index_core(&io, dir.path(), &state, &search)
                .await
                .expect("persist base");
            // Flush 2: the base exists and its tag matches, so this can only be
            // a record APPENDED to the log.
            search.upsert(&note, "Note", "quasar");
            persist_search_index_core(&io, dir.path(), &state, &search)
                .await
                .expect("append record");
            assert!(
                dir.path().join(SEARCH_DELTA_FILE).exists(),
                "precondition: the flushes left a log for hydrate to replay"
            );

            // The note's file is untouched, so its content nonce still matches
            // the base's manifest entry: hydrate skips decrypting it, and only
            // the replayed record can put the note's NEW body in the index.
            let rehydrated = SearchIndexState::default();
            hydrate_search_index_core(
                &io,
                &crate::host::NoopHost,
                dir.path(),
                &state,
                &rehydrated,
                &mut NoAttachmentDocs,
            )
            .await
            .expect("hydrate");

            assert!(
                rehydrated.query("quasar").iter().any(|h| h.id == note),
                "hydrate must replay the appended record: with the vault directory \
                 passed to replay_log this query is empty and the log is inert"
            );
            // The later record REPLACES the note's document, so it also drops the
            // terms only the base held: replay is in record order, not a merge.
            assert!(
                rehydrated.query("alpha").is_empty(),
                "the appended record must overwrite the base's document for the note"
            );
        });
    }

    // ── myne#124: coverage, not only the nonce, decides staleness ───────────
    //
    // The writer filter above stops NEW snapshots from certifying an un-indexed
    // note but cannot heal the ones already on disk: such a blob's manifest
    // names every note on disk while its index holds only what the RAM index had
    // seen, so a synced note was skipped on a matching nonce forever.
    #[test]
    fn hydrate_reindexes_a_note_the_manifest_certifies_but_the_index_lacks() {
        block_on(async {
            let (dir, state) = seeded().await;
            let indexed = create(dir.path(), &state, "# Indexed\nlocal body\n").await;
            let uncovered = create(dir.path(), &state, "# Pulled\nsynchrotron\n").await;

            // The blob a pre-filter writer produced: manifest from a notes-dir
            // scan (so `uncovered` is certified at its current nonce), index
            // from the RAM snapshot that never held it.
            let io = crate::vault_io::StdVaultIo;
            let manifest =
                crate::note_nonce::scan_on_disk_manifest_io(&io, &dir.path().join("notes"))
                    .await
                    .expect("readable notes directory");
            assert!(
                manifest.contains_key(&uncovered),
                "precondition: the manifest certifies the un-indexed note"
            );
            let partial = SearchIndexState::default();
            partial.upsert(&indexed, "Indexed", "local body");
            let shared = state
                .peek_unlocked_shared_singleton_key()
                .await
                .expect("slot unlocked");
            let (meta_version, account_hash) = account_number_hash(&io, dir.path())
                .await
                .expect("vault.meta");
            let key = shared.derive(meta_version, SubkeyRole::SearchIndexKey);
            let blob = encode_snapshot(&key, &account_hash, &manifest, &partial.snapshot())
                .expect("encode snapshot");
            io.write(
                &dir.path().join("vault.search"),
                &blob,
                WriteOpts::default(),
            )
            .await
            .expect("write blob");

            let rehydrated = SearchIndexState::default();
            hydrate_search_index_core(
                &io,
                &crate::host::NoopHost,
                dir.path(),
                &state,
                &rehydrated,
                &mut NoAttachmentDocs,
            )
            .await
            .expect("hydrate");

            assert!(
                rehydrated
                    .query("synchrotron")
                    .iter()
                    .any(|h| h.id == uncovered),
                "a manifest entry at a matching nonce with no document behind it \
                 must be re-indexed, not skipped on its nonce"
            );
            // The certified note is still skipped, and still findable: the heal
            // must not turn the fast path into a full re-decrypt.
            assert!(!rehydrated.query("local").is_empty());
        });
    }
}
