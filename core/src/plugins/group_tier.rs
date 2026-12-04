// SPDX-License-Identifier: AGPL-3.0-only

//! The group-tier keyspace handshake shared by the member-writable singleton
//! families (`vault.device-bindings`, `vault.member-names`).
//!
//! Both families are a group-sealed map at the vault root: the KEK is a
//! [`GroupRole`] subkey, the AAD binds the vault's 16-byte account binding and the
//! live group epoch, and the sync plane addresses the blob by a 16-byte
//! discriminator truncated from ANOTHER group subkey. Written twice, that handshake
//! was two chances to derive a different key from the same `vault.meta`, which is
//! the defect class `myne-md/myne#436` records for the themes phase.
//!
//! So the handshake lives here once, and each family keeps only what is genuinely
//! its own: the role it derives under, its file name, its codec, its closed error
//! type, and its prose. A family module is now a named wrapper per function, which
//! is where the "under WHICH role, and why" sentence belongs — the role string is
//! still written whole at exactly one call site per family.
//!
//! ## What is deliberately NOT here
//!
//! - **The per-family `write_mutex`.** Each family serialises its own
//!   read-modify-write, and sharing one lock across two blobs would couple two
//!   independent writers for no gain.
//! - **The store's read/write/merge bodies.** They differ in their closed error
//!   type, in the `OpenOutcome` arms they map, and in one real policy difference: the
//!   device-binding merge has a refusal (one device under two people at the same
//!   version) and the member-names merge has none, because a name row's tie is
//!   settled by its own signature. Sharing those bodies would need a trait over the
//!   row, the map and the error — a parameter bag that hides the refusal at the call
//!   site, which is the thing this module exists to avoid.
//!
//! ## Target independence
//!
//! Nothing here touches a session, a host or the person plane: `protocol`, `VaultIo`
//! and `vault.meta` as bytes. That is what lets the sync orchestrator (which
//! compiles for `wasm32`) call in without pulling a `#[cfg(not(target_arch =
//! "wasm32"))]` item into the browser build (`core/AGENTS.md`, `E0433`).

use crate::io_failure_kind::IoFailureKind;
use crate::vault_io::VaultIo;
use protocol::aead::AEAD_KEY_LEN;
use protocol::{GroupKey, GroupRole};
use std::path::Path;
use zeroize::Zeroizing;

/// One family's KEK and the two values its seal binds, ready to hand to a store
/// entry point. Borrowed, because the store never owns the key.
pub struct GroupTierKey<'a> {
    /// `derive_group_subkey_v0_2(group_key, <family role>)`.
    pub key: &'a [u8; AEAD_KEY_LEN],
    /// The vault's 16-byte account binding, from `vault.meta`: the account-number
    /// hash on a migrated vault, the vault's namespace id on a born-`NTV7` one. The
    /// AAD binds the bytes, not the meaning, which is why the field is named for the
    /// binding rather than for one of its sources.
    pub account_number_hash: &'a [u8; 16],
    /// The vault's live group-key epoch. It rides the AAD, so a blob sealed in a
    /// retired epoch fails the AEAD rather than being read under a key that no
    /// longer applies.
    pub group_key_epoch: u64,
}

/// The owned form: the derived key plus the two bindings, resolved from a
/// group-held session and `vault.meta`.
pub struct ResolvedGroupTier {
    /// The family's KEK, zeroized on drop.
    pub key: Zeroizing<[u8; AEAD_KEY_LEN]>,
    /// The vault's 16-byte account binding.
    pub account_number_hash: [u8; 16],
    /// The vault's live group-key epoch.
    pub group_key_epoch: u64,
}

impl ResolvedGroupTier {
    /// The borrow a store entry point takes.
    pub fn borrow(&self) -> GroupTierKey<'_> {
        GroupTierKey {
            key: &self.key,
            account_number_hash: &self.account_number_hash,
            group_key_epoch: self.group_key_epoch,
        }
    }
}

/// The handshake's closed failure surface. Each family maps it into its own error
/// enum, so the two arms stay visible in the family's own vocabulary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupTierError {
    /// `vault.meta` could not be read at all.
    Io(IoFailureKind),
    /// The frame carries no B2B tail, so the vault has no group tier and this
    /// family does not exist in it.
    NotASharedVault,
}

/// Derive a family's KEK and pair it with the two bindings the seal needs, for a
/// caller that ALREADY holds the epoch and the account binding.
///
/// The split is deliberate: a caller that has just parsed `vault.meta` for another
/// purpose must use this rather than read the file again, because two reads could
/// observe different bytes. [`resolve_group_tier`] is the reader for a caller that
/// does not have the pair yet.
pub fn derive_group_tier(
    group_key: &[u8; AEAD_KEY_LEN],
    account_number_hash: [u8; 16],
    group_key_epoch: u64,
    role: GroupRole,
) -> ResolvedGroupTier {
    let key = protocol::derive_group_subkey_v0_2(&GroupKey::new(*group_key), role);
    ResolvedGroupTier {
        key,
        account_number_hash,
        group_key_epoch,
    }
}

/// Resolve a family's keyspace from the raw group key and `vault.meta`, returning
/// the parsed meta with it. The meta is read ONCE, so the account binding and the
/// epoch cannot come from two different reads.
///
/// **Both tail generations are read, through `parse_b2b_tail_any`.** `NTV7` carries
/// the `NTV6` tail byte for byte (`PersonWrappedVaultMeta::as_ntv6_tail`), so a
/// person-born vault has exactly the tier these families are sealed under; parsing
/// only `NTV6` answered `NotASharedVault` for the one generation that is born with
/// the group tier.
///
/// The parsed meta is returned rather than dropped because one caller needs the
/// signed roster envelope as well (the attribution partition verifies a row's
/// signature against it), and it must be the envelope from THIS read: one read, one
/// account binding, one epoch, one envelope.
pub async fn resolve_group_tier(
    io: &dyn VaultIo,
    group_key: &[u8; AEAD_KEY_LEN],
    vault_dir: &Path,
    role: GroupRole,
) -> Result<(ResolvedGroupTier, protocol::B2bVaultMeta), GroupTierError> {
    let bytes = io
        .read(&vault_dir.join("vault.meta"))
        .await
        .map_err(GroupTierError::Io)?;
    let b2b = protocol::parse_b2b_tail_any(&bytes).map_err(|_| GroupTierError::NotASharedVault)?;
    let resolved = derive_group_tier(
        group_key,
        b2b.base.account_number_hash,
        b2b.group_key_epoch,
        role,
    );
    Ok((resolved, b2b))
}

/// A family's reserved 16-byte sync-plane blob id: `DeriveGroupSubkey(group_key,
/// role)[0..16]` (`protocol.md` §3.4).
///
/// Group-derived rather than root-derived, which is what lets a member address the
/// same blob the owner wrote; it therefore rotates with the group key on member
/// removal. The role string is spelled in `protocol` and must never be re-spelled
/// here: a truncated derivation would leak key material to the sync plane.
pub fn sync_id_for_group(group_key: &[u8; AEAD_KEY_LEN], role: GroupRole) -> [u8; 16] {
    let sub = protocol::derive_group_subkey_v0_2(&GroupKey::new(*group_key), role);
    let mut id = [0u8; 16];
    id.copy_from_slice(&sub[..16]);
    id
}

/// The newest LOCAL copy of a family's blob that DECODES, raw bytes. `None` when the
/// file is absent or no copy opens.
///
/// "That decodes", not "the newest that parses a header": on the web container a
/// torn slot can carry a valid header over a torn payload, and handing those bytes to
/// the push would publish an EMPTY map to every peer (myne#301, the shape that wiped
/// `vault.themes`). The sync phase is the only caller; the store's own read
/// additionally sweeps the superseded slots once a survivor is proven.
///
/// `verified` is the family's own decode, run against this family's key and AAD: the
/// reader picks the copy, the codec decides what "opens" means.
pub async fn read_verified_bytes(
    io: &dyn VaultIo,
    vault_dir: &Path,
    file: &str,
    verified: impl Fn(&[u8]) -> bool,
) -> Option<Vec<u8>> {
    let candidates = io.read_candidates(&vault_dir.join(file)).await.ok()?;
    candidates.into_iter().find(|bytes| verified(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{block_on, ScopedTempDir};
    use crate::vault_io::test_io::MemoryVaultIo;

    const GROUP: [u8; AEAD_KEY_LEN] = [0x5a; AEAD_KEY_LEN];

    fn group_id(role: GroupRole) -> [u8; 16] {
        let sub = protocol::derive_group_subkey_v0_2(&GroupKey::new(GROUP), role);
        let mut id = [0u8; 16];
        id.copy_from_slice(&sub[..16]);
        id
    }

    /// The two roles the handshake is driven with derive DIFFERENT keys and
    /// DIFFERENT ids, and neither id leaks the KEK: this is the property the shared
    /// function has to keep now that one body serves both families.
    #[test]
    fn the_two_family_roles_stay_distinct() {
        let names = derive_group_tier(&GROUP, [1u8; 16], 3, GroupRole::MemberNamesKey);
        let bindings = derive_group_tier(&GROUP, [1u8; 16], 3, GroupRole::DeviceBindingKey);
        assert_ne!(names.key.as_slice(), bindings.key.as_slice());
        assert_ne!(
            sync_id_for_group(&GROUP, GroupRole::MemberNamesSyncId),
            sync_id_for_group(&GROUP, GroupRole::DeviceBindingSyncId)
        );
        assert_eq!(
            sync_id_for_group(&GROUP, GroupRole::MemberNamesSyncId),
            group_id(GroupRole::MemberNamesSyncId)
        );
        assert_ne!(
            sync_id_for_group(&GROUP, GroupRole::MemberNamesSyncId),
            names.key[..16]
        );
    }

    /// The borrow carries exactly the derived key and the two bindings it was
    /// resolved with, so a seal cannot pick up a stale epoch.
    #[test]
    fn the_borrow_carries_the_derivation_and_its_bindings() {
        let resolved = derive_group_tier(&GROUP, [7u8; 16], 9, GroupRole::DeviceBindingKey);
        let borrowed = resolved.borrow();
        assert_eq!(borrowed.key, &resolved.key[..]);
        assert_eq!(borrowed.account_number_hash, &[7u8; 16]);
        assert_eq!(borrowed.group_key_epoch, 9);
    }

    /// A frame with no group tail is `NotASharedVault`, and a read failure is `Io`:
    /// the two arms a family maps into its own enum, kept distinct here so a family
    /// cannot accidentally report a missing file as a pre-B2B vault.
    #[test]
    fn a_frame_without_a_tail_is_refused_and_an_absent_file_is_io() {
        let dir = std::path::Path::new("/vault");
        let io = MemoryVaultIo::with_file(
            dir.join("vault.meta"),
            protocol::serialize_vault_meta(&protocol::VaultMeta {
                account_number_hash: [0x11; 16],
                kdf_params: crate::test_support::FAST_TEST_KDF,
                random_salt_password: [1u8; 16],
                random_salt_recovery: [2u8; 16],
                nonce_password_wrap: [3u8; 24],
                enc_root_key_password: [4u8; 64],
                nonce_recovery_wrap: [5u8; 24],
                enc_root_key_recovery: [6u8; 64],
                items_key_id: [7u8; 16],
                items_key_nonce: [8u8; 24],
                enc_items_key: [9u8; 64],
                membership: None,
                person_binding: None,
            })
            .to_vec(),
        );
        let err = block_on(resolve_group_tier(
            &io,
            &GROUP,
            dir,
            GroupRole::MemberNamesKey,
        ))
        .err()
        .expect("a v0.1 vault has no group tier");
        assert_eq!(err, GroupTierError::NotASharedVault);

        let empty = MemoryVaultIo::default();
        let err = block_on(resolve_group_tier(
            &empty,
            &GROUP,
            dir,
            GroupRole::MemberNamesKey,
        ))
        .err()
        .expect("no vault.meta is an IO failure");
        assert!(matches!(err, GroupTierError::Io(_)));
    }

    /// The verified reader takes the first copy the family's own decode opens, and
    /// `None` when no copy opens: the torn-slot rule, driven through the shared body.
    #[test]
    fn the_verified_reader_picks_the_first_copy_that_opens() {
        let dir = ScopedTempDir::new("group-tier").unwrap();
        let io = crate::vault_io::StdVaultIo;
        block_on(io.write(
            &dir.path().join("vault.family"),
            b"torn",
            crate::vault_io::WriteOpts::default(),
        ))
        .expect("write");
        // Without superseded slots the reader sees one candidate: a decode that
        // refuses it yields `None` rather than an empty payload.
        assert_eq!(
            block_on(read_verified_bytes(&io, dir.path(), "vault.family", |_| {
                false
            })),
            None
        );
        assert_eq!(
            block_on(read_verified_bytes(&io, dir.path(), "vault.family", |b| {
                b == b"torn"
            })),
            Some(b"torn".to_vec())
        );
    }
}
