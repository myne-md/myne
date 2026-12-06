// SPDX-License-Identifier: AGPL-3.0-only
//! XChaCha20-Poly1305 with CTX commitment + AAD construction —
//! see `docs/spec/protocol.md` § 5.
//!
//! This module hosts:
//!
//! - AAD builders for the password-wrap and recovery-wrap AEAD calls —
//!   see [`aad_password_wrap`], [`aad_recovery_wrap`].
//! - AEAD seal/open with CTX commitment — see [`aead_seal_ctx`],
//!   [`aead_open_ctx`].
//!
//! ## CTX commitment construction (spec § 5.1)
//!
//! Plain XChaCha20-Poly1305 is **not key-committing** — Len–Grubbs–
//! Ristenpart's "Partitioning Oracle Attacks" (USENIX 2021). Myne v0.1
//! wraps the AEAD in the **CTX commitment** of Chan & Rogaway (ESORICS
//! 2022): the standard 16-byte Poly1305 tag `T` is fed (along with K,
//! N, AAD) into SHA-256, and the resulting 32-byte hash `T'` replaces
//! `T` on disk. `T` itself is **not stored** — it is recomputed at
//! decrypt time via Poly1305 and rehashed for comparison.
//!
//! ```text
//! seal:    ciphertext, T = XChaCha20-Poly1305-encrypt-detached(K, N, P, AD)
//!          T' = SHA-256(K[32] || N[24] || len(AD)[4 BE] || AD || T[16])
//!          on-disk = ciphertext || T'        (T discarded)
//!
//! open:    split on-disk into ciphertext and T'
//!          T_recomputed = Poly1305(K, N, AD, ciphertext)
//!          T'_expected = SHA-256(K[32] || N[24] || len(AD)[4 BE] || AD || T_recomputed[16])
//!          constant-time compare T'_expected == T'   → AeadFailure if not
//!          plaintext = XChaCha20_decrypt_no_auth(K, N, ciphertext)
//! ```
//!
//! RustCrypto's high-level `chacha20poly1305` crate does not expose
//! the Poly1305 tag separately from the integrity-checked decrypt
//! path, so this module composes [`chacha20::XChaCha20`] (stream
//! cipher) and [`poly1305::Poly1305`] (MAC) by hand. The composition
//! is byte-exact equivalent to RFC 8439 + extended-nonce; this is
//! verified in the test suite by cross-checking ciphertext output
//! against `chacha20poly1305::XChaCha20Poly1305`.
//!
//! ## Twin-prefix gotcha
//!
//! Two 10-byte ASCII prefixes are bound into different parts of the
//! protocol and differ only in their final byte:
//!
//! | Prefix          | Used by                          | Spec      |
//! |-----------------|----------------------------------|-----------|
//! | `"myne.v0.1 "`  | HKDF context strings (§ 3.2.2)   | trailing space |
//! | `"myne.v0.1\|"` | AEAD AAD construction (§ 5.2)    | trailing pipe  |
//!
//! Confusing them silently invalidates every vault under v0.1. Both
//! are tested for byte-equality against literal byte slices in this
//! module's test suite.

use crate::error::ProtocolError;
use crate::types::{serialize_kdf_params, KdfParams};
use alloc::vec::Vec;
use chacha20::cipher::{KeyIvInit, StreamCipher, StreamCipherSeek};
use chacha20::XChaCha20;
use poly1305::universal_hash::{KeyInit, UniversalHash};
use poly1305::Poly1305;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

/// XChaCha20-Poly1305 AEAD key length: 256 bits.
pub const AEAD_KEY_LEN: usize = 32;

/// XChaCha20-Poly1305 nonce length: 192 bits (extended-nonce variant).
pub const AEAD_NONCE_LEN: usize = 24;

/// CTX commitment tag length: 32 bytes (SHA-256 output).
///
/// Replaces the 16-byte Poly1305 tag on disk per spec § 5.1.
pub const CTX_COMMITMENT_TAG_LEN: usize = 32;

/// ChaCha20 block size — 64 bytes per RFC 8439 §2.3. After consuming
/// the first 32 bytes of block 0 for the Poly1305 one-time key, the
/// stream cipher is advanced to block 1 (byte 64) before encrypting
/// the plaintext.
const CHACHA20_BLOCK_SIZE: u64 = 64;

/// Poly1305 tag length: 16 bytes.
const POLY1305_TAG_LEN: usize = 16;

/// AAD prefix bound into every Myne v0.1 AEAD tag
/// (`docs/spec/protocol.md` § 5.2). 10 ASCII bytes ending in pipe `|`.
/// `pub(crate)` so the attachment blob + catalog AAD builders bind the SAME
/// load-bearing prefix (a major-version constant) from one definition site
/// rather than re-declaring it.
pub(crate) const AAD_PREFIX_V0_1: &[u8] = b"myne.v0.1|";

/// `protocol_version` byte bound into every wrap AAD
/// (spec § 9.3 offset 4 = `0x01` for v0.1). `pub(crate)` for the same
/// single-source reason as [`AAD_PREFIX_V0_1`].
pub(crate) const PROTOCOL_VERSION_V0_1: u8 = 0x01;

/// AAD prefix bound into every Myne **next-major (v0.2)** AEAD tag
/// (`docs/spec/protocol.md` § 10.5). 10 ASCII bytes ending in pipe `|`,
/// mirroring [`AAD_PREFIX_V0_1`]'s shape but **domain-separating** the next
/// major from v0.1: an `NC05` tag built under this prefix MUST NOT verify under
/// v0.1's prefix, and vice versa — the § 10.5 forward-incompatibility contract,
/// proven in `crdt_note_blob`'s tests. Minted with the `NC05` CRDT note-type
/// (automerge-sync-migration, myne-md/myne#418). The v0.1 prefix is untouched.
pub(crate) const AAD_PREFIX_V0_2: &[u8] = b"myne.v0.2|";

/// `protocol_version` byte bound into every next-major (v0.2) wrap AAD and the
/// `NC05` blob header (offset 4). `0x02` for the next major.
pub(crate) const PROTOCOL_VERSION_V0_2: u8 = 0x02;

/// Registered role string for the password-derived wrap AAD
/// (spec § 3.1).
const ROLE_STR_PASSWORD_WRAP: &[u8] = b"password-wrap";

/// Registered role string for the recovery-phrase-derived wrap AAD
/// (spec § 3.1).
const ROLE_STR_RECOVERY_WRAP: &[u8] = b"recovery-wrap";

/// Registered role string for the custom-themes blob AAD (spec § 5.2).
///
/// Public, and module-scope rather than local to `aad_custom_themes_blob`,
/// because a second crate has to name this value: `myne-core`'s v0.2 migration
/// walks a table of KEK singletons and passes each family's role to
/// `aad_singleton_blob_v0_2`. Before this it spelled the literal itself, and
/// nothing compared the two spellings: not the compiler, not clippy, not a
/// test. A drift there would seal the re-encrypted blob under a role nothing
/// else uses, and the next read would fail authentication on a family that is
/// synced vault content.
///
/// Only the roles a second crate must name are exported. The other registered
/// roles in this file stay local to their builder, because nothing outside can
/// spell them wrong. Exporting one is a decision, not a default.
pub const ROLE_STR_CUSTOM_THEMES_BLOB: &[u8] = b"custom-themes-blob";

/// Registered role string for the personal-dictionary blob AAD (spec § 5.2).
/// Exported for the same reason as `ROLE_STR_CUSTOM_THEMES_BLOB` above.
pub const ROLE_STR_PERSONAL_DICT_BLOB: &[u8] = b"personal-dictionary-blob";

/// Registered AAD role for the owner-held shared group-key wrap.
pub const GROUP_KEY_WRAP_AAD_ROLE: &[u8] = b"group-key-wrap";

/// Build the AAD bound into the AEAD wrap of `root_key` under the
/// password-derived wrap key (spec § 3.1).
///
/// The returned bytes are passed verbatim to the AEAD seal/open
/// helpers (Task 8) at vault-creation time and unlock-by-password
/// time. Byte-exact correctness is load-bearing: the AAD is hashed
/// into both the Poly1305 tag and the CTX commitment tag, so any
/// drift silently invalidates the wrap.
///
/// Layout (37 bytes for default `KdfParams`):
///
/// ```text
/// "myne.v0.1|"                10 bytes  (AAD prefix, § 5.2)
/// 0x01                         1 byte   (protocol_version, § 9.3)
/// u16_be(13) || "password-wrap"  15 bytes  (length-prefixed role, § 3.1)
/// kdf_params_canonical         11 bytes  (§ 4.3, bound for downgrade defense)
/// ```
///
/// **Note on `account_number_hash`.** Spec § 3.1 mixes
/// `account_number_hash` into the wrap-key *salt* (via SHA-256 of the
/// salt prefix concat), **not** into the AAD. Earlier drafts of the
/// PRD listed `account_number_hash` as a parameter to this builder
/// for symmetry; the actual spec AAD definition (§ 3.1 + § 5.2)
/// omits it. The function signature here matches the spec.
pub fn aad_password_wrap(kdf_params: &KdfParams) -> Vec<u8> {
    build_wrap_aad(ROLE_STR_PASSWORD_WRAP, kdf_params)
}

/// Build the AAD bound into the AEAD wrap of the singleton v0.1
/// `itemsKey` (spec § 3.3 key hierarchy, § 9.3 offset 281).
///
/// Layout (27 bytes):
///
/// ```text
/// "myne.v0.1|"     10 bytes  (AAD prefix, § 5.2)
/// 0x01              1 byte   (protocol_version, § 9.3)
/// items_key_id     16 bytes  (UUIDv7 of the singleton v0.1 itemsKey)
/// ```
pub fn aad_vault_items_key_wrap(items_key_id: &[u8; 16]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(AAD_PREFIX_V0_1.len() + 1 + items_key_id.len());
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    aad.extend_from_slice(items_key_id);
    aad
}

/// Build the AAD bound into the AEAD wrap of `root_key` under the
/// recovery-phrase-derived wrap key (spec § 3.1).
///
/// Layout is identical to [`aad_password_wrap`] except the role
/// string is `"recovery-wrap"`. The two AADs differ only in their
/// role bytes, providing the role-separation guarantee that spec
/// § 3.1 mandates: "the two distinct ... salt prefixes ensure the two
/// Argon2id outputs are domain-separated even if the same secret were
/// ever used for both (which it MUST NOT be)."
pub fn aad_recovery_wrap(kdf_params: &KdfParams) -> Vec<u8> {
    build_wrap_aad(ROLE_STR_RECOVERY_WRAP, kdf_params)
}

/// **v0.2** password-wrap AAD (`spec/protocol.md` §10.4.1) — the next-major mirror
/// of [`aad_password_wrap`], stamped with [`AAD_PREFIX_V0_2`] + version
/// [`PROTOCOL_VERSION_V0_2`] instead of v0.1's. Binds the same `kdf_params`
/// canonical block (the §4.3 parameter-downgrade defense carries into v0.2), so a
/// v0.2 `NTV5` root-key wrap never verifies under a v0.1 AAD.
pub fn aad_password_wrap_v0_2(kdf_params: &KdfParams) -> Vec<u8> {
    build_wrap_aad_v0_2(ROLE_STR_PASSWORD_WRAP, kdf_params)
}

/// **v0.2** recovery-wrap AAD (`spec/protocol.md` §10.4.1) — the next-major mirror
/// of [`aad_recovery_wrap`]. Differs from [`aad_password_wrap_v0_2`] only in the
/// role bytes, the same role-separation guarantee v0.1 gives.
pub fn aad_recovery_wrap_v0_2(kdf_params: &KdfParams) -> Vec<u8> {
    build_wrap_aad_v0_2(ROLE_STR_RECOVERY_WRAP, kdf_params)
}

/// **v0.2** singleton-`itemsKey` wrap AAD (`spec/protocol.md` §10.4.1) — the
/// next-major mirror of [`aad_vault_items_key_wrap`]: `"myne.v0.2|" || 0x02 ||
/// items_key_id`. Binds the v0.2 vault's `itemsKey` identity into its wrap under
/// `derive_subkey_v0_2(root_key, ItemsKeyWrap)`.
pub fn aad_vault_items_key_wrap_v0_2(items_key_id: &[u8; 16]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(AAD_PREFIX_V0_2.len() + 1 + items_key_id.len());
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    aad.extend_from_slice(items_key_id);
    aad
}

/// Build the v0.2 AAD for the owner's wrapped shared group key.
pub fn aad_vault_group_key_wrap_v0_2(
    account_number_hash: &[u8; 16],
    group_key_epoch: u64,
) -> Vec<u8> {
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len()
            + 1
            + 2
            + GROUP_KEY_WRAP_AAD_ROLE.len()
            + 8
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, GROUP_KEY_WRAP_AAD_ROLE);
    aad.extend_from_slice(&group_key_epoch.to_be_bytes());
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Generic **v0.1** KEK-singleton blob AAD — the uniform pattern every single-KEK
/// blob family (§9.5–§9.21) follows: `"myne.v0.1|" || 0x01 || u16_len(role) ||
/// role || account_number_hash`. The per-family builders ([`aad_prefs_blob`],
/// [`aad_custom_themes_blob`], [`aad_personal_dictionary_blob`], …) are exactly
/// this with a fixed role string; this generic form exists so the whole-vault
/// migration's re-seal (§10.4.1) can rebuild any family's AAD from its role.
/// `singleton_blob_generic_matches_the_per_family_builders` pins byte-equivalence.
pub fn aad_singleton_blob(role: &[u8], account_number_hash: &[u8; 16]) -> Vec<u8> {
    let mut aad =
        Vec::with_capacity(AAD_PREFIX_V0_1.len() + 1 + 2 + role.len() + account_number_hash.len());
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, role);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Generic **v0.2** KEK-singleton blob AAD — the next-major mirror of
/// [`aad_singleton_blob`], stamped with the v0.2 prefix + version. The migration
/// re-seals a KEK family by decoding under `aad_singleton_blob(role, hash)` and
/// re-encoding under this (§10.4.1).
pub fn aad_singleton_blob_v0_2(role: &[u8], account_number_hash: &[u8; 16]) -> Vec<u8> {
    let mut aad =
        Vec::with_capacity(AAD_PREFIX_V0_2.len() + 1 + 2 + role.len() + account_number_hash.len());
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, role);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the v0.2 AAD for a per-person private AI profile (`MYY5`, §9.28).
///
/// Layout: `"myne.v0.2|" || 0x02 || u16_len("person-profile-blob") || role ||
/// account_number_hash (16) || profile_id (16)`.
///
/// Binds BOTH the vault (`account_number_hash`) and the `(person, vault)`
/// profile id, so a profile sealed for one person in one vault cannot be
/// replayed as the same person's profile in another vault, nor as another
/// person's profile in the same vault. The KEK is person-private (derived from
/// the person's phrase), so neither the group key nor `root_key` can open it.
pub fn aad_person_profile_blob(account_number_hash: &[u8; 16], profile_id: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_PERSON_PROFILE_BLOB: &[u8] = b"person-profile-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len()
            + 1
            + 2
            + ROLE_STR_PERSON_PROFILE_BLOB.len()
            + account_number_hash.len()
            + profile_id.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_PERSON_PROFILE_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad.extend_from_slice(profile_id);
    aad
}

/// Build the v0.2 AAD for the sealed owner-signed group roster in an `NTV6`
/// `vault.meta` (`protocol.md` §9.3.3).
///
/// Layout: `"myne.v0.2|" || 0x02 || u16_len("group-roster-blob") || role ||
/// account_number_hash (16) || group_key_epoch (8, big-endian)`.
///
/// Binding the vault AND the epoch keeps a roster sealed for one vault/epoch
/// from being replayed into another: the reader derives the same epoch from the
/// `vault.meta` it is opening, so a roster moved to a different epoch fails AEAD
/// verification rather than being silently served.
pub fn aad_group_roster_blob(account_number_hash: &[u8; 16], group_key_epoch: u64) -> Vec<u8> {
    const ROLE_STR_GROUP_ROSTER_BLOB: &[u8] = b"group-roster-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len()
            + 1
            + 2
            + ROLE_STR_GROUP_ROSTER_BLOB.len()
            + account_number_hash.len()
            + 8,
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_GROUP_ROSTER_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad.extend_from_slice(&group_key_epoch.to_be_bytes());
    aad
}

/// Build the AAD bound into the AEAD seal of the B2B member-names singleton
/// (`vault.member-names`, `MYO5`; `docs/spec/protocol.md` §9.29,
/// `decisions/protocol/0666`).
///
/// Layout: `"myne.v0.2|" || 0x02 || u16_len("member-names-blob") ||
/// account_number_hash (16) || group_key_epoch (8, big-endian)`. The
/// [`aad_group_roster_blob`] order, so a blob sealed in a retired epoch fails AEAD
/// verification rather than being read under a key that no longer applies. Total:
/// `10 + 1 + 2 + 17 + 16 + 8 = 54` bytes. `items_key_id` is NOT bound: the family
/// has no `itemsKey` lineage, like every other group-tier singleton.
///
/// The family is `NTV6`-only, so there is exactly one builder here and no v0.1
/// counterpart: a pre-B2B vault has no `group_key` to derive this family's KEK
/// from, and therefore no member who could read a member-writable name.
pub fn aad_member_names_blob(account_number_hash: &[u8; 16], group_key_epoch: u64) -> Vec<u8> {
    const ROLE_STR_MEMBER_NAMES_BLOB: &[u8] = b"member-names-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len()
            + 1
            + 2
            + ROLE_STR_MEMBER_NAMES_BLOB.len()
            + account_number_hash.len()
            + 8,
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_MEMBER_NAMES_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad.extend_from_slice(&group_key_epoch.to_be_bytes());
    aad
}

/// Build the v0.2 AAD for the **device-to-person binding** singleton
/// (`vault.device-bindings`, `MYU5`; `protocol.md` §9.30, the `member-devices`
/// feature).
///
/// Layout: `"myne.v0.2|" || 0x02 || u16_len("device-binding-blob") ||
/// account_number_hash (16) || group_key_epoch (8, big-endian)`. The
/// [`aad_member_names_blob`] order, so a blob sealed in a retired epoch fails AEAD
/// verification rather than being read under a key that no longer applies. Total:
/// `10 + 1 + 2 + 19 + 16 + 8 = 56` bytes. `items_key_id` is NOT bound: the family has
/// no `itemsKey` lineage, like every other group-tier singleton.
///
/// The family is `NTV6`-only, so there is exactly one builder here and no v0.1
/// counterpart: a pre-B2B vault has no `group_key` to derive this family's KEK from,
/// and therefore no member who could read a member-writable binding.
///
/// The role string is deliberately distinct from `"device-binding-key"`, the KEK role
/// the same blob is sealed under: a KEK role and an AAD role share no namespace, so
/// binding one does not bind the other, and swapping either is refused on its own
/// side.
pub fn aad_device_binding_blob(account_number_hash: &[u8; 16], group_key_epoch: u64) -> Vec<u8> {
    const ROLE_STR_DEVICE_BINDING_BLOB: &[u8] = b"device-binding-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len()
            + 1
            + 2
            + ROLE_STR_DEVICE_BINDING_BLOB.len()
            + account_number_hash.len()
            + 8,
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_DEVICE_BINDING_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad.extend_from_slice(&group_key_epoch.to_be_bytes());
    aad
}

/// Build the v0.2 AAD for a live-collaboration **awareness frame**
/// (`protocol.md` §5.2; SYNC-2/SYNC-21).
///
/// Layout: `"myne.v0.2|" || 0x02 || u16_len("awareness-frame") || role ||
/// account_number_hash (16)` and, for an `NTV6` vault, `|| group_key_epoch (8,
/// big-endian)`.
///
/// Binds the vault, so a frame sealed for one vault cannot be replayed in
/// another. The optional epoch slot keeps a post-rotation frame from a retired
/// epoch from opening under the new group-derived room key. `items_key_id` is
/// deliberately NOT bound: the frame has no `itemsKey` lineage. The frame is
/// magic-less by design (a wire-only envelope, `protocol.md` §10.7).
pub fn aad_awareness_frame(account_number_hash: &[u8; 16], epoch: Option<u64>) -> Vec<u8> {
    const ROLE_STR_AWARENESS_FRAME: &[u8] = b"awareness-frame";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len()
            + 1
            + 2
            + ROLE_STR_AWARENESS_FRAME.len()
            + account_number_hash.len()
            + if epoch.is_some() { 8 } else { 0 },
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_AWARENESS_FRAME);
    aad.extend_from_slice(account_number_hash);
    if let Some(epoch) = epoch {
        aad.extend_from_slice(&epoch.to_be_bytes());
    }
    aad
}

/// Build the AAD bound into the AEAD wrap of a per-note `item_key`
/// under the singleton v0.1 `itemsKey` (spec § 5.2 + § 6.2).
///
/// Layout (43 bytes):
///
/// ```text
/// "myne.v0.1|"     10 bytes  (AAD prefix, § 5.2)
/// 0x01              1 byte   (protocol_version, § 9.3)
/// items_key_id     16 bytes  (UUIDv7 of the singleton v0.1 itemsKey)
/// note_uuid        16 bytes  (UUIDv7 of the note; from the .myn filename, § 9.1)
/// ```
///
/// Distinct from [`aad_vault_items_key_wrap`] (no note_uuid). The
/// `vault_`/`note_` prefix retires the one-letter
/// `items_key`/`item_key` near-collision footgun — see
/// `protocol/AGENTS.md` for the naming-discipline rationale.
pub fn aad_note_item_key_wrap(items_key_id: &[u8; 16], note_uuid: &[u8; 16]) -> Vec<u8> {
    let mut aad =
        Vec::with_capacity(AAD_PREFIX_V0_1.len() + 1 + items_key_id.len() + note_uuid.len());
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    aad.extend_from_slice(items_key_id);
    aad.extend_from_slice(note_uuid);
    aad
}

/// Build the AAD bound into the AEAD encryption of the v0.1
/// `vault.prefs` blob (spec § 5.2 + § 9.5.3).
///
/// Layout (39 bytes):
///
/// ```text
/// "myne.v0.1|"             10 bytes  (AAD prefix, § 5.2)
/// 0x01                      1 byte   (protocol_version, § 9.3)
/// u16_be(10) || "prefs-blob" 12 bytes  (length-prefixed role, § 5.2)
/// account_number_hash      16 bytes  (vault identity binding, § 9.3 offset 6)
/// ```
///
/// `account_number_hash` (NOT `items_key_id`) binds vault identity —
/// `vault.prefs` lives outside the `items_key` lineage by design,
/// preserving prefs portability across the later epoch-rotation
/// `items_key` evolution (`decisions.md` 2026-05-27 "Vault preferences
/// blob: root_key-derived prefs_key").
pub fn aad_prefs_blob(account_number_hash: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_PREFS_BLOB: &[u8] = b"prefs-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len() + 1 + 2 + ROLE_STR_PREFS_BLOB.len() + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_PREFS_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD encryption of the v0.1 search-index
/// blob (`vault.search`, MYND-29). Same shape as [`aad_prefs_blob`] with a
/// distinct role string `"search-index-blob"`, so the search index and the
/// prefs blob are cryptographically domain-separated — a blob of one kind can
/// never AEAD-verify under the other's key/AAD.
///
/// Layout (46 bytes):
///
/// ```text
/// "myne.v0.1|"                    10 bytes  (AAD prefix, § 5.2)
/// 0x01                             1 byte   (protocol_version, § 9.3)
/// u16_be(17) || "search-index-blob" 19 bytes  (length-prefixed role)
/// account_number_hash             16 bytes  (vault identity binding, § 9.3 offset 6)
/// ```
///
/// `account_number_hash` (NOT `items_key_id`) binds vault identity: the
/// search index lives outside the `items_key` lineage, same rationale as
/// `aad_prefs_blob`.
pub fn aad_search_index_blob(account_number_hash: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_SEARCH_INDEX_BLOB: &[u8] = b"search-index-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len()
            + 1
            + 2
            + ROLE_STR_SEARCH_INDEX_BLOB.len()
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_SEARCH_INDEX_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into every record of the v0.1 search-index delta log
/// (`vault.search.delta`, `MYS2`, myne-md/myne#87; `docs/spec/protocol.md`
/// §9.6.6). Same family shape as [`aad_search_index_blob`] with a distinct role
/// string `"search-index-delta-record"`, plus the log's two binding fields: the
/// `epoch` and the `base_tag` that names the base snapshot the log extends.
///
/// Layout (78 bytes):
///
/// ```text
/// "myne.v0.1|"                            10 bytes  (AAD prefix, § 5.2)
/// 0x01                                     1 byte   (protocol_version, § 9.3)
/// u16_be(25) || "search-index-delta-record" 27 bytes  (length-prefixed role)
/// account_number_hash                     16 bytes  (vault identity, § 9.3 offset 6)
/// epoch                                    8 bytes  (log generation, § 9.6.6)
/// base_tag                                16 bytes  (SHA-256(base header)[:16], § 9.6.6)
/// ```
///
/// The epoch and the base tag appear twice on disk, once in the clear record
/// framing and once here. The clear copies let a reader decide what to do before
/// it decrypts anything; these copies make them authenticated, so a record
/// relabelled into another epoch or another base fails the AEAD instead of
/// replaying into an index it does not belong to.
///
/// `account_number_hash` (NOT `items_key_id`) binds vault identity, exactly as
/// in [`aad_search_index_blob`]: the delta log is the same `root_key`-derived
/// cache family as the base it extends and derives no subkey of its own.
pub fn aad_search_index_delta_record(
    account_number_hash: &[u8; 16],
    epoch: u64,
    base_tag: &[u8; 16],
) -> Vec<u8> {
    const ROLE_STR_SEARCH_INDEX_DELTA_RECORD: &[u8] = b"search-index-delta-record";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len()
            + 1
            + 2
            + ROLE_STR_SEARCH_INDEX_DELTA_RECORD.len()
            + account_number_hash.len()
            + 8
            + base_tag.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_SEARCH_INDEX_DELTA_RECORD);
    aad.extend_from_slice(account_number_hash);
    aad.extend_from_slice(&epoch.to_be_bytes());
    aad.extend_from_slice(base_tag);
    aad
}

/// Build the AAD bound into the AEAD encryption of the v0.1 personal-dictionary
/// blob (`vault.dictionary`, `MYD1`, MYND-266). Same shape as
/// [`aad_prefs_blob`] / [`aad_search_index_blob`] with a distinct role string
/// `"personal-dictionary-blob"`, so the dictionary blob is cryptographically
/// domain-separated from prefs / search / workspace — a blob of one kind can
/// never AEAD-verify under another's key/AAD.
///
/// Layout (53 bytes):
///
/// ```text
/// "myne.v0.1|"                          10 bytes  (AAD prefix, § 5.2)
/// 0x01                                   1 byte   (protocol_version, § 9.3)
/// u16_be(24) || "personal-dictionary-blob" 26 bytes  (length-prefixed role)
/// account_number_hash                   16 bytes  (vault identity binding, § 9.3 offset 6)
/// ```
///
/// `account_number_hash` (NOT `items_key_id`) binds vault identity: the
/// dictionary lives outside the `items_key` lineage, same rationale as
/// `aad_prefs_blob`. DISTINCT from the subkey role `"personal-dictionary-key"`.
pub fn aad_personal_dictionary_blob(account_number_hash: &[u8; 16]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len()
            + 1
            + 2
            + ROLE_STR_PERSONAL_DICT_BLOB.len()
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_PERSONAL_DICT_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD encryption of the v0.1 custom-themes blob
/// (`vault.themes`, `MYT1`, MYND-486). Same shape as
/// [`aad_personal_dictionary_blob`] / [`aad_vault_indices_blob`] with a distinct
/// role string `"custom-themes-blob"`, so the custom-themes store is
/// cryptographically domain-separated from prefs / search / workspace /
/// dictionary — a blob of one kind can never AEAD-verify under another's
/// key/AAD.
///
/// Layout (47 bytes):
///
/// ```text
/// "myne.v0.1|"                      10 bytes  (AAD prefix, § 5.2)
/// 0x01                               1 byte   (protocol_version, § 9.3)
/// u16_be(18) || "custom-themes-blob" 20 bytes (length-prefixed role)
/// account_number_hash               16 bytes  (vault identity binding, § 9.3 offset 6)
/// ```
///
/// `account_number_hash` (NOT `items_key_id`) binds vault identity: the
/// custom-themes blob lives outside the `items_key` lineage, same rationale as
/// `aad_prefs_blob` (the KEK derives directly from `root_key` via
/// `"myne.v0.1 custom-themes-key"`, so it survives a later epoch rotation).
/// DISTINCT from the subkey role `"custom-themes-key"`.
pub fn aad_custom_themes_blob(account_number_hash: &[u8; 16]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len()
            + 1
            + 2
            + ROLE_STR_CUSTOM_THEMES_BLOB.len()
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_CUSTOM_THEMES_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD wrap of the v0.1 quick-unlock credential
/// blob (`vault.quickunlock`, `MYQ1`, MYND-329; `protocol.md` § 9.14.3). Same
/// shape as [`aad_personal_dictionary_blob`] with a distinct role string
/// `"quick-unlock-blob"`, and additionally binds the `provider_kind` byte so a
/// blob minted for one wrap-key provider (e.g. macOS biometric) can never
/// AEAD-verify reinterpreted as another (e.g. PIN).
///
/// Layout (47 bytes):
///
/// ```text
/// "myne.v0.1|"                       10 bytes  (AAD prefix, § 5.2)
/// 0x01                                1 byte   (protocol_version, § 9.14.1)
/// u16_be(17) || "quick-unlock-blob"  19 bytes  (length-prefixed role)
/// account_number_hash                16 bytes  (vault identity, § 9.3 offset 6)
/// provider_kind                       1 byte   (§ 9.14.1 offset 5)
/// ```
///
/// `account_number_hash` (NOT `items_key_id`) binds vault identity: the
/// quick-unlock blob wraps `root_key` itself and lives outside any `items_key`
/// lineage. The blob has no `DeriveSubkey` role (its KEK is provider-supplied,
/// not `root_key`-derived — that would be circular; § 3.4).
pub fn aad_quick_unlock_blob(account_number_hash: &[u8; 16], provider_kind: u8) -> Vec<u8> {
    const ROLE_STR_QUICK_UNLOCK_BLOB: &[u8] = b"quick-unlock-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len()
            + 1
            + 2
            + ROLE_STR_QUICK_UNLOCK_BLOB.len()
            + account_number_hash.len()
            + 1,
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_QUICK_UNLOCK_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad.push(provider_kind);
    aad
}

/// Build the AAD bound into the AEAD encryption of a v0.1 attachment-text blob
/// (`attachments-text/<id>`, `MYE1`, MYND-328; `protocol.md` § 9.15.3). Same
/// shape as [`aad_personal_dictionary_blob`] with a distinct role string
/// `"attachment-text-blob"`, and additionally binds the 32-byte `attachment_id`
/// and the `extractor_version` byte. The `attachment_id` binding is what makes a
/// single KEK safe across every attachment-text blob: a blob sealed for
/// attachment A can never AEAD-verify served as attachment B. Binding
/// `extractor_version` (also carried in the header byte) prevents a tampered
/// header byte from being silently accepted.
///
/// Layout (82 bytes):
///
/// ```text
/// "myne.v0.1|"                          10 bytes  (AAD prefix, § 5.2)
/// 0x01                                   1 byte   (protocol_version, § 9.15.1)
/// u16_be(20) || "attachment-text-blob"  22 bytes  (length-prefixed role)
/// account_number_hash                   16 bytes  (vault identity, § 9.3 offset 6)
/// attachment_id                         32 bytes  (binds blob to its attachment, § 9.9)
/// extractor_version                      1 byte   (binds the extractor generation, § 9.15.1)
/// ```
///
/// `account_number_hash` (NOT `items_key_id`) binds vault identity: the
/// attachment-text KEK derives directly from `root_key` via
/// `"myne.v0.1 attachment-text-key"`, independent of the `items_key` lineage
/// (survives a later epoch rotation, same rationale as prefs/search/dictionary).
/// DISTINCT from the subkey role `"attachment-text-key"`.
pub fn aad_attachment_text_blob(
    account_number_hash: &[u8; 16],
    attachment_id: &[u8; 32],
    extractor_version: u8,
) -> Vec<u8> {
    const ROLE_STR_ATTACHMENT_TEXT_BLOB: &[u8] = b"attachment-text-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len()
            + 1
            + 2
            + ROLE_STR_ATTACHMENT_TEXT_BLOB.len()
            + account_number_hash.len()
            + attachment_id.len()
            + 1,
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_ATTACHMENT_TEXT_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad.extend_from_slice(attachment_id);
    aad.push(extractor_version);
    aad
}

/// Build the AAD bound into the AEAD encryption of the v0.1 editor
/// workspace-state blob (`vault.workspace`, MYND-166). Same shape as
/// [`aad_prefs_blob`] / [`aad_search_index_blob`] with a distinct role
/// string `"workspace-blob"`, so the workspace blob is cryptographically
/// domain-separated from prefs and search — a blob of one kind can never
/// AEAD-verify under another's key/AAD.
///
/// Layout (43 bytes):
///
/// ```text
/// "myne.v0.1|"                  10 bytes  (AAD prefix, § 5.2)
/// 0x01                           1 byte   (protocol_version, § 9.3)
/// u16_be(14) || "workspace-blob" 16 bytes (length-prefixed role)
/// account_number_hash           16 bytes  (vault identity binding, § 9.3 offset 6)
/// ```
///
/// `account_number_hash` (NOT `items_key_id`) binds vault identity: the
/// workspace blob lives outside the `items_key` lineage, same rationale as
/// `aad_prefs_blob`.
pub fn aad_workspace_blob(account_number_hash: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_WORKSPACE_BLOB: &[u8] = b"workspace-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len() + 1 + 2 + ROLE_STR_WORKSPACE_BLOB.len() + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_WORKSPACE_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD encryption of the v0.1 graph-layout blob
/// (`vault.graph`, `MYG1`, § 9.19). Same shape as [`aad_workspace_blob`] /
/// [`aad_prefs_blob`] with a distinct role string `"graph-layout-blob"`, so the
/// knowledge-graph layout cache is cryptographically domain-separated from
/// prefs / search / workspace / indices — a blob of one kind can
/// never AEAD-verify under another's KEK + AAD.
///
/// ```text
/// "myne.v0.1|"                     10 bytes  (AAD prefix, § 5.2)
/// 0x01                              1 byte   (protocol_version, § 9.3)
/// u16_be(17) || "graph-layout-blob" 19 bytes (length-prefixed role)
/// account_number_hash              16 bytes  (vault identity binding, § 9.3 offset 6)
/// ```
///
/// `account_number_hash` (NOT `items_key_id`) binds vault identity: the
/// graph-layout blob lives outside the `items_key` lineage, same rationale as
/// `aad_prefs_blob` / `aad_workspace_blob`.
pub fn aad_graph_layout_blob(account_number_hash: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_GRAPH_LAYOUT_BLOB: &[u8] = b"graph-layout-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len()
            + 1
            + 2
            + ROLE_STR_GRAPH_LAYOUT_BLOB.len()
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_GRAPH_LAYOUT_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD encryption of the v0.1 vault-indices
/// blob (`vault.indices`, `MYI1`, MYND-271; design MYND-31). Same shape as
/// [`aad_prefs_blob`] / [`aad_search_index_blob`] / [`aad_workspace_blob`] with
/// a distinct role string `"vault-indices-blob"`, so the structured-metadata
/// index blob is cryptographically domain-separated from prefs, search, and
/// workspace — a blob of one kind can never AEAD-verify under another's
/// key/AAD. DISTINCT from `aad_search_index_blob` (role `"search-index-blob"`):
/// `vault.indices` (structured metadata) and `vault.search` (BM25 full-text)
/// are separate blob families, one role each.
///
/// Layout (47 bytes):
///
/// ```text
/// "myne.v0.1|"                      10 bytes  (AAD prefix, § 5.2)
/// 0x01                               1 byte   (protocol_version, § 9.3)
/// u16_be(18) || "vault-indices-blob" 20 bytes (length-prefixed role)
/// account_number_hash               16 bytes  (vault identity binding, § 9.3 offset 6)
/// ```
///
/// `account_number_hash` (NOT `items_key_id`) binds vault identity: the
/// vault-indices blob lives outside the `items_key` lineage, same rationale as
/// `aad_prefs_blob` (the KEK derives directly from `root_key` via
/// `"myne.v0.1 vault-indices-key"`, so it survives a later epoch rotation).
pub fn aad_vault_indices_blob(account_number_hash: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_VAULT_INDICES_BLOB: &[u8] = b"vault-indices-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len()
            + 1
            + 2
            + ROLE_STR_VAULT_INDICES_BLOB.len()
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_VAULT_INDICES_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD encryption of the v0.1 AI conversations
/// catalog (`vault.chats`, `MYM1`, myne-md/myne#675; `protocol.md` § 9.23.2).
/// Same shape as [`aad_prefs_blob`] / [`aad_custom_themes_blob`] with a
/// distinct role string `"chats-catalog"`, so the catalog is cryptographically
/// domain-separated from every other singleton: a catalog blob can never
/// AEAD-verify under another family's key/AAD.
///
/// This builder stamps v0.1 ONLY (`AAD_PREFIX_V0_1` + `PROTOCOL_VERSION_V0_1`;
/// the v0.2 stamp lives in the dedicated `*_v0_2` mirrors): one magic travels
/// across generations and the generations separate at the AAD (§ 10.3.1), so a
/// cross-generation serve fails AEAD.
///
/// Layout (42 bytes for the v0.1 stamp):
///
/// ```text
/// "myne.v0.1|"                        10 bytes  (AAD prefix, § 5.2)
/// protocol_version                     1 byte   (caller's vault generation)
/// u16_be(13) || "chats-catalog"       15 bytes  (length-prefixed role)
/// account_number_hash                 16 bytes  (vault identity, § 9.3 offset 6)
/// ```
///
/// `account_number_hash` (NOT `items_key_id`) binds vault identity: the
/// catalog KEK derives directly from `root_key` via
/// `"myne.v0.1 chats-catalog-key"`, independent of the `itemsKey` lineage.
/// DISTINCT from the subkey role `"chats-catalog-key"` and from the per-file
/// role `"chats-blob"`.
///
/// The PREFIX follows the generation too (not just the version byte): `0x01`
/// stamps `"myne.v0.1|"`, `0x02` stamps `"myne.v0.2|"`. A v0.1-prefix/0x02-byte
/// (or v0.2-prefix/0x01-byte) hybrid matches nothing either generation seals,
/// so the two generations are separated at the AEAD layer, not just by the
/// magic. (The codecs validate the stamp before this builder is ever reached.)
pub fn aad_chats_catalog(account_number_hash: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_CHATS_CATALOG: &[u8] = b"chats-catalog";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len() + 1 + 2 + ROLE_STR_CHATS_CATALOG.len() + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_CHATS_CATALOG);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD encryption of a per-conversation AI chat
/// blob (`chats/<conversation-id-hex>`, `MYJ1`, myne-md/myne#675;
/// `protocol.md` § 9.24.3). Follows the [`aad_attachment_text_blob`]
/// per-entry pattern with the 16-byte conversation id in the per-entry
/// position. This builder stamps v0.1 ONLY; the v0.2 stamp lives in the
/// dedicated `*_v0_2` mirror.
///
/// Layout (55 bytes for the v0.1 stamp):
///
/// ```text
/// "myne.v0.1|"                        10 bytes  (AAD prefix, § 5.2)
/// protocol_version                     1 byte   (caller's vault generation)
/// u16_be(10) || "chats-blob"          12 bytes  (length-prefixed role)
/// conversation_id                     16 bytes  (the conversation UUIDv7, § 9.24)
/// account_number_hash                 16 bytes  (vault identity, § 9.3 offset 6)
/// ```
///
/// Binding both ids prevents substituting one conversation's blob for another
/// within the same vault (the per-blob-safety property that lets ONE KEK
/// serve every conversation file, the `MYE1` archetype) and porting a blob
/// across vaults at the AEAD layer. `account_number_hash` (NOT `items_key_id`)
/// binds vault identity: `chats_key` derives via
/// `"myne.v0.1 chats-key"`, independent of the `items_key` lineage. DISTINCT
/// from the subkey role `"chats-key"` and from the singleton role
/// `"chats-catalog"`.
///
/// Like [`aad_chats_catalog`], the PREFIX follows the generation: `0x01`
/// stamps `"myne.v0.1|"`, `0x02` stamps `"myne.v0.2|"`, so no hybrid AAD is
/// expressible through the codec path.
pub fn aad_chats_blob(account_number_hash: &[u8; 16], conversation_id: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_CHATS_BLOB: &[u8] = b"chats-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len()
            + 1
            + 2
            + ROLE_STR_CHATS_BLOB.len()
            + conversation_id.len()
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_CHATS_BLOB);
    aad.extend_from_slice(conversation_id);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Generic **v0.2** conversation-file AAD, the next-major mirror of
/// [`aad_chats_blob`], stamped with the v0.2 prefix + version. The migration
/// re-seals a conversation file by decoding under `aad_chats_blob` and
/// re-encoding under this (§10.4.1).
pub fn aad_chats_blob_v0_2(account_number_hash: &[u8; 16], conversation_id: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_CHATS_BLOB: &[u8] = b"chats-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len()
            + 1
            + 2
            + ROLE_STR_CHATS_BLOB.len()
            + conversation_id.len()
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_CHATS_BLOB);
    aad.extend_from_slice(conversation_id);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD encryption of the agent-memory catalog
/// singleton (`vault.agent-memory`, `MYN1`, myne-md/myne#697; `protocol.md`
/// § 9.25.2). Mirrors [`aad_chats_catalog`] exactly, with the role string
/// `"agent-memory-catalog"` (20 ASCII bytes, length-prefixed: 2-B BE length
/// plus the 20 role bytes, 22 total) and the 16-byte `account_number_hash`
/// binding the catalog to its specific vault. Total AAD length is 49 bytes
/// (`10 + 1 + 22 + 16`). As with the whole `root_key`-derived singleton
/// family, `items_key_id` is **not** bound: the catalog KEK derives directly
/// from `root_key` via `"myne.v0.1 agent-memory-catalog-key"` (§ 3.4),
/// independent of the `itemsKey` lineage. DISTINCT from the subkey roles
/// `"agent-memory-catalog-key"` / `"agent-memory-catalog-sync-id"` and from
/// the per-entry role `"agent-memory-blob"`.
pub fn aad_agent_memory_catalog(account_number_hash: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_AGENT_MEMORY_CATALOG: &[u8] = b"agent-memory-catalog";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len()
            + 1
            + 2
            + ROLE_STR_AGENT_MEMORY_CATALOG.len()
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_AGENT_MEMORY_CATALOG);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD seal of a per-entry agent-memory file
/// (`memories/<memory-id-hex>`, `MYX1`, myne-md/myne#697; `protocol.md`
/// § 9.26.3). Follows the [`aad_chats_blob`] per-entry pattern with the
/// 16-byte memory-entry id in the per-entry position.
///
/// Layout (62 bytes for the v0.1 stamp):
///
/// ```text
/// "myne.v0.1|"                        10 bytes  (AAD prefix, § 5.2)
/// protocol_version                     1 byte   (caller's vault generation)
/// u16_be(17) || "agent-memory-blob"   19 bytes  (length-prefixed role)
/// memory_entry_id                     16 bytes  (the entry UUIDv7, § 9.26)
/// account_number_hash                 16 bytes  (vault identity, § 9.3 offset 6)
/// ```
///
/// Binding both ids prevents substituting one entry's blob for another
/// within the same vault (the per-blob-safety property that lets ONE KEK
/// serve every entry file, the `MYE1` archetype) and porting a blob across
/// vaults at the AEAD layer. `account_number_hash` (NOT `items_key_id`)
/// binds vault identity: `agent_memory_key` derives via
/// `"myne.v0.1 agent-memory-key"`, independent of the `items_key` lineage.
/// DISTINCT from the subkey role `"agent-memory-key"` and from the singleton
/// role `"agent-memory-catalog"`.
pub fn aad_agent_memory_blob(
    account_number_hash: &[u8; 16],
    memory_entry_id: &[u8; 16],
) -> Vec<u8> {
    const ROLE_STR_AGENT_MEMORY_BLOB: &[u8] = b"agent-memory-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len()
            + 1
            + 2
            + ROLE_STR_AGENT_MEMORY_BLOB.len()
            + memory_entry_id.len()
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_AGENT_MEMORY_BLOB);
    aad.extend_from_slice(memory_entry_id);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Generic **v0.2** memory-entry AAD, the next-major mirror of
/// [`aad_agent_memory_blob`], stamped with the v0.2 prefix + version. The
/// migration re-seals a memory-entry file by decoding under
/// `aad_agent_memory_blob` and re-encoding under this (§10.4.1).
pub fn aad_agent_memory_blob_v0_2(
    account_number_hash: &[u8; 16],
    memory_entry_id: &[u8; 16],
) -> Vec<u8> {
    const ROLE_STR_AGENT_MEMORY_BLOB: &[u8] = b"agent-memory-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len()
            + 1
            + 2
            + ROLE_STR_AGENT_MEMORY_BLOB.len()
            + memory_entry_id.len()
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_AGENT_MEMORY_BLOB);
    aad.extend_from_slice(memory_entry_id);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD encryption of the agent-personality
/// singleton (`vault.personality`, `MYZ1`, myne-md/myne#697; `protocol.md`
/// § 9.27.2). Mirrors [`aad_prefs_blob`] exactly, with the role string
/// `"personality-blob"` (16 ASCII bytes, length-prefixed: 2-B BE length +
/// 16 = 18 bytes) and the 16-byte `account_number_hash` binding the blob to
/// its specific vault. Total AAD length: `10 + 1 + 18 + 16 = 45 bytes`. As
/// with the whole `root_key`-derived singleton family, `items_key_id` is
/// **not** bound: the personality KEK derives directly from `root_key` via
/// `"myne.v0.1 agent-personality-key"` (§ 3.4), independent of the
/// `itemsKey` lineage. DISTINCT from the subkey roles
/// `"agent-personality-key"` / `"agent-personality-sync-id"`.
pub fn aad_agent_personality_blob(account_number_hash: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_PERSONALITY_BLOB: &[u8] = b"personality-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len() + 1 + 2 + ROLE_STR_PERSONALITY_BLOB.len() + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_PERSONALITY_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad
}
/// Build the AAD bound into the AEAD seal of the vault membership field
/// (`vault.meta` §9.3.1, the account/vault split). The field is `NTV5`-only, so
/// this AAD is stamped with the **v0.2** prefix + version, mirroring
/// [`aad_prefs_blob`] in shape but under the v0.2 domain.
/// Build the AAD bound into the AEAD seal of the B2B **roster extension**
/// (b2b-identity-substrate, myne-md/myne#698 task 3; `vault.meta` §9.3.1
/// extension, NTV5 `reserved` byte `0x02`). Mirrors
/// [`aad_membership_blob`] with the role string `"membership-roster-blob"`
/// and the same 16-byte `account_number_hash` binding: the field stays
/// bound to its vault, so a roster copied from another vault fails AEAD
/// instead of silently regrouping. DISTINCT from `"membership-blob"` and
/// from `"person-keypair-blob"` (`person_key.rs`).
///
/// Layout (51 bytes):
///
/// ```text
/// "myne.v0.2|"                    10 bytes  (v0.2 AAD prefix, § 10.5)
/// 0x02                             1 byte   (protocol_version, § 9.3)
/// u16_be(22) || "membership-roster-blob"  24 bytes  (length-prefixed role, § 5.2)
/// account_number_hash             16 bytes  (vault identity binding, § 9.3 offset 6)
/// ```
pub fn aad_membership_roster_blob(account_number_hash: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_MEMBERSHIP_ROSTER_BLOB: &[u8] = b"membership-roster-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len()
            + 1
            + 2
            + ROLE_STR_MEMBERSHIP_ROSTER_BLOB.len()
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_MEMBERSHIP_ROSTER_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD seal of the vault membership field
/// (`vault.meta` §9.3.1, the account/vault split). The field is `NTV5`-only, so
/// this AAD is stamped with the **v0.2** prefix + version, mirroring
/// [`aad_prefs_blob`] in shape but under the v0.2 domain.
///
/// Layout (44 bytes):
///
/// ```text
/// "myne.v0.2|"                    10 bytes  (v0.2 AAD prefix, § 10.5)
/// 0x02                             1 byte   (protocol_version, § 9.3)
/// u16_be(15) || "membership-blob" 17 bytes  (length-prefixed role, § 5.2)
/// account_number_hash             16 bytes  (vault identity binding, § 9.3 offset 6)
/// ```
///
/// `account_number_hash` (NOT `items_key_id`) binds vault identity: the
/// membership field lives outside the `items_key` lineage, same rationale as
/// `aad_prefs_blob`. The KEK is `membership_key` (`SubkeyRole::MembershipKey`),
/// derived under the v0.2 context prefix.
pub fn aad_membership_blob(account_number_hash: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_MEMBERSHIP_BLOB: &[u8] = b"membership-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len() + 1 + 2 + ROLE_STR_MEMBERSHIP_BLOB.len() + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_MEMBERSHIP_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD seal of the vault's **person binding**
/// field (`vault.meta` §9.3.1 extension, myne-md/myne#768). The field records
/// which person identity a vault belongs to, so the identity-first first run can
/// show a vault under its person and a person's vaults can be enumerated.
///
/// `NTV5`-only, so stamped with the **v0.2** prefix + version like
/// [`aad_membership_blob`], whose shape it mirrors exactly. It binds
/// `account_number_hash` rather than `person_id_hash` for the same reason the
/// membership field does: the binding is to the VAULT's identity, so a
/// person-binding field copied from another vault fails AEAD rather than
/// silently re-labelling which person owns this vault. The sealed plaintext
/// carries the `person_id_hash`; the AAD carries the vault's salt binding.
///
/// The role string is DISTINCT from `"membership-blob"`, `"membership-roster-blob"`
/// and every person-keypair AAD: the person binding is a third, separate field
/// sealed under the same `membership_key`, and a role reused across fields
/// would let a swap between them verify.
///
/// Layout (44 bytes):
///
/// ```text
/// "myne.v0.2|"                        10 bytes  (v0.2 AAD prefix, § 10.5)
/// 0x02                                 1 byte   (protocol_version, § 9.3)
/// u16_be(19) || "person-binding-blob" 21 bytes  (length-prefixed role, § 5.2)
/// account_number_hash                 16 bytes  (vault identity binding)
/// ```
pub fn aad_person_binding_blob(account_number_hash: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_PERSON_BINDING_BLOB: &[u8] = b"person-binding-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len()
            + 1
            + 2
            + ROLE_STR_PERSON_BINDING_BLOB.len()
            + account_number_hash.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_PERSON_BINDING_BLOB);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// Build the AAD bound into the AEAD encryption of a pending-capture blob
/// (`captures/<capture-id>`, `MYK1`, MYND watch-capture; `protocol.md`
/// § 9.18.3). Unlike every other § 9 blob AAD, it binds NEITHER
/// `account_number_hash` NOR `items_key_id`: a pending capture is enqueued
/// while the vault is **locked** and is vault-agnostic (it drains into
/// whichever vault unlocks first). Instead it binds the per-entry `capture_id`
/// (the 16-byte UUIDv7 that is also the device-local queue filename), so a
/// tampered header `capture_id` fails AEAD rather than silently re-labelling
/// the entry. The binding is on the header id, not the filename: a sealed
/// entry copied to a second name still opens, and it is the reader that must
/// notice (§ 9.18.4).
///
/// Layout (49 bytes):
///
/// ```text
/// "myne.v0.1|"                          10 bytes  (AAD prefix, § 5.2)
/// 0x01                                   1 byte   (protocol_version, § 9.18.1)
/// u16_be(20) || "pending-capture-blob"  22 bytes  (length-prefixed role)
/// capture_id                            16 bytes  (per-entry UUIDv7, § 9.18.1)
/// ```
///
/// The blob has no `DeriveSubkey` role — its KEK is a device-local key held in
/// the OS keychain, NOT `root_key`-derived (the queue must survive while
/// `root_key` is unavailable; § 3.4). DISTINCT from every vault-scoped blob
/// role.
pub fn aad_capture_blob(capture_id: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_PENDING_CAPTURE_BLOB: &[u8] = b"pending-capture-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len() + 1 + 2 + ROLE_STR_PENDING_CAPTURE_BLOB.len() + capture_id.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_PENDING_CAPTURE_BLOB);
    aad.extend_from_slice(capture_id);
    aad
}

/// Build the AAD bound into the AEAD encryption of a share-import staging blob
/// (`MYF1`, § 9.20.3). Binds the per-entry `share_id`; a DISTINCT device-local
/// role from every vault-scoped blob AND from `pending-capture-blob`.
///
/// Layout (46 bytes):
///
/// ```text
/// "myne.v0.1|"                      10 bytes  (AAD prefix, § 5.2)
/// 0x01                               1 byte   (protocol_version, § 9.20.3)
/// u16_be(17) || "share-import-blob" 19 bytes  (length-prefixed role)
/// share_id                          16 bytes  (per-entry id, § 9.20.3)
/// ```
///
/// Like `aad_capture_blob`, no `DeriveSubkey` role — the KEK is a device-local
/// key held in the OS keychain / Android Keystore, NOT `root_key`-derived (the
/// queue must survive while `root_key` is unavailable; § 3.4).
pub fn aad_share_import_blob(share_id: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_SHARE_IMPORT_BLOB: &[u8] = b"share-import-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len() + 1 + 2 + ROLE_STR_SHARE_IMPORT_BLOB.len() + share_id.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_SHARE_IMPORT_BLOB);
    aad.extend_from_slice(share_id);
    aad
}

/// Build the AAD bound into the AEAD encryption of a sealed label blob
/// (`vault.label`, `MYL1`, § 9.22.3). A DISTINCT device-local role from every
/// vault-scoped blob AND from `pending-capture-blob` / `share-import-blob`.
///
/// Layout (45 bytes):
///
/// ```text
/// "myne.v0.1|"                     10 bytes  (AAD prefix, § 5.2)
/// 0x01                              1 byte   (protocol_version, § 9.22.1)
/// u16_be(16) || "vault-label-blob" 18 bytes  (length-prefixed role)
/// vault_id                         16 bytes  (the UUIDv7 naming vaults/<id>/)
/// ```
///
/// Like `aad_capture_blob` and `aad_share_import_blob`, no `DeriveSubkey` role:
/// the KEK is a device-local key held in the OS keychain, NOT `root_key`-derived
/// (§ 3.4). It derives from neither because the label must be readable while the
/// vault is LOCKED, and it must be destroyable on its own so that deleting one
/// vault erases exactly one name.
///
/// Unlike those two it is **not vault-agnostic**: it binds the 16-byte `VaultId`
/// of the directory the blob lives in, and the caller passes the id it EXPECTS
/// rather than the one the blob claims. That is what closes, structurally, the
/// copied-to-another-name gap § 9.18.3 and § 9.20.3 both have to leave to a
/// reader-side check.
pub fn aad_vault_label_blob(vault_id: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_VAULT_LABEL_BLOB: &[u8] = b"vault-label-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len() + 1 + 2 + ROLE_STR_VAULT_LABEL_BLOB.len() + vault_id.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_VAULT_LABEL_BLOB);
    aad.extend_from_slice(vault_id);
    aad
}

/// AAD for the device-local, PIN-sealed device signing key
/// (`<app_config_dir>/device-key.sealed`, rung 3 of the storage ladder,
/// `decisions/protocol/0759`).
///
/// Binds the envelope version and the whole KDF parameter set. The parameters are
/// already an input to the Argon2id derivation, so a rewritten `m_kib` derives a
/// different wrap key and fails the tag on its own; binding them here makes that a
/// stated property of the frame rather than a consequence of the derivation order,
/// and it is what "every encrypted blob carries a role AAD" asks for. This store
/// used to seal with a zero-length AAD, the tree's only production-shaped seal site
/// that did (myne-md/myne#938 review).
///
/// No vault id and no account hash: the file is device-scoped by design and
/// deliberately outlives every vault on the machine, so binding a vault would make
/// the one thing it must survive the thing that opens it.
pub fn aad_device_key_pin_store(envelope_version: u8, params: &crate::KdfParams) -> Vec<u8> {
    const ROLE_STR_DEVICE_KEY_PIN_STORE: &[u8] = b"device-key-pin-store";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len() + 1 + 2 + ROLE_STR_DEVICE_KEY_PIN_STORE.len() + 1 + 4 + 4 + 1 + 1,
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_DEVICE_KEY_PIN_STORE);
    aad.push(envelope_version);
    aad.extend_from_slice(&params.m_kib.to_be_bytes());
    aad.extend_from_slice(&params.t.to_be_bytes());
    aad.push(params.p);
    aad.push(params.argon2_version);
    aad
}

/// AAD for the device-local member vault-unlock credential store
/// (`vault.member-unlock`): the member's group and items keys plus their person
/// keypair sealed at rest under a member-chosen password, so a member vault
/// re-unlocks without the 24-word recovery phrase. A distinct device-local role
/// of its own (the phrase-sealed `person-member-key-store` sibling it was
/// originally told apart from is retired, `decisions/protocol/0763`). Binds the
/// vault id the reader expected AND the vault's account-number hash, so a store copied to
/// another vault name or re-labelled to another account does not open. v0.2
/// prefix, matching the person plane.
pub fn aad_person_member_unlock_store(
    vault_id: &[u8; 16],
    account_number_hash: &[u8; 16],
) -> Vec<u8> {
    const ROLE_STR_PERSON_MEMBER_UNLOCK_STORE: &[u8] = b"person-member-unlock-store";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len() + 1 + 2 + ROLE_STR_PERSON_MEMBER_UNLOCK_STORE.len() + 32,
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_PERSON_MEMBER_UNLOCK_STORE);
    aad.extend_from_slice(vault_id);
    aad.extend_from_slice(account_number_hash);
    aad
}

/// AAD for the device-local, vault-bound person-identity carrier
/// (the device-local carrier file `<app_config_dir>/person-vault-carriers/<vault_id_hex>.json`): the person keypair sealed at rest
/// under the owner `root_key`, so an `NTV6` owner-vault unlock installs the
/// person session without the recovery phrase. Binds the vault id the reader
/// expected AND the person id, so a carrier copied to another vault, or one for
/// a different person, does not open. v0.2 prefix, matching the person plane.
pub fn aad_person_vault_carrier(vault_id: &[u8; 16], person_id: &[u8; 16]) -> Vec<u8> {
    const ROLE_STR_PERSON_VAULT_CARRIER_BLOB: &[u8] = b"person-vault-carrier-blob";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len() + 1 + 2 + ROLE_STR_PERSON_VAULT_CARRIER_BLOB.len() + 32,
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, ROLE_STR_PERSON_VAULT_CARRIER_BLOB);
    aad.extend_from_slice(vault_id);
    aad.extend_from_slice(person_id);
    aad
}

/// Build the AAD bound into the AEAD encryption of a note's
/// plaintext under its per-note `item_key` (spec § 5.2 + § 6.2).
///
/// Layout (58 bytes for v0.1's hardcoded `content_type`):
///
/// ```text
/// "myne.v0.1|"             10 bytes  (AAD prefix, § 5.2)
/// 0x01                      1 byte   (protocol_version, § 9.3)
/// items_key_id             16 bytes
/// note_uuid                16 bytes
/// u16_be(13) || "text/markdown"  15 bytes  (length-prefixed UTF-8, § 5.2)
/// ```
///
/// `content_type` is **hardcoded** to `"text/markdown"` in v0.1 per
/// spec § 5.2 — encoder and decoder both bind the same constant, so
/// any future next-major attachment type would diverge at the AAD prefix
/// level rather than via a parameter on this v0.1 helper. v0.1 and
/// a later major version are forward-incompatible by design (§ 10).
pub fn aad_note_content_encrypt(items_key_id: &[u8; 16], note_uuid: &[u8; 16]) -> Vec<u8> {
    const CONTENT_TYPE: &[u8] = b"text/markdown";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_1.len() + 1 + items_key_id.len() + note_uuid.len() + 2 + CONTENT_TYPE.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    aad.extend_from_slice(items_key_id);
    aad.extend_from_slice(note_uuid);
    push_length_prefixed_u16_be(&mut aad, CONTENT_TYPE);
    aad
}

/// Build the AAD bound into the AEAD wrap of a per-note `item_key` under the
/// vault `itemsKey` for the **next-major `NC05` CRDT note-type**
/// (`docs/spec/protocol.md` § 5.2 next-major row; automerge-sync-migration).
///
/// Byte-identical **layout** to [`aad_note_item_key_wrap`] (prefix · version ·
/// items_key_id · note_uuid) but stamped with the next-major prefix
/// [`AAD_PREFIX_V0_2`] + version [`PROTOCOL_VERSION_V0_2`], so an `NC05` wrap
/// tag is domain-separated from a v0.1 `MY01` one and neither opens the other.
pub fn aad_nc05_item_key_wrap(items_key_id: &[u8; 16], note_uuid: &[u8; 16]) -> Vec<u8> {
    let mut aad =
        Vec::with_capacity(AAD_PREFIX_V0_2.len() + 1 + items_key_id.len() + note_uuid.len());
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    aad.extend_from_slice(items_key_id);
    aad.extend_from_slice(note_uuid);
    aad
}

/// Build the AAD bound into the AEAD encryption of an `NC05` note's **opaque
/// Automerge payload** under its per-note `item_key` (automerge-sync-migration).
///
/// Byte-identical **layout** to [`aad_note_content_encrypt`] — `content_type`
/// stays the hardcoded `"text/markdown"` (the 4-byte magic, not the AAD,
/// discriminates the CRDT codec from `MY01`) — but stamped with the next-major
/// prefix [`AAD_PREFIX_V0_2`] + version [`PROTOCOL_VERSION_V0_2`].
pub fn aad_nc05_content_encrypt(items_key_id: &[u8; 16], note_uuid: &[u8; 16]) -> Vec<u8> {
    const CONTENT_TYPE: &[u8] = b"text/markdown";
    let mut aad = Vec::with_capacity(
        AAD_PREFIX_V0_2.len() + 1 + items_key_id.len() + note_uuid.len() + 2 + CONTENT_TYPE.len(),
    );
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    aad.extend_from_slice(items_key_id);
    aad.extend_from_slice(note_uuid);
    push_length_prefixed_u16_be(&mut aad, CONTENT_TYPE);
    aad
}

/// Append `bytes` to `buf` prefixed by its length as a 2-byte
/// big-endian unsigned integer per `protocol.md` § 5.2's
/// length-prefix convention.
///
/// Writer-style on purpose: the length-and-bytes pair is emitted as a
/// single call so a buggy caller cannot write a length without the
/// payload (or vice versa). Single source of truth for every
/// length-prefixed AAD field in this crate.
///
/// Panics — in **every** build, debug and release — if
/// `bytes.len() > u16::MAX`. v0.1 inputs (role strings of 13 bytes;
/// `content_type`, hardcoded 13 bytes for `.myn` and a sniffed MIME
/// string for `MYA1`) are bounded well below this limit, so the branch
/// is unreachable in practice; it exists to catch a future caller that
/// would otherwise silently truncate via `as u16` and emit an AAD that
/// two different payloads share. It was a `debug_assert!` until the
/// registry-chokepoint audit (epic #249): a release-absent check is not
/// the protection this comment claimed, and one comparison per AAD
/// build is nothing beside XChaCha20-Poly1305 + SHA-256.
pub(crate) fn push_length_prefixed_u16_be(buf: &mut Vec<u8>, bytes: &[u8]) {
    assert!(
        bytes.len() <= u16::MAX as usize,
        "length-prefixed bytes longer than u16 length-prefix can encode",
    );
    buf.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
    buf.extend_from_slice(bytes);
}

/// Common AAD assembly. Length prefixes are encoded as **u16
/// big-endian** per `protocol.md` § 5.2.
fn build_wrap_aad(role: &[u8], kdf_params: &KdfParams) -> Vec<u8> {
    let kdf_canonical = serialize_kdf_params(kdf_params);

    let mut aad =
        Vec::with_capacity(AAD_PREFIX_V0_1.len() + 1 + 2 + role.len() + kdf_canonical.len());
    aad.extend_from_slice(AAD_PREFIX_V0_1);
    aad.push(PROTOCOL_VERSION_V0_1);
    push_length_prefixed_u16_be(&mut aad, role);
    aad.extend_from_slice(&kdf_canonical);
    aad
}

/// v0.2 mirror of [`build_wrap_aad`] — identical assembly under the next-major
/// prefix + version, so the wrap-AAD role-separation and KDF-param binding carry
/// into v0.2 unchanged (`spec/protocol.md` §10.4.1).
fn build_wrap_aad_v0_2(role: &[u8], kdf_params: &KdfParams) -> Vec<u8> {
    let kdf_canonical = serialize_kdf_params(kdf_params);

    let mut aad =
        Vec::with_capacity(AAD_PREFIX_V0_2.len() + 1 + 2 + role.len() + kdf_canonical.len());
    aad.extend_from_slice(AAD_PREFIX_V0_2);
    aad.push(PROTOCOL_VERSION_V0_2);
    push_length_prefixed_u16_be(&mut aad, role);
    aad.extend_from_slice(&kdf_canonical);
    aad
}

/// Encrypt `plaintext` under XChaCha20-Poly1305 with the CTX
/// commitment wrapper (spec § 5.1).
///
/// Returns `ciphertext || T'`, a single byte vector laid out exactly
/// as it lands on disk in `vault.meta` (e.g. § 9.3 offset 89's
/// `enc_root_key_password` field). The Poly1305 tag `T` is **not**
/// stored — only the 32-byte `T'` follows the ciphertext.
///
/// For a 32-byte plaintext (`root_key`) the output is exactly 64 bytes
/// (32 ciphertext + 32 commitment), matching spec § 9.3.
///
/// Failure mode: AAD longer than `u32::MAX` bytes — the `len(AD)[4 BE]`
/// field in the canonical CTX encoding cannot represent it. v0.1 AADs
/// are bounded at 37 bytes by [`aad_password_wrap`] / [`aad_recovery_wrap`],
/// so this is theoretically unreachable in practice.
pub fn aead_seal_ctx(
    key: &[u8; AEAD_KEY_LEN],
    nonce: &[u8; AEAD_NONCE_LEN],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, ProtocolError> {
    if aad.len() > u32::MAX as usize {
        return Err(ProtocolError::AeadFailure);
    }

    let mut chacha = XChaCha20::new(key.into(), nonce.into());

    // Block 0 (first 32 bytes): Poly1305 one-time key (RFC 8439 §2.6).
    // The remaining 32 bytes of block 0 are unused; we seek past them
    // before encrypting the plaintext (RFC 8439 §2.8 step 1 — the
    // counter is set to 1 for encryption).
    let mut poly_key = Zeroizing::new([0u8; 32]);
    chacha.apply_keystream(poly_key.as_mut_slice());
    chacha.seek(CHACHA20_BLOCK_SIZE);

    // Encrypt plaintext = ciphertext (XChaCha20 is a stream cipher;
    // encrypt and decrypt are the same XOR with the keystream).
    let mut ciphertext = plaintext.to_vec();
    chacha.apply_keystream(&mut ciphertext);

    // Compute Poly1305 MAC over (AAD || pad16 || ciphertext || pad16 ||
    // u64_le(len(AAD)) || u64_le(len(ciphertext))) per RFC 8439 §2.8.
    let poly_tag = poly1305_aead_mac(&poly_key, aad, &ciphertext);

    // CTX commitment T' = SHA-256(K || N || len(AD)[4 BE] || AD || T).
    let t_prime = ctx_canonical_hash(key, nonce, aad, &poly_tag);

    // Output: ciphertext || T'.
    let mut out = ciphertext;
    out.extend_from_slice(&t_prime);
    Ok(out)
}

/// Decrypt a CTX-wrapped XChaCha20-Poly1305 ciphertext.
///
/// `sealed` is the byte sequence produced by [`aead_seal_ctx`]:
/// `ciphertext || T'` where `T'` is the trailing 32-byte CTX
/// commitment. The function recomputes the Poly1305 tag over `(K, N,
/// AAD, ciphertext)`, derives `T'_expected`, and constant-time
/// compares against the supplied `T'`. On match, the ciphertext is
/// XOR-decrypted and returned in a [`Zeroizing`] wrapper.
///
/// Returns [`ProtocolError::AeadFailure`] for any of: short input
/// (less than 32 bytes), tag mismatch (wrong key, nonce, AAD, or
/// tampered ciphertext / `T'`), or AAD overflow. Per spec § 7.3 the
/// caller MUST NOT distinguish these cases to the user beyond
/// "phrase or vault is invalid".
pub fn aead_open_ctx(
    key: &[u8; AEAD_KEY_LEN],
    nonce: &[u8; AEAD_NONCE_LEN],
    sealed: &[u8],
    aad: &[u8],
) -> Result<Zeroizing<Vec<u8>>, ProtocolError> {
    if aad.len() > u32::MAX as usize {
        return Err(ProtocolError::AeadFailure);
    }
    if sealed.len() < CTX_COMMITMENT_TAG_LEN {
        return Err(ProtocolError::AeadFailure);
    }

    let split = sealed.len() - CTX_COMMITMENT_TAG_LEN;
    let ciphertext = &sealed[..split];
    let t_prime: &[u8; CTX_COMMITMENT_TAG_LEN] = sealed[split..]
        .try_into()
        .expect("trailing slice is exactly CTX_COMMITMENT_TAG_LEN by construction");

    let mut chacha = XChaCha20::new(key.into(), nonce.into());

    // Re-derive the Poly1305 one-time key.
    let mut poly_key = Zeroizing::new([0u8; 32]);
    chacha.apply_keystream(poly_key.as_mut_slice());
    chacha.seek(CHACHA20_BLOCK_SIZE);

    // Recompute T from (K, N, AAD, ciphertext).
    let poly_tag = poly1305_aead_mac(&poly_key, aad, ciphertext);

    // Recompute T'_expected and constant-time compare.
    let t_prime_expected = ctx_canonical_hash(key, nonce, aad, &poly_tag);
    if !bool::from(t_prime_expected.ct_eq(t_prime)) {
        return Err(ProtocolError::AeadFailure);
    }

    // Commitment verified ⇒ decrypt without re-checking Poly1305.
    let mut plaintext = Zeroizing::new(ciphertext.to_vec());
    chacha.apply_keystream(plaintext.as_mut_slice());
    Ok(plaintext)
}

/// Compute the Poly1305 AEAD MAC per RFC 8439 §2.8:
///
/// ```text
/// MAC = Poly1305(
///         key  = poly_key (32 bytes from XChaCha20 keystream block 0),
///         data = AAD || pad16(AAD)
///             || ciphertext || pad16(ciphertext)
///             || u64_le(len(AAD)) || u64_le(len(ciphertext))
///       )
/// ```
fn poly1305_aead_mac(poly_key: &[u8; 32], aad: &[u8], ciphertext: &[u8]) -> [u8; POLY1305_TAG_LEN] {
    let key = poly1305::Key::from_slice(poly_key);
    let mut mac = Poly1305::new(key);

    mac.update_padded(aad);
    mac.update_padded(ciphertext);

    let mut len_block = [0u8; 16];
    len_block[..8].copy_from_slice(&(aad.len() as u64).to_le_bytes());
    len_block[8..].copy_from_slice(&(ciphertext.len() as u64).to_le_bytes());
    let block = poly1305::Block::from_slice(&len_block);
    mac.update(core::slice::from_ref(block));

    let tag = mac.finalize();
    let mut out = [0u8; POLY1305_TAG_LEN];
    out.copy_from_slice(tag.as_slice());
    out
}

/// Canonical-encode `(K, N, AD, T)` per spec § 5.1.1 and hash with
/// SHA-256 to produce the CTX commitment tag `T'`:
///
/// ```text
/// T' = SHA-256( K[32] || N[24] || len(AD)[4 BE] || AD || T[16] )
/// ```
///
/// Length-prefixing AAD eliminates concatenation ambiguity per
/// Chan-Rogaway 2022 §3 (without it, an attacker could shift bytes
/// between the variable AAD region and an adjacent fixed region to
/// produce two distinct inputs with the same hash).
fn ctx_canonical_hash(
    key: &[u8; AEAD_KEY_LEN],
    nonce: &[u8; AEAD_NONCE_LEN],
    aad: &[u8],
    poly_tag: &[u8; POLY1305_TAG_LEN],
) -> [u8; CTX_COMMITMENT_TAG_LEN] {
    let mut h = Sha256::new();
    h.update(key);
    h.update(nonce);
    h.update((aad.len() as u32).to_be_bytes());
    h.update(aad);
    h.update(poly_tag);
    let result = h.finalize();
    let mut out = [0u8; CTX_COMMITMENT_TAG_LEN];
    out.copy_from_slice(&result);
    out
}

#[cfg(test)]
#[cfg_attr(coverage_nightly, coverage(off))]
#[path = "aead_tests.rs"]
mod tests;
