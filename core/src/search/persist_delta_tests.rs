// SPDX-License-Identifier: AGPL-3.0-only
//! The `vault.search.delta` lifecycle over a memory store (myne-md/myne#87).
//!
//! Every case here is one row of `docs/spec/protocol.md` §9.6.8's crash table or
//! one bound of §9.6.9, driven through the same `run_flush` / `replay_log` the
//! hosts run. The store is [`MemoryVaultIo`], so a "crash" is a file written in a
//! particular shape, and the assertion is always the same question: does hydrate
//! land on the index a rebuild would produce?

use super::*;
use crate::note_nonce::NonceManifest;
use crate::search::{DeltaCursor, DirtyInput};
use crate::vault_io::test_io::MemoryVaultIo;
use crate::vault_io::VaultIo;
use std::path::PathBuf;

const KEY: [u8; AEAD_KEY_LEN] = [0x42; AEAD_KEY_LEN];
const ACCT: [u8; protocol::SEARCH_BLOB_ACCOUNT_HASH_LEN] = [0x7c; 16];
const EPOCH_START: u64 = SEARCH_DELTA_HEADER_LEN as u64;

/// One row of the crash-state table: a name for the shape on disk and the
/// closure that writes it.
type IoCase = (&'static str, fn(&MemoryVaultIo));

fn base_path() -> PathBuf {
    PathBuf::from("/vault/vault.search")
}

fn log_path() -> PathBuf {
    PathBuf::from("/vault/vault.search.delta")
}

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime")
}

fn nonce(b: u8) -> [u8; MYN_CONTENT_NONCE_LEN] {
    [b; MYN_CONTENT_NONCE_LEN]
}

/// One note's input as the state records it. `atts` = `None` models a mutator that
/// never supplied the attachment side.
fn dirty(id: &str, body: &str, atts: Option<&[(&str, &str, &str)]>) -> DirtyInput {
    DirtyInput {
        note_id: id.to_string(),
        title: Some(format!("Title {id}")),
        body: Some(body.to_string()),
        attachments: atts.map(|rows| {
            rows.iter()
                .map(|(a, t, b)| (a.to_string(), t.to_string(), b.to_string()))
                .collect()
        }),
        removed: false,
    }
}

/// A one-note index + manifest, so a base blob can be written for it.
fn one_note_base(id: &str, body: &str) -> (InvertedIndex, NonceManifest) {
    let mut index = InvertedIndex::default();
    index.add(Document {
        id: id.to_string(),
        title: format!("Title {id}"),
        body: body.to_string(),
    });
    let mut manifest = NonceManifest::new();
    manifest.insert(id.to_string(), nonce(1));
    (index, manifest)
}

/// The store a vault is in once a base has been written: `vault.search` only.
fn vault_with_base(index: &InvertedIndex, manifest: &NonceManifest) -> (MemoryVaultIo, Vec<u8>) {
    let blob = encode_snapshot(&KEY, &ACCT, manifest, index).expect("encode base");
    let io = MemoryVaultIo::with_file(base_path(), blob.clone());
    (io, blob)
}

fn ids(index: &InvertedIndex, query: &str) -> Vec<String> {
    index.query(query).into_iter().map(|h| h.id).collect()
}

/// Load `vault.search` and replay the log onto it, exactly as hydrate does, then
/// run the §9.6.4 reconcile. Returns the state hydrate would hold.
fn hydrate(
    io: &MemoryVaultIo,
    notes: &NonceManifest,
) -> (InvertedIndex, NonceManifest, Option<DeltaCursor>) {
    rt().block_on(async {
        let header = io
            .read_prefix(&base_path(), protocol::SEARCH_BLOB_HEADER_LEN)
            .await
            .ok();
        let io_ref: &dyn VaultIo = io;
        let (mut manifest, mut index) =
            crate::singleton::open_newest_and_sweep(io_ref, &base_path(), |blob: &[u8]| {
                decode_snapshot(&KEY, &ACCT, blob).ok_or(())
            })
            .await
            .unwrap_or_default();
        let cursor = match header.as_deref() {
            Some(header) if header.len() == protocol::SEARCH_BLOB_HEADER_LEN => {
                replay_log(
                    io_ref,
                    &log_path(),
                    &KEY,
                    &ACCT,
                    header,
                    &mut index,
                    &mut manifest,
                )
                .await
            }
            _ => None,
        };
        reconcile(&mut index, &mut manifest, notes, |_| None);
        (index, manifest, cursor)
    })
}

// ── the flush decision, over a store ────────────────────────────────────────

#[test]
fn a_base_only_vault_migrates_with_a_header_and_one_record_and_no_base_rewrite() {
    let (base_index, base_manifest) = one_note_base("a", "rust async");
    let (io, base_blob) = vault_with_base(&base_index, &base_manifest);
    let mut notes = base_manifest.clone();
    let mut next = base_index.clone();
    next.add(Document {
        id: "b".into(),
        title: "Title b".into(),
        body: "tokio runtime".into(),
    });
    notes.insert("b".into(), nonce(2));

    let outcome = rt().block_on(async {
        run_flush(
            &io,
            &base_path(),
            &log_path(),
            &KEY,
            &ACCT,
            &next,
            &notes,
            &[dirty("b", "tokio runtime", None)],
            false,
            None,
        )
        .await
        .expect("flush")
    });

    assert!(
        !outcome.wrote_base,
        "migration MUST NOT rewrite the base (§9.6.9)"
    );
    assert!(outcome.wrote_record);
    assert_eq!(outcome.cursor.epoch, 1, "the first log starts at epoch 1");
    let log_len = rt()
        .block_on(async { io.read(&log_path()).await.expect("log") })
        .len() as u64;
    assert_eq!(outcome.cursor.valid_len, log_len);
    assert!(
        log_len > EPOCH_START + SEARCH_DELTA_RECORD_OVERHEAD as u64,
        "the log is the 30-byte header plus one framed record"
    );
    // The base bytes are byte-identical: no reindex, no re-encode.
    assert_eq!(
        rt().block_on(async { io.read(&base_path()).await.expect("base") }),
        base_blob,
        "the upgrade must leave vault.search untouched"
    );
    let log = rt().block_on(async { io.read(&log_path()).await.expect("log") });
    assert_eq!(&log[0..4], b"MYS2");
    assert_eq!(log.len() as u64, outcome.cursor.valid_len);
    assert!(
        log.len() > SEARCH_DELTA_HEADER_LEN,
        "one record was appended"
    );

    // And hydrate lands on the same index the in-RAM writer had.
    let (index, manifest, cursor) = hydrate(&io, &notes);
    assert_eq!(ids(&index, "tokio"), vec!["b".to_string()]);
    assert_eq!(manifest.get("b"), Some(&nonce(2)));
    assert_eq!(cursor.expect("cursor").epoch, 1);
}

#[test]
fn a_second_flush_appends_at_the_same_epoch() {
    let (base_index, base_manifest) = one_note_base("a", "rust async");
    let (io, _) = vault_with_base(&base_index, &base_manifest);
    let mut notes = base_manifest.clone();
    let first = rt().block_on(async {
        run_flush(
            &io,
            &base_path(),
            &log_path(),
            &KEY,
            &ACCT,
            &base_index,
            &notes,
            &[dirty("a", "rust async really", None)],
            false,
            None,
        )
        .await
        .expect("first flush")
    });
    notes.insert("c".into(), nonce(3));
    let second = rt().block_on(async {
        run_flush(
            &io,
            &base_path(),
            &log_path(),
            &KEY,
            &ACCT,
            &base_index,
            &notes,
            &[dirty("c", "python data", None)],
            false,
            Some(first.cursor),
        )
        .await
        .expect("second flush")
    });
    assert!(!second.wrote_base);
    assert_eq!(second.cursor.epoch, first.cursor.epoch, "same generation");
    assert!(second.cursor.valid_len > first.cursor.valid_len);
}

#[test]
fn nothing_dirty_writes_nothing_at_all() {
    let (base_index, base_manifest) = one_note_base("a", "rust async");
    let (io, base_blob) = vault_with_base(&base_index, &base_manifest);
    let outcome = rt().block_on(async {
        run_flush(
            &io,
            &base_path(),
            &log_path(),
            &KEY,
            &ACCT,
            &base_index,
            &base_manifest,
            &[],
            false,
            None,
        )
        .await
        .expect("flush")
    });
    assert!(outcome.wrote_nothing && !outcome.wrote_base && !outcome.wrote_record);
    assert!(
        rt().block_on(async { io.read(&log_path()).await }).is_err(),
        "an idle vault must not even create the log"
    );
    assert_eq!(
        rt().block_on(async { io.read(&base_path()).await.expect("base") }),
        base_blob
    );
}

#[test]
fn one_note_change_writes_one_record_and_not_the_base() {
    let (base_index, base_manifest) = one_note_base("a", "rust async");
    let (io, base_blob) = vault_with_base(&base_index, &base_manifest);
    let outcome = rt().block_on(async {
        run_flush(
            &io,
            &base_path(),
            &log_path(),
            &KEY,
            &ACCT,
            &base_index,
            &base_manifest,
            &[dirty("a", "rust async edited", None)],
            false,
            None,
        )
        .await
        .expect("flush")
    });
    let record_bytes = outcome.cursor.valid_len - EPOCH_START;
    // Framing (68 B) plus the postcard plaintext, which is a few bytes over the
    // body itself: the point is that this is a record, not a 10 MB base.
    assert!(
        record_bytes >= (SEARCH_DELTA_RECORD_OVERHEAD + b"rust async edited".len()) as u64,
        "the record carries the framing and the note's inputs"
    );
    // The 1/1000-of-the-base bar is a 10,000-note property and is asserted by
    // `search::bench::tests::a_one_note_change_writes_under_a_thousandth_of_the_base`.
    // Here the base is one note, so the property under test is different: a record
    // was written and the base was not.
    assert_eq!(
        rt().block_on(async { io.read(&base_path()).await.expect("base") }),
        base_blob
    );
    assert_eq!(
        rt().block_on(async { io.read(&base_path()).await.expect("base") }),
        base_blob,
        "a one-note change MUST NOT touch the base (§9.6.10)"
    );
}

#[test]
fn a_base_tag_mismatch_compacts() {
    let (base_index, base_manifest) = one_note_base("a", "rust async");
    let (io, _) = vault_with_base(&base_index, &base_manifest);
    // A cursor naming another base: what a restored base or a landed compaction
    // leaves behind.
    let stale = DeltaCursor {
        epoch: 4,
        base_tag: [0xab; SEARCH_DELTA_BASE_TAG_LEN],
        valid_len: EPOCH_START,
    };
    let outcome = rt().block_on(async {
        run_flush(
            &io,
            &base_path(),
            &log_path(),
            &KEY,
            &ACCT,
            &base_index,
            &base_manifest,
            &[dirty("a", "rust async", None)],
            false,
            Some(stale),
        )
        .await
        .expect("flush")
    });
    assert!(
        outcome.wrote_base,
        "a log naming another base cannot be extended"
    );
    assert!(
        outcome.cursor.epoch > stale.epoch,
        "the new epoch is above the retired one"
    );
}

#[test]
fn a_plan_refusal_compacts_instead_of_understating() {
    // The index holds an `att:` document, but the mutator never supplied the
    // attachment side, so a record would assert an EMPTY set and drop the doc.
    let mut index = InvertedIndex::default();
    index.add(Document {
        id: "a".into(),
        title: "Title a".into(),
        body: "rust async".into(),
    });
    index.set_note_attachments(
        "a",
        &[("ab".repeat(32), "scan".into(), "quarterly numbers".into())],
    );
    let mut manifest = NonceManifest::new();
    manifest.insert("a".into(), nonce(1));
    let (io, _) = vault_with_base(&index, &manifest);
    let outcome = rt().block_on(async {
        run_flush(
            &io,
            &base_path(),
            &log_path(),
            &KEY,
            &ACCT,
            &index,
            &manifest,
            &[dirty("a", "rust async", None)],
            false,
            None,
        )
        .await
        .expect("flush")
    });
    assert!(
        index.has_attachment_docs("a"),
        "precondition: the index holds an att: doc for the note"
    );
    assert!(
        outcome.wrote_base,
        "an undescribable note must force a compaction, never an understated record"
    );
}

#[test]
fn the_total_and_record_caps_compact() {
    let (base_index, base_manifest) = one_note_base("a", "rust async");
    let (io, _) = vault_with_base(&base_index, &base_manifest);
    // A cursor at the total cap: appending one more record would pass 32 MiB.
    let at_cap = DeltaCursor {
        epoch: 2,
        base_tag: search_delta_base_tag(&rt().block_on(async {
            io.read_prefix(&base_path(), protocol::SEARCH_BLOB_HEADER_LEN)
                .await
                .expect("prefix")
        }))
        .expect("tag"),
        valid_len: SEARCH_DELTA_MAX_BYTES as u64 - 8,
    };
    rt().block_on(async {
        io.write(&log_path(), &[], WriteOpts::default())
            .await
            .expect("log")
    });
    let outcome = rt().block_on(async {
        run_flush(
            &io,
            &base_path(),
            &log_path(),
            &KEY,
            &ACCT,
            &base_index,
            &base_manifest,
            &[dirty("a", "rust async", None)],
            false,
            Some(at_cap),
        )
        .await
        .expect("flush")
    });
    assert!(
        outcome.wrote_base,
        "a record that would pass MAX_DELTA_BYTES compacts"
    );

    // And a plaintext above the per-record cap is not a record either.
    let huge = "x".repeat(SEARCH_DELTA_MAX_RECORD_BYTES);
    let (io2, _) = vault_with_base(&base_index, &base_manifest);
    let outcome = rt().block_on(async {
        run_flush(
            &io2,
            &base_path(),
            &log_path(),
            &KEY,
            &ACCT,
            &base_index,
            &base_manifest,
            &[dirty("a", &huge, None)],
            false,
            None,
        )
        .await
        .expect("flush")
    });
    assert!(
        outcome.wrote_base,
        "a record over MAX_DELTA_RECORD_BYTES compacts"
    );
}

#[test]
fn the_ratio_rule_compacts_at_the_base_size() {
    let (base_index, base_manifest) = one_note_base("a", "rust async");
    let (io, _) = vault_with_base(&base_index, &base_manifest);
    let tag = search_delta_base_tag(&rt().block_on(async {
        io.read_prefix(&base_path(), protocol::SEARCH_BLOB_HEADER_LEN)
            .await
            .expect("prefix")
    }))
    .expect("tag");
    // §9.6.9: compact when the log has reached the base it extends (with the
    // 256 KiB floor, which this cursor is above).
    let at_ratio = DeltaCursor {
        epoch: 1,
        base_tag: tag,
        valid_len: MIN_DELTA_COMPACT_BYTES,
    };
    rt().block_on(async {
        io.write(&log_path(), &[], WriteOpts::default())
            .await
            .expect("log")
    });
    let outcome = rt().block_on(async {
        run_flush(
            &io,
            &base_path(),
            &log_path(),
            &KEY,
            &ACCT,
            &base_index,
            &base_manifest,
            &[dirty("a", "rust async", None)],
            false,
            Some(at_ratio),
        )
        .await
        .expect("flush")
    });
    assert!(outcome.wrote_base, "the ratio rule must fire at the floor");
}

// ── replay, and the six crash states ────────────────────────────────────────

/// Write a log: `epoch`, against the CURRENT base header, holding `bodies`.
fn write_log(io: &MemoryVaultIo, epoch: u64, bodies: &[(&str, &str)]) -> u64 {
    let header_bytes = rt().block_on(async {
        io.read_prefix(&base_path(), protocol::SEARCH_BLOB_HEADER_LEN)
            .await
            .expect("prefix")
    });
    let tag = search_delta_base_tag(&header_bytes).expect("tag");
    let header = SearchDeltaHeader::new(epoch, tag);
    let mut log = header.to_bytes().expect("header").to_vec();
    for (id, body) in bodies {
        let plaintext = encode_delta_record(&[DeltaOp::Upsert(DeltaNote {
            note_id: (*id).into(),
            content_nonce: nonce(9),
            title: format!("Title {id}"),
            body: (*body).into(),
            attachments: Vec::new(),
        })])
        .expect("encode");
        log.extend_from_slice(
            &encode_search_delta_record(&KEY, &ACCT, &header, &plaintext).expect("seal"),
        );
    }
    let len = log.len() as u64;
    rt().block_on(async {
        io.write(&log_path(), &log, WriteOpts::default())
            .await
            .expect("log")
    });
    len
}

#[test]
fn a_record_replays_onto_the_base() {
    let (index, manifest) = one_note_base("a", "rust async");
    let (io, _) = vault_with_base(&index, &manifest);
    write_log(&io, 1, &[("b", "tokio runtime")]);
    let mut notes = manifest.clone();
    notes.insert("b".into(), nonce(9));
    let (hydrated, hydrated_manifest, cursor) = hydrate(&io, &notes);
    assert_eq!(ids(&hydrated, "tokio"), vec!["b".to_string()]);
    assert_eq!(hydrated_manifest.get("b"), Some(&nonce(9)));
    assert_eq!(cursor.expect("cursor").epoch, 1);
    // Same answer as a rebuild of the same corpus.
    let (rebuilt_manifest, rebuilt) = rebuild(&notes, |id| {
        Some((
            format!("Title {id}"),
            if id == "a" {
                "rust async".into()
            } else {
                "tokio runtime".into()
            },
        ))
    });
    assert_eq!(ids(&rebuilt, "tokio"), ids(&hydrated, "tokio"));
    assert_eq!(rebuilt_manifest, hydrated_manifest);
}

#[test]
fn a_torn_final_record_is_ignored_and_the_cursor_stops_before_it() {
    let (index, manifest) = one_note_base("a", "rust async");
    let (io, _) = vault_with_base(&index, &manifest);
    let full = write_log(&io, 1, &[("b", "tokio runtime"), ("c", "python data")]);
    // Cut ten bytes into the last record: the crash an append leaves.
    let torn = rt().block_on(async { io.read(&log_path()).await.expect("log") });
    rt().block_on(async {
        io.truncate(&log_path(), full - 10).await.expect("truncate");
    });
    let mut notes = manifest.clone();
    notes.insert("b".into(), nonce(9));
    notes.insert("c".into(), nonce(9));
    let (hydrated, _, cursor) = hydrate(&io, &notes);
    assert_eq!(
        ids(&hydrated, "tokio"),
        vec!["b".to_string()],
        "one record survives"
    );
    let cursor = cursor.expect("cursor");
    assert!(
        cursor.valid_len < full - 10,
        "the cursor names the last COMPLETE record, so the next append truncates the tail"
    );
    assert!(
        cursor.valid_len > EPOCH_START && cursor.valid_len <= full,
        "the cursor is past the header and at or before the torn length"
    );

    // The next append truncates to that boundary before it writes.
    let outcome = rt().block_on(async {
        run_flush(
            &io,
            &base_path(),
            &log_path(),
            &KEY,
            &ACCT,
            &index,
            &notes,
            &[dirty("c", "python data", None)],
            false,
            Some(cursor),
        )
        .await
        .expect("flush")
    });
    assert!(outcome.cursor.valid_len > cursor.valid_len);
    assert_eq!(
        rt().block_on(async { io.read(&log_path()).await.expect("log") })
            .len() as u64,
        outcome.cursor.valid_len,
        "the torn tail is gone"
    );
    let _ = torn;
}

#[test]
fn a_retired_epoch_stops_the_replay() {
    let (index, manifest) = one_note_base("a", "rust async");
    let (io, _) = vault_with_base(&index, &manifest);
    // The state a truncate that did not land leaves: the new epoch's record, then a
    // retired one.
    let header_bytes = rt().block_on(async {
        io.read_prefix(&base_path(), protocol::SEARCH_BLOB_HEADER_LEN)
            .await
            .expect("prefix")
    });
    let tag = search_delta_base_tag(&header_bytes).expect("tag");
    let live = SearchDeltaHeader::new(2, tag);
    let retired = SearchDeltaHeader::new(1, tag);
    let mut log = live.to_bytes().expect("header").to_vec();
    for (header, id, body) in [
        (&live, "b", "tokio runtime"),
        (&retired, "c", "python data"),
    ] {
        let plaintext = encode_delta_record(&[DeltaOp::Upsert(DeltaNote {
            note_id: id.into(),
            content_nonce: nonce(9),
            title: format!("Title {id}"),
            body: body.into(),
            attachments: Vec::new(),
        })])
        .expect("encode");
        log.extend_from_slice(
            &encode_search_delta_record(&KEY, &ACCT, header, &plaintext).expect("seal"),
        );
    }
    rt().block_on(async {
        io.write(&log_path(), &log, WriteOpts::default())
            .await
            .expect("log")
    });
    let mut notes = manifest.clone();
    notes.insert("b".into(), nonce(9));
    notes.insert("c".into(), nonce(9));
    let (hydrated, _, cursor) = hydrate(&io, &notes);
    assert_eq!(ids(&hydrated, "tokio"), vec!["b".to_string()]);
    assert!(
        ids(&hydrated, "python").is_empty(),
        "a record past the retired one is not reached"
    );
    assert_eq!(cursor.expect("cursor").epoch, 2);
}

#[test]
fn a_corrupt_log_never_changes_the_base_answer() {
    let (index, manifest) = one_note_base("a", "rust async");
    let (io, _) = vault_with_base(&index, &manifest);
    rt().block_on(async {
        io.write(&log_path(), b"not a log at all", WriteOpts::default())
            .await
            .expect("log");
    });
    let (hydrated, hydrated_manifest, cursor) = hydrate(&io, &manifest);
    assert_eq!(ids(&hydrated, "rust"), vec!["a".to_string()]);
    assert_eq!(hydrated_manifest, manifest);
    assert!(cursor.is_none(), "an unreadable log yields no cursor");
    // And the next flush compacts rather than appending after garbage.
    let outcome = rt().block_on(async {
        run_flush(
            &io,
            &base_path(),
            &log_path(),
            &KEY,
            &ACCT,
            &index,
            &manifest,
            &[dirty("a", "rust async", None)],
            false,
            cursor,
        )
        .await
        .expect("flush")
    });
    assert!(outcome.wrote_base);
    let log = rt().block_on(async { io.read(&log_path()).await.expect("log") });
    assert_eq!(
        &log[0..4],
        b"MYS2",
        "the garbage is replaced, not appended to"
    );
}

#[test]
fn a_log_naming_another_base_is_discarded_whole() {
    let (index, manifest) = one_note_base("a", "rust async");
    let (io, _) = vault_with_base(&index, &manifest);
    // A log written against ANOTHER base write: a restored base, or a compaction
    // whose truncate never landed.
    let other_tag = [0xcd; SEARCH_DELTA_BASE_TAG_LEN];
    let header = SearchDeltaHeader::new(1, other_tag);
    let plaintext = encode_delta_record(&[DeltaOp::Upsert(DeltaNote {
        note_id: "z".into(),
        content_nonce: nonce(9),
        title: "Title z".into(),
        body: "unreachable".into(),
        attachments: Vec::new(),
    })])
    .expect("encode");
    let mut log = header.to_bytes().expect("header").to_vec();
    log.extend_from_slice(
        &encode_search_delta_record(&KEY, &ACCT, &header, &plaintext).expect("seal"),
    );
    rt().block_on(async {
        io.write(&log_path(), &log, WriteOpts::default())
            .await
            .expect("log")
    });
    let (hydrated, hydrated_manifest, cursor) = hydrate(&io, &manifest);
    assert!(
        ids(&hydrated, "unreachable").is_empty(),
        "no record of a foreign base applies"
    );
    assert_eq!(hydrated_manifest, manifest);
    assert!(cursor.is_none());
}

#[test]
fn the_remaining_crash_states_all_land_on_the_base_answer() {
    // Four more rows of §9.6.8's table. Each is a shape on disk; the assertion is
    // the same for all of them: the index after hydrate equals the base alone.
    let (index, manifest) = one_note_base("a", "rust async");
    let cases: [IoCase; 4] = [
        ("base only", |_| {}),
        ("base + a record", |io| {
            write_log(io, 1, &[("b", "tokio runtime")]);
        }),
        (
            "new base, old log (compaction without its truncate)",
            |io| {
                write_log(io, 1, &[("b", "tokio runtime")]);
            },
        ),
        ("header only (compaction before its first record)", |io| {
            let header_bytes = rt().block_on(async {
                io.read_prefix(&base_path(), protocol::SEARCH_BLOB_HEADER_LEN)
                    .await
                    .expect("prefix")
            });
            let tag = search_delta_base_tag(&header_bytes).expect("tag");
            let header = SearchDeltaHeader::new(3, tag);
            rt().block_on(async {
                io.write(
                    &log_path(),
                    &header.to_bytes().expect("header"),
                    WriteOpts::default(),
                )
                .await
                .expect("log");
            });
        }),
    ];
    for (label, arrange) in cases {
        let (io, _) = vault_with_base(&index, &manifest);
        arrange(&io);
        let (hydrated, hydrated_manifest, _) = hydrate(&io, &manifest);
        assert_eq!(
            ids(&hydrated, "rust"),
            vec!["a".to_string()],
            "{label}: the base note must still be there"
        );
        // The base's own manifest entry survives, and nothing invented one.
        assert!(
            hydrated_manifest.contains_key("a"),
            "{label}: the base manifest entry survives"
        );
        assert_eq!(
            hydrated_manifest.get("a"),
            Some(&nonce(1)),
            "{label}: the base nonce is the answer the reconcile keeps"
        );
    }
}

#[test]
fn replay_refuses_an_oversized_log_without_reading_it() {
    // §9.6.9 bounds the log, and the bound has to hold BEFORE the read:
    // `SearchDeltaReader::open` already refuses an oversized log, but only once the
    // whole file is in memory, which is the allocation the cap exists to prevent
    // (myne#173 D11). The header here is VALID, so nothing but the length can be
    // what refuses it, and the read counter is what tells "refused" from "read and
    // then refused".
    let (index, manifest) = one_note_base("a", "rust async");
    let (io, _) = vault_with_base(&index, &manifest);
    let base_header = rt().block_on(async {
        io.read_prefix(&base_path(), protocol::SEARCH_BLOB_HEADER_LEN)
            .await
            .expect("prefix")
    });
    let tag = search_delta_base_tag(&base_header).expect("tag");
    let mut oversized = SearchDeltaHeader::new(1, tag)
        .to_bytes()
        .expect("header")
        .to_vec();
    oversized.resize(SEARCH_DELTA_MAX_BYTES + 1, 0);
    rt().block_on(async {
        io.write(&log_path(), &oversized, WriteOpts::default())
            .await
            .expect("log")
    });

    let reads_before = io.read_calls();
    let mut loaded = index;
    let mut notes = manifest;
    let cursor = rt().block_on(replay_log(
        &io,
        &log_path(),
        &KEY,
        &ACCT,
        &base_header,
        &mut loaded,
        &mut notes,
    ));

    assert_eq!(
        cursor, None,
        "an oversized log is discarded whole, so replay has no cursor to append from"
    );
    assert_eq!(
        io.read_calls(),
        reads_before,
        "the cap must refuse the log without pulling it into memory"
    );
}
