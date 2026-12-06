// SPDX-License-Identifier: AGPL-3.0-only
//! Encrypted persistence + load/reconcile for the search index
//! (`search-index` feature, MYND-29 Task 7).
//!
//! This module owns the **testable core** of the persistence lifecycle:
//! - serialize `{manifest, index}` into the opaque inner plaintext of the
//!   protocol `vault.search` (`MYS1`) blob, and the reverse;
//! - read a `.myn` header's `content_nonce` WITHOUT decrypting it (the
//!   staleness signal — any save re-encrypts and changes the nonce);
//! - **reconcile** a loaded index against the notes dir's current nonces:
//!   re-index only the notes whose nonce changed, or that the index holds no
//!   document for, drop deleted, add new — producing an index identical to a
//!   full rebuild.
//!
//! The IO lifecycle that drives these (load+reconcile on unlock, persist on
//! graceful lock/quit + periodic flush, full rebuild via `note_read`) is the
//! impure shell wired into the unlock/lock paths; this core is pure +
//! injectable (`fetch` closure) so it unit-tests without a Tauri runtime.
//!
//! `manifest` and `index` both ride INSIDE the AEAD envelope: the manifest
//! holds `note_id`s + content nonces (DENY-list correlation tags), so it must
//! never sit in the cleartext blob header. The protocol codec
//! (`search_blob.rs`) is payload-agnostic and treats this whole snapshot as
//! opaque bytes.

use super::{DeltaCursor, DirtyInput, Document, InvertedIndex, SearchIndex};
use crate::vault_io::{VaultIo, WriteOpts};
use protocol::search_delta::{
    encode_search_delta_record, search_delta_base_tag, SearchDeltaHeader, SearchDeltaReader,
    SEARCH_DELTA_BASE_TAG_LEN, SEARCH_DELTA_HEADER_LEN, SEARCH_DELTA_MAX_BYTES,
    SEARCH_DELTA_MAX_RECORD_BYTES, SEARCH_DELTA_RECORD_OVERHEAD,
};
use protocol::{
    decode_search_index_blob, encode_search_index_blob, SearchBlobError, AEAD_KEY_LEN,
    SEARCH_BLOB_ACCOUNT_HASH_LEN,
};
use serde::{Deserialize, Serialize};
use std::path::Path;

// The decryption-free `.myn` `content_nonce` primitives live in this same
// crate (`crate::note_nonce`) so the shared vault-indices plugin core can reuse
// the identical scan. Re-exported so every existing
// `crate::search::persist::{NonceManifest, read_myn_content_nonce,
// MYN_CONTENT_NONCE_LEN, MYN_HEADER_PREFIX_FOR_NONCE}` path keeps resolving
// desktop-side through the `pub use myne_core::search;` shim
// (`MYN_CONTENT_NONCE_LEN` is a path-compat re-export used only by tests here).
#[allow(unused_imports)]
pub use crate::note_nonce::{
    read_myn_content_nonce, NonceManifest, MYN_CONTENT_NONCE_LEN, MYN_HEADER_PREFIX_FOR_NONCE,
};

/// Search snapshot SCHEMA generation (MYND-448a) — bumped when the index's doc
/// MODEL changes, INDEPENDENT of `extractor_version` (which tracks the
/// attachment-text extractor and also gates the MYE1 caches). `v2` = attachment
/// text lives in SEPARATE docs (`att:<id>:<note_id>`) with UNFOLDED note bodies;
/// a `v1` blob (folded bodies, no attachment docs) fails the version gate below
/// → full rebuild into the new model. Keeping this separate from
/// `extractor_version` means the doc-model change forces a search rebuild
/// WITHOUT invalidating every MYE1 extracted-text cache.
const SEARCH_SNAPSHOT_SCHEMA_SEPARATE_ATTACHMENT_DOCS: u8 = 2;

/// Borrowed snapshot for the encode side (avoids cloning the index).
///
/// `extractor_version` (MYND-328) is the attachment-text extractor generation.
/// `schema_version` (MYND-448a) is the index doc-model generation. Both ride at
/// the tail so a snapshot serialized before either field existed fails postcard
/// decode → full rebuild (postcard is non-self-describing, so a missing trailing
/// field is a decode error).
#[derive(Serialize)]
struct SnapshotRef<'a> {
    manifest: &'a NonceManifest,
    index: &'a InvertedIndex,
    extractor_version: u8,
    schema_version: u8,
}

/// Owned snapshot for the decode side.
#[derive(Deserialize)]
struct SnapshotOwned {
    manifest: NonceManifest,
    index: InvertedIndex,
    extractor_version: u8,
    schema_version: u8,
}

/// Encrypt `{manifest, index}` into a `vault.search` (`MYS1`) blob. The caller
/// `atomic_write`s the returned bytes to `<vault>/vault.search`.
pub fn encode_snapshot(
    search_index_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; SEARCH_BLOB_ACCOUNT_HASH_LEN],
    manifest: &NonceManifest,
    index: &InvertedIndex,
) -> Result<Vec<u8>, SearchBlobError> {
    let plaintext = postcard::to_allocvec(&SnapshotRef {
        manifest,
        index,
        extractor_version: protocol::ATTACHMENT_TEXT_BLOB_EXTRACTOR_VERSION,
        schema_version: SEARCH_SNAPSHOT_SCHEMA_SEPARATE_ATTACHMENT_DOCS,
    })
    .unwrap_or_default();
    encode_search_index_blob(search_index_key, account_number_hash, &plaintext)
}

/// Decrypt + deserialize a `vault.search` blob back into `(manifest, index)`.
/// `None` on any failure (absent/AEAD-fail/unsupported-format/malformed) — the
/// caller falls to a full rebuild.
pub fn decode_snapshot(
    search_index_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; SEARCH_BLOB_ACCOUNT_HASH_LEN],
    blob: &[u8],
) -> Option<(NonceManifest, InvertedIndex)> {
    let plaintext = decode_search_index_blob(search_index_key, account_number_hash, blob).ok()?;
    let snap: SnapshotOwned = postcard::from_bytes(&plaintext).ok()?;
    // A snapshot built under a different attachment-text extractor generation is
    // stale (§ 9.6.4): reject → caller rebuilds so the current extractor's text
    // is re-extracted. A pre-MYND-328 snapshot lacks the field and already fails
    // the `from_bytes` above (postcard is non-self-describing) → same rebuild.
    if snap.extractor_version != protocol::ATTACHMENT_TEXT_BLOB_EXTRACTOR_VERSION {
        return None;
    }
    // MYND-448a: a snapshot from a different index doc-model is stale — a v1
    // (folded-body) blob must rebuild into the v2 separate-attachment-doc model.
    if snap.schema_version != SEARCH_SNAPSHOT_SCHEMA_SEPARATE_ATTACHMENT_DOCS {
        return None;
    }
    // myne#84: derive the reserved-prefixed folded key family from the keys the
    // snapshot already carries. A blob written before that family existed holds
    // no `~` keys, and no shape change can say so — so every decode brings the
    // index to the current model instead of leaving the folded fallback inert
    // until each note is edited. Idempotent: the family is re-derived, not added
    // to (see `InvertedIndex::rebuild_folded_postings`).
    let mut index = snap.index;
    index.rebuild_folded_postings();
    Some((snap.manifest, index))
}

// ── the delta record (`vault.search.delta`, myne-md/myne#87) ─────────────────
//
// One record per flush, for the notes whose indexed state changed since the base
// or the previous record. The record framing and the AEAD live in the protocol
// crate (`protocol::search_delta`); this module owns the plaintext, which
// `docs/spec/protocol.md` §9.6.7 leaves engine-opaque.
//
// §9.6.7 puts three obligations on that choice, and they are the reason the shape
// below is what it is:
//
//  1. **Self-contained per note.** An upsert carries the note's nonce AND every
//     document the base snapshot would hold for it (its body doc and its `att:`
//     docs), so replay never needs an earlier record to interpret a later one.
//  2. **Ordered inside a record.** Postcard preserves the `Vec` order, and the
//     fold applies it in that order.
//  3. **Equivalent to a compaction.** Applying the base and then an epoch's
//     records yields what a compaction taken after the last record would have
//     written. The fold below is the same `add` / `remove` / `set_note_attachments`
//     calls the live index gets, so it cannot drift from the writer.

/// Compact when the log reaches the size of the base it extends (§9.6.9's
/// `DELTA_COMPACT_RATIO`), with a floor so a young vault does not compact on every
/// flush while its base is smaller than one record.
pub const MIN_DELTA_COMPACT_BYTES: u64 = 256 * 1024;

/// One note's complete indexed state, as a delta record carries it.
#[derive(Clone, Serialize, Deserialize)]
pub struct DeltaNote {
    pub note_id: String,
    /// The `.myn` header nonce observed when the note was indexed (§9.6.4). Replay
    /// restores it as the manifest entry, so the next unlock's nonce diff is
    /// against the state this record actually holds.
    pub content_nonce: [u8; MYN_CONTENT_NONCE_LEN],
    pub title: String,
    pub body: String,
    /// `(attachment_id_hex, title, extracted_text)` per embedded attachment doc.
    pub attachments: Vec<(String, String, String)>,
}

/// One operation in a record: replace a note's whole indexed state, or drop it.
#[derive(Clone, Serialize, Deserialize)]
pub enum DeltaOp {
    Upsert(DeltaNote),
    Remove { note_id: String },
}

/// Serialize one record's plaintext. Empty input is refused by the protocol layer
/// (§9.6.7: a flush with no change writes no record at all).
pub fn encode_delta_record(ops: &[DeltaOp]) -> Option<Vec<u8>> {
    postcard::to_allocvec(&ops.to_vec()).ok()
}

/// Deserialize one record's plaintext. `None` on any failure, which the caller
/// treats as "stop replaying here" — never as "apply what parsed".
pub fn decode_delta_record(bytes: &[u8]) -> Option<Vec<DeltaOp>> {
    postcard::from_bytes::<Vec<DeltaOp>>(bytes).ok()
}

/// Apply one record to the loaded base state, in record order.
///
/// The calls mirror the writer's: a note's body doc is `add`ed by id, its
/// attachment docs are replaced wholesale by `set_note_attachments`, and a
/// tombstone drops both. A note that carries no attachments sets the EMPTY set, so
/// a record also clears attachment docs of a note that stopped embedding them.
pub fn apply_delta_ops(index: &mut InvertedIndex, manifest: &mut NonceManifest, ops: &[DeltaOp]) {
    for op in ops {
        match op {
            DeltaOp::Upsert(note) => {
                index.add(Document {
                    id: note.note_id.clone(),
                    title: note.title.clone(),
                    body: note.body.clone(),
                });
                index.set_note_attachments(&note.note_id, &note.attachments);
                manifest.insert(note.note_id.clone(), note.content_nonce);
            }
            DeltaOp::Remove { note_id } => {
                index.remove(note_id);
                index.remove_note_attachments(note_id);
                manifest.remove(note_id);
            }
        }
    }
}

/// Build the operations for one flush, or `None` when a note cannot be described
/// faithfully and the caller must compact instead.
///
/// `nonces` is the freshly scanned manifest, filtered to notes the index covers
/// (the same coverage rule the base writer applies, myne#305). A dirty note with
/// no document in `nonces` is skipped: the pushed/indexed state disagrees with
/// disk, and a record certifying it would be exactly the claim §9.6.4 forbids.
pub fn plan_delta_ops(
    dirty: &[crate::search::DirtyInput],
    nonces: &NonceManifest,
    has_attachment_docs: impl Fn(&str) -> bool,
) -> Option<Vec<DeltaOp>> {
    let mut ops = Vec::with_capacity(dirty.len());
    for note in dirty {
        if note.removed {
            ops.push(DeltaOp::Remove {
                note_id: note.note_id.clone(),
            });
            continue;
        }
        let Some(nonce) = nonces.get(&note.note_id) else {
            continue; // not on disk any more, or not covered: reconcile's job
        };
        let (Some(title), Some(body)) = (note.title.as_ref(), note.body.as_ref()) else {
            // The mutator never supplied a body: a record here would drop the
            // note's terms (§9.6.7 obligation 1). Compaction instead.
            return None;
        };
        let attachments = match note.attachments.as_ref() {
            Some(atts) => atts.clone(),
            // The attachment side was never set this session. It is safe only if
            // the note HAS none, because a record asserts the complete set.
            None if !has_attachment_docs(&note.note_id) => Vec::new(),
            None => return None,
        };
        ops.push(DeltaOp::Upsert(DeltaNote {
            note_id: note.note_id.clone(),
            content_nonce: *nonce,
            title: title.clone(),
            body: body.clone(),
            attachments,
        }));
    }
    Some(ops)
}

/// Incrementally reconcile a loaded `index` + `manifest` against the notes
/// dir's current `on_disk` nonces, so the result is IDENTICAL to a full
/// rebuild but only touches changed notes:
///
/// - in manifest but not on disk → **deleted** → remove from index + manifest;
/// - on disk with a nonce differing from (or absent in) the manifest, OR with a
///   matching nonce the index holds no document for → **changed / new /
///   never-indexed** → `fetch` its (title, body), re-index, update manifest;
/// - nonce matches the manifest AND the index holds a document for the note →
///   **unchanged** → skipped (not fetched).
///
/// The document half of that skip is not redundant (myne#124): a snapshot
/// written before the writer-side coverage filter (myne#305) certifies a synced
/// or imported note at its current nonce with no document behind it, and the
/// nonce alone cannot tell that from "unchanged".
///
/// `fetch` returns the note's `(title, body)` (the desktop shell decrypts via
/// `note_read`); a `None` return (unreadable note) leaves that note untouched
/// this pass — it retries on the next reconcile.
///
/// A full rebuild is just this called with an empty `index`/`manifest` against
/// every on-disk note.
pub fn reconcile(
    index: &mut InvertedIndex,
    manifest: &mut NonceManifest,
    on_disk: &NonceManifest,
    mut fetch: impl FnMut(&str) -> Option<(String, String)>,
) {
    // Deleted notes: in the manifest but gone from disk.
    let removed: Vec<String> = manifest
        .keys()
        .filter(|id| !on_disk.contains_key(*id))
        .cloned()
        .collect();
    for id in removed {
        index.remove(&id);
        manifest.remove(&id);
    }

    // Changed, new, or never-indexed notes: the nonce differs from (or is
    // absent in) the manifest, or the manifest entry is a claim the index
    // cannot serve — a matching nonce with no document behind it.
    for (id, nonce) in on_disk {
        if manifest.get(id) == Some(nonce) && index.contains_doc(id) {
            continue; // unchanged — skip (no decrypt)
        }
        if let Some((title, body)) = fetch(id) {
            index.add(Document {
                id: id.clone(),
                title,
                body,
            });
            manifest.insert(id.clone(), *nonce);
        }
    }
}

/// Build a fresh index + manifest from scratch (the full-rebuild fallback):
/// `fetch` + index every on-disk note. Equivalent to [`reconcile`] from empty.
pub fn rebuild(
    on_disk: &NonceManifest,
    fetch: impl FnMut(&str) -> Option<(String, String)>,
) -> (NonceManifest, InvertedIndex) {
    let mut index = InvertedIndex::default();
    let mut manifest = NonceManifest::new();
    reconcile(&mut index, &mut manifest, on_disk, fetch);
    (manifest, index)
}

// ── the flush executor and the replay (`vault.search.delta`) ─────────────────
//
// These two live here, beside the record codec, for one reason: they are the
// parts a test can drive over a memory store with no Tauri runtime, and the
// lifecycle in `plugins::notes::search_sync_core` is then only keys and state
// plumbing. §9.6.8's crash table is asserted against them directly.

/// Why a flush or a replay could not run.
#[derive(Debug, PartialEq, Eq)]
pub enum FlushError {
    /// A store operation failed.
    Io,
    /// The blocking encode did not complete.
    Join,
    /// An encode failed (structurally unreachable under v0.1's fixed AEAD params).
    Encode,
}

/// What a flush did, so the caller can record the session's new position.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FlushOutcome {
    /// Where the log now ends. The next append truncates to this before it writes.
    pub cursor: DeltaCursor,
    /// `true` when the base was rewritten (a compaction).
    pub wrote_base: bool,
    /// `true` when a record was appended.
    pub wrote_record: bool,
    /// `true` when nothing was written at all.
    pub wrote_nothing: bool,
}

/// Replay `vault.search.delta` onto the freshly loaded base state (§9.6.8).
///
/// Returns the cursor the session's next append needs, or `None` when there is no
/// log and when the log cannot be used at all. A `None` never loses an index: the
/// caller runs the §9.6.4 reconcile afterwards either way, and a log is only ever
/// an optimisation over that reconcile.
///
/// Replay stops at the first record it cannot verify, and the cursor then points
/// at the end of the last COMPLETE record, which is what the next append truncates
/// to. Records after that point are not examined: everything past a failed record
/// has no verified predecessor.
pub async fn replay_log(
    io: &dyn VaultIo,
    log_path: &Path,
    search_index_key: &[u8; AEAD_KEY_LEN],
    account_hash: &[u8; SEARCH_BLOB_ACCOUNT_HASH_LEN],
    base_header: &[u8],
    index: &mut InvertedIndex,
    manifest: &mut NonceManifest,
) -> Option<DeltaCursor> {
    let base_tag = search_delta_base_tag(base_header).ok()?;
    // Bound the read BEFORE it happens (§9.6.9). `SearchDeltaReader::open` does
    // refuse an oversized log, but only after this function has already pulled
    // every byte of it into memory, so a corrupt or hostile file would cost its
    // own size on the unlock path — the one place the cap exists to keep bounded
    // (myne#173 D11). A size that is already known and over the cap is therefore
    // "no usable log", which is the same answer as an absent one.
    //
    // `stat`'s trait default answers "unknown", so an `io` that does not
    // implement it still reaches the read and the reader's own cap check. Every
    // shipped host implements it.
    if let Some(stat) = io.stat(log_path).await.ok().flatten() {
        if stat.size > SEARCH_DELTA_MAX_BYTES as u64 {
            return None;
        }
    }
    let log = io.read(log_path).await.ok()?;
    let mut reader =
        SearchDeltaReader::open(search_index_key, account_hash, &base_tag, &log).ok()?;
    let header = reader.header();
    let mut valid_len = SEARCH_DELTA_HEADER_LEN as u64;
    loop {
        match reader.next_record() {
            Ok(Some(record)) => match decode_delta_record(&record.plaintext) {
                Some(ops) => {
                    apply_delta_ops(index, manifest, &ops);
                    valid_len = record.end_offset as u64;
                }
                // A plaintext this build cannot read is the same answer as a
                // record it cannot verify: stop, keep what applied.
                None => break,
            },
            Ok(None) => break,
            Err(_) => break,
        }
    }
    Some(DeltaCursor {
        epoch: header.epoch,
        base_tag,
        valid_len,
    })
}

/// Execute one flush: append a record, create the log, or compact (§9.6.8).
///
/// The decision is the whole function, so it is written out rather than hidden in
/// a predicate:
///
/// | on disk | action |
/// |---|---|
/// | nothing dirty, no forced compaction | write nothing |
/// | no base, an undescribable note, an unverifiable log, or a bound would break | compact |
/// | a base and no log | header at epoch 1, then one record |
/// | a matching log, under the bounds and the ratio | truncate to the cursor, append |
///
/// `cursor` is what [`replay_log`] returned this session, so `None` while a log
/// exists means this session could not verify it. Appending after bytes nobody
/// vetted is the one thing this function refuses to do.
#[allow(clippy::too_many_arguments)]
pub async fn run_flush(
    io: &dyn VaultIo,
    base_path: &Path,
    log_path: &Path,
    search_index_key: &[u8; AEAD_KEY_LEN],
    account_hash: &[u8; SEARCH_BLOB_ACCOUNT_HASH_LEN],
    index: &InvertedIndex,
    on_disk: &NonceManifest,
    dirty: &[DirtyInput],
    requires_compaction: bool,
    cursor: Option<DeltaCursor>,
) -> Result<FlushOutcome, FlushError> {
    // An unchanged vault writes nothing at all (§9.6.10). The caller gates on the
    // revision too; this makes the property hold for a caller that does not.
    if dirty.is_empty() && !requires_compaction {
        return Ok(FlushOutcome {
            cursor: cursor.unwrap_or(DeltaCursor {
                epoch: 1,
                base_tag: [0u8; SEARCH_DELTA_BASE_TAG_LEN],
                valid_len: SEARCH_DELTA_HEADER_LEN as u64,
            }),
            wrote_base: false,
            wrote_record: false,
            wrote_nothing: true,
        });
    }

    let ops = if requires_compaction {
        None
    } else {
        plan_delta_ops(dirty, on_disk, |id| index.has_attachment_docs(id))
    };
    // An empty operation set is not a record: a record with an empty plaintext is
    // refused by the codec (§9.6.7), and a flush that describes nothing is the
    // compaction case.
    let record_plaintext = ops
        .as_deref()
        .filter(|ops| !ops.is_empty())
        .and_then(encode_delta_record)
        .filter(|bytes| {
            !bytes.is_empty()
                && bytes.len() + SEARCH_DELTA_RECORD_OVERHEAD <= SEARCH_DELTA_MAX_RECORD_BYTES
        });

    let base_header = io
        .read_prefix(base_path, protocol::SEARCH_BLOB_HEADER_LEN)
        .await
        .ok();
    let base_tag = base_header
        .as_deref()
        .filter(|header| header.len() == protocol::SEARCH_BLOB_HEADER_LEN)
        .and_then(|header| search_delta_base_tag(header).ok());
    // Existence, without the read (myne#173 D11): the probe used to pull the
    // whole log into memory only to answer "is it there". `exists` is a required
    // trait method, where `stat` defaults to "unknown" for an `io` that leaves it
    // unimplemented — an ambiguity that would read here as "no log" and overwrite
    // one that is on disk.
    let log_exists = io.exists(log_path).await.unwrap_or(false);
    let base_bytes = io
        .stat(base_path)
        .await
        .ok()
        .flatten()
        .map(|stat| stat.size)
        .unwrap_or(0);

    let append = match (base_tag, record_plaintext.clone(), cursor) {
        // No base: there is nothing to extend, so write one.
        (None, ..) => None,
        // Nothing encodable, or a note the record could not describe faithfully.
        (Some(_), None, _) => None,
        (Some(tag), Some(plaintext), cursor) => match (cursor, log_exists) {
            (Some(cursor), true) if cursor.base_tag == tag => {
                let record_len = plaintext.len() + SEARCH_DELTA_RECORD_OVERHEAD;
                let would_be = cursor.valid_len as usize + record_len;
                let ratio_fires = cursor.valid_len >= base_bytes.max(MIN_DELTA_COMPACT_BYTES);
                if would_be <= SEARCH_DELTA_MAX_BYTES
                    && record_len <= SEARCH_DELTA_MAX_RECORD_BYTES
                    && !ratio_fires
                {
                    Some((cursor, tag, plaintext))
                } else {
                    None
                }
            }
            // No log yet: the migration path, and the first flush of a new vault.
            // §9.6.9 forbids rewriting the base to introduce the log.
            (None, false) => Some((
                DeltaCursor {
                    epoch: 1,
                    base_tag: tag,
                    valid_len: SEARCH_DELTA_HEADER_LEN as u64,
                },
                tag,
                plaintext,
            )),
            _ => None,
        },
    };

    if let Some((cursor, tag, plaintext)) = append {
        let header = SearchDeltaHeader::new(cursor.epoch, tag);
        let key = *search_index_key;
        let account = *account_hash;
        let framed = crate::task::run_blocking(move || {
            encode_search_delta_record(&key, &account, &header, &plaintext)
        })
        .await
        .map_err(|_| FlushError::Join)?
        .map_err(|_| FlushError::Encode)?;
        if log_exists {
            // Cut a torn tail away first, so one interrupted append costs one
            // record and not the log (§9.6.8 flush step 4).
            io.truncate(log_path, cursor.valid_len)
                .await
                .map_err(|_| FlushError::Io)?;
        } else {
            let head = header.to_bytes().ok_or(FlushError::Encode)?;
            io.write(log_path, &head, WriteOpts::default())
                .await
                .map_err(|_| FlushError::Io)?;
        }
        io.append(log_path, &framed)
            .await
            .map_err(|_| FlushError::Io)?;
        return Ok(FlushOutcome {
            cursor: DeltaCursor {
                epoch: cursor.epoch,
                base_tag: tag,
                valid_len: cursor.valid_len + framed.len() as u64,
            },
            wrote_base: false,
            wrote_record: true,
            wrote_nothing: false,
        });
    }

    // ---- compaction: new base, then a fresh header (+ the record) ------------
    let next_epoch = cursor.map(|cursor| cursor.epoch).unwrap_or(0) + 1;
    let key = *search_index_key;
    let account = *account_hash;
    let manifest = on_disk.clone();
    let index = index.clone();
    let blob =
        crate::task::run_blocking(move || encode_snapshot(&key, &account, &manifest, &index))
            .await
            .map_err(|_| FlushError::Join)?
            .map_err(|_| FlushError::Encode)?;
    let new_tag = search_delta_base_tag(&blob).map_err(|_| FlushError::Encode)?;
    io.write(base_path, &blob, WriteOpts::default())
        .await
        .map_err(|_| FlushError::Io)?;

    let header = SearchDeltaHeader::new(next_epoch, new_tag);
    let mut log_head = header.to_bytes().ok_or(FlushError::Encode)?.to_vec();
    let mut wrote_record = false;
    if let Some(plaintext) = record_plaintext {
        let key = *search_index_key;
        let account = *account_hash;
        let framed = crate::task::run_blocking(move || {
            encode_search_delta_record(&key, &account, &header, &plaintext)
        })
        .await
        .map_err(|_| FlushError::Join)?
        .map_err(|_| FlushError::Encode)?;
        log_head.extend_from_slice(&framed);
        wrote_record = true;
    }
    // One write: the header replaces whatever the log held, so a truncate that
    // never landed leaves records of a retired epoch, which the epoch check
    // excludes rather than replaying.
    io.write(log_path, &log_head, WriteOpts::default())
        .await
        .map_err(|_| FlushError::Io)?;
    Ok(FlushOutcome {
        cursor: DeltaCursor {
            epoch: next_epoch,
            base_tag: new_tag,
            valid_len: log_head.len() as u64,
        },
        wrote_base: true,
        wrote_record,
        wrote_nothing: false,
    })
}

#[cfg(test)]
#[path = "persist_delta_tests.rs"]
mod delta_tests;

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: [u8; AEAD_KEY_LEN] = [0x42; AEAD_KEY_LEN];
    const ACCOUNT_HASH: [u8; SEARCH_BLOB_ACCOUNT_HASH_LEN] = [0x7c; SEARCH_BLOB_ACCOUNT_HASH_LEN];

    fn nonce(b: u8) -> [u8; MYN_CONTENT_NONCE_LEN] {
        [b; MYN_CONTENT_NONCE_LEN]
    }

    fn ids(index: &InvertedIndex, query: &str) -> Vec<String> {
        index.query(query).into_iter().map(|h| h.id).collect()
    }

    // ---- snapshot encrypt/decrypt round-trip --------------------------

    #[test]
    fn snapshot_round_trips_through_the_blob() {
        let mut index = InvertedIndex::default();
        index.add(Document {
            id: "a".into(),
            title: "Rust".into(),
            body: "rust async".into(),
        });
        let mut manifest = NonceManifest::new();
        manifest.insert("a".into(), nonce(1));

        let blob = encode_snapshot(&KEY, &ACCOUNT_HASH, &manifest, &index).expect("encode");
        let (m2, i2) = decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).expect("decode");
        assert_eq!(m2, manifest);
        assert_eq!(ids(&i2, "rust"), vec!["a".to_string()]);
    }

    #[test]
    fn decode_snapshot_none_on_wrong_key_or_garbage() {
        let index = InvertedIndex::default();
        let manifest = NonceManifest::new();
        let blob = encode_snapshot(&KEY, &ACCOUNT_HASH, &manifest, &index).expect("encode");
        let wrong = [0x43; AEAD_KEY_LEN];
        assert!(decode_snapshot(&wrong, &ACCOUNT_HASH, &blob).is_none());
        assert!(decode_snapshot(&KEY, &ACCOUNT_HASH, b"not a blob").is_none());
    }

    // ---- myne#84: the folded key family survives a snapshot ----------------

    /// A snapshot written BEFORE the folded family existed carries no `~` keys and
    /// no shape that could say so, so the decode derives them. Without this the
    /// fallback would be silently inert on an existing vault until every note
    /// happened to be edited.
    #[test]
    fn a_snapshot_without_folded_keys_still_answers_the_folded_fallback() {
        let mut index = InvertedIndex::default();
        index.add(Document {
            id: "a".into(),
            title: "Rapor".into(),
            body: "şirketin yıllık raporu".into(),
        });
        // The pre-myne#84 blob: same shape, folded family absent.
        index
            .postings
            .retain(|key, _| !key.starts_with(crate::search::FOLDED_KEY_PREFIX));
        let mut manifest = NonceManifest::new();
        manifest.insert("a".into(), nonce(1));

        let blob = encode_snapshot(&KEY, &ACCOUNT_HASH, &manifest, &index).expect("encode");
        let (_, restored) = decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).expect("decode");
        assert_eq!(ids(&restored, "şirket"), vec!["a".to_string()]);
        assert_eq!(
            ids(&restored, "sirket"),
            vec!["a".to_string()],
            "the fallback must work on the first unlock after an upgrade"
        );
    }

    /// A decoded index must answer exactly as the index that was encoded did — on
    /// both passes. The folded family is DERIVED on decode, so a live index and a
    /// hydrated one answering differently would make search depend on whether the
    /// app had been restarted.
    #[test]
    fn a_decoded_index_answers_exactly_as_the_built_one_did() {
        let mut index = InvertedIndex::default();
        // Long enough to be language-detected and stemmed (a stem is an index key
        // too, and it carries a folded twin), Turkish enough to be stemmed as such.
        index.add(Document {
            id: "a".into(),
            title: "Şirket raporu".into(),
            body: "şirketin yıllık toplantı notları burada duruyor ve uzun".into(),
        });
        index.add(Document {
            id: "b".into(),
            title: "Notes".into(),
            body: "quarterly report of the company for the year".into(),
        });
        let manifest = NonceManifest::new();
        let blob = encode_snapshot(&KEY, &ACCOUNT_HASH, &manifest, &index).expect("encode");
        let (_, restored) = decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).expect("decode");

        for query in [
            "şirket",
            "sirket",
            "şirketin",
            "toplanti",
            "rapor",
            "company",
        ] {
            assert_eq!(
                index.query(query),
                restored.query(query),
                "a decoded index answered {query:?} differently"
            );
        }
    }

    /// A round-trip carries the folded family through WITHOUT doubling it. The
    /// family is re-derived on decode, so a decode that added to it instead of
    /// rebuilding it would inflate a term frequency on every unlock and quietly
    /// re-rank every folded hit.
    #[test]
    fn a_round_trip_keeps_the_folded_frequencies_exactly() {
        let mut index = InvertedIndex::default();
        // An all-caps Turkish spelling and the lowercase one fold onto ONE key, so
        // its frequency is their sum — the number a doubling decode would change.
        index.add(Document {
            id: "a".into(),
            title: "ŞİRKET Raporu".into(),
            body: "ŞİRKET şirket raporu".into(),
        });
        let folded_before: Vec<(String, u32, u32)> = index
            .postings
            .iter()
            .filter(|(key, _)| key.starts_with('~'))
            .flat_map(|(key, plist)| {
                plist
                    .values()
                    .map(move |ff| (key.clone(), ff.tf_title, ff.tf_body))
            })
            .collect();
        assert!(
            folded_before
                .iter()
                .any(|(key, _, body)| key == "~sirket" && *body >= 2),
            "precondition: both body spellings count toward one folded key: {folded_before:?}"
        );

        let manifest = NonceManifest::new();
        let blob = encode_snapshot(&KEY, &ACCOUNT_HASH, &manifest, &index).expect("encode");
        let (_, restored) = decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).expect("decode");
        let folded_after: Vec<(String, u32, u32)> = restored
            .postings
            .iter()
            .filter(|(key, _)| key.starts_with('~'))
            .flat_map(|(key, plist)| {
                plist
                    .values()
                    .map(move |ff| (key.clone(), ff.tf_title, ff.tf_body))
            })
            .collect();
        assert_eq!(
            folded_after, folded_before,
            "a round-trip must not double a folded frequency"
        );
    }

    /// Reconcile is what runs on unlock, and the folded family has to move with it:
    /// an edited (renamed) note is re-indexed, a deleted one takes its folded keys
    /// with it, and a new accented note is searchable through the fallback in the
    /// same pass.
    #[test]
    fn reconcile_keeps_the_folded_family_in_step_with_accented_notes() {
        let initial: Vec<(&'static str, u8, &'static str, &'static str)> = vec![
            ("a", 1, "Rapor", "şirketin yıllık raporu"),
            ("b", 1, "Notes", "python data science"),
        ];
        let (mut manifest, mut index) = rebuild(&on_disk_of(&initial), fetch_of(initial.clone()));
        assert_eq!(ids(&index, "sirket"), vec!["a".to_string()]);

        // Next on-disk state: `a` renamed (title changed → new nonce, body same),
        // `b` deleted, `c` a new accented note.
        let next: Vec<(&'static str, u8, &'static str, &'static str)> = vec![
            ("a", 2, "Yıllık rapor", "şirketin yıllık raporu"),
            ("c", 1, "Dağ", "dağınık notlar"),
        ];
        reconcile(
            &mut index,
            &mut manifest,
            &on_disk_of(&next),
            fetch_of(next.clone()),
        );

        // The renamed note is still reachable folded, and now carries its new title.
        let hits = index.query("sirket");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "a");
        assert_eq!(hits[0].title, "Yıllık rapor");
        // The new accented note is reachable folded in this same pass.
        assert_eq!(ids(&index, "daginik"), vec!["c".to_string()]);
        // The deleted note took its folded keys with it: no stale folded hit.
        assert!(index.query("python").is_empty());
        assert!(
            !index.postings.keys().any(|k| k.contains("python")),
            "a deleted note must not leave folded keys behind"
        );

        // …and reconcile agrees with a full rebuild of the same state.
        let (_, rebuilt) = rebuild(&on_disk_of(&next), fetch_of(next.clone()));
        assert_eq!(index.query("sirket"), rebuilt.query("sirket"));
        assert_eq!(index.query("daginik"), rebuilt.query("daginik"));
    }

    #[test]
    fn pre_mynd328_snapshot_without_extractor_version_forces_rebuild() {
        // MYND-328: a snapshot serialized before the `extractor_version` field
        // existed ({manifest, index}) must fail decode → caller rebuilds, which
        // backfills attachment text into every note. postcard is
        // non-self-describing, so the missing trailing field is a decode error.
        #[derive(serde::Serialize)]
        struct OldSnap<'a> {
            manifest: &'a NonceManifest,
            index: &'a InvertedIndex,
        }
        let mut manifest = NonceManifest::new();
        manifest.insert("a".into(), nonce(1));
        let index = InvertedIndex::default();
        let plaintext = postcard::to_allocvec(&OldSnap {
            manifest: &manifest,
            index: &index,
        })
        .expect("encode old snapshot");
        let blob = encode_search_index_blob(&KEY, &ACCOUNT_HASH, &plaintext).expect("seal");
        assert!(
            decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).is_none(),
            "old snapshot must force a rebuild"
        );
    }

    #[test]
    fn pre_mynd448a_snapshot_with_folded_bodies_forces_rebuild() {
        // MYND-448a: a post-328 / pre-448a snapshot ({manifest, index,
        // extractor_version}) carries folded note bodies and no attachment docs.
        // It lacks the trailing `schema_version` field, so postcard decode fails
        // → the caller rebuilds into the v2 separate-attachment-doc model.
        #[derive(serde::Serialize)]
        struct PreV2Snap<'a> {
            manifest: &'a NonceManifest,
            index: &'a InvertedIndex,
            extractor_version: u8,
        }
        let mut manifest = NonceManifest::new();
        manifest.insert("a".into(), nonce(1));
        let index = InvertedIndex::default();
        let plaintext = postcard::to_allocvec(&PreV2Snap {
            manifest: &manifest,
            index: &index,
            extractor_version: protocol::ATTACHMENT_TEXT_BLOB_EXTRACTOR_VERSION,
        })
        .expect("encode pre-v2 snapshot");
        let blob = encode_search_index_blob(&KEY, &ACCOUNT_HASH, &plaintext).expect("seal");
        assert!(
            decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).is_none(),
            "a folded-body (pre-448a) snapshot must force a rebuild"
        );
    }

    #[test]
    fn snapshot_at_old_extractor_version_forces_rebuild() {
        // MYND-551: the extractor generation bumped 0x01 → 0x02 (audio ASR
        // transcripts + a model-hash payload field). A full, well-formed snapshot
        // stamped at the OLD 0x01 generation — same 4-field shape, current
        // schema_version — must fail the extractor_version gate → one-time global
        // rebuild so the new extractor's text (transcripts) is re-collected. The
        // old value is hardcoded (its symbol is now 0x02); the current value
        // rides `protocol::ATTACHMENT_TEXT_BLOB_EXTRACTOR_VERSION`.
        const OLD_EXTRACTOR_V1: u8 = 0x01;
        #[derive(serde::Serialize)]
        struct SnapAtVersion<'a> {
            manifest: &'a NonceManifest,
            index: &'a InvertedIndex,
            extractor_version: u8,
            schema_version: u8,
        }
        let mut manifest = NonceManifest::new();
        manifest.insert("a".into(), nonce(1));
        let index = InvertedIndex::default();
        let plaintext = postcard::to_allocvec(&SnapAtVersion {
            manifest: &manifest,
            index: &index,
            extractor_version: OLD_EXTRACTOR_V1,
            schema_version: SEARCH_SNAPSHOT_SCHEMA_SEPARATE_ATTACHMENT_DOCS,
        })
        .expect("encode old-extractor snapshot");
        let blob = encode_search_index_blob(&KEY, &ACCOUNT_HASH, &plaintext).expect("seal");
        assert!(
            decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).is_none(),
            "a snapshot at the old extractor_version must force a rebuild"
        );
        // Sanity: the CURRENT version round-trips (the gate is version-specific,
        // not a blanket reject).
        let ok = encode_snapshot(&KEY, &ACCOUNT_HASH, &manifest, &index).expect("encode current");
        assert!(decode_snapshot(&KEY, &ACCOUNT_HASH, &ok).is_some());
    }

    // ---- reconcile == rebuild ----------------------------------------

    /// Stub corpus: note_id → (content_nonce, title, body).
    fn corpus() -> Vec<(&'static str, u8, &'static str, &'static str)> {
        vec![
            ("a", 1, "Alpha", "rust async"),
            ("b", 1, "Beta", "python data"),
            ("c", 1, "Gamma", "rust tokio"),
        ]
    }

    fn on_disk_of(c: &[(&'static str, u8, &'static str, &'static str)]) -> NonceManifest {
        c.iter()
            .map(|(id, n, _, _)| ((*id).to_string(), nonce(*n)))
            .collect()
    }

    fn fetch_of(
        c: Vec<(&'static str, u8, &'static str, &'static str)>,
    ) -> impl FnMut(&str) -> Option<(String, String)> {
        move |id| {
            c.iter()
                .find(|(cid, _, _, _)| *cid == id)
                .map(|(_, _, t, b)| ((*t).to_string(), (*b).to_string()))
        }
    }

    #[test]
    fn reconcile_unchanged_skips_fetch_and_matches_rebuild() {
        let c = corpus();
        let (mut manifest, mut index) = rebuild(&on_disk_of(&c), fetch_of(c.clone()));

        // Reconcile against the SAME on-disk state: nothing changed → fetch
        // must not be called.
        let mut fetched = Vec::new();
        reconcile(&mut index, &mut manifest, &on_disk_of(&c), |id| {
            fetched.push(id.to_string());
            None
        });
        assert!(fetched.is_empty(), "unchanged notes must not be re-fetched");
        assert_eq!(ids(&index, "rust"), vec!["a".to_string(), "c".to_string()]);
    }

    #[test]
    fn reconcile_refetches_a_matching_nonce_the_index_holds_no_document_for() {
        // myne#124: a snapshot written before the writer-side coverage filter
        // (myne#305) certifies a synced note at its current nonce with no
        // document behind it. The nonce matched, the note was skipped, and it
        // stayed unsearchable until it was edited.
        let c = corpus();
        let mut manifest = on_disk_of(&c);
        let without_a: Vec<_> = c.iter().copied().filter(|(id, ..)| *id != "a").collect();
        let (_, mut index) = rebuild(&on_disk_of(&without_a), fetch_of(without_a.clone()));
        assert_eq!(
            manifest.get("a"),
            Some(&nonce(1)),
            "precondition: the manifest nonce matches the note on disk"
        );
        assert!(
            !index.contains_doc("a"),
            "precondition: the index holds no document for the note"
        );

        let mut fetched = Vec::new();
        let mut source = fetch_of(c.clone());
        reconcile(&mut index, &mut manifest, &on_disk_of(&c), |id| {
            fetched.push(id.to_string());
            source(id)
        });

        assert_eq!(
            fetched,
            vec!["a".to_string()],
            "a matching nonce with no document behind it must be re-fetched, \
             not trusted as unchanged"
        );
        assert!(
            index.contains_doc("a"),
            "the re-fetched document must land in the index"
        );
        assert_eq!(ids(&index, "async"), vec!["a".to_string()]);
    }

    #[test]
    fn reconcile_skips_a_matching_nonce_the_index_holds_a_document_for() {
        // The control: with the document present the skip still holds, so a
        // clean unlock decrypts nothing.
        let c = corpus();
        let (mut manifest, mut index) = rebuild(&on_disk_of(&c), fetch_of(c.clone()));
        assert!(
            index.contains_doc("a"),
            "precondition: the index holds a document for the note"
        );

        let mut fetched = Vec::new();
        reconcile(&mut index, &mut manifest, &on_disk_of(&c), |id| {
            fetched.push(id.to_string());
            None
        });

        assert!(
            fetched.is_empty(),
            "a matching nonce WITH the document present must not re-fetch"
        );
    }

    #[test]
    fn reconcile_handles_changed_deleted_new_identically_to_rebuild() {
        let initial = corpus();
        let (mut manifest, mut index) = rebuild(&on_disk_of(&initial), fetch_of(initial.clone()));

        // New on-disk state: "a" edited (nonce 1→2, body changed), "b" deleted,
        // "d" added.
        let next: Vec<(&'static str, u8, &'static str, &'static str)> = vec![
            ("a", 2, "Alpha", "rust edited fresh"),
            ("c", 1, "Gamma", "rust tokio"),
            ("d", 1, "Delta", "rust new note"),
        ];

        reconcile(
            &mut index,
            &mut manifest,
            &on_disk_of(&next),
            fetch_of(next.clone()),
        );

        // Compare against a full rebuild from `next`.
        let (rebuilt_manifest, rebuilt_index) = rebuild(&on_disk_of(&next), fetch_of(next.clone()));
        assert_eq!(manifest, rebuilt_manifest);
        // Same query results as the rebuild.
        assert_eq!(ids(&index, "rust"), ids(&rebuilt_index, "rust"));
        // "b" (deleted) gone; "d" (new) present; "a" reflects edited content.
        assert!(ids(&index, "python").is_empty(), "deleted note b dropped");
        assert_eq!(ids(&index, "new"), vec!["d".to_string()]);
        assert_eq!(ids(&index, "edited"), vec!["a".to_string()]);
    }

    #[test]
    fn reconcile_drops_all_when_disk_empty() {
        let c = corpus();
        let (mut manifest, mut index) = rebuild(&on_disk_of(&c), fetch_of(c.clone()));
        reconcile(&mut index, &mut manifest, &NonceManifest::new(), |_| None);
        assert!(manifest.is_empty());
        assert!(index.query("rust").is_empty());
    }
}
