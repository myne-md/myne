// SPDX-License-Identifier: AGPL-3.0-only

//! The `vault.prefs` envelope and its closed error surface: the seal/open pair for
//! both protocol generations, and the canonical-plaintext cost arithmetic a write
//! budget is built from.
//!
//! Sixth and last family split out of [`super::prefs`] (the god module), which keeps
//! the canonical KEY ORDER — the sorted sequence of `vault.prefs` keys is one
//! document-wide fact and stays in `canonical_json_encode` / `canonical_json_decode`.
//! This module owns the framing AROUND that plaintext: the 34-byte header, the AEAD
//! call, and the parse-layer refusals. The magic bytes, the header length and the
//! 64 KiB cap stay in `prefs.rs` with the other spec constants, because they are
//! also public names at the crate root.
//!
//! The split is a MOVE, not a redesign: every body and doc comment below is the one
//! that was in `prefs.rs`, so the wire bytes are the bytes they were. The two
//! encoders are byte-identical except for the `(magic, AAD)` pair `prefs_family_for`
//! picks, which is the whole v0.1/v0.2 difference.

use super::{
    canonical_json_decode, canonical_json_encode, PrefsView, MAX_PREFS_PLAINTEXT_LEN,
    PREFS_BLOB_AAD_ROLE, PREFS_BLOB_ACCOUNT_HASH_LEN, PREFS_BLOB_HEADER_LEN, PREFS_BLOB_MAGIC,
    PREFS_BLOB_PROTOCOL_VERSION, PREFS_BLOB_RESERVED, PREFS_BLOB_V0_2_MAGIC,
};
use crate::aead::{
    aad_prefs_blob, aad_singleton_blob_v0_2, aead_open_ctx, aead_seal_ctx, AEAD_KEY_LEN,
    AEAD_NONCE_LEN, CTX_COMMITMENT_TAG_LEN,
};
use crate::error::ProtocolError;
use crate::types::MetaVersion;
use alloc::string::String;
use alloc::vec::Vec;
use getrandom::getrandom;
use thiserror::Error;
use unicode_normalization::UnicodeNormalization;
use zeroize::{Zeroize, Zeroizing};

/// Closed-enum failure surface for `vault.prefs` encode / decode.
///
/// Parallel to `blob::DecryptError` from `blob.rs` but emits distinct
/// variants for each structural failure mode at the parse layer
/// (callers MAY collapse them per spec § 9.5.5 fall-back-to-defaults,
/// but this module reports them honestly so test code + observability
/// can distinguish).
///
/// The single `CannotDecrypt` variant for AEAD failure follows the
/// `protocol.md` § 6.4 non-distinguishing rule: any of "wrong key /
/// wrong AAD / tampered ciphertext / tampered CTX tag" collapses to a
/// single user-facing failure that does NOT leak which arm failed.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[non_exhaustive]
pub enum PrefsBlobError {
    /// Input shorter than [`PREFS_BLOB_HEADER_LEN`] bytes — not a
    /// valid `vault.prefs` envelope at all.
    #[error("vault.prefs blob too short to parse a header")]
    HeaderTooShort,
    /// First 4 bytes are not `MYP1`. Either a foreign file, a
    /// different artifact type, or a next-major (`MYP5`) blob the v0.1
    /// parser refuses (§ 10.1 forward-incompatible-by-design).
    #[error("vault.prefs blob magic mismatch (expected MYP1)")]
    MagicMismatch,
    /// `protocol_version` byte at offset 4 is not `0x01`.
    #[error("vault.prefs blob protocol_version mismatch (expected 0x01)")]
    ProtocolVersionMismatch,
    /// `reserved` byte at offset 5 is not `0x00`. Spec § 9.5.1 makes
    /// non-zero an unconditional parse rejection — reserved bytes are
    /// flag carriers for future v0.1.x minor revisions and a v0.1.0
    /// client cannot honor unknown flags.
    #[error("vault.prefs blob reserved byte must be 0x00")]
    ReservedByteNonZero,
    /// `ciphertext_len` exceeds [`MAX_PREFS_PLAINTEXT_LEN`] + 32. The
    /// cap exists to bound the parser's pre-AEAD allocation footprint
    /// (DoS-allocation defense, spec § 9.5.4).
    #[error("vault.prefs ciphertext_len exceeds 64 KiB + 32 cap")]
    CiphertextLenOverflow,
    /// Header advertised `ciphertext_len` bytes but the blob is shorter
    /// than `PREFS_BLOB_HEADER_LEN + ciphertext_len`.
    #[error("vault.prefs blob truncated relative to advertised ciphertext_len")]
    CiphertextTruncated,
    /// AEAD verification failure — wrong key, wrong AAD (cross-vault),
    /// tampered ciphertext, or tampered CTX commitment tag. Spec § 6.4
    /// non-distinguishing rule: the caller MUST NOT distinguish which
    /// arm failed beyond "this blob cannot be decrypted under the
    /// current key".
    #[error("vault.prefs AEAD verification failed")]
    CannotDecrypt,
    /// AEAD succeeded but the inner plaintext did not parse as the
    /// expected canonical JSON shape (truncated, wrong field name,
    /// wrong field type, malformed structure). Distinct from
    /// [`PrefsBlobError::CannotDecrypt`] because the AEAD tag check
    /// already proved the bytes were produced by a holder of the
    /// `prefs_key` — corruption past that point is structural rather
    /// than adversarial.
    #[error("vault.prefs inner plaintext failed to parse as canonical JSON")]
    PlaintextParseFailed,

    /// OS CSPRNG (`getrandom`) is unavailable — the encode path could
    /// not source a fresh `prefs_nonce`. Distinct from
    /// [`PrefsBlobError::CannotDecrypt`] because this is a
    /// randomness-availability failure on the ENCODE side, not an
    /// AEAD verification failure on the decode side; conflating them
    /// would corrupt the closed-enum log category for support flows
    /// (an early-boot embedded `/dev/urandom` exhaustion would surface
    /// as a tampered-blob event in observability).
    #[error("OS CSPRNG unavailable for prefs nonce generation")]
    RandomnessUnavailable,
}

impl From<ProtocolError> for PrefsBlobError {
    fn from(e: ProtocolError) -> Self {
        // Explicit exhaustive match (no `_ =>` wildcard) is
        // drift-detecting: a new `ProtocolError` variant landed in a
        // future protocol-crate change forces a compile-fail here,
        // surfacing the new failure mode to a reviewer who has to
        // decide whether the prefs codec should still collapse it to
        // CannotDecrypt (preserving spec § 6.4 non-distinguishing
        // discipline at the prefs surface) or surface it as its own
        // PrefsBlobError variant.
        //
        // Today, only `aead_seal_ctx`/`aead_open_ctx` are reachable
        // from the prefs codec; both produce `AeadFailure` only.
        // The other variants are listed but unreachable — kept here
        // so the match stays exhaustive at compile time.
        match e {
            ProtocolError::AeadFailure => PrefsBlobError::CannotDecrypt,
            ProtocolError::InvalidPassword
            | ProtocolError::PasswordTooShort
            | ProtocolError::KdfFailure
            | ProtocolError::InvalidVaultMeta
            | ProtocolError::AccountNumberInvalid
            | ProtocolError::Csprng
            | ProtocolError::PlaintextTooLarge => PrefsBlobError::CannotDecrypt,
        }
    }
}

// ---- encode / decode primitives ---------------------------------------

/// Length in bytes of the canonical JSON plaintext `prefs` encodes to.
///
/// Exposed for the set-field byte budget in `myne-core` (myne-md/myne#613),
/// which has to answer "how close is this whole blob to
/// [`MAX_PREFS_PLAINTEXT_LEN`]" rather than "how big is this one field". The two
/// are not the same question, and the difference is everything the earlier
/// per-field estimate could not see: the four other set fields, the
/// `field_clocks` entries that outlive the entries they belonged to, and the
/// rest of the blob.
///
/// This encodes, so it is not free. Call it once for a base and add per-entry
/// deltas rather than calling it per candidate.
pub fn canonical_plaintext_len(prefs: &PrefsView) -> usize {
    canonical_json_encode(prefs).len()
}

/// Bytes one set-field entry costs inside the canonical plaintext, comma
/// included.
///
/// The companion to [`canonical_plaintext_len`], and exposed for the same
/// caller: a budget that measures the blob once and then adds per-entry deltas
/// needs those deltas in the ENCODER's units, not the caller's. Two rules make
/// `entry.len() + 3` wrong, and both are in this file rather than in the
/// caller's: the entry is NFC-normalised ([`super::canonical_folder_list`]), which can
/// move its byte length in either direction, and it is escaped
/// ([`crate::canonical_json`]), where a `"` or a `\` costs two bytes and a C0
/// control character costs six.
///
/// So the arithmetic lives here, next to the encoder it has to agree with,
/// rather than being re-derived by `myne-core`. A second copy of an escape table
/// is a second thing to keep in step.
pub fn canonical_set_entry_cost(entry: &str) -> usize {
    let normalized = entry.nfc().collect::<String>();
    crate::canonical_json::json_string_len(&normalized) + 1
}

/// Bytes one `field_clocks` member costs inside the canonical plaintext: the
/// key, a colon, the decimal value and a comma.
///
/// Same contract and same reason as [`canonical_set_entry_cost`]. The value's
/// own width is passed rather than assumed, because the caller is budgeting for
/// a clock that does not exist yet and the only honest input is the width the
/// stamper will write.
pub fn canonical_clock_member_cost(key: &str, value_digits: usize) -> usize {
    let normalized = key.nfc().collect::<String>();
    crate::canonical_json::json_string_len(&normalized) + 1 + value_digits + 1
}

/// Encode a `vault.prefs` blob with caller-supplied randomness
/// (`_raw` per `protocol/AGENTS.md` randomness-injection convention).
///
/// Returns the 34-byte header followed by `ciphertext || T'` per spec
/// § 9.5.1. Reject inputs that would exceed [`MAX_PREFS_PLAINTEXT_LEN`]
/// at the canonical JSON encoding stage — v0.1's single-bool schema
/// is always well under the cap, but the bound is enforced symmetric
/// with the decoder so encoder + decoder round-trip stays well-defined
/// at the boundary.
///
/// `_raw` callers source `prefs_nonce` from a CSPRNG-grade source —
/// nonce reuse under the same `prefs_key` is catastrophic per the
/// XChaCha20-Poly1305 contract. Production callers SHOULD use
/// [`encode_prefs_blob`], which pulls randomness from `getrandom`.
pub fn encode_prefs_blob_raw(
    prefs_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; PREFS_BLOB_ACCOUNT_HASH_LEN],
    prefs: &PrefsView,
    prefs_nonce: &[u8; AEAD_NONCE_LEN],
) -> Result<Vec<u8>, PrefsBlobError> {
    let plaintext = Zeroizing::new(canonical_json_encode(prefs));

    if plaintext.len() > MAX_PREFS_PLAINTEXT_LEN {
        // Defensive — v0.1 schema cannot reach this, but a future field
        // mix could; encoder enforces symmetric to the decoder.
        return Err(PrefsBlobError::CiphertextLenOverflow);
    }

    let aad = aad_prefs_blob(account_number_hash);
    let sealed = aead_seal_ctx(prefs_key, prefs_nonce, &plaintext, &aad)?;

    // sealed = ciphertext || T' where T' is the 32-byte CTX tag.
    // ciphertext_len in the header = sealed.len() = plaintext.len() + 32.
    let ciphertext_len = sealed.len();
    debug_assert_eq!(
        ciphertext_len,
        plaintext.len() + CTX_COMMITMENT_TAG_LEN,
        "aead_seal_ctx invariant: output is ciphertext || CTX tag",
    );

    let mut out = Vec::with_capacity(PREFS_BLOB_HEADER_LEN + ciphertext_len);
    out.extend_from_slice(&PREFS_BLOB_MAGIC);
    out.push(PREFS_BLOB_PROTOCOL_VERSION);
    out.push(PREFS_BLOB_RESERVED);
    out.extend_from_slice(prefs_nonce);
    out.extend_from_slice(&(ciphertext_len as u32).to_be_bytes());
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// Encode a `vault.prefs` blob, pulling the 24-byte nonce from the OS
/// CSPRNG via `getrandom`. Production callers SHOULD use this rather
/// than [`encode_prefs_blob_raw`] — it shifts the "do not reuse a
/// nonce under the same key" contract from the caller to the OS
/// CSPRNG, which is the correct boundary.
pub fn encode_prefs_blob(
    prefs_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; PREFS_BLOB_ACCOUNT_HASH_LEN],
    prefs: &PrefsView,
) -> Result<Vec<u8>, PrefsBlobError> {
    let mut prefs_nonce = [0u8; AEAD_NONCE_LEN];
    getrandom(&mut prefs_nonce).map_err(|_| PrefsBlobError::RandomnessUnavailable)?;
    let result = encode_prefs_blob_raw(prefs_key, account_number_hash, prefs, &prefs_nonce);
    prefs_nonce.zeroize();
    result
}

/// Decode a `vault.prefs` blob into a `PrefsView`.
///
/// Returns the parsed preferences on success. Failure modes are
/// reported as distinct `PrefsBlobError` variants for observability;
/// per spec § 9.5.5 the caller (Tauri plugin layer) collapses all of
/// them to `PrefsView::default()` before surfacing to the user.
pub fn decode_prefs_blob(
    prefs_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; PREFS_BLOB_ACCOUNT_HASH_LEN],
    blob: &[u8],
) -> Result<PrefsView, PrefsBlobError> {
    // Magic-detecting: `MYP1` → the v0.1 family, `MYP5` → the migrated v0.2 family
    // (§10.4.1). The caller MUST have derived `prefs_key` under the matching
    // generation (a v0.2 vault derives the KEK via `derive_subkey_v0_2`). Every
    // other magic fails the magic check; the header-too-short distinction is kept
    // so the parse_fail reject surface (and its vectors) is unchanged.
    let version = match blob.get(0..4) {
        Some(m) if m == PREFS_BLOB_MAGIC => MetaVersion::V0_1,
        Some(m) if m == PREFS_BLOB_V0_2_MAGIC => MetaVersion::V0_2,
        _ => {
            if blob.len() < PREFS_BLOB_HEADER_LEN {
                return Err(PrefsBlobError::HeaderTooShort);
            }
            return Err(PrefsBlobError::MagicMismatch);
        }
    };
    decode_prefs_blob_versioned(version, prefs_key, account_number_hash, blob)
}

/// Pick the (magic, AAD) pair for `version`: `MYP1` + [`aad_prefs_blob`] for
/// v0.1, `MYP5` + the v0.2-prefixed AAD for v0.2. The `protocol_version` header
/// byte stays `0x01` in both (the generations domain-separate on magic + AAD
/// prefix + KEK, not on that byte — same shape as the `blob_envelope` families).
fn prefs_family_for(
    version: MetaVersion,
    account_number_hash: &[u8; PREFS_BLOB_ACCOUNT_HASH_LEN],
) -> ([u8; 4], Vec<u8>) {
    match version {
        MetaVersion::V0_1 => (PREFS_BLOB_MAGIC, aad_prefs_blob(account_number_hash)),
        MetaVersion::V0_2 => (
            PREFS_BLOB_V0_2_MAGIC,
            aad_singleton_blob_v0_2(PREFS_BLOB_AAD_ROLE, account_number_hash),
        ),
    }
}

/// Version-aware seal of `vault.prefs`, pulling the nonce from the OS CSPRNG. v0.1
/// writes `MYP1` + `aad_prefs_blob`; v0.2 writes `MYP5` + the v0.2 AAD. Header
/// assembly + AEAD are byte-identical to [`encode_prefs_blob`] otherwise; the
/// `prefs_key` MUST be derived under the same generation by the caller.
pub fn encode_prefs_blob_versioned(
    version: MetaVersion,
    prefs_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; PREFS_BLOB_ACCOUNT_HASH_LEN],
    prefs: &PrefsView,
) -> Result<Vec<u8>, PrefsBlobError> {
    let (magic, aad) = prefs_family_for(version, account_number_hash);
    let plaintext = Zeroizing::new(canonical_json_encode(prefs));
    if plaintext.len() > MAX_PREFS_PLAINTEXT_LEN {
        return Err(PrefsBlobError::CiphertextLenOverflow);
    }

    let mut prefs_nonce = [0u8; AEAD_NONCE_LEN];
    getrandom(&mut prefs_nonce).map_err(|_| PrefsBlobError::RandomnessUnavailable)?;
    let sealed = match aead_seal_ctx(prefs_key, &prefs_nonce, &plaintext, &aad) {
        Ok(s) => s,
        Err(e) => {
            prefs_nonce.zeroize();
            return Err(PrefsBlobError::from(e));
        }
    };
    let ciphertext_len = sealed.len();

    let mut out = Vec::with_capacity(PREFS_BLOB_HEADER_LEN + ciphertext_len);
    out.extend_from_slice(&magic);
    out.push(PREFS_BLOB_PROTOCOL_VERSION);
    out.push(PREFS_BLOB_RESERVED);
    out.extend_from_slice(&prefs_nonce);
    out.extend_from_slice(&(ciphertext_len as u32).to_be_bytes());
    out.extend_from_slice(&sealed);
    prefs_nonce.zeroize();
    Ok(out)
}

/// Version-aware open of `vault.prefs` — mirror of
/// [`encode_prefs_blob_versioned`]. Expects the `version`'s magic + AAD; every
/// structural check runs before decryption, same as [`decode_prefs_blob`].
pub fn decode_prefs_blob_versioned(
    version: MetaVersion,
    prefs_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: &[u8; PREFS_BLOB_ACCOUNT_HASH_LEN],
    blob: &[u8],
) -> Result<PrefsView, PrefsBlobError> {
    let (magic, aad) = prefs_family_for(version, account_number_hash);
    if blob.len() < PREFS_BLOB_HEADER_LEN {
        return Err(PrefsBlobError::HeaderTooShort);
    }
    if blob[0..4] != magic {
        return Err(PrefsBlobError::MagicMismatch);
    }
    if blob[4] != PREFS_BLOB_PROTOCOL_VERSION {
        return Err(PrefsBlobError::ProtocolVersionMismatch);
    }
    if blob[5] != PREFS_BLOB_RESERVED {
        return Err(PrefsBlobError::ReservedByteNonZero);
    }

    let mut prefs_nonce = [0u8; AEAD_NONCE_LEN];
    prefs_nonce.copy_from_slice(&blob[6..30]);

    let ciphertext_len = u32::from_be_bytes([blob[30], blob[31], blob[32], blob[33]]) as usize;
    if ciphertext_len > MAX_PREFS_PLAINTEXT_LEN + CTX_COMMITMENT_TAG_LEN {
        return Err(PrefsBlobError::CiphertextLenOverflow);
    }
    let ciphertext_end = PREFS_BLOB_HEADER_LEN + ciphertext_len;
    if blob.len() < ciphertext_end {
        return Err(PrefsBlobError::CiphertextTruncated);
    }

    let plaintext_zeroizing = aead_open_ctx(
        prefs_key,
        &prefs_nonce,
        &blob[PREFS_BLOB_HEADER_LEN..ciphertext_end],
        &aad,
    )?;
    canonical_json_decode(&plaintext_zeroizing)
}
