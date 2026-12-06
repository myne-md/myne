// SPDX-License-Identifier: AGPL-3.0-only

//! Tests for the `MYS2` delta-log codec (`search_delta.rs`).
//!
//! The eight properties here are the ones §9.6.6 to §9.6.11 state as
//! load-bearing: the header round-trips, the framing is where the spec says it
//! is, a torn tail is ignored, a retired epoch stops the replay, another base's
//! log is refused, both bounds hold, an AEAD failure is one indistinguishable
//! answer, and a replay of N records is the same thing as the compaction that
//! would have followed them.

use super::*;
use alloc::vec;

const KEY: [u8; AEAD_KEY_LEN] = [0x42; AEAD_KEY_LEN];
const ACCOUNT_HASH: [u8; SEARCH_BLOB_ACCOUNT_HASH_LEN] = [0x7c; SEARCH_BLOB_ACCOUNT_HASH_LEN];

/// A plausible base `vault.search` header: `MYS1`, both version bytes, a nonce,
/// and a ciphertext length. Only its first 34 bytes matter to `base_tag`.
fn base_header(nonce_byte: u8) -> [u8; SEARCH_BLOB_HEADER_LEN] {
    let mut header = [0u8; SEARCH_BLOB_HEADER_LEN];
    header[0..4].copy_from_slice(b"MYS1");
    header[4] = SEARCH_DELTA_PROTOCOL_VERSION;
    header[5] = SEARCH_DELTA_FORMAT_V1;
    header[6..30].copy_from_slice(&[nonce_byte; 24]);
    header[30..34].copy_from_slice(&4096u32.to_be_bytes());
    header
}

fn tag_of(base_header_byte: u8) -> [u8; SEARCH_DELTA_BASE_TAG_LEN] {
    search_delta_base_tag(&base_header(base_header_byte)).expect("base tag")
}

fn record(
    key: &[u8; AEAD_KEY_LEN],
    header: &SearchDeltaHeader,
    plaintext: &[u8],
    nonce_byte: u8,
) -> Vec<u8> {
    let nonce = [nonce_byte; AEAD_NONCE_LEN];
    encode_search_delta_record_raw(key, &ACCOUNT_HASH, header, plaintext, &nonce).expect("encode")
}

/// A log: header for `header`, then one record per plaintext.
fn log_of(header: SearchDeltaHeader, plaintexts: &[&[u8]]) -> Vec<u8> {
    let mut log = Vec::new();
    log.extend_from_slice(&header.to_bytes().expect("header bytes"));
    for (i, plaintext) in plaintexts.iter().enumerate() {
        log.extend_from_slice(&record(&KEY, &header, plaintext, 0x40 + i as u8));
    }
    log
}

fn header(epoch: u64, base_header_byte: u8) -> SearchDeltaHeader {
    SearchDeltaHeader::new(epoch, tag_of(base_header_byte))
}

// ---- 1. header round-trip ------------------------------------------------

#[test]
fn header_round_trips_and_pins_its_offsets() {
    let header = SearchDeltaHeader::new(7, [0xab; SEARCH_DELTA_BASE_TAG_LEN]);
    let bytes = header.to_bytes().expect("header bytes");

    assert_eq!(bytes.len(), SEARCH_DELTA_HEADER_LEN);
    assert_eq!(&bytes[0..4], b"MYS2");
    assert_eq!(bytes[4], SEARCH_DELTA_PROTOCOL_VERSION);
    assert_eq!(bytes[5], SEARCH_DELTA_FORMAT_V1);
    assert_eq!(&bytes[6..14], &7u64.to_be_bytes());
    assert_eq!(&bytes[14..30], &[0xab; 16]);

    assert_eq!(SearchDeltaHeader::parse(&bytes), Ok(header));
    // The parser tolerates trailing bytes: it is handed a whole log.
    let mut with_records = bytes.to_vec();
    with_records.extend_from_slice(&[0u8; 32]);
    assert_eq!(SearchDeltaHeader::parse(&with_records), Ok(header));
}

#[test]
fn header_rejects_zero_epoch_unknown_versions_and_short_buffers() {
    // Zero names no generation, so it can neither be written nor read.
    let zero = SearchDeltaHeader::new(0, [0u8; 16]);
    assert!(zero.to_bytes().is_none());
    let mut bytes = SearchDeltaHeader::new(1, [0u8; 16])
        .to_bytes()
        .expect("header bytes");
    bytes[6..14].copy_from_slice(&0u64.to_be_bytes());
    assert_eq!(
        SearchDeltaHeader::parse(&bytes),
        Err(SearchDeltaError::EpochZero)
    );

    let good = SearchDeltaHeader::new(1, [0u8; 16])
        .to_bytes()
        .expect("header bytes");

    assert_eq!(
        SearchDeltaHeader::parse(&good[..SEARCH_DELTA_HEADER_LEN - 1]),
        Err(SearchDeltaError::HeaderTooShort)
    );

    let mut bad_magic = good;
    bad_magic[0] = b'X';
    assert_eq!(
        SearchDeltaHeader::parse(&bad_magic),
        Err(SearchDeltaError::MagicMismatch)
    );

    let mut bad_protocol = good;
    bad_protocol[4] = 0x02;
    assert_eq!(
        SearchDeltaHeader::parse(&bad_protocol),
        Err(SearchDeltaError::ProtocolVersionMismatch)
    );

    let mut bad_format = good;
    bad_format[5] = 0x02;
    assert_eq!(
        SearchDeltaHeader::parse(&bad_format),
        Err(SearchDeltaError::DeltaFormatUnsupported)
    );
}

#[test]
fn base_tag_is_the_truncated_hash_of_the_34_byte_header_only() {
    let header = base_header(0x11);
    let tag = search_delta_base_tag(&header).expect("tag");

    // A different base WRITE (a fresh nonce, §5.3) is a different tag.
    assert_ne!(tag, tag_of(0x12));

    // Bytes past the 34-byte header do not move the tag: the tag names the base
    // envelope, not its ciphertext.
    let mut longer = header.to_vec();
    longer.extend_from_slice(&[0xff; 64]);
    assert_eq!(search_delta_base_tag(&longer), Ok(tag));

    // 33 bytes is not a base header.
    assert_eq!(
        search_delta_base_tag(&header[..33]),
        Err(SearchDeltaError::BaseHeaderTooShort)
    );
}

// ---- 2. record framing ---------------------------------------------------

#[test]
fn record_framing_is_length_epoch_nonce_ciphertext() {
    let header = header(3, 0x21);
    let plaintext = b"one flush of note operations";
    let nonce = [0x40u8; AEAD_NONCE_LEN];
    let record = encode_search_delta_record_raw(&KEY, &ACCOUNT_HASH, &header, plaintext, &nonce)
        .expect("encode");

    // record_len counts everything after itself: epoch + nonce + ct + tag.
    let expected_record_len = 64 + plaintext.len();
    assert_eq!(
        u32::from_be_bytes([record[0], record[1], record[2], record[3]]) as usize,
        expected_record_len
    );
    assert_eq!(record.len(), 4 + expected_record_len);
    assert_eq!(record.len(), SEARCH_DELTA_RECORD_OVERHEAD + plaintext.len());
    assert_eq!(&record[4..12], &3u64.to_be_bytes());
    assert_eq!(&record[12..36], &nonce);
    // ciphertext + CTX tag
    assert_eq!(record.len() - 36, plaintext.len() + CTX_COMMITMENT_TAG_LEN);

    // It sits at offset 30 in a log, and it round-trips from there.
    let log = log_of(header, &[plaintext]);
    assert_eq!(&log[SEARCH_DELTA_HEADER_LEN..], record.as_slice());

    let mut reader =
        SearchDeltaReader::open(&KEY, &ACCOUNT_HASH, &header.base_tag, &log).expect("open");
    let decoded = reader.next_record().expect("decode").expect("one record");
    assert_eq!(decoded.plaintext.as_slice(), plaintext);
    assert_eq!(decoded.end_offset, log.len());
    assert_eq!(reader.valid_len(), log.len());
    assert_eq!(reader.records_read(), 1);
    assert!(reader.next_record().expect("end").is_none());
}

#[test]
fn an_empty_record_is_refused_by_both_halves() {
    let header = header(1, 0x21);
    let nonce = [0u8; AEAD_NONCE_LEN];
    assert_eq!(
        encode_search_delta_record_raw(&KEY, &ACCOUNT_HASH, &header, b"", &nonce),
        Err(SearchDeltaError::EmptyRecord)
    );

    // The decode half agrees: record_len 64 is below the minimum the spec states.
    let mut record = vec![0u8; 68];
    record[0..4].copy_from_slice(&64u32.to_be_bytes());
    assert_eq!(
        decode_search_delta_record(&KEY, &ACCOUNT_HASH, &header, &record),
        Err(SearchDeltaError::RecordLenOverflow)
    );
}

// ---- 3. a torn final record is ignored -----------------------------------

#[test]
fn a_torn_final_record_is_ignored_and_the_base_still_loads() {
    let header = header(1, 0x31);
    let log = log_of(header, &[b"first", b"second", b"third"]);

    // Cut inside the third record: the crash the append-only shape exists for.
    let mut torn = log.clone();
    torn.truncate(log.len() - 10);

    let replay =
        replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x31), &torn).expect("replay");
    assert_eq!(
        replay.stopped, None,
        "a torn tail is the ordinary end of a log, not damage"
    );
    assert_eq!(replay.records.len(), 2);
    assert_eq!(replay.records[0].as_slice(), b"first");
    assert_eq!(replay.records[1].as_slice(), b"second");
    // The truncation target is the end of the last COMPLETE record, which is what
    // the next append cuts back to before it writes.
    // 30 header + ("first" 5 + 68) + ("second" 6 + 68).
    assert_eq!(replay.valid_len, SEARCH_DELTA_HEADER_LEN + 73 + 74);
    assert!(replay.valid_len < torn.len());

    // Cutting inside the FIRST record leaves a readable log with no records: the
    // base still loads, which is the whole promise of the fallback table.
    let mut torn_first = log.clone();
    torn_first.truncate(SEARCH_DELTA_HEADER_LEN + 20);
    let replay =
        replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x31), &torn_first).expect("replay");
    assert!(replay.records.is_empty());
    assert_eq!(replay.stopped, None);
    assert_eq!(replay.valid_len, SEARCH_DELTA_HEADER_LEN);
}

#[test]
fn a_record_len_beyond_the_cap_is_refused_before_it_allocates() {
    let header = header(1, 0x41);
    let log = log_of(header, &[b"only"]);
    let mut hostile = log.clone();
    // The first record's record_len, set to the largest u32 there is.
    hostile[SEARCH_DELTA_HEADER_LEN..SEARCH_DELTA_HEADER_LEN + 4]
        .copy_from_slice(&u32::MAX.to_be_bytes());

    let replay =
        replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x41), &hostile).expect("open");
    assert_eq!(replay.stopped, Some(SearchDeltaError::RecordLenOverflow));
    assert!(replay.records.is_empty());
    assert_eq!(replay.valid_len, SEARCH_DELTA_HEADER_LEN);
}

// ---- 4. an epoch mismatch stops the replay ------------------------------

#[test]
fn a_retired_epoch_record_stops_the_replay() {
    // The state a truncate that did not take effect leaves behind: the new
    // header, the new epoch's records, then records of the retired epoch.
    let live = header(2, 0x51);
    let retired = header(1, 0x51);
    let mut log = log_of(live, &[b"live one"]);
    log.extend_from_slice(&record(&KEY, &retired, b"retired", 9));
    log.extend_from_slice(&record(&KEY, &live, b"live two", 10));

    let replay = replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x51), &log).expect("open");
    assert_eq!(replay.stopped, Some(SearchDeltaError::EpochMismatch));
    assert_eq!(
        replay.records.len(),
        1,
        "replay stops at the retired record"
    );
    assert_eq!(replay.records[0].as_slice(), b"live one");
    assert_eq!(replay.valid_len, SEARCH_DELTA_HEADER_LEN + 68 + 8);

    // The record after the retired one is NOT reached, even though it belongs to
    // the live epoch: a record that fails could be a tear, so nothing past it is
    // trusted.
    assert!(!replay
        .records
        .iter()
        .any(|plaintext| plaintext.as_slice() == b"live two"));
}

// ---- 5. another base's log is discarded --------------------------------

#[test]
fn a_log_that_names_another_base_is_refused() {
    let header = header(1, 0x61);
    let log = log_of(header, &[b"payload"]);

    // Same vault, different base write (a fresh nonce): not this log's base.
    assert_eq!(
        SearchDeltaReader::open(&KEY, &ACCOUNT_HASH, &tag_of(0x62), &log).err(),
        Some(SearchDeltaError::BaseTagMismatch)
    );
    assert_eq!(
        replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x62), &log).err(),
        Some(SearchDeltaError::BaseTagMismatch)
    );

    // The compaction crash, in one line: a new base landed and the truncate did
    // not, so every record of the log names a base that is gone.
    let replay = replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x61), &log).expect("open");
    assert_eq!(
        replay.records.len(),
        1,
        "the control: the right base replays"
    );
}

// ---- 6. per-record and total bounds -------------------------------------

#[test]
fn the_per_record_cap_refuses_a_record_that_should_have_been_a_compaction() {
    let header = header(1, 0x71);
    let nonce = [0u8; AEAD_NONCE_LEN];

    // Exactly at the cap: the plaintext is the cap minus the framing.
    let at_cap = vec![0x11u8; SEARCH_DELTA_MAX_RECORD_BYTES - SEARCH_DELTA_RECORD_OVERHEAD];
    let record = encode_search_delta_record_raw(&KEY, &ACCOUNT_HASH, &header, &at_cap, &nonce)
        .expect("a record at the cap encodes");
    assert_eq!(record.len(), SEARCH_DELTA_MAX_RECORD_BYTES);

    // One byte over, and the writer is told to compact instead.
    let over_cap = vec![0x11u8; SEARCH_DELTA_MAX_RECORD_BYTES - SEARCH_DELTA_RECORD_OVERHEAD + 1];
    assert_eq!(
        encode_search_delta_record_raw(&KEY, &ACCOUNT_HASH, &header, &over_cap, &nonce),
        Err(SearchDeltaError::RecordTooLarge)
    );
}

#[test]
fn the_total_cap_refuses_a_log_before_it_is_read() {
    let header = header(1, 0x72);
    let mut oversized = header.to_bytes().expect("header bytes").to_vec();
    oversized.resize(SEARCH_DELTA_MAX_BYTES + 1, 0);
    assert_eq!(
        SearchDeltaReader::open(&KEY, &ACCOUNT_HASH, &header.base_tag, &oversized).err(),
        Some(SearchDeltaError::LogTooLarge)
    );
    // The same length minus one byte is accepted (and simply stops early).
    oversized.truncate(SEARCH_DELTA_MAX_BYTES);
    let replay = replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x72), &oversized)
        .expect("a log at the cap opens");
    assert!(replay.records.is_empty());
}

#[test]
fn the_replay_record_cap_stops_the_cursor() {
    // 8193 minimal records: 69 bytes each, so the count bound fires long before
    // the byte bound, which is the point of having both.
    let header = header(1, 0x73);
    let mut log = header.to_bytes().expect("header bytes").to_vec();
    let one = record(&KEY, &header, b"x", 0);
    for _ in 0..=SEARCH_DELTA_MAX_REPLAY_RECORDS {
        log.extend_from_slice(&one);
    }

    let replay = replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x73), &log).expect("open");
    assert_eq!(replay.stopped, Some(SearchDeltaError::TooManyRecords));
    assert_eq!(replay.records.len(), SEARCH_DELTA_MAX_REPLAY_RECORDS);
}

// ---- 7. AEAD failure is non-distinguishing ------------------------------

#[test]
fn every_aead_failure_collapses_to_one_answer() {
    let header = header(1, 0x81);
    let log = log_of(header, &[b"secret operations"]);
    let offset = SEARCH_DELTA_HEADER_LEN;
    let record_len = u32::from_be_bytes([
        log[offset],
        log[offset + 1],
        log[offset + 2],
        log[offset + 3],
    ]) as usize;
    let end = offset + 4 + record_len;

    let wrong_key = [0x43u8; AEAD_KEY_LEN];
    assert_eq!(
        decode_search_delta_record(&wrong_key, &ACCOUNT_HASH, &header, &log[offset..end]),
        Err(SearchDeltaError::CannotDecrypt)
    );

    let mut tampered = log[offset..end].to_vec();
    *tampered.last_mut().expect("non-empty") ^= 0xff;
    assert_eq!(
        decode_search_delta_record(&KEY, &ACCOUNT_HASH, &header, &tampered),
        Err(SearchDeltaError::CannotDecrypt)
    );

    let other_account = [0x7du8; SEARCH_BLOB_ACCOUNT_HASH_LEN];
    assert_eq!(
        decode_search_delta_record(&KEY, &other_account, &header, &log[offset..end]),
        Err(SearchDeltaError::CannotDecrypt)
    );

    // And through the reader, a tampered record is a stop with the same answer
    // and the earlier records intact.
    let mut log_two = log_of(header, &[b"first", b"second"]);
    log_two[log.len() + 40] ^= 0xff; // inside the second record's ciphertext
    let replay = replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x81), &log_two)
        .expect("open, not discard");
    assert_eq!(replay.stopped, Some(SearchDeltaError::CannotDecrypt));
    assert_eq!(replay.records.len(), 1);
    // The first record's end: 30 header + ("first" 5 + 68).
    assert_eq!(replay.valid_len, SEARCH_DELTA_HEADER_LEN + 73);
}

// ---- 8. replay equals the compaction that would have followed ----------

#[test]
fn three_records_replay_to_the_compaction_that_would_have_followed_them() {
    // The protocol layer cannot compare indexes, because the record plaintext is
    // engine-opaque (§9.6.7). What it CAN pin, and what the core layer's fold
    // relies on, is the sequence: applying the base plus three records in order
    // is the same input a compaction taken after the third would have folded into
    // one snapshot, and the compacted log that follows holds nothing.
    let epoch_one = header(1, 0x91);
    let mut log = log_of(epoch_one, &[b"op-a", b"op-b", b"op-c"]);
    let replay = replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x91), &log).expect("open");
    assert_eq!(replay.stopped, None);
    assert_eq!(replay.records.len(), 3);
    assert_eq!(replay.records[0].as_slice(), b"op-a");
    assert_eq!(replay.records[1].as_slice(), b"op-b");
    assert_eq!(replay.records[2].as_slice(), b"op-c");
    assert_eq!(replay.valid_len, log.len());

    // Compaction: a new base lands (a fresh nonce, so a fresh tag), the log is
    // truncated, and a new epoch's header goes down. The retired records cannot
    // be replayed onto the new base, even if the truncate had not run yet.
    let epoch_two = header(2, 0x92);
    let compacted = log_of(epoch_two, &[]);
    let after = replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x92), &compacted)
        .expect("open the compacted log");
    assert!(
        after.records.is_empty(),
        "compaction folds the records into the base"
    );
    assert_eq!(after.valid_len, SEARCH_DELTA_HEADER_LEN);

    // The old log against the new base is discarded whole, which is the crash
    // row "after step 1, before step 2".
    assert_eq!(
        replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x92), &log).err(),
        Some(SearchDeltaError::BaseTagMismatch)
    );

    // A change that lands after the compaction appends to the new epoch only, so
    // the replayed input is exactly what the new base does not yet hold.
    log = compacted.clone();
    log.extend_from_slice(&record(&KEY, &epoch_two, b"op-d", 1));
    let after = replay_search_delta(&KEY, &ACCOUNT_HASH, &base_header(0x92), &log).expect("open");
    assert_eq!(after.records.len(), 1);
    assert_eq!(after.records[0].as_slice(), b"op-d");
}

// ---- KAT vector regenerator (companion repo) ------------------------------

/// Emits the full `cases.json` for
/// `myne-test-vectors/vectors/vault-search-delta/v0.1/cases.json` as a
/// pretty-printed JSON file at `/tmp/myne_vault_search_delta_vectors.json`,
/// ready to copy verbatim into the companion repo.
///
/// `#[ignore]` because regenerating vectors is a deliberate act, not a side
/// effect of `cargo test`. Run with:
/// `cargo test -p protocol --lib emit_vault_search_delta_vectors_for_paste -- --ignored`
///
/// 15 cases pin `docs/spec/protocol.md` §9.6.6 to §9.6.8:
/// - 2 `encrypt` — a one-record log and a three-record log. Each pins the
///   30-byte header (magic / protocol_version / delta_format_version / epoch /
///   base_tag) and the record framing, byte for byte. `base_tag` is DERIVED from
///   the supplied 34-byte base header, so the case exercises the derivation and
///   not only the store.
/// - 2 `decrypt_ok` — replay of the three-record log, and of a header-only log
///   (the state compaction leaves).
/// - 3 `decrypt_aead_fail` — a record bound to another base's `base_tag`, a
///   record whose AAD epoch is not the log's, and one flipped ciphertext byte.
///   All three collapse to `SearchDeltaError::CannotDecrypt` per §6.4, and each
///   still replays the records before it.
/// - 5 `parse_fail` — `magic_mismatch`, `delta_format_unsupported`,
///   `base_tag_mismatch`, `record_len_overflow`, `epoch_mismatch`. These run
///   before decryption and MUST surface distinctly, so a caller discards the log
///   and keeps the base (§9.6.9).
/// - 3 `replay` — a torn final record, a log whose header names another base, and
///   a log carrying a retired epoch after the new header. Each pins the surviving
///   record set, which is what §9.6.8's crash table asserts.
#[test]
#[ignore]
fn emit_vault_search_delta_vectors_for_paste() {
    extern crate std;
    use crate::subkey::{derive_subkey, SubkeyRole};
    use crate::test_vector_fmt::hex_lower;
    use alloc::string::String;

    let root_key: [u8; 32] = [0x42; 32];
    let account_hash: [u8; SEARCH_BLOB_ACCOUNT_HASH_LEN] = [0x7c; SEARCH_BLOB_ACCOUNT_HASH_LEN];
    let search_index_key = derive_subkey(&root_key, SubkeyRole::SearchIndexKey);

    // Two base WRITES of the same vault: distinct header nonces, so distinct tags.
    let base_a = base_header(0x11);
    let base_b = base_header(0x22);
    let tag_a = search_delta_base_tag(&base_a).expect("tag a");
    let tag_b = search_delta_base_tag(&base_b).expect("tag b");
    let epoch_one = SearchDeltaHeader::new(1, tag_a);
    let epoch_two = SearchDeltaHeader::new(2, tag_b);

    let rec = |header: &SearchDeltaHeader, plaintext: &[u8], nonce_byte: u8| {
        encode_search_delta_record_raw(
            &search_index_key,
            &account_hash,
            header,
            plaintext,
            &[nonce_byte; AEAD_NONCE_LEN],
        )
        .expect("encode record")
    };

    let mut one = epoch_one.to_bytes().expect("header").to_vec();
    one.extend_from_slice(&rec(&epoch_one, b"\x00\x01op-a", 0x10));

    let plaintexts: [&[u8]; 3] = [b"op-a", b"op-b", b"op-c"];
    let mut three = epoch_two.to_bytes().expect("header").to_vec();
    for (i, plaintext) in plaintexts.iter().enumerate() {
        three.extend_from_slice(&rec(&epoch_two, plaintext, 0x20 + i as u8));
    }

    let header_only = epoch_one.to_bytes().expect("header").to_vec();

    // aead_fail (a): a record sealed with base A inside its AAD, sitting after a
    // header that names base B. The EPOCHS match on purpose, so the clear-field
    // check passes and the AEAD is what refuses the record: a record cannot be
    // moved onto another base even when its generation is right.
    let sealed_under_base_a = SearchDeltaHeader::new(2, tag_a);
    let mut fail_tag = epoch_two.to_bytes().expect("header").to_vec();
    fail_tag.extend_from_slice(&rec(&sealed_under_base_a, b"op-a", 0x30));

    // aead_fail (b): a healthy record, then one sealed with epoch 1 in its AAD
    // under the SAME base B as the log, whose clear epoch field and whose log
    // header are both rewritten to 2. Only the epoch differs between the AAD and
    // the log, so the clear-field check passes and the AEAD is what fails — the
    // case isolates the epoch binding instead of conflating it with base_tag.
    // The healthy record still replays.
    let sealed_wrong_epoch = SearchDeltaHeader::new(1, tag_b);
    let mut fail_epoch_record = rec(&sealed_wrong_epoch, b"op-b", 0x31);
    fail_epoch_record[4..12].copy_from_slice(&2u64.to_be_bytes());
    let mut fail_epoch = epoch_two.to_bytes().expect("header").to_vec();
    fail_epoch.extend_from_slice(&rec(&epoch_two, b"op-a", 0x20));
    fail_epoch.extend_from_slice(&fail_epoch_record);

    // aead_fail (c): one flipped ciphertext byte in an otherwise valid log.
    // Offset 0 of the first record's ciphertext: past the 30-byte log header,
    // the 4-byte record_len, the 8-byte clear epoch and the 24-byte nonce.
    let mut fail_ciphertext = three.clone();
    let ciphertext_start = SEARCH_DELTA_HEADER_LEN + 4 + 8 + AEAD_NONCE_LEN;
    fail_ciphertext[ciphertext_start] ^= 0xff;

    // parse_fail blobs.
    let mut pf_magic = one.clone();
    pf_magic[0] = b'X';
    let mut pf_format = one.clone();
    pf_format[5] = 0x02;
    let mut pf_len_overflow = one.clone();
    pf_len_overflow[SEARCH_DELTA_HEADER_LEN..SEARCH_DELTA_HEADER_LEN + 4]
        .copy_from_slice(&u32::MAX.to_be_bytes());
    // A record of the retired epoch, clear field unchanged: the length and the
    // structure are fine and the epoch check is what refuses it.
    let mut pf_epoch = epoch_two.to_bytes().expect("header").to_vec();
    pf_epoch.extend_from_slice(&rec(&epoch_one, b"op-a", 0x32));

    // replay: the torn tail a crash leaves.
    let mut torn = three.clone();
    torn.truncate(three.len() - 10);

    // replay: the new epoch's header, its first record, then a record of the
    // retired epoch (a truncate that did not take effect).
    let mut retired = epoch_two.to_bytes().expect("header").to_vec();
    retired.extend_from_slice(&rec(&epoch_two, b"op-a", 0x20));
    retired.extend_from_slice(&rec(&epoch_one, b"stale", 0x33));
    retired.extend_from_slice(&rec(&epoch_two, b"op-c", 0x22));

    let mut dump = String::new();
    dump.push_str("{\n");
    dump.push_str("  \"schema\": \"vault-search-delta\",\n");
    dump.push_str("  \"protocol_version\": \"v0.1\",\n");
    dump.push_str(
        "  \"spec_section\": \"protocol.md §9.6.6 + §9.6.7 + §9.6.8 + §9.6.9 + §9.6.11 + §5.2 + §6.4\",\n",
    );
    dump.push_str(
        "  \"description\": \"Pins the MYS2 vault.search.delta append-only log codec (myne-md/myne#87). \
The log is a 30-byte header (magic MYS2, protocol_version 0x01, delta_format_version 0x01, \
epoch u64 BE, base_tag = SHA-256(base vault.search header[0..34])[:16]) followed by one framed \
record per flush (record_len u32 BE = 64 + plaintext_len, epoch u64 BE, record_nonce 24 B, \
ciphertext + 32-byte CTX tag). Records seal under the base's search_index_key under \
AAD_search_index_delta_record (78 bytes, role 'search-index-delta-record', which binds the \
account hash, the epoch and the base_tag). The record plaintext is ENGINE-OPAQUE, exactly as the \
MYS1 base snapshot's inner plaintext is. 15 cases: 2 encrypt + 2 decrypt_ok + 3 \
decrypt_aead_fail + 5 parse_fail + 3 replay. Cases generated by \
`cargo test -p protocol --lib emit_vault_search_delta_vectors_for_paste -- --ignored` \
(in protocol/src/search_delta_tests.rs).\",\n",
    );
    dump.push_str("  \"cases\": [\n");

    let key_fields = |dump: &mut String| {
        dump.push_str(&alloc::format!(
            "      \"input_root_key_hex\": \"{}\",\n      \"input_account_number_hash_hex\": \"{}\",\n",
            hex_lower(&root_key),
            hex_lower(&account_hash)
        ));
    };

    // ---- encrypt ------------------------------------------------------------
    let emit_encrypt = |dump: &mut String,
                        slug: &str,
                        description: &str,
                        base: &[u8],
                        header: &SearchDeltaHeader,
                        records: &[(&[u8], u8)],
                        log: &[u8],
                        first: bool| {
        if !first {
            dump.push_str(",\n");
        }
        dump.push_str("    {\n");
        dump.push_str(&alloc::format!(
            "      \"vector_id\": \"vault-search-delta/v0.1/{slug}\",\n"
        ));
        dump.push_str(&alloc::format!(
            "      \"description\": \"{}\",\n",
            crate::test_vector_fmt::json_escape(description)
        ));
        dump.push_str("      \"case_kind\": \"encrypt\",\n");
        key_fields(dump);
        dump.push_str(&alloc::format!(
            "      \"input_base_header_hex\": \"{}\",\n",
            hex_lower(base)
        ));
        dump.push_str(&alloc::format!(
            "      \"informational_base_tag_hex\": \"{}\",\n",
            hex_lower(&header.base_tag)
        ));
        dump.push_str(&alloc::format!(
            "      \"input_epoch\": {},\n",
            header.epoch
        ));
        dump.push_str("      \"input_records\": [\n");
        for (i, (plaintext, nonce_byte)) in records.iter().enumerate() {
            if i > 0 {
                dump.push_str(",\n");
            }
            dump.push_str(&alloc::format!(
                "        {{ \"plaintext_hex\": \"{}\", \"nonce_hex\": \"{}\" }}",
                hex_lower(plaintext),
                hex_lower(&[*nonce_byte; AEAD_NONCE_LEN])
            ));
        }
        dump.push_str("\n      ],\n");
        dump.push_str(&alloc::format!(
            "      \"expected_log_hex\": \"{}\"\n",
            hex_lower(log)
        ));
        dump.push_str("    }");
    };

    emit_encrypt(
        &mut dump,
        "encrypt-one-record",
        "A 30-byte MYS2 header at epoch 1 plus one record for a one-note flush. Pins the header field offsets (magic 0..4, protocol_version 4, delta_format_version 5, epoch 6..14 BE, base_tag 14..30), the record_len value (64 + plaintext_len) and the framing around it (epoch 4..12 of the record, nonce, then ciphertext + CTX tag). This is the write a one-note change costs.",
        &base_a,
        &epoch_one,
        &[(&b"\x00\x01op-a"[..], 0x10)],
        &one,
        true,
    );
    emit_encrypt(
        &mut dump,
        "encrypt-three-records",
        "Three appended records at epoch 2 against a second base write. Pins that records are a bare concatenation after the header (no per-record magic, no trailer) and that each carries its own nonce and its own CTX tag. Its replay is decrypt-three-records.",
        &base_b,
        &epoch_two,
        &[(plaintexts[0], 0x20), (plaintexts[1], 0x21), (plaintexts[2], 0x22)],
        &three,
        false,
    );

    // ---- decrypt_ok ---------------------------------------------------------
    let emit_decrypt_ok = |dump: &mut String,
                           slug: &str,
                           description: &str,
                           base: &[u8],
                           log: &[u8],
                           expected: &[&[u8]],
                           valid_len: usize| {
        dump.push_str(",\n");
        dump.push_str("    {\n");
        dump.push_str(&alloc::format!(
            "      \"vector_id\": \"vault-search-delta/v0.1/{slug}\",\n"
        ));
        dump.push_str(&alloc::format!(
            "      \"description\": \"{}\",\n",
            crate::test_vector_fmt::json_escape(description)
        ));
        dump.push_str("      \"case_kind\": \"decrypt_ok\",\n");
        key_fields(dump);
        dump.push_str(&alloc::format!(
            "      \"input_base_header_hex\": \"{}\",\n",
            hex_lower(base)
        ));
        dump.push_str(&alloc::format!(
            "      \"input_log_hex\": \"{}\",\n",
            hex_lower(log)
        ));
        dump.push_str("      \"expected_record_plaintexts_hex\": [");
        for (i, plaintext) in expected.iter().enumerate() {
            if i > 0 {
                dump.push_str(", ");
            }
            dump.push_str(&alloc::format!("\"{}\"", hex_lower(plaintext)));
        }
        dump.push_str("],\n");
        dump.push_str(&alloc::format!(
            "      \"expected_valid_len\": {valid_len},\n"
        ));
        dump.push_str("      \"expected_stopped\": null\n    }");
    };

    emit_decrypt_ok(
        &mut dump,
        "decrypt-three-records",
        "Replay of the three-record log: three plaintexts in append order, no stop, and valid_len at the end of the third record (30 + 72 + 72 + 72).",
        &base_b,
        &three,
        &[plaintexts[0], plaintexts[1], plaintexts[2]],
        three.len(),
    );
    emit_decrypt_ok(
        &mut dump,
        "decrypt-empty-log",
        "A header-only log: the state a compaction leaves before its first record. It opens, replays nothing and stops cleanly, so valid_len is the 30-byte header. A reader that treated this as damage would discard a perfectly current log.",
        &base_a,
        &header_only,
        &[],
        SEARCH_DELTA_HEADER_LEN,
    );

    // ---- decrypt_aead_fail --------------------------------------------------
    let emit_aead_fail = |dump: &mut String,
                          slug: &str,
                          description: &str,
                          base: &[u8],
                          log: &[u8],
                          expected_before: &[&[u8]]| {
        dump.push_str(",\n");
        dump.push_str("    {\n");
        dump.push_str(&alloc::format!(
            "      \"vector_id\": \"vault-search-delta/v0.1/{slug}\",\n"
        ));
        dump.push_str(&alloc::format!(
            "      \"description\": \"{}\",\n",
            crate::test_vector_fmt::json_escape(description)
        ));
        dump.push_str("      \"case_kind\": \"decrypt_aead_fail\",\n");
        key_fields(dump);
        dump.push_str(&alloc::format!(
            "      \"input_base_header_hex\": \"{}\",\n",
            hex_lower(base)
        ));
        dump.push_str(&alloc::format!(
            "      \"input_log_hex\": \"{}\",\n",
            hex_lower(log)
        ));
        dump.push_str("      \"expected_record_plaintexts_hex\": [");
        for (i, plaintext) in expected_before.iter().enumerate() {
            if i > 0 {
                dump.push_str(", ");
            }
            dump.push_str(&alloc::format!("\"{}\"", hex_lower(plaintext)));
        }
        dump.push_str("]\n    }");
    };

    emit_aead_fail(
        &mut dump,
        "aead-fail-base-tag",
        "The record was sealed with base A inside its AAD and then placed after a header naming base B, with BOTH epochs equal to 2. The header check and the clear epoch check therefore pass, and the AEAD is what refuses the record: a record cannot be moved onto another base even when its generation is right. No record applies.",
        &base_b,
        &fail_tag,
        &[],
    );
    emit_aead_fail(
        &mut dump,
        "aead-fail-epoch",
        "The record was sealed with epoch 1 inside its AAD, then its clear epoch field and the log header were both rewritten to 2. The pre-decryption epoch check therefore passes and the AEAD fails, which is why epoch sits in the AAD and not only in the clear framing. One record applies before the failure.",
        &base_b,
        &fail_epoch,
        &[&b"op-a"[..]],
    );
    emit_aead_fail(
        &mut dump,
        "aead-fail-ciphertext",
        "One flipped ciphertext byte in the first record of the three-record log. The CTX commitment construction (§5.1) turns the flip into the same non-distinguishing failure as the two cases above, and no record applies.",
        &base_b,
        &fail_ciphertext,
        &[],
    );

    // ---- parse_fail ---------------------------------------------------------
    let emit_parse_fail =
        |dump: &mut String, slug: &str, description: &str, base: &[u8], log: &[u8], error: &str| {
            dump.push_str(",\n");
            dump.push_str("    {\n");
            dump.push_str(&alloc::format!(
                "      \"vector_id\": \"vault-search-delta/v0.1/{slug}\",\n"
            ));
            dump.push_str(&alloc::format!(
                "      \"description\": \"{}\",\n",
                crate::test_vector_fmt::json_escape(description)
            ));
            dump.push_str("      \"case_kind\": \"parse_fail\",\n");
            key_fields(dump);
            dump.push_str(&alloc::format!(
                "      \"input_base_header_hex\": \"{}\",\n",
                hex_lower(base)
            ));
            dump.push_str(&alloc::format!(
                "      \"input_log_hex\": \"{}\",\n",
                hex_lower(log)
            ));
            dump.push_str(&alloc::format!("      \"expected_error\": \"{error}\"\n"));
            dump.push_str("    }");
        };

    emit_parse_fail(
        &mut dump,
        "parse-fail-magic",
        "The first four bytes are not MYS2. Checked before any field read, and a port MUST surface it distinctly so the caller discards the log and keeps the base.",
        &base_a,
        &pf_magic,
        "magic_mismatch",
    );
    emit_parse_fail(
        &mut dump,
        "parse-fail-delta-format-unsupported",
        "delta_format_version (offset 5) is 0x02, a framing generation this client does not implement. The forward hook: reject the log, keep the base, rebuild nothing.",
        &base_a,
        &pf_format,
        "delta_format_unsupported",
    );
    emit_parse_fail(
        &mut dump,
        "parse-fail-base-tag-mismatch",
        "A structurally perfect log whose header base_tag names base A, opened against base B (the case supplies base B's header). The whole log is discarded; no record is even examined.",
        &base_b,
        &one,
        "base_tag_mismatch",
    );
    emit_parse_fail(
        &mut dump,
        "parse-fail-record-len-overflow",
        "The first record's record_len is 0xFFFFFFFF, far above MAX_DELTA_RECORD_BYTES - 4. The bound fires before the slice is indexed or an allocation is sized from it.",
        &base_a,
        &pf_len_overflow,
        "record_len_overflow",
    );
    emit_parse_fail(
        &mut dump,
        "parse-fail-epoch-mismatch",
        "A well-formed record of epoch 1 appended after the epoch-2 header. The clear epoch is compared before decryption and stops the replay, which is the check that excludes what a failed truncate leaves behind.",
        &base_b,
        &pf_epoch,
        "epoch_mismatch",
    );

    // ---- replay -------------------------------------------------------------
    let emit_replay = |dump: &mut String,
                       slug: &str,
                       description: &str,
                       base: &[u8],
                       log: &[u8],
                       expected: &[&[u8]],
                       valid_len: usize,
                       stopped: Option<&str>,
                       last: bool| {
        dump.push_str(",\n");
        dump.push_str("    {\n");
        dump.push_str(&alloc::format!(
            "      \"vector_id\": \"vault-search-delta/v0.1/{slug}\",\n"
        ));
        dump.push_str(&alloc::format!(
            "      \"description\": \"{}\",\n",
            crate::test_vector_fmt::json_escape(description)
        ));
        dump.push_str("      \"case_kind\": \"replay\",\n");
        key_fields(dump);
        dump.push_str(&alloc::format!(
            "      \"input_base_header_hex\": \"{}\",\n",
            hex_lower(base)
        ));
        dump.push_str(&alloc::format!(
            "      \"input_log_hex\": \"{}\",\n",
            hex_lower(log)
        ));
        dump.push_str("      \"expected_record_plaintexts_hex\": [");
        for (i, plaintext) in expected.iter().enumerate() {
            if i > 0 {
                dump.push_str(", ");
            }
            dump.push_str(&alloc::format!("\"{}\"", hex_lower(plaintext)));
        }
        dump.push_str("],\n");
        dump.push_str(&alloc::format!(
            "      \"expected_valid_len\": {valid_len},\n"
        ));
        match stopped {
            Some(name) => {
                dump.push_str(&alloc::format!("      \"expected_stopped\": \"{name}\"\n"))
            }
            None => dump.push_str("      \"expected_stopped\": null\n"),
        }
        dump.push_str(if last { "    }\n" } else { "    }" });
    };

    emit_replay(
        &mut dump,
        "replay-torn-tail",
        "The three-record log cut 10 bytes into its third record, which is what a crash during an append leaves. Replay returns the two complete records, stops cleanly rather than reporting damage, and leaves valid_len at the end of the second record so the next append truncates the torn tail away.",
        &base_b,
        &torn,
        &[plaintexts[0], plaintexts[1]],
        SEARCH_DELTA_HEADER_LEN + 72 + 72,
        None,
        false,
    );
    emit_replay(
        &mut dump,
        "replay-other-base",
        "A one-record log for base A read against base B: the compaction crash where the new base landed and the truncate did not. The log is discarded whole (replay returns an error, not a partial record set) and the base is kept.",
        &base_b,
        &one,
        &[],
        0,
        Some("base_tag_mismatch"),
        false,
    );
    emit_replay(
        &mut dump,
        "replay-retired-epoch",
        "The new epoch's header and first record, then a record of the retired epoch, then another of the live epoch. The retired record stops the replay (nothing past a failing record is trusted), so only the first record applies and valid_len points at the boundary the next append truncates to.",
        &base_b,
        &retired,
        &[&b"op-a"[..]],
        SEARCH_DELTA_HEADER_LEN + 72,
        Some("epoch_mismatch"),
        true,
    );

    dump.push_str("  ]\n");
    dump.push_str("}\n");

    std::fs::write("/tmp/myne_vault_search_delta_vectors.json", dump.as_bytes())
        .expect("write vault-search-delta vectors dump");
}
