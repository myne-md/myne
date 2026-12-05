// SPDX-License-Identifier: AGPL-3.0-only

//! `vault.search.delta` append-only delta-log codec (`MYS2`, myne-md/myne#87).
//!
//! `vault.search` (`MYS1`, [`crate::search_blob`]) is one whole-snapshot blob,
//! so every flush re-encodes and rewrites the entire index and the cost grows
//! with the vault instead of with the change. This crate half adds the second
//! file the spec puts beside it: an append-only log that takes one sealed record
//! per flush for the notes that changed, and keeps `MYS1` byte for byte as the
//! base those records extend (`docs/spec/protocol.md` §9.6.6 to §9.6.11).
//!
//! # What this module does, and what it deliberately does not
//!
//! It owns the framing and the crypto: the 30-byte log header, the record
//! framing, the `AAD_search_index_delta_record` binding, and a bounded reader
//! that stops at the first record it cannot verify. It does NOT own the record
//! plaintext, which is engine-opaque exactly as the base snapshot's inner
//! plaintext is (§9.6.7): the index serialization is the client's choice, and
//! this layer treats it as bytes.
//!
//! It also does NOT touch the filesystem. The append, the truncate and the
//! compaction order are the caller's (§9.6.8), and the seam they run over is
//! `myne_format::vault_io::VaultIo`.
//!
//! # The two locks on the same door, and which one carries which case
//!
//! A record is tied to its base twice: by the `base_tag` in the log header (the
//! 16-byte SHA-256 of the base's 34-byte header) and by the `epoch` generation
//! carried in the header and in every record. They answer different failures.
//!
//! - The **base tag** catches a base swapped under the log: a restored backup, a
//!   compaction that landed without its truncate, a vault repaired from an
//!   older copy. The tag names one base WRITE, because the base header's
//!   192-bit `search_nonce` is fresh per write, so a log that names another base
//!   is discarded whole and no record of it reaches the index.
//! - The **epoch** catches the one compaction step whose failure a client cannot
//!   read back from the file: the truncate. A truncate that lands late leaves
//!   records of the retired epoch after a header that names the new one, and the
//!   epoch check stops the replay at the first of them.
//!
//! Every check in this module runs BEFORE any decryption, so a hostile length or
//! a stale generation costs a comparison and not an allocation.

use crate::aead::{
    aad_search_index_delta_record, aead_open_ctx, aead_seal_ctx, AEAD_KEY_LEN, AEAD_NONCE_LEN,
    CTX_COMMITMENT_TAG_LEN,
};
use crate::error::ProtocolError;
use crate::search_blob::{SEARCH_BLOB_ACCOUNT_HASH_LEN, SEARCH_BLOB_HEADER_LEN};
use alloc::vec::Vec;
use getrandom::getrandom;
use sha2::{Digest, Sha256};
use thiserror::Error;
use zeroize::{Zeroize, Zeroizing};

/// Magic bytes at offset 0 of the delta log: ASCII `"MYS2"`.
///
/// §10.3 allocates this magic to this family. The trailing digit names the FILE
/// inside the search family rather than the protocol major (`MYS1`/`MYS5` are the
/// v0.1/v0.2 base snapshots, `MYS2`/`MYS6` their logs), which is the one place
/// the table's one-letter-per-file convention bends and its note says why.
pub const SEARCH_DELTA_MAGIC: [u8; 4] = *b"MYS2";

/// `protocol_version` byte at offset 4: `0x01` for this specification.
pub const SEARCH_DELTA_PROTOCOL_VERSION: u8 = 0x01;

/// `delta_format_version` byte at offset 5: `0x01` is the record framing of
/// §9.6.7. A framing change bumps this byte, and a reader that does not know the
/// value discards the log and keeps the base.
pub const SEARCH_DELTA_FORMAT_V1: u8 = 0x01;

/// Fixed header length: magic (4) + protocol_version (1) + delta_format_version
/// (1) + epoch (8) + base_tag (16).
pub const SEARCH_DELTA_HEADER_LEN: usize = 30;

/// Length of the `base_tag` field: the truncated SHA-256 of the base's header.
pub const SEARCH_DELTA_BASE_TAG_LEN: usize = 16;

/// Per-record cap (§9.6.9). A record that would exceed it means the flush
/// changed enough that a compaction is cheaper, so the writer compacts instead
/// of appending.
pub const SEARCH_DELTA_MAX_RECORD_BYTES: usize = 4 * 1024 * 1024;

/// Total cap on the log (§9.6.9). A reader refuses a log above it before it
/// allocates anything, and a writer compacts before it reaches it.
pub const SEARCH_DELTA_MAX_BYTES: usize = 32 * 1024 * 1024;

/// Cap on the records one replay decodes (§9.6.9).
pub const SEARCH_DELTA_MAX_REPLAY_RECORDS: usize = 8192;

/// Bytes a record spends on everything except its plaintext: `record_len` (4) +
/// `epoch` (8) + `record_nonce` (24) + CTX tag (32).
pub const SEARCH_DELTA_RECORD_OVERHEAD: usize = 4 + 8 + AEAD_NONCE_LEN + CTX_COMMITMENT_TAG_LEN;

/// Smallest legal `record_len` field value: the 64 bytes that follow it, plus a
/// one-byte plaintext. A record with an empty plaintext is a writer bug: a flush
/// with no change writes no record at all (§9.6.10).
const RECORD_LEN_MIN: u32 = 65;

/// Failure modes of the `MYS2` delta-log codec.
///
/// The split mirrors the base codec's: the structural variants are
/// distinguishable because they run before decryption and a caller acts on them
/// (discard the log, keep the base), while every AEAD failure collapses to
/// [`SearchDeltaError::CannotDecrypt`] per the §6.4 non-distinguishing
/// discipline.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum SearchDeltaError {
    /// Fewer than [`SEARCH_DELTA_HEADER_LEN`] bytes: no header to parse.
    #[error("vault.search.delta is too short to hold a header")]
    HeaderTooShort,
    /// First 4 bytes are not `MYS2`.
    #[error("vault.search.delta magic mismatch (expected MYS2)")]
    MagicMismatch,
    /// `protocol_version` byte is not `0x01`.
    #[error("vault.search.delta protocol_version mismatch (expected 0x01)")]
    ProtocolVersionMismatch,
    /// `delta_format_version` is not one this client implements.
    #[error("vault.search.delta delta_format_version unsupported")]
    DeltaFormatUnsupported,
    /// The header's `epoch` is zero, which names no generation (§9.6.8).
    #[error("vault.search.delta epoch is zero")]
    EpochZero,
    /// The buffer offered as a base header is shorter than the 34-byte `MYS1`
    /// header whose first 34 bytes the tag hashes.
    #[error("base vault.search header too short to compute base_tag from")]
    BaseHeaderTooShort,
    /// The log names a different base write than the one on disk: discard the
    /// log and keep the base (§9.6.9).
    #[error("vault.search.delta base_tag names another base snapshot")]
    BaseTagMismatch,
    /// A record advertises a `record_len` outside `[65, MAX_RECORD_BYTES - 4]`.
    #[error("vault.search.delta record_len outside the permitted range")]
    RecordLenOverflow,
    /// A record's advertised length runs past the bytes present: the torn tail a
    /// crash leaves, which replay ignores and the writer truncates away.
    #[error("vault.search.delta record truncated relative to its record_len")]
    RecordTruncated,
    /// A record's `epoch` differs from the header's: the retired-generation
    /// record a failed truncate left behind (§9.6.8).
    #[error("vault.search.delta record epoch differs from the log's epoch")]
    EpochMismatch,
    /// A record with an empty plaintext. Rejected so the encoder and the decoder
    /// agree on [`RECORD_LEN_MIN`].
    #[error("vault.search.delta record plaintext is empty")]
    EmptyRecord,
    /// Plaintext plus framing exceeds [`SEARCH_DELTA_MAX_RECORD_BYTES`].
    #[error("vault.search.delta record exceeds the per-record cap")]
    RecordTooLarge,
    /// The whole log exceeds [`SEARCH_DELTA_MAX_BYTES`].
    #[error("vault.search.delta exceeds the total cap")]
    LogTooLarge,
    /// One replay would decode more than [`SEARCH_DELTA_MAX_REPLAY_RECORDS`].
    #[error("vault.search.delta exceeds the replay record cap")]
    TooManyRecords,
    /// AEAD verification failed (wrong key, tampered ciphertext, wrong AAD).
    #[error("vault.search.delta record AEAD verification failed")]
    CannotDecrypt,
    /// OS CSPRNG unavailable for nonce generation.
    #[error("OS CSPRNG unavailable for a vault.search.delta record nonce")]
    RandomnessUnavailable,
}

impl From<ProtocolError> for SearchDeltaError {
    fn from(_: ProtocolError) -> Self {
        // Every AEAD-layer failure collapses to one non-distinguishing variant
        // (boundary-policy §6.4, the same rule the base codec applies).
        SearchDeltaError::CannotDecrypt
    }
}

/// One parsed log header: the generation and the base it extends.
///
/// The two fields are what tie a record to a base, so the header is a value
/// type rather than three offsets a caller re-derives at each call site.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SearchDeltaHeader {
    /// Generation counter. The writer increments it at every compaction, and
    /// every record of the log carries the same value (§9.6.8).
    pub epoch: u64,
    /// The base write this log extends: SHA-256 of the base's 34-byte header,
    /// truncated to 16 bytes.
    pub base_tag: [u8; SEARCH_DELTA_BASE_TAG_LEN],
}

impl SearchDeltaHeader {
    /// Build a header value. Zero is refused by [`Self::parse`] and by
    /// [`Self::to_bytes`] rather than here, so a caller cannot build one that
    /// will not round-trip.
    pub fn new(epoch: u64, base_tag: [u8; SEARCH_DELTA_BASE_TAG_LEN]) -> Self {
        Self { epoch, base_tag }
    }

    /// The 30 on-disk header bytes.
    ///
    /// Returns `None` for `epoch == 0`, which names no generation: writing one
    /// would produce a log no reader can open (§9.6.8).
    pub fn to_bytes(self) -> Option<[u8; SEARCH_DELTA_HEADER_LEN]> {
        if self.epoch == 0 {
            return None;
        }
        let mut out = [0u8; SEARCH_DELTA_HEADER_LEN];
        out[0..4].copy_from_slice(&SEARCH_DELTA_MAGIC);
        out[4] = SEARCH_DELTA_PROTOCOL_VERSION;
        out[5] = SEARCH_DELTA_FORMAT_V1;
        out[6..14].copy_from_slice(&self.epoch.to_be_bytes());
        out[14..SEARCH_DELTA_HEADER_LEN].copy_from_slice(&self.base_tag);
        Some(out)
    }

    /// Parse and check a header. Magic, `protocol_version`, and
    /// `delta_format_version` are all checked here, before any decryption, and
    /// `epoch == 0` is refused because it names no generation.
    pub fn parse(bytes: &[u8]) -> Result<Self, SearchDeltaError> {
        if bytes.len() < SEARCH_DELTA_HEADER_LEN {
            return Err(SearchDeltaError::HeaderTooShort);
        }
        if bytes[0..4] != SEARCH_DELTA_MAGIC {
            return Err(SearchDeltaError::MagicMismatch);
        }
        if bytes[4] != SEARCH_DELTA_PROTOCOL_VERSION {
            return Err(SearchDeltaError::ProtocolVersionMismatch);
        }
        if bytes[5] != SEARCH_DELTA_FORMAT_V1 {
            return Err(SearchDeltaError::DeltaFormatUnsupported);
        }
        let epoch = u64::from_be_bytes([
            bytes[6], bytes[7], bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13],
        ]);
        if epoch == 0 {
            return Err(SearchDeltaError::EpochZero);
        }
        let mut base_tag = [0u8; SEARCH_DELTA_BASE_TAG_LEN];
        base_tag.copy_from_slice(&bytes[14..SEARCH_DELTA_HEADER_LEN]);
        Ok(Self { epoch, base_tag })
    }
}

/// Compute a base snapshot's `base_tag`: `SHA-256(header[0..34])[:16]`.
///
/// The tag hashes only the envelope header, not the ciphertext. That keeps the
/// binding at one 34-byte prefix read on the hydrate path, and it is still a
/// name for one base WRITE and no other: the header carries the 192-bit
/// `search_nonce` that §5.3 requires fresh for every write, and it carries the
/// `ciphertext_len` too, so two different base writes cannot share 34 bytes.
///
/// The prefix is not validated as `MYS1`: §9.6.6 defines the tag over bytes, so
/// a v0.2 (`MYS5`) base computes the same way, and a caller that hands over the
/// wrong file gets a tag that matches no log rather than an error that says so.
pub fn search_delta_base_tag(
    base_header_prefix: &[u8],
) -> Result<[u8; SEARCH_DELTA_BASE_TAG_LEN], SearchDeltaError> {
    if base_header_prefix.len() < SEARCH_BLOB_HEADER_LEN {
        return Err(SearchDeltaError::BaseHeaderTooShort);
    }
    let digest = Sha256::digest(&base_header_prefix[..SEARCH_BLOB_HEADER_LEN]);
    let mut tag = [0u8; SEARCH_DELTA_BASE_TAG_LEN];
    tag.copy_from_slice(&digest[..SEARCH_DELTA_BASE_TAG_LEN]);
    Ok(tag)
}

/// Encode one record under `header`, sealing `plaintext` with a caller-supplied
/// `nonce`.
///
/// `_raw` callers source `nonce` from a CSPRNG-grade source: nonce reuse under
/// the same `search_index_key` is catastrophic per the XChaCha20-Poly1305
/// contract, and one flush appends one record, so a repeated nonce across two
/// records is as reachable as a repeated nonce across two blobs. Production
/// callers SHOULD use [`encode_search_delta_record`], which pulls randomness
/// from `getrandom`.
///
/// The output is the whole framed record: `record_len` (4, BE), `epoch` (8, BE),
/// `nonce` (24), then ciphertext and CTX tag. It is what an append writes, and it
/// is self-contained, so the caller never depends on the previous record to
/// interpret it.
pub fn encode_search_delta_record_raw(
    search_index_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; SEARCH_BLOB_ACCOUNT_HASH_LEN],
    header: &SearchDeltaHeader,
    plaintext: &[u8],
    nonce: &[u8; AEAD_NONCE_LEN],
) -> Result<Vec<u8>, SearchDeltaError> {
    if plaintext.is_empty() {
        return Err(SearchDeltaError::EmptyRecord);
    }
    let total = SEARCH_DELTA_RECORD_OVERHEAD + plaintext.len();
    if total > SEARCH_DELTA_MAX_RECORD_BYTES {
        return Err(SearchDeltaError::RecordTooLarge);
    }
    // `record_len` counts everything after its own 4 bytes.
    let record_len = total - 4;
    let record_len = u32::try_from(record_len).map_err(|_| SearchDeltaError::RecordTooLarge)?;

    let aad = aad_search_index_delta_record(account_number_hash, header.epoch, &header.base_tag);
    let sealed = aead_seal_ctx(search_index_key, nonce, plaintext, &aad)?;

    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&record_len.to_be_bytes());
    out.extend_from_slice(&header.epoch.to_be_bytes());
    out.extend_from_slice(nonce);
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// [`encode_search_delta_record_raw`] pulling the 24-byte nonce from the OS
/// CSPRNG.
pub fn encode_search_delta_record(
    search_index_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; SEARCH_BLOB_ACCOUNT_HASH_LEN],
    header: &SearchDeltaHeader,
    plaintext: &[u8],
) -> Result<Vec<u8>, SearchDeltaError> {
    let mut nonce = [0u8; AEAD_NONCE_LEN];
    getrandom(&mut nonce).map_err(|_| SearchDeltaError::RandomnessUnavailable)?;
    let result = encode_search_delta_record_raw(
        search_index_key,
        account_number_hash,
        header,
        plaintext,
        &nonce,
    );
    nonce.zeroize();
    result
}

/// Decode one framed record taken from the front of `record`.
///
/// Every structural check runs before the AEAD: the length field, then the
/// record's `epoch` against the header's, then the AEAD open. `record` may be
/// longer than the record (the caller passes the rest of the log), so the record
/// boundary is read from `record_len` and not from the slice length.
///
/// A short tail returns [`SearchDeltaError::RecordTruncated`], which
/// [`SearchDeltaReader::next_record`] treats as the end of the log rather than
/// as damage.
pub fn decode_search_delta_record(
    search_index_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; SEARCH_BLOB_ACCOUNT_HASH_LEN],
    header: &SearchDeltaHeader,
    record: &[u8],
) -> Result<Zeroizing<Vec<u8>>, SearchDeltaError> {
    if record.len() < 4 {
        return Err(SearchDeltaError::RecordTruncated);
    }
    let record_len = u32::from_be_bytes([record[0], record[1], record[2], record[3]]);
    // Both ends of the range are checked BEFORE the length is trusted: above the
    // cap a hostile field would ask for an allocation this parser never makes,
    // and below the minimum it describes a record no writer emits.
    if record_len < RECORD_LEN_MIN || record_len > (SEARCH_DELTA_MAX_RECORD_BYTES - 4) as u32 {
        return Err(SearchDeltaError::RecordLenOverflow);
    }
    let record_len = record_len as usize;
    let total = 4 + record_len;
    if record.len() < total {
        return Err(SearchDeltaError::RecordTruncated);
    }

    let epoch = u64::from_be_bytes([
        record[4], record[5], record[6], record[7], record[8], record[9], record[10], record[11],
    ]);
    if epoch != header.epoch {
        return Err(SearchDeltaError::EpochMismatch);
    }

    let mut nonce = [0u8; AEAD_NONCE_LEN];
    nonce.copy_from_slice(&record[12..12 + AEAD_NONCE_LEN]);
    let aad = aad_search_index_delta_record(account_number_hash, epoch, &header.base_tag);
    let sealed = &record[12 + AEAD_NONCE_LEN..total];
    let plaintext = aead_open_ctx(search_index_key, &nonce, sealed, &aad)?;
    nonce.zeroize();
    Ok(plaintext)
}

/// One decoded record, with the offset the next record starts at.
#[derive(Debug)]
pub struct SearchDeltaRecord {
    /// The log's epoch, echoed so a caller can log it without re-parsing.
    pub epoch: u64,
    /// The engine-opaque record plaintext: the note operations of one flush
    /// (§9.6.7).
    pub plaintext: Zeroizing<Vec<u8>>,
    /// Offset just past this record, relative to the start of the log.
    pub end_offset: usize,
}

/// A bounded, non-panicking cursor over one log's bytes.
///
/// Open it against the base's tag, then pull records until the log ends. The
/// cursor never reads past the buffer, never allocates from an unvalidated
/// length, and stops at the first record it cannot verify instead of skipping to
/// the next one: a record that fails could be a tear, and everything after it
/// has no verified predecessor.
#[derive(Debug)]
pub struct SearchDeltaReader<'a> {
    search_index_key: &'a [u8; AEAD_KEY_LEN],
    account_number_hash: &'a [u8; SEARCH_BLOB_ACCOUNT_HASH_LEN],
    header: SearchDeltaHeader,
    log: &'a [u8],
    offset: usize,
    records: usize,
}

impl<'a> SearchDeltaReader<'a> {
    /// Open a log against the base tag computed from the base on disk.
    ///
    /// Refuses a log over [`SEARCH_DELTA_MAX_BYTES`], a header it cannot parse,
    /// and a header that names another base. Every refusal is a "discard the log,
    /// keep the base" answer for the caller (§9.6.9), never a rebuild trigger.
    pub fn open(
        search_index_key: &'a [u8; AEAD_KEY_LEN],
        account_number_hash: &'a [u8; SEARCH_BLOB_ACCOUNT_HASH_LEN],
        base_tag: &[u8; SEARCH_DELTA_BASE_TAG_LEN],
        log: &'a [u8],
    ) -> Result<Self, SearchDeltaError> {
        if log.len() > SEARCH_DELTA_MAX_BYTES {
            return Err(SearchDeltaError::LogTooLarge);
        }
        let header = SearchDeltaHeader::parse(log)?;
        if header.base_tag != *base_tag {
            return Err(SearchDeltaError::BaseTagMismatch);
        }
        Ok(Self {
            search_index_key,
            account_number_hash,
            header,
            log,
            offset: SEARCH_DELTA_HEADER_LEN,
            records: 0,
        })
    }

    /// The parsed header, which is also the epoch every record must carry.
    pub fn header(&self) -> SearchDeltaHeader {
        self.header
    }

    /// Offset just past the last COMPLETE record.
    ///
    /// This is the truncation target for the session's next append: the writer
    /// cuts a torn tail here before it appends, so one interrupted write costs
    /// one record and not the log (§9.6.8 flush step 4).
    pub fn valid_len(&self) -> usize {
        self.offset
    }

    /// How many records this cursor has produced.
    pub fn records_read(&self) -> usize {
        self.records
    }

    /// Pull the next record.
    ///
    /// - `Ok(Some(record))` is one verified record.
    /// - `Ok(None)` is the end of the log. That covers "no bytes left" and "fewer
    ///   bytes than one complete record left", which are the same answer on
    ///   purpose: a torn tail is the ordinary result of a crash, not damage, and
    ///   replay ignores it.
    /// - `Err(_)` is a record that is structurally complete and still unusable:
    ///   an oversize length, a retired epoch, or an AEAD failure. Replay stops
    ///   here and the caller keeps the records it already has.
    pub fn next_record(&mut self) -> Result<Option<SearchDeltaRecord>, SearchDeltaError> {
        if self.offset >= self.log.len() {
            return Ok(None);
        }
        if self.records >= SEARCH_DELTA_MAX_REPLAY_RECORDS {
            return Err(SearchDeltaError::TooManyRecords);
        }
        let rest = &self.log[self.offset..];
        match decode_search_delta_record(
            self.search_index_key,
            self.account_number_hash,
            &self.header,
            rest,
        ) {
            Ok(plaintext) => {
                // Safe to index: `decode_search_delta_record` proved `rest` holds
                // at least the 4-byte length field.
                let record_len = u32::from_be_bytes([rest[0], rest[1], rest[2], rest[3]]) as usize;
                let end_offset = self.offset + 4 + record_len;
                self.offset = end_offset;
                self.records += 1;
                Ok(Some(SearchDeltaRecord {
                    epoch: self.header.epoch,
                    plaintext,
                    end_offset,
                }))
            }
            Err(SearchDeltaError::RecordTruncated) => Ok(None),
            Err(e) => Err(e),
        }
    }
}

/// The outcome of replaying a whole log.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct SearchDeltaReplay {
    /// The record plaintexts, in append order. Apply them in this order.
    pub records: Vec<Zeroizing<Vec<u8>>>,
    /// Offset just past the last complete record: the truncation target.
    pub valid_len: usize,
    /// `Some` when replay stopped early on a damaged or retired record. The
    /// records before it are still in `records` and still count (§9.6.9).
    pub stopped: Option<SearchDeltaError>,
}

/// Replay a whole log against the base header on disk.
///
/// `Err` means the log cannot be used AT ALL (bad header, unknown version, another
/// base, too large), which is the "discard the log" row of the fallback table.
/// A `Ok` with `stopped: Some(_)` means the log was usable up to a point, which
/// is the "replay stops there" row: the caller applies `records` and truncates
/// to `valid_len`.
///
/// The caller still owes the §9.6.4 reconcile afterwards. This function replays
/// the log; it does not decide whether the replayed state matches the notes.
pub fn replay_search_delta(
    search_index_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; SEARCH_BLOB_ACCOUNT_HASH_LEN],
    base_header_prefix: &[u8],
    log: &[u8],
) -> Result<SearchDeltaReplay, SearchDeltaError> {
    let base_tag = search_delta_base_tag(base_header_prefix)?;
    let mut reader =
        SearchDeltaReader::open(search_index_key, account_number_hash, &base_tag, log)?;
    let mut replay = SearchDeltaReplay::default();
    loop {
        match reader.next_record() {
            Ok(Some(record)) => replay.records.push(record.plaintext),
            Ok(None) => break,
            Err(e) => {
                replay.stopped = Some(e);
                break;
            }
        }
    }
    replay.valid_len = reader.valid_len();
    Ok(replay)
}

#[cfg(test)]
#[cfg_attr(coverage_nightly, coverage(off))]
#[path = "search_delta_tests.rs"]
mod tests;
