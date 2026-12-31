// SPDX-License-Identifier: AGPL-3.0-only
//! Encrypted persistence + Build-B reconcile-delta for the VaultIndices
//! (`vault.indices` / `MYI1`, MYND-271 Task 8; design MYND-31).
//!
//! The **testable core** of the persistence lifecycle, split from the impure
//! Tauri shell (`commands.rs`):
//! - serialize the in-RAM `{manifest, records}` snapshot into the opaque inner
//!   plaintext of the protocol `vault.indices` (`MYI1`) blob, and the reverse;
//! - compute the **reconcile delta** between a loaded snapshot's nonce manifest
//!   and the notes dir's current `content_nonce`s (the decryption-free
//!   staleness signal): which note ids are stale (changed / new → TS must
//!   re-apply) and which are deleted (gone from disk → drop from the store).
//!
//! Unlike the search index (which Rust rebuilds itself), VaultIndices is
//! Build-B: extraction is TS-side. So the load path here cannot re-extract a
//! changed note; instead it returns the stale ids to TS, which re-reads,
//! re-parses, and re-applies only those (the rebuild-on-unlock sweep, narrowed
//! to the delta). The persisted blob is a derived, rebuildable cache. An
//! absent, AEAD-failed, or unsupported-format blob is unusable, every on-disk
//! note becomes stale, and TS does a full rebuild; deleting the blob loses
//! nothing (spec §9.8.4 / SYNC-1).
//!
//! The `manifest` (note_id → content_nonce) and `records` (title / folder /
//! edges / tags / typed properties — all plaintext-derived) both ride INSIDE
//! the AEAD envelope; the protocol codec (`vault_indices_blob.rs`) treats the
//! whole snapshot as opaque bytes (AS3/AS4).

use super::state::NoteRecord;
use crate::note_nonce::NonceManifest;
use protocol::{
    decode_vault_indices_blob, encode_vault_indices_blob, VaultIndicesBlobError, AEAD_KEY_LEN,
    VAULT_INDICES_BLOB_ACCOUNT_HASH_LEN,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// The full index snapshot persisted inside the `MYI1` blob. `BTreeMap`s give a
/// deterministic serialization order (postcard is positional, but ordered keys
/// keep the bytes stable across runs for the same logical state).
#[derive(Serialize)]
struct SnapshotRef<'a> {
    manifest: &'a NonceManifest,
    records: &'a BTreeMap<String, NoteRecord>,
}

/// Owned snapshot for the decode side.
#[derive(Deserialize)]
struct SnapshotOwned {
    manifest: NonceManifest,
    records: BTreeMap<String, NoteRecord>,
}

/// Encrypt `{manifest, records}` into a `vault.indices` (`MYI1`) blob. The
/// caller `atomic_write`s the returned bytes to `<vault>/vault.indices`.
pub fn encode_snapshot(
    vault_indices_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; VAULT_INDICES_BLOB_ACCOUNT_HASH_LEN],
    manifest: &NonceManifest,
    records: &BTreeMap<String, NoteRecord>,
) -> Result<Vec<u8>, VaultIndicesBlobError> {
    let plaintext = postcard::to_allocvec(&SnapshotRef { manifest, records }).unwrap_or_default();
    encode_vault_indices_blob(vault_indices_key, account_number_hash, &plaintext)
}

/// Decrypt + deserialize a `vault.indices` blob back into `(manifest, records)`.
/// `None` on any failure (absent / AEAD-fail / unsupported-format / malformed)
/// — the caller falls to a full TS rebuild (every on-disk note is stale).
pub fn decode_snapshot(
    vault_indices_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; VAULT_INDICES_BLOB_ACCOUNT_HASH_LEN],
    blob: &[u8],
) -> Option<(NonceManifest, BTreeMap<String, NoteRecord>)> {
    let plaintext = decode_vault_indices_blob(vault_indices_key, account_number_hash, blob).ok()?;
    let snap: SnapshotOwned = postcard::from_bytes(&plaintext).ok()?;
    Some((snap.manifest, snap.records))
}

/// Narrow a freshly-scanned on-disk manifest to the notes the snapshot being
/// persisted holds a RECORD for (#ef1/ef2).
///
/// The two halves of a `MYI1` snapshot come from different places: the manifest
/// is scanned off the notes dir, so it names every note ON DISK, while the
/// records are the RAM index, which names every note the index has been told
/// about. Extraction is Build-B (TS-side), so those sets can differ, and one
/// direction of the difference is a silent, permanent loss: a note created
/// through the raw `note_create` IPC (the same command an import, the CLI and a
/// sync pull use — only the TS wrapper `noteCreate` re-indexes) is on disk with
/// no record.
///
/// Persisted verbatim, that pair makes the manifest CLAIM coverage it does not
/// have. The reconcile below compares the nonce alone, so the next unlock finds
/// the nonce unchanged, reports nothing stale, and the note never enters the
/// index: no sidebar row, its folder gone from the tree, no graph node, and
/// nothing logged, on every unlock for the life of the vault.
///
/// A manifest entry with no record is therefore not a claim, it is a lie, and
/// this drops it. The note is then absent from the persisted manifest, which is
/// exactly the reconcile's "new" case, so the next unlock re-indexes it. The
/// record side is left ALONE on purpose: a record whose file is missing (an
/// unreadable header, a note being rewritten) keeps the row it has today, and
/// `reconcile_delta`'s `deleted` list is manifest-driven, so widening this
/// function to drop records would change what a vanished note does.
pub fn covered_manifest(
    on_disk: NonceManifest,
    records: &BTreeMap<String, NoteRecord>,
) -> NonceManifest {
    on_disk
        .into_iter()
        .filter(|(id, _)| records.contains_key(id))
        .collect()
}

/// The Build-B reconcile delta between a loaded snapshot's `manifest` and the
/// notes dir's current `on_disk` nonces:
/// - **stale** = on disk with a nonce differing from (or absent in) the
///   manifest, OR with no record in the loaded snapshot → changed / new /
///   never-indexed → TS must re-read + re-parse + re-apply these.
/// - **deleted** = in the manifest but gone from disk → drop from the store.
///
/// Unchanged notes (nonce matches AND a record exists) are in neither list —
/// their loaded record is kept as-is (the whole point of the fast path: no
/// re-extraction). A full rebuild is just this with an empty `manifest` → every
/// on-disk id is stale.
///
/// `records` is the record set the store is about to be filled with, and it is
/// a second, independent coverage test on purpose. The nonce alone cannot tell
/// "unchanged" from "nobody ever looked at it": a snapshot written before
/// [`covered_manifest`] existed already holds manifest entries with no record
/// behind them, and every vault that locks on the old code has one. Reading the
/// record set here heals those blobs at the next unlock instead of asking the
/// user to rebuild their index.
pub struct ReconcileDelta {
    pub stale: Vec<String>,
    pub deleted: Vec<String>,
}

pub fn reconcile_delta(
    manifest: &NonceManifest,
    on_disk: &NonceManifest,
    records: &BTreeMap<String, NoteRecord>,
) -> ReconcileDelta {
    let stale: Vec<String> = on_disk
        .iter()
        .filter(|(id, nonce)| manifest.get(*id) != Some(*nonce) || !records.contains_key(*id))
        .map(|(id, _)| id.clone())
        .collect();
    let deleted: Vec<String> = manifest
        .keys()
        .filter(|id| !on_disk.contains_key(*id))
        .cloned()
        .collect();
    ReconcileDelta { stale, deleted }
}

/// What a hydrate installs, decided before anything is touched (myne#207).
pub struct HydratePlan {
    /// `Some` installs the loaded snapshot minus the notes deleted since it,
    /// on a cold index only: a warm index keeps its live records.
    pub install: Option<BTreeMap<String, NoteRecord>>,
    /// Live ids the store must drop before the next persist (myne#207).
    pub remove: Vec<String>,
    /// Ids TS must re-read and re-apply.
    pub stale: Vec<String>,
}

/// An unusable load (`None`) is not an empty one: it installs nothing, so the
/// live index keeps its records. A non-empty `live_ids` never installs either.
pub fn plan_hydrate(
    loaded: Option<(NonceManifest, BTreeMap<String, NoteRecord>)>,
    on_disk: Option<&NonceManifest>,
    live_ids: &[String],
) -> HydratePlan {
    let Some(on_disk) = on_disk else {
        // A failed scan is not an empty vault: keep the live index and claim
        // nothing stale until a readable scan says what is actually on disk.
        return HydratePlan {
            install: None,
            remove: Vec::new(),
            stale: Vec::new(),
        };
    };
    match loaded {
        Some((manifest, mut records)) => {
            let delta = reconcile_delta(&manifest, on_disk, &records);
            if !live_ids.is_empty() {
                let mut stale: BTreeSet<String> = delta.stale.into_iter().collect();
                for id in on_disk.keys() {
                    if !live_ids.contains(id) {
                        stale.insert(id.clone());
                    }
                }
                return HydratePlan {
                    install: None,
                    remove: live_ids
                        .iter()
                        .filter(|id| !on_disk.contains_key(*id))
                        .cloned()
                        .collect(),
                    stale: stale.into_iter().collect(),
                };
            }
            // Filter before the install rather than installing then removing.
            for id in &delta.deleted {
                records.remove(id);
            }
            HydratePlan {
                install: Some(records),
                remove: delta.deleted,
                stale: delta.stale,
            }
        }
        None => HydratePlan {
            install: None,
            remove: live_ids
                .iter()
                .filter(|id| !on_disk.contains_key(*id))
                .cloned()
                .collect(),
            stale: on_disk.keys().cloned().collect(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::note_nonce::MYN_CONTENT_NONCE_LEN;
    use crate::plugins::vault_indices::state::{
        BlockAnchor, HeadingEntry, PropertyEntry, TagEntry, TaskRecord, WikilinkEdge,
    };

    const KEY: [u8; AEAD_KEY_LEN] = [0x42; AEAD_KEY_LEN];
    const ACCOUNT_HASH: [u8; VAULT_INDICES_BLOB_ACCOUNT_HASH_LEN] =
        [0x33; VAULT_INDICES_BLOB_ACCOUNT_HASH_LEN];

    fn nonce(b: u8) -> [u8; MYN_CONTENT_NONCE_LEN] {
        [b; MYN_CONTENT_NONCE_LEN]
    }

    fn record_with_property(title: &str) -> NoteRecord {
        NoteRecord {
            title: Some(title.to_string()),
            folder: Some("Projects/".to_string()),
            title_key: Some(title.to_lowercase()),
            edges: vec![WikilinkEdge {
                target: "Other".to_string(),
                target_kind: "title".to_string(),
                title_key: "other".to_string(),
                anchor: None,
                block_id: None,
                alias: None,
                embed: false,
                byte_start: 0,
                byte_end: 7,
            }],
            tags: vec![TagEntry {
                folded: "area/proj".to_string(),
                display: "Area/Proj".to_string(),
            }],
            properties: vec![PropertyEntry {
                key: "status".to_string(),
                r#type: "string".to_string(),
                value: Some("in-progress".to_string()),
                elements: None,
            }],
            block_anchors: vec![BlockAnchor {
                block_id: "intro".to_string(),
                preview: "The introduction paragraph.".to_string(),
            }],
            // MYND-612: opaque verbatim task fields. The round-trip below is the
            // whole contract on the Rust side — the values must come back
            // byte-identical, because nothing here is allowed to interpret them.
            tasks: vec![TaskRecord {
                line_index: 7,
                raw_line: "- [ ] pay the rent [due:: 2026-08-01] [priority:: high]".to_string(),
                completed: false,
                oversized: false,
                due: Some("2026-08-01".to_string()),
                repeat: None,
                done: None,
                priority: Some("high".to_string()),
                remind: None,
            }],
            // myne#216: headings ride the same snapshot, so the round-trip below
            // covers them too — a postcard field that encodes but does not
            // decode would strand the `[[##` picker on an empty set after every
            // unlock, which no other assertion here would catch.
            headings: vec![
                HeadingEntry {
                    text: "Overview".to_string(),
                    level: 1,
                },
                HeadingEntry {
                    text: "Details".to_string(),
                    level: 2,
                },
            ],
            // myne-md/myne#848: rides the same snapshot, so the round-trip below
            // covers it, a postcard field that encoded but did not decode would
            // reset every note to LIVE after each unlock, which is the one
            // direction of this field's failure no other assertion here catches.
            live: true,
            trashed: Some("2026-01-02T03:04:05Z".to_string()),
            // myne#82: the same agreement, for the second verdict. `live` and
            // `grantable` disagree on exactly one record class (a template), so a
            // snapshot that reset one of them would still pass every other test
            // here.
            grantable: true,
            // myne#82: not a template. `a` is the ordinary note in this fixture
            // and `b` the put-away one, so neither carries the marker.
            template: false,
            ..NoteRecord::default()
        }
    }

    fn records() -> BTreeMap<String, NoteRecord> {
        let mut m = BTreeMap::new();
        m.insert("a".to_string(), record_with_property("Alpha"));
        // `b` is a HIDDEN note (myne-md/myne#848) on purpose: with both records
        // live, the round-trip below would prove only that `true` survives
        // postcard, and a field that came back `true` for every record would
        // pass it. The false side is the one the agent's scope depends on.
        m.insert(
            "b".to_string(),
            NoteRecord {
                live: false,
                grantable: false,
                ..record_with_property("Beta")
            },
        );
        m
    }

    fn manifest_of(pairs: &[(&str, u8)]) -> NonceManifest {
        pairs
            .iter()
            .map(|(id, n)| ((*id).to_string(), nonce(*n)))
            .collect()
    }

    #[test]
    fn snapshot_round_trips_through_the_blob_with_typed_properties() {
        let recs = records();
        let manifest = manifest_of(&[("a", 1), ("b", 1)]);
        let blob = encode_snapshot(&KEY, &ACCOUNT_HASH, &manifest, &recs).expect("encode");
        // Magic must be MYI1 (the codec's header).
        assert_eq!(&blob[0..4], b"MYI1");
        let (m2, r2) = decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).expect("decode");
        assert_eq!(m2, manifest);
        assert_eq!(r2, recs);
        // The typed property survived the postcard round-trip.
        assert_eq!(r2["a"].properties[0].value.as_deref(), Some("in-progress"));
        // …and so did the working-set verdict, on both sides of it.
        assert!(r2["a"].live);
        assert!(!r2["b"].live, "a hidden note must not come back live");
    }

    #[test]
    fn decode_none_on_wrong_key_or_garbage() {
        let blob = encode_snapshot(&KEY, &ACCOUNT_HASH, &NonceManifest::new(), &records())
            .expect("encode");
        let wrong = [0x43; AEAD_KEY_LEN];
        assert!(decode_snapshot(&wrong, &ACCOUNT_HASH, &blob).is_none());
        assert!(decode_snapshot(&KEY, &ACCOUNT_HASH, b"not a blob").is_none());
        // Cross-vault: a different account_number_hash fails the AAD bind.
        let other_hash = [0x44; VAULT_INDICES_BLOB_ACCOUNT_HASH_LEN];
        assert!(decode_snapshot(&KEY, &other_hash, &blob).is_none());
    }

    /// A record as it was serialized BEFORE a trailing field was added: the
    /// same shape as [`NoteRecord`] minus `headings`. Only ever written, never
    /// read, which is what lets it stand in for a snapshot an older build left
    /// on disk.
    #[derive(Serialize)]
    struct PreHeadingsRecord {
        title: Option<String>,
        folder: Option<String>,
        title_key: Option<String>,
        edges: Vec<WikilinkEdge>,
        tags: Vec<TagEntry>,
        properties: Vec<PropertyEntry>,
        block_anchors: Vec<BlockAnchor>,
        tasks: Vec<TaskRecord>,
    }

    #[derive(Serialize)]
    struct PreHeadingsSnapshot<'a> {
        manifest: &'a NonceManifest,
        records: &'a BTreeMap<String, PreHeadingsRecord>,
    }

    /// A record as it was serialized AFTER `headings` landed and BEFORE `live`
    /// did, which is the shape a vault that persisted in between holds.
    ///
    /// **This is the fixture the `live` question is actually about** (review
    /// finding). `PreHeadingsRecord` above cannot reach the NEW last field: its
    /// read dies on `headings` and never arrives, so the pin built on it proves
    /// something about the field before the one under test.
    #[derive(Serialize)]
    struct PreLiveRecord {
        title: Option<String>,
        folder: Option<String>,
        title_key: Option<String>,
        edges: Vec<WikilinkEdge>,
        tags: Vec<TagEntry>,
        properties: Vec<PropertyEntry>,
        block_anchors: Vec<BlockAnchor>,
        tasks: Vec<TaskRecord>,
        headings: Vec<HeadingEntry>,
    }

    /// A record as it was serialized AFTER `live` landed and BEFORE the display
    /// markers did (myne-md/myne#81), which is the shape EVERY vault that has
    /// persisted a snapshot so far holds on disk.
    ///
    /// `PreLiveRecord` above cannot stand in for it: its read dies on `live` and
    /// never reaches the field under test, so the pin built on it proves something
    /// about the field before it. This one reaches the end of the per-note record
    /// and is therefore the fixture that decides whether the eleven new trailing
    /// fields can be added without an `index_format_version` bump.
    #[derive(Serialize)]
    struct PreMarkersRecord {
        title: Option<String>,
        folder: Option<String>,
        title_key: Option<String>,
        edges: Vec<WikilinkEdge>,
        tags: Vec<TagEntry>,
        properties: Vec<PropertyEntry>,
        block_anchors: Vec<BlockAnchor>,
        tasks: Vec<TaskRecord>,
        headings: Vec<HeadingEntry>,
        live: bool,
    }

    #[derive(Serialize)]
    struct PreMarkersSnapshot<'a> {
        manifest: &'a NonceManifest,
        records: &'a BTreeMap<String, PreMarkersRecord>,
    }

    fn pre_markers_record(title: &str) -> PreMarkersRecord {
        let full = record_with_property(title);
        PreMarkersRecord {
            title: full.title,
            folder: full.folder,
            title_key: full.title_key,
            edges: full.edges,
            tags: full.tags,
            properties: full.properties,
            block_anchors: full.block_anchors,
            tasks: full.tasks,
            headings: full.headings,
            live: full.live,
        }
    }

    #[derive(Serialize)]
    struct PreLiveSnapshot<'a> {
        manifest: &'a NonceManifest,
        records: &'a BTreeMap<String, PreLiveRecord>,
    }

    fn pre_live_record(title: &str) -> PreLiveRecord {
        let full = record_with_property(title);
        PreLiveRecord {
            title: full.title,
            folder: full.folder,
            title_key: full.title_key,
            edges: full.edges,
            tags: full.tags,
            properties: full.properties,
            block_anchors: full.block_anchors,
            tasks: full.tasks,
            headings: full.headings,
        }
    }

    fn pre_headings_record(title: &str) -> PreHeadingsRecord {
        let full = record_with_property(title);
        PreHeadingsRecord {
            title: full.title,
            folder: full.folder,
            title_key: full.title_key,
            edges: full.edges,
            tags: full.tags,
            properties: full.properties,
            block_anchors: full.block_anchors,
            tasks: full.tasks,
        }
    }

    /// **`#[serde(default)]` does NOT make an older snapshot readable, and the
    /// spec depends on it not doing so.**
    ///
    /// postcard is non-self-describing and positional: `deserialize_struct`
    /// hands serde a `SeqAccess` sized to the TARGET struct's field count, so
    /// the reader always attempts an Nth field and `#[serde(default)]` never
    /// fires at end of input. A snapshot written before a trailing field existed
    /// therefore fails to decode, `decode_snapshot` answers `None`, and the load
    /// path falls to the §9.8.4 rebuild.
    ///
    /// That is the ONLY reason `index_format_version` could stay at `0x02` when
    /// myne#216 added `headings`: the serializer already forces the rebuild a
    /// version bump would have forced. `protocol.md` §9.8.2 and
    /// `decisions/protocol/0594` both rest on it, and §9.8.2 says in as
    /// many words that this is an implementation property of the serializer
    /// rather than a guarantee of the format. So it is pinned here rather than
    /// believed: if a postcard or serde-derive change ever makes `next_element`
    /// return `Ok(None)` at end of input, this test goes red and the two
    /// documents have to be revisited before anything ships.
    ///
    /// Both shapes are covered because they fail for different reasons. With one
    /// record the buffer simply ends; with two, the reader consumes the NEXT
    /// record's leading bytes as the missing field and desynchronises, which is
    /// the case that could in principle decode into garbage rather than erroring.
    #[test]
    fn a_snapshot_missing_a_trailing_field_fails_to_decode_rather_than_defaulting() {
        for count in [1usize, 2] {
            let mut recs: BTreeMap<String, PreHeadingsRecord> = BTreeMap::new();
            for i in 0..count {
                recs.insert(format!("note-{i}"), pre_headings_record("Alpha"));
            }
            let manifest = NonceManifest::new();
            let plaintext = postcard::to_allocvec(&PreHeadingsSnapshot {
                manifest: &manifest,
                records: &recs,
            })
            .expect("the pre-headings snapshot serializes");
            let blob = encode_vault_indices_blob(&KEY, &ACCOUNT_HASH, &plaintext)
                .expect("the blob envelope encodes");

            assert!(
                decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).is_none(),
                "a {count}-record snapshot missing its trailing `headings` field decoded instead \
                 of failing. `#[serde(default)]` is filling it, so an older blob now loads with \
                 an empty heading set and reports itself complete. protocol.md §9.8.2 and \
                 decision 0594 both argue the opposite and must be corrected before this ships"
            );
        }
    }

    /// The shape the per-note trailing-field question is about in THIS change:
    /// a snapshot written between `headings` and `live`, so the read reaches the
    /// new last field rather than dying earlier.
    ///
    /// One record is the easy case, and it fails to decode at end of input, which
    /// is why the field can be trailing at all. Two records is the case
    /// `protocol.md` §9.8.2 warns about: the reader consumes the next
    /// record's bytes as the missing field, and `from_bytes` has no trailing-byte
    /// check, so a read whose remaining bytes satisfy the UTF-8 and discriminant
    /// checks can terminate successfully with a WRONG map. This test pins which
    /// of the two happens, because `live` is a permission input now rather than
    /// display data: a wrong map's `live` values are what an agent's scope
    /// resolves against.
    #[test]
    fn a_snapshot_written_before_the_live_field_does_not_load_as_a_complete_index() {
        for count in [1usize, 2] {
            let mut recs: BTreeMap<String, PreLiveRecord> = BTreeMap::new();
            for i in 0..count {
                recs.insert(format!("note-{i}"), pre_live_record("Alpha"));
            }
            let manifest = NonceManifest::new();
            let plaintext = postcard::to_allocvec(&PreLiveSnapshot {
                manifest: &manifest,
                records: &recs,
            })
            .expect("the pre-live snapshot serializes");
            let blob = encode_vault_indices_blob(&KEY, &ACCOUNT_HASH, &plaintext)
                .expect("the blob envelope encodes");

            assert!(
                decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).is_none(),
                "a {count}-record snapshot missing its trailing `live` field decoded. That is \
                 protocol.md §9.8.2's residual for a per-note trailing field, and it is now a \
                 permission input: the map it produced is a wrong scope rather than a wrong \
                 heading list. Close it (a trailing-byte check, or an `index_format_version` \
                 bump, which §9.8.2 says would) before this field can be trusted"
            );
        }
    }

    /// The same question for the eleven display markers this change appends
    /// (myne-md/myne#81), on the shape that is actually on disk: `live` present,
    /// markers absent.
    ///
    /// This is the pin `protocol.md` §9.8.2 owes before the carve-out can be
    /// leaned on, and it matters more here than for the fields before it: the map
    /// this read would produce is the sidebar's entire note list, so a desync no
    /// longer hides a heading, it can hide a note behind a hallucinated `trashed`
    /// or `template` stamp. One record and two records, because §9.8.2's residual
    /// is specifically the multi-record shape, where the reader consumes the next
    /// record's bytes instead of running out of input.
    #[test]
    fn a_snapshot_written_before_the_display_markers_does_not_load_as_a_complete_index() {
        for count in [1usize, 2] {
            let mut recs: BTreeMap<String, PreMarkersRecord> = BTreeMap::new();
            for i in 0..count {
                recs.insert(format!("note-{i}"), pre_markers_record("Alpha"));
            }
            let manifest = NonceManifest::new();
            let plaintext = postcard::to_allocvec(&PreMarkersSnapshot {
                manifest: &manifest,
                records: &recs,
            })
            .expect("the pre-markers snapshot serializes");
            let blob = encode_vault_indices_blob(&KEY, &ACCOUNT_HASH, &plaintext)
                .expect("the blob envelope encodes");

            assert!(
                decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).is_none(),
                "a {count}-record snapshot missing its trailing display-marker block decoded. \
                 That is protocol.md §9.8.2's residual for a per-note trailing field, and these \
                 eleven fields are the note LIST now: the wrong map it produced can hide a note \
                 behind a hallucinated trashed/template/conflict stamp. Close it (a \
                 trailing-byte check in `decode_snapshot`, or the `index_format_version` bump \
                 §9.8.2 says would) before the markers can be trusted"
            );
        }
    }

    /// The other direction, so the test above cannot pass by decoding nothing:
    /// the CURRENT shape through the same envelope decodes fine.
    #[test]
    fn the_current_snapshot_shape_decodes_through_the_same_envelope() {
        let recs = records();
        let manifest = manifest_of(&[("a", 1)]);
        let blob = encode_snapshot(&KEY, &ACCOUNT_HASH, &manifest, &recs).expect("encode");
        assert!(decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).is_some());
    }

    #[test]
    fn reconcile_delta_flags_changed_new_and_deleted() {
        // Loaded manifest: a@1, b@1, c@1.
        let loaded = manifest_of(&[("a", 1), ("b", 1), ("c", 1)]);
        // On disk now: a@2 (changed), b@1 (unchanged), d@1 (new); c deleted.
        let on_disk = manifest_of(&[("a", 2), ("b", 1), ("d", 1)]);
        let delta = reconcile_delta(&loaded, &on_disk, &records());
        let mut stale = delta.stale.clone();
        stale.sort();
        assert_eq!(stale, vec!["a".to_string(), "d".to_string()]);
        assert_eq!(delta.deleted, vec!["c".to_string()]);
    }

    /// The ef1/ef2 shape, end to end through the two pure halves of the cycle.
    ///
    /// A note is on disk that the RAM index never received: it was created
    /// through the raw `note_create` IPC, which is the same command an import,
    /// the CLI and a sync pull use, and only the TS wrapper `noteCreate`
    /// re-indexes. `vault_indices_persist` scans the notes dir for its manifest
    /// and snapshots the RAM index for its records, so the two halves of the
    /// written snapshot can disagree: the manifest covers a note that no record
    /// describes.
    ///
    /// The reconcile compares the NONCE alone, so the next hydrate finds the
    /// nonce unchanged and reports nothing stale. The note then never enters the
    /// index: it is in no folder row, its folder disappears from the tree, and
    /// the graph never gets a node for it, on every unlock, forever.
    #[test]
    fn an_on_disk_note_with_no_record_is_stale_across_a_lock_and_unlock() {
        // Lock: the notes dir holds one note; the RAM index holds no record for
        // it. Persist writes the pair it is given.
        let records_in_ram: BTreeMap<String, NoteRecord> = BTreeMap::new();
        let on_disk = manifest_of(&[("a", 1)]);
        let blob = encode_snapshot(&KEY, &ACCOUNT_HASH, &on_disk, &records_in_ram).expect("encode");

        // Unlock: hydrate decodes the pair and reconciles it against the disk.
        let (manifest, records) = decode_snapshot(&KEY, &ACCOUNT_HASH, &blob).expect("decode");
        let delta = reconcile_delta(&manifest, &on_disk, &records);

        assert_eq!(
            delta.stale,
            vec!["a".to_string()],
            "a note on disk that the snapshot holds no record for must be \
             reported STALE, or TS never re-indexes it and it never appears"
        );
        assert!(delta.deleted.is_empty());
        // The record set the store will serve after the load, for the record.
        assert!(records.is_empty());
    }

    /// The WRITER half of the same defect: what a lock persists must not claim
    /// coverage the snapshot cannot back.
    #[test]
    fn the_persisted_manifest_only_claims_notes_the_snapshot_has_records_for() {
        // `a` is indexed; `b` was created through the raw IPC and never was.
        let on_disk = manifest_of(&[("a", 1), ("b", 1)]);
        let mut recs = BTreeMap::new();
        recs.insert("a".to_string(), record_with_property("Alpha"));

        let manifest = covered_manifest(on_disk.clone(), &recs);

        assert_eq!(
            manifest.keys().cloned().collect::<Vec<_>>(),
            vec!["a".to_string()],
            "only the indexed note may be persisted as covered"
        );
        // And the narrowed manifest is what makes the NEXT hydrate re-index `b`
        // rather than trust it.
        let delta = reconcile_delta(&manifest, &on_disk, &recs);
        assert_eq!(delta.stale, vec!["b".to_string()]);
    }

    #[test]
    fn empty_manifest_makes_every_on_disk_note_stale() {
        // The absent/undecodable-blob fallback: empty loaded manifest → every
        // on-disk note is stale → a full TS rebuild.
        let on_disk = manifest_of(&[("a", 1), ("b", 1)]);
        let delta = reconcile_delta(&NonceManifest::new(), &on_disk, &records());
        let mut stale = delta.stale.clone();
        stale.sort();
        assert_eq!(stale, vec!["a".to_string(), "b".to_string()]);
        assert!(delta.deleted.is_empty());
    }

    /// An unusable snapshot installs NOTHING (myne#207).
    #[test]
    fn an_unusable_snapshot_leaves_the_live_index_alone_and_stales_everything() {
        let on_disk = manifest_of(&[("a", 1), ("b", 1)]);
        let live = vec!["a".to_string(), "b".to_string()];
        let plan = plan_hydrate(None, Some(&on_disk), &live);
        assert!(
            plan.install.is_none(),
            "an unusable snapshot must not install, or the live index is emptied"
        );
        assert!(plan.remove.is_empty());
        assert_eq!(plan.stale, vec!["a".to_string(), "b".to_string()]);
    }

    #[test]
    fn a_failed_scan_leaves_the_live_index_alone_and_stales_nothing() {
        let live = vec!["a".to_string(), "gone".to_string()];
        let plan = plan_hydrate(None, None, &live);
        assert!(plan.install.is_none());
        assert!(
            plan.remove.is_empty(),
            "a failed scan says nothing about what is gone"
        );
        assert!(
            plan.stale.is_empty(),
            "a failed scan must not stale the vault"
        );
    }

    #[test]
    fn a_successful_empty_scan_still_drops_every_live_record() {
        let live = vec!["a".to_string(), "b".to_string()];
        let on_disk = NonceManifest::new();
        let plan = plan_hydrate(None, Some(&on_disk), &live);
        assert!(plan.install.is_none());
        assert_eq!(plan.remove, live);
        assert!(plan.stale.is_empty());
    }

    #[test]
    fn an_unusable_snapshot_drops_a_live_record_whose_note_left_the_disk() {
        let on_disk = manifest_of(&[("a", 1), ("b", 1)]);
        let live = vec!["a".to_string(), "b".to_string(), "gone".to_string()];
        let plan = plan_hydrate(None, Some(&on_disk), &live);
        assert!(plan.install.is_none());
        assert_eq!(plan.remove, vec!["gone".to_string()]);
        assert_eq!(plan.stale, vec!["a".to_string(), "b".to_string()]);
    }

    /// The cold loaded path installs minus the deleted and stales only changes.
    #[test]
    fn a_loaded_snapshot_installs_minus_deleted_and_stales_only_changes() {
        let mut recs = records();
        recs.insert("c".to_string(), record_with_property("Gamma"));
        let loaded = (manifest_of(&[("a", 1), ("b", 1), ("c", 1)]), recs);
        // `a` changed, `b` unchanged, `c` deleted, `d` new.
        let on_disk = manifest_of(&[("a", 2), ("b", 1), ("d", 1)]);
        let live: Vec<String> = Vec::new();

        let plan = plan_hydrate(Some(loaded), Some(&on_disk), &live);

        let installed = plan.install.expect("a usable snapshot installs");
        // `c` is gone from disk, so its record must not be installed; `a` and
        // `b` are served straight from the snapshot.
        assert_eq!(
            installed.keys().cloned().collect::<Vec<_>>(),
            vec!["a".to_string(), "b".to_string()]
        );
        assert!(
            !installed.contains_key("c"),
            "a deleted note must not be installed"
        );
        assert_eq!(plan.remove, vec!["c".to_string()]);
        assert_eq!(plan.stale, vec!["a".to_string(), "d".to_string()]);
    }

    #[test]
    fn a_warm_index_never_installs_the_snapshot() {
        let mut recs = records();
        recs.insert("c".to_string(), record_with_property("Gamma"));
        let loaded = (manifest_of(&[("a", 1), ("b", 1), ("c", 1)]), recs);
        let on_disk = manifest_of(&[("a", 2), ("b", 1), ("d", 1)]);
        let live = vec!["a".to_string(), "b".to_string(), "c".to_string()];

        let plan = plan_hydrate(Some(loaded), Some(&on_disk), &live);

        assert!(
            plan.install.is_none(),
            "a warm index must not be bulk-replaced by the snapshot"
        );
        assert_eq!(plan.remove, vec!["c".to_string()]);
        assert_eq!(plan.stale, vec!["a".to_string(), "d".to_string()]);
    }

    #[test]
    fn a_warm_hydrate_stales_notes_missing_from_the_live_index() {
        let loaded = (manifest_of(&[("a", 1), ("b", 1)]), records());
        let on_disk = manifest_of(&[("a", 1), ("b", 1)]);
        let live = vec!["a".to_string()];

        let plan = plan_hydrate(Some(loaded), Some(&on_disk), &live);

        assert!(plan.install.is_none());
        assert!(plan.remove.is_empty());
        assert!(plan.stale.contains(&"b".to_string()));
        assert!(!plan.stale.contains(&"a".to_string()));
    }

    #[test]
    fn a_session_created_note_survives_a_warm_hydrate() {
        let loaded = (
            manifest_of(&[("a", 1)]),
            records().into_iter().take(1).collect(),
        );
        let on_disk = manifest_of(&[("a", 1), ("fresh", 1)]);
        let live = vec!["a".to_string(), "fresh".to_string()];

        let plan = plan_hydrate(Some(loaded), Some(&on_disk), &live);

        assert!(plan.install.is_none());
        assert!(plan.remove.is_empty());
        assert!(plan.stale.contains(&"fresh".to_string()));
    }
}
