// SPDX-License-Identifier: AGPL-3.0-only
//! Device-local member vault-unlock credential store (`vault.member-unlock`).
//!
//! A B2B member holds no vault password: their access is the group key delivered
//! in the invite's sealed package. This store is **the only way in** on a member
//! device since myne-md/myne#938 task 12 retired `vault.member-key` (the
//! phrase-sealed sibling, `decisions/protocol/0606`), so it holds a device-local
//! credential the member chooses: a persistent device password, plus at most one
//! optional fast PIN/biometric slot via the quick-unlock wrap-key providers.
//!
//! What is sealed is the whole credential the phrase path installs at once:
//! `group_key (32) || items_key (32) || items_key_id (16) || group_key_epoch (8)
//! || person_id (16) || person keypair`. Bundling the keypair is what makes the
//! fast unlock complete the session the way the phrase does: the vault head must
//! be signed by the person keypair (`decisions/protocol/0603`) and that keypair
//! is otherwise sealed only under the phrase (`decisions/protocol/0612`), so a
//! credential that delivered only the vault keys would open the vault and leave
//! sync reporting `identity_locked`. The metadata travels INSIDE the sealed
//! payload rather than in the envelope so a tampered `person_id` /
//! `items_key_id` / `group_key_epoch` is an AEAD failure, not a silently
//! mis-installed session.
//!
//! Storage is device-local, under the vault root, never synced and never backed
//! up: a JSON envelope v2 with an optional `password` slot and an optional `fast`
//! slot. The password slot is an Argon2id KEK derived from the member's password
//! (`"myne.v0.2 argon2id-person-vault-member-unlock|"`, a per-device random salt
//! in the slot); the fast slot is `pin` or `biometric` through the same wrap-key
//! providers the owner quick-unlock uses (`PinProvider`,
//! `AppleBiometricProvider`). All slots bind the vault id and account-number
//! hash through `aad_person_member_unlock_store`. A wrong secret and a tampered
//! payload are the same AEAD failure (the §6.4 discipline); a wrong `vault_id` is
//! rejected against the reader's expected id, and a wrong `account_hash` scopes
//! the KEK so a store copied to another vault or account does not open.
//!
//! v1 files (one method in the envelope) are read unchanged and never rewritten
//! until an explicit write; every write produces v2. Setting a password keeps an
//! existing fast slot and setting a PIN or biometric keeps the password slot:
//! unchanged slots are copied raw, without re-deriving or re-sealing them. The
//! password is the persistent fallback; the fast slot is the optional layer, so
//! a wrong-PIN cap wipes only the fast slot when a password slot exists. A
//! member whose gate is missing (never set, or wiped with no password) re-joins
//! with a fresh invite rather than falling back to a phrase unlock.
//!
//! **Accepted exposure (same class as the vault-bound identity carrier).** The
//! credential opens the member's person identity, and because the identity is
//! vault-independent a leaked member-vault credential also exposes the person in
//! their other vaults. This mirrors the trade `decisions/protocol/0622` records
//! for the owner carrier; the decoupling is tracked as myne-md/myne#793.

use zeroize::Zeroizing;

use crate::vault_io::VaultIo;

/// Device-local file name, under the vault root.
pub const MEMBER_UNLOCK_STORE_FILE: &str = "vault.member-unlock";

/// The method a stored credential uses.
pub const METHOD_PASSWORD: &str = "password";
/// The method a stored credential uses.
pub const METHOD_PIN: &str = "pin";
/// The method a stored credential uses.
pub const METHOD_BIOMETRIC: &str = "biometric";

/// Envelope schema version written by this build.
const MEMBER_UNLOCK_STORE_VERSION: u64 = 2;
const MEMBER_UNLOCK_STORE_VERSION_V1: u64 = 1;

/// The opened member credential: what a member slot plus person session is built
/// from, delivered at once so a fast unlock is as complete as a phrase one.
pub struct MemberUnlockCredential {
    pub group_key: Zeroizing<[u8; 32]>,
    pub items_key: Zeroizing<[u8; 32]>,
    pub group_key_epoch: u64,
    pub items_key_id: [u8; 16],
    pub account_hash: [u8; 16],
    pub person_id: [u8; 16],
    pub pair: protocol::PersonKeyPair,
    /// The private-profile key for this `(person, vault)`, derived from the
    /// **gate of this store** rather than from the recovery phrase
    /// (myne-md/myne#938 task 12). Opening the member credential is the one
    /// moment the gate exists, so this is where the profile key comes from:
    /// `derive_person_vault_profile_key_from_gate(wrap_key, profile_id)`.
    pub profile_id: [u8; 16],
    pub profile_key: Zeroizing<[u8; 32]>,
}

/// The public (pre-decrypt) header fields, for the provider paths that need the
/// method and the stored salt before they can retrieve a wrap key.
pub struct MemberUnlockHeader {
    pub method: String,
    pub salt: [u8; 16],
}

/// The public status of the member unlock store: whether the persistent password
/// slot exists and which optional fast method is configured.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct MemberUnlockStatus {
    pub password: bool,
    pub fast: Option<String>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct MemberUnlockSlot {
    /// Present only on the fast slot (`"pin"` / `"biometric"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    method: Option<String>,
    /// The group-key epoch this slot's sealed keys belong to, in the CLEARTEXT
    /// header. Routing metadata rather than a secret, and the member-side trigger
    /// for adopting a rotation has to read it without the credential: since
    /// myne-md/myne#938 task 12 retired `vault.member-key`, this envelope is the
    /// only place that epoch lives on a member's device.
    ///
    /// `Option`, and absent rather than zero, because a store written before this
    /// field existed must read back as UNKNOWN. With `#[serde(default)]` on a `u64`
    /// it read back as `Some(0)`, and the reader it replaced answered `None` for a
    /// missing field: every pre-existing member device would have reported epoch 0
    /// against a vault at epoch >= 1 and taken the rotation-adoption path on its
    /// first cycle — a group-package fetch over the network plus a local re-key for
    /// a device that was not stale. An epoch is a positive `u64` (`protocol.md`
    /// §9.3.2), so `0` is unambiguously "absent" as well as unset
    /// (myne-md/myne#938 review).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    group_key_epoch: Option<u64>,
    /// The slot's random salt: Argon2id salt for the password slot, the PIN
    /// provider's `pin_salt`, or all-zero for biometric.
    salt_hex: String,
    nonce_hex: String,
    sealed_hex: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct MemberUnlockEnvelopeV2 {
    version: u64,
    vault_id_hex: String,
    account_hash_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    password: Option<MemberUnlockSlot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fast: Option<MemberUnlockSlot>,
}

#[derive(serde::Deserialize)]
struct MemberUnlockEnvelopeV1 {
    version: u64,
    vault_id_hex: String,
    account_hash_hex: String,
    method: String,
    #[serde(default)]
    group_key_epoch: Option<u64>,
    salt_hex: String,
    nonce_hex: String,
    sealed_hex: String,
}

#[derive(serde::Deserialize)]
struct VersionProbe {
    version: u64,
}

#[derive(Clone)]
struct StoredEnvelope {
    vault_id_hex: String,
    account_hash_hex: String,
    password: Option<MemberUnlockSlot>,
    fast: Option<MemberUnlockSlot>,
}

fn hex_lower(bytes: &[u8]) -> String {
    crate::account::person_identity::hex_lower(bytes)
}

/// Strict (`protocol::hex::decode_lower`): the envelope is this device's own
/// writer's output, so an uppercase id is a second identity (R1.2).
fn hex16(s: &str) -> Option<[u8; 16]> {
    protocol::hex::decode_lower(s)
}

fn hex_n(s: &str, n: usize) -> Option<Vec<u8>> {
    if s.len() != n * 2 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..n)
        .map(|i| u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok())
        .collect()
}

/// The sealed payload length: `group_key (32) || items_key (32) ||
/// items_key_id (16) || group_key_epoch (8) || person_id (16) || person keypair`.
fn payload_len() -> usize {
    32 + 32 + 16 + 8 + 16 + protocol::PERSON_PLAINTEXT_LEN
}

fn is_fast_method(method: &str) -> bool {
    method == METHOD_PIN || method == METHOD_BIOMETRIC
}

fn slot_parts_valid(slot: &MemberUnlockSlot) -> bool {
    hex_n(&slot.salt_hex, 16).is_some()
        && hex_n(&slot.nonce_hex, protocol::AEAD_NONCE_LEN).is_some()
        && hex_n(
            &slot.sealed_hex,
            payload_len() + protocol::CTX_COMMITMENT_TAG_LEN,
        )
        .is_some()
}

impl From<MemberUnlockEnvelopeV1> for StoredEnvelope {
    fn from(v1: MemberUnlockEnvelopeV1) -> Self {
        let slot = MemberUnlockSlot {
            method: None,
            group_key_epoch: v1.group_key_epoch,
            salt_hex: v1.salt_hex,
            nonce_hex: v1.nonce_hex,
            sealed_hex: v1.sealed_hex,
        };
        if v1.method == METHOD_PASSWORD {
            StoredEnvelope {
                vault_id_hex: v1.vault_id_hex,
                account_hash_hex: v1.account_hash_hex,
                password: Some(slot),
                fast: None,
            }
        } else {
            StoredEnvelope {
                vault_id_hex: v1.vault_id_hex,
                account_hash_hex: v1.account_hash_hex,
                password: None,
                fast: Some(MemberUnlockSlot {
                    method: Some(v1.method),
                    ..slot
                }),
            }
        }
    }
}

impl From<MemberUnlockEnvelopeV2> for StoredEnvelope {
    fn from(v2: MemberUnlockEnvelopeV2) -> Self {
        StoredEnvelope {
            vault_id_hex: v2.vault_id_hex,
            account_hash_hex: v2.account_hash_hex,
            password: v2.password,
            fast: v2.fast,
        }
    }
}

async fn read_envelope(io: &dyn VaultIo, vault_root: &std::path::Path) -> Option<StoredEnvelope> {
    let bytes = io
        .read(&vault_root.join(MEMBER_UNLOCK_STORE_FILE))
        .await
        .ok()?;
    let probe: VersionProbe = serde_json::from_slice(&bytes).ok()?;
    match probe.version {
        MEMBER_UNLOCK_STORE_VERSION_V1 => {
            let v1: MemberUnlockEnvelopeV1 = serde_json::from_slice(&bytes).ok()?;
            Some(v1.into())
        }
        MEMBER_UNLOCK_STORE_VERSION => {
            let v2: MemberUnlockEnvelopeV2 = serde_json::from_slice(&bytes).ok()?;
            Some(v2.into())
        }
        _ => None,
    }
}

async fn write_envelope(
    io: &dyn VaultIo,
    vault_root: &std::path::Path,
    env: StoredEnvelope,
) -> Result<(), ()> {
    let env = MemberUnlockEnvelopeV2 {
        version: MEMBER_UNLOCK_STORE_VERSION,
        vault_id_hex: env.vault_id_hex,
        account_hash_hex: env.account_hash_hex,
        password: env.password.map(|mut slot| {
            slot.method = None;
            slot
        }),
        fast: env.fast,
    };
    let bytes = serde_json::to_vec_pretty(&env).map_err(|_| ())?;
    io.write(
        &vault_root.join(MEMBER_UNLOCK_STORE_FILE),
        &bytes,
        crate::vault_io::WriteOpts::default(),
    )
    .await
    .map_err(|_| ())
}

/// The public status of this device's member credential: the persistent password
/// slot and the optional fast method, read without any secret.
pub async fn member_unlock_status(
    io: &dyn VaultIo,
    vault_root: &std::path::Path,
) -> MemberUnlockStatus {
    let Some(env) = read_envelope(io, vault_root).await else {
        return MemberUnlockStatus::default();
    };
    let password = env.password.as_ref().is_some_and(slot_parts_valid);
    let fast = env.fast.as_ref().and_then(|slot| {
        let method = slot.method.as_deref()?;
        if is_fast_method(method) && slot_parts_valid(slot) {
            Some(method.to_string())
        } else {
            None
        }
    });
    MemberUnlockStatus { password, fast }
}

/// Whether this device holds a member fast-unlock credential at all.
///
/// Since myne-md/myne#938 task 12 this is the ONLY thing that makes a vault a
/// member vault on this device: `vault.member-key` (the phrase-sealed sibling) is
/// retired, so the discriminator the unlock surface and the boot probe ask for is
/// "is there a member gate here", not "is there a phrase-sealed key file".
pub async fn member_unlock_store_exists(io: &dyn VaultIo, vault_root: &std::path::Path) -> bool {
    let status = member_unlock_status(io, vault_root).await;
    status.password || status.fast.is_some()
}

/// The newest group-key epoch this device's member slots were sealed at, read
/// WITHOUT the password (the epoch is cleartext routing metadata). `None` on an
/// absent or unparseable store, and on a store written before the field existed:
/// "unknown" keeps meaning "assume current", which is what the caller's
/// `local_epoch` fallback expects and what the reader this replaced answered.
pub async fn member_unlock_store_epoch(
    io: &dyn VaultIo,
    vault_root: &std::path::Path,
) -> Option<u64> {
    let env = read_envelope(io, vault_root).await?;
    let password_epoch = env.password.as_ref().and_then(|slot| slot.group_key_epoch);
    let fast_epoch = env.fast.as_ref().and_then(|slot| slot.group_key_epoch);
    password_epoch
        .into_iter()
        .chain(fast_epoch)
        .filter(|epoch| *epoch > 0)
        .max()
}

/// The public header for the provider paths, validating the expected vault id.
/// Prefers the fast slot; falls back to the password slot for a v1 password file
/// so the single-method reading is unchanged.
pub async fn member_unlock_header(
    io: &dyn VaultIo,
    vault_root: &std::path::Path,
    vault_id: &[u8; 16],
) -> Option<MemberUnlockHeader> {
    let env = read_envelope(io, vault_root).await?;
    if env.vault_id_hex != hex_lower(vault_id) {
        return None;
    }
    let (method, slot) = if let Some(fast) = env
        .fast
        .as_ref()
        .filter(|slot| slot.method.as_deref().is_some_and(is_fast_method))
    {
        (fast.method.clone().unwrap_or_default(), fast)
    } else {
        (METHOD_PASSWORD.to_string(), env.password.as_ref()?)
    };
    let salt_vec = hex_n(&slot.salt_hex, 16)?;
    let mut salt = [0u8; 16];
    salt.copy_from_slice(&salt_vec);
    Some(MemberUnlockHeader { method, salt })
}

/// Seal the credential payload under `wrap_key` into an untyped slot.
#[allow(clippy::too_many_arguments)]
fn seal_slot(
    vault_id: &[u8; 16],
    account_hash: &[u8; 16],
    salt: &[u8; 16],
    wrap_key: &[u8; 32],
    group_key_epoch: u64,
    items_key_id: &[u8; 16],
    person_id: &[u8; 16],
    group_key: &[u8; 32],
    items_key: &[u8; 32],
    pair: &protocol::PersonKeyPair,
) -> Result<MemberUnlockSlot, ()> {
    let mut nonce = [0u8; protocol::AEAD_NONCE_LEN];
    getrandom::getrandom(&mut nonce).map_err(|_| ())?;
    let pt = Zeroizing::new(pair.to_plaintext_bytes());
    let mut plaintext = Zeroizing::new(Vec::with_capacity(payload_len()));
    plaintext.extend_from_slice(group_key);
    plaintext.extend_from_slice(items_key);
    plaintext.extend_from_slice(items_key_id);
    plaintext.extend_from_slice(&group_key_epoch.to_le_bytes());
    plaintext.extend_from_slice(person_id);
    plaintext.extend_from_slice(&pt[..]);
    let aad = protocol::aad_person_member_unlock_store(vault_id, account_hash);
    let sealed = protocol::aead_seal_ctx(wrap_key, &nonce, &plaintext, &aad).map_err(|_| ())?;
    Ok(MemberUnlockSlot {
        method: None,
        group_key_epoch: Some(group_key_epoch),
        salt_hex: hex_lower(salt),
        nonce_hex: hex_lower(&nonce),
        sealed_hex: hex_lower(&sealed),
    })
}

/// Keep the sibling slot only when the existing file names this same vault and
/// account; otherwise a foreign/stale file must not donate its slot.
async fn preserved_slots(
    io: &dyn VaultIo,
    vault_root: &std::path::Path,
    vault_id: &[u8; 16],
    account_hash: &[u8; 16],
) -> (Option<MemberUnlockSlot>, Option<MemberUnlockSlot>) {
    match read_envelope(io, vault_root).await {
        Some(env)
            if env.vault_id_hex == hex_lower(vault_id)
                && env.account_hash_hex == hex_lower(account_hash) =>
        {
            (env.password, env.fast)
        }
        _ => (None, None),
    }
}

/// Open one slot with a caller-supplied `wrap_key`.
fn open_slot(
    env: &StoredEnvelope,
    slot: &MemberUnlockSlot,
    vault_id: &[u8; 16],
    wrap_key: &[u8; 32],
) -> Option<MemberUnlockCredential> {
    if env.vault_id_hex != hex_lower(vault_id) {
        return None;
    }
    let account_hash = hex16(&env.account_hash_hex)?;
    let nonce_vec = hex_n(&slot.nonce_hex, protocol::AEAD_NONCE_LEN)?;
    let mut nonce = [0u8; protocol::AEAD_NONCE_LEN];
    nonce.copy_from_slice(&nonce_vec);
    let sealed = hex_n(
        &slot.sealed_hex,
        payload_len() + protocol::CTX_COMMITMENT_TAG_LEN,
    )?;
    let aad = protocol::aad_person_member_unlock_store(vault_id, &account_hash);
    let plaintext = Zeroizing::new(protocol::aead_open_ctx(wrap_key, &nonce, &sealed, &aad).ok()?);
    if plaintext.len() != payload_len() {
        return None;
    }
    let mut group_key = Zeroizing::new([0u8; 32]);
    let mut items_key = Zeroizing::new([0u8; 32]);
    group_key.copy_from_slice(&plaintext[..32]);
    items_key.copy_from_slice(&plaintext[32..64]);
    let mut items_key_id = [0u8; 16];
    items_key_id.copy_from_slice(&plaintext[64..80]);
    let mut epoch_bytes = [0u8; 8];
    epoch_bytes.copy_from_slice(&plaintext[80..88]);
    let group_key_epoch = u64::from_le_bytes(epoch_bytes);
    let mut person_id = [0u8; 16];
    person_id.copy_from_slice(&plaintext[88..104]);
    let pair = protocol::PersonKeyPair::from_plaintext_bytes(
        <&[u8; protocol::PERSON_PLAINTEXT_LEN]>::try_from(&plaintext[104..]).ok()?,
    );
    let profile_id = protocol::person_profile_id(&person_id, &account_hash);
    let profile_key = protocol::derive_person_vault_profile_key_from_gate(wrap_key, &profile_id);
    Some(MemberUnlockCredential {
        group_key,
        items_key,
        group_key_epoch,
        items_key_id,
        account_hash,
        person_id,
        pair,
        profile_id,
        profile_key,
    })
}

/// Open the envelope's fast slot (or the sole v1 slot) with a caller-supplied
/// `wrap_key` (the provider path).
pub async fn read_member_unlock_with_wrap_key(
    io: &dyn VaultIo,
    vault_root: &std::path::Path,
    vault_id: &[u8; 16],
    wrap_key: &[u8; 32],
) -> Option<MemberUnlockCredential> {
    let env = read_envelope(io, vault_root).await?;
    if env.vault_id_hex != hex_lower(vault_id) {
        return None;
    }
    let slot = env.fast.as_ref().or(env.password.as_ref())?;
    open_slot(&env, slot, vault_id, wrap_key)
}

/// The wrap key this store is sealed under, returned so the caller can derive the
/// private-profile key from the same gate (myne-md/myne#938 task 12) without a
/// second Argon2id run.
pub type MemberUnlockGate = Zeroizing<[u8; 32]>;

/// Seal and write the member credential under a member-chosen **password**.
/// Best-effort at the caller: the writer is a convenience path. Any existing
/// fast slot is kept raw.
#[allow(clippy::too_many_arguments)]
pub async fn write_member_unlock_password(
    io: &dyn VaultIo,
    vault_root: &std::path::Path,
    vault_id: &[u8; 16],
    account_hash: &[u8; 16],
    group_key_epoch: u64,
    items_key_id: &[u8; 16],
    person_id: &[u8; 16],
    kdf_params: &protocol::KdfParams,
    password: &str,
    group_key: &[u8; 32],
    items_key: &[u8; 32],
    pair: &protocol::PersonKeyPair,
) -> Result<MemberUnlockGate, ()> {
    let mut salt = [0u8; 16];
    getrandom::getrandom(&mut salt).map_err(|_| ())?;
    write_member_unlock_password_with_salt(
        io,
        vault_root,
        vault_id,
        account_hash,
        group_key_epoch,
        items_key_id,
        person_id,
        kdf_params,
        password,
        &salt,
        group_key,
        items_key,
        pair,
    )
    .await
}

/// The same seal with a **caller-supplied salt**, for a RE-seal of an existing
/// store. Reusing the stored salt keeps the wrap key, and therefore the
/// gate-derived profile key, unchanged across a group-key rotation: a fresh salt
/// would re-key the profile and strand the person-private AI material the member
/// had already written under the old gate.
#[allow(clippy::too_many_arguments)]
pub async fn write_member_unlock_password_with_salt(
    io: &dyn VaultIo,
    vault_root: &std::path::Path,
    vault_id: &[u8; 16],
    account_hash: &[u8; 16],
    group_key_epoch: u64,
    items_key_id: &[u8; 16],
    person_id: &[u8; 16],
    kdf_params: &protocol::KdfParams,
    password: &str,
    salt: &[u8; 16],
    group_key: &[u8; 32],
    items_key: &[u8; 32],
    pair: &protocol::PersonKeyPair,
) -> Result<MemberUnlockGate, ()> {
    let key =
        protocol::derive_person_vault_member_unlock_key(password, salt, account_hash, kdf_params)
            .map_err(|_| ())?;
    let slot = seal_slot(
        vault_id,
        account_hash,
        salt,
        &key,
        group_key_epoch,
        items_key_id,
        person_id,
        group_key,
        items_key,
        pair,
    )?;
    let (_, fast) = preserved_slots(io, vault_root, vault_id, account_hash).await;
    write_envelope(
        io,
        vault_root,
        StoredEnvelope {
            vault_id_hex: hex_lower(vault_id),
            account_hash_hex: hex_lower(account_hash),
            password: Some(slot),
            fast,
        },
    )
    .await?;
    Ok(key)
}

/// Seal and write the member credential into the fast slot under a
/// provider-supplied **wrap key** (PIN / biometric). Any existing password slot
/// is kept raw. `salt` is the provider's `pin_salt` (all-zero for biometric).
#[allow(clippy::too_many_arguments)]
pub async fn write_member_unlock_provider(
    io: &dyn VaultIo,
    vault_root: &std::path::Path,
    vault_id: &[u8; 16],
    account_hash: &[u8; 16],
    method: &str,
    salt: &[u8; 16],
    wrap_key: &[u8; 32],
    group_key_epoch: u64,
    items_key_id: &[u8; 16],
    person_id: &[u8; 16],
    group_key: &[u8; 32],
    items_key: &[u8; 32],
    pair: &protocol::PersonKeyPair,
) -> Result<(), ()> {
    let mut slot = seal_slot(
        vault_id,
        account_hash,
        salt,
        wrap_key,
        group_key_epoch,
        items_key_id,
        person_id,
        group_key,
        items_key,
        pair,
    )?;
    slot.method = Some(method.to_string());
    let (password, _) = preserved_slots(io, vault_root, vault_id, account_hash).await;
    write_envelope(
        io,
        vault_root,
        StoredEnvelope {
            vault_id_hex: hex_lower(vault_id),
            account_hash_hex: hex_lower(account_hash),
            password,
            fast: Some(slot),
        },
    )
    .await
}

/// Drop only the fast slot while keeping the persistent password slot. Refuses
/// (`Err`) when no password slot exists, so this can never become a
/// credential-wide removal by another name. Returns `true` when a fast slot was
/// actually removed.
pub async fn clear_member_unlock_fast_slot(
    io: &dyn VaultIo,
    vault_root: &std::path::Path,
    vault_id: &[u8; 16],
) -> Result<bool, ()> {
    let env = read_envelope(io, vault_root).await.ok_or(())?;
    if env.vault_id_hex != hex_lower(vault_id) {
        return Err(());
    }
    let password = env
        .password
        .as_ref()
        .filter(|slot| slot_parts_valid(slot))
        .cloned()
        .ok_or(())?;
    if env.fast.is_none() {
        return Ok(false);
    }
    write_envelope(
        io,
        vault_root,
        StoredEnvelope {
            vault_id_hex: env.vault_id_hex,
            account_hash_hex: env.account_hash_hex,
            password: Some(password),
            fast: None,
        },
    )
    .await?;
    Ok(true)
}

/// Read and open the member credential with `password`. `None` on an absent
/// store, a wrong method/vault id, or any AEAD/parse failure (a wrong password is
/// indistinguishable from tampering, the §6.4 discipline).
pub async fn read_member_unlock_password(
    io: &dyn VaultIo,
    vault_root: &std::path::Path,
    vault_id: &[u8; 16],
    kdf_params: &protocol::KdfParams,
    password: &str,
) -> Option<MemberUnlockCredential> {
    let env = read_envelope(io, vault_root).await?;
    if env.vault_id_hex != hex_lower(vault_id) {
        return None;
    }
    let slot = env.password.as_ref()?;
    let account_hash = hex16(&env.account_hash_hex)?;
    let salt_vec = hex_n(&slot.salt_hex, 16)?;
    let mut salt = [0u8; 16];
    salt.copy_from_slice(&salt_vec);
    let key =
        protocol::derive_person_vault_member_unlock_key(password, &salt, &account_hash, kdf_params)
            .ok()?;
    open_slot(&env, slot, vault_id, &key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::ScopedTempDir;

    fn pair() -> protocol::PersonKeyPair {
        let seeds = protocol::kdf::expand_person_identity_key_seeds(&[7u8; 32]);
        protocol::PersonKeyPair::generate_raw(&seeds.kem, &seeds.ed25519, &seeds.mldsa)
    }

    fn read_json(root: &std::path::Path) -> serde_json::Value {
        let bytes = std::fs::read(root.join(MEMBER_UNLOCK_STORE_FILE)).expect("read store");
        serde_json::from_slice(&bytes).expect("parse store json")
    }

    fn write_json(root: &std::path::Path, value: &serde_json::Value) {
        std::fs::write(
            root.join(MEMBER_UNLOCK_STORE_FILE),
            serde_json::to_vec_pretty(value).expect("encode"),
        )
        .expect("write store json");
    }

    /// Turn a v2 single-slot JSON into the exact v1 envelope shape for a method.
    fn v2_to_v1(mut v2: serde_json::Value, slot_key: &str, method: &str) -> serde_json::Value {
        let slot = v2
            .get_mut(slot_key)
            .map(|v| v.take())
            .expect("slot to convert");
        let mut v1 = serde_json::Map::new();
        v1.insert("version".into(), serde_json::json!(1));
        v1.insert("vault_id_hex".into(), v2["vault_id_hex"].clone());
        v1.insert("account_hash_hex".into(), v2["account_hash_hex"].clone());
        v1.insert("method".into(), serde_json::json!(method));
        if let Some(epoch) = slot.get("group_key_epoch") {
            v1.insert("group_key_epoch".into(), epoch.clone());
        }
        v1.insert("salt_hex".into(), slot["salt_hex"].clone());
        v1.insert("nonce_hex".into(), slot["nonce_hex"].clone());
        v1.insert("sealed_hex".into(), slot["sealed_hex"].clone());
        serde_json::Value::Object(v1)
    }

    #[test]
    fn member_unlock_round_trips_and_refuses_wrong_secret_or_vault() {
        crate::test_support::block_on(async {
            let tmp = ScopedTempDir::new("member-unlock-store").expect("temp dir");
            let io = crate::vault_io::StdVaultIo;
            let root = tmp.path();
            let vault_id = [0x11u8; 16];
            let account_hash = [0x22u8; 16];
            let items_key_id = [0x33u8; 16];
            let person_id = [0x44u8; 16];
            let group_key = [0x55u8; 32];
            let items_key = [0x66u8; 32];
            let params = protocol::DEFAULT_V0_1_KDF_PARAMS;
            let p = pair();

            write_member_unlock_password(
                &io,
                root,
                &vault_id,
                &account_hash,
                7,
                &items_key_id,
                &person_id,
                &params,
                "correct horse battery staple",
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("write");

            assert_eq!(
                member_unlock_status(&io, root).await,
                MemberUnlockStatus {
                    password: true,
                    fast: None
                }
            );

            let opened = read_member_unlock_password(
                &io,
                root,
                &vault_id,
                &params,
                "correct horse battery staple",
            )
            .await
            .expect("open");
            assert_eq!(*opened.group_key, group_key);
            assert_eq!(*opened.items_key, items_key);
            assert_eq!(opened.group_key_epoch, 7);
            assert_eq!(opened.items_key_id, items_key_id);
            assert_eq!(opened.person_id, person_id);
            assert_eq!(opened.pair.fingerprint(), p.fingerprint());

            // A wrong password fails closed.
            assert!(
                read_member_unlock_password(&io, root, &vault_id, &params, "wrong password")
                    .await
                    .is_none()
            );
            // A wrong vault id (a store copied to another name) fails closed.
            assert!(read_member_unlock_password(
                &io,
                root,
                &[0x99u8; 16],
                &params,
                "correct horse battery staple"
            )
            .await
            .is_none());

            // The provider path adds a fast slot beside the password rather than
            // replacing it, and round-trips under its own wrap key.
            let salt = [0xABu8; 16];
            let wrap_key = [0xCDu8; 32];
            write_member_unlock_provider(
                &io,
                root,
                &vault_id,
                &account_hash,
                METHOD_PIN,
                &salt,
                &wrap_key,
                7,
                &items_key_id,
                &person_id,
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("write provider");
            assert_eq!(
                member_unlock_status(&io, root).await,
                MemberUnlockStatus {
                    password: true,
                    fast: Some(METHOD_PIN.to_string())
                }
            );
            assert!(
                read_member_unlock_password(
                    &io,
                    root,
                    &vault_id,
                    &params,
                    "correct horse battery staple"
                )
                .await
                .is_some(),
                "adding a PIN must keep the password slot"
            );
            assert_eq!(
                member_unlock_header(&io, root, &vault_id)
                    .await
                    .map(|h| (h.method, h.salt)),
                Some((METHOD_PIN.to_string(), salt))
            );
            let opened = read_member_unlock_with_wrap_key(&io, root, &vault_id, &wrap_key)
                .await
                .expect("open provider");
            assert_eq!(*opened.group_key, group_key);
            // A wrong wrap key fails closed.
            assert!(
                read_member_unlock_with_wrap_key(&io, root, &vault_id, &[0x00u8; 32])
                    .await
                    .is_none()
            );
        });
    }

    // v1 envelopes are read unchanged. Adding a PIN to a v1 password store keeps
    // the password slot raw (same salt, nonce and ciphertext) and writes v2.
    #[test]
    fn reads_a_v1_password_store_and_adds_a_pin_without_replacing_the_password() {
        crate::test_support::block_on(async {
            let tmp = ScopedTempDir::new("member-unlock-v1").expect("temp dir");
            let io = crate::vault_io::StdVaultIo;
            let root = tmp.path();
            let vault_id = [0x11u8; 16];
            let account_hash = [0x22u8; 16];
            let items_key_id = [0x33u8; 16];
            let person_id = [0x44u8; 16];
            let group_key = [0x55u8; 32];
            let items_key = [0x66u8; 32];
            let params = protocol::DEFAULT_V0_1_KDF_PARAMS;
            let p = pair();
            let password = "correct horse battery staple";

            write_member_unlock_password(
                &io,
                root,
                &vault_id,
                &account_hash,
                7,
                &items_key_id,
                &person_id,
                &params,
                password,
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("write v2");
            let v2 = read_json(root);
            let v1 = v2_to_v1(v2, "password", METHOD_PASSWORD);
            write_json(root, &v1);

            assert_eq!(
                member_unlock_status(&io, root).await,
                MemberUnlockStatus {
                    password: true,
                    fast: None
                }
            );
            assert!(
                read_member_unlock_password(&io, root, &vault_id, &params, password)
                    .await
                    .is_some(),
                "the v1 password file opens unchanged"
            );
            let password_slot = v1.clone();

            let pin_salt = [0xABu8; 16];
            let pin_wrap = [0xCDu8; 32];
            write_member_unlock_provider(
                &io,
                root,
                &vault_id,
                &account_hash,
                METHOD_PIN,
                &pin_salt,
                &pin_wrap,
                7,
                &items_key_id,
                &person_id,
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("add PIN to v1 password store");

            let upgraded = read_json(root);
            assert_eq!(upgraded["version"], 2);
            for field in ["salt_hex", "nonce_hex", "sealed_hex", "group_key_epoch"] {
                assert_eq!(
                    upgraded["password"][field], password_slot[field],
                    "the preserved password slot must be copied raw ({field})"
                );
            }
            assert_eq!(upgraded["fast"]["method"], METHOD_PIN);
            assert!(
                read_member_unlock_password(&io, root, &vault_id, &params, password)
                    .await
                    .is_some(),
                "the old password still opens after adding a PIN"
            );
            assert!(
                read_member_unlock_with_wrap_key(&io, root, &vault_id, &pin_wrap)
                    .await
                    .is_some(),
                "the new PIN opens too"
            );
        });
    }

    // A v1 PIN-only store that adds a password keeps its fast slot raw. A v1
    // PIN-only store has no password, so its status has no password fallback.
    #[test]
    fn reads_a_v1_pin_store_and_adds_a_password_without_replacing_the_pin() {
        crate::test_support::block_on(async {
            let tmp = ScopedTempDir::new("member-unlock-v1-pin").expect("temp dir");
            let io = crate::vault_io::StdVaultIo;
            let root = tmp.path();
            let vault_id = [0x12u8; 16];
            let account_hash = [0x23u8; 16];
            let items_key_id = [0x34u8; 16];
            let person_id = [0x45u8; 16];
            let group_key = [0x56u8; 32];
            let items_key = [0x67u8; 32];
            let params = protocol::DEFAULT_V0_1_KDF_PARAMS;
            let p = pair();
            let pin_salt = [0xBCu8; 16];
            let pin_wrap = [0xDEu8; 32];

            write_member_unlock_provider(
                &io,
                root,
                &vault_id,
                &account_hash,
                METHOD_PIN,
                &pin_salt,
                &pin_wrap,
                7,
                &items_key_id,
                &person_id,
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("write v2 PIN");
            let v2 = read_json(root);
            let v1 = v2_to_v1(v2, "fast", METHOD_PIN);
            write_json(root, &v1);

            assert_eq!(
                member_unlock_status(&io, root).await,
                MemberUnlockStatus {
                    password: false,
                    fast: Some(METHOD_PIN.to_string())
                }
            );
            let fast_slot = v1.clone();

            let password = "correct horse battery staple";
            write_member_unlock_password(
                &io,
                root,
                &vault_id,
                &account_hash,
                7,
                &items_key_id,
                &person_id,
                &params,
                password,
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("add password to v1 PIN store");

            let upgraded = read_json(root);
            assert_eq!(upgraded["version"], 2);
            for field in [
                "method",
                "salt_hex",
                "nonce_hex",
                "sealed_hex",
                "group_key_epoch",
            ] {
                assert_eq!(
                    upgraded["fast"][field], fast_slot[field],
                    "the preserved fast slot must be copied raw ({field})"
                );
            }
            assert_eq!(
                member_unlock_status(&io, root).await,
                MemberUnlockStatus {
                    password: true,
                    fast: Some(METHOD_PIN.to_string())
                }
            );
            assert!(
                read_member_unlock_with_wrap_key(&io, root, &vault_id, &pin_wrap)
                    .await
                    .is_some()
            );
            assert!(
                read_member_unlock_password(&io, root, &vault_id, &params, password)
                    .await
                    .is_some()
            );
        });
    }

    // Replacing one slot leaves the other byte-for-byte untouched: setting a new
    // password keeps the fast slot, and replacing PIN with biometric keeps the
    // password slot.
    #[test]
    fn replacing_each_slot_copies_the_other_slot_raw() {
        crate::test_support::block_on(async {
            let tmp = ScopedTempDir::new("member-unlock-copy-raw").expect("temp dir");
            let io = crate::vault_io::StdVaultIo;
            let root = tmp.path();
            let vault_id = [0x13u8; 16];
            let account_hash = [0x24u8; 16];
            let items_key_id = [0x35u8; 16];
            let person_id = [0x46u8; 16];
            let group_key = [0x57u8; 32];
            let items_key = [0x68u8; 32];
            let params = protocol::DEFAULT_V0_1_KDF_PARAMS;
            let p = pair();

            write_member_unlock_password(
                &io,
                root,
                &vault_id,
                &account_hash,
                7,
                &items_key_id,
                &person_id,
                &params,
                "first password value",
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("password");
            write_member_unlock_provider(
                &io,
                root,
                &vault_id,
                &account_hash,
                METHOD_PIN,
                &[0xBCu8; 16],
                &[0xDEu8; 32],
                7,
                &items_key_id,
                &person_id,
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("pin");
            let before = read_json(root);
            let fast_before = before["fast"].clone();

            write_member_unlock_password(
                &io,
                root,
                &vault_id,
                &account_hash,
                7,
                &items_key_id,
                &person_id,
                &params,
                "second password value",
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("new password");
            let after_password = read_json(root);
            assert_eq!(
                after_password["fast"], fast_before,
                "setting a password must copy an existing fast slot raw"
            );
            assert!(
                read_member_unlock_password(&io, root, &vault_id, &params, "first password value")
                    .await
                    .is_none(),
                "the old password was replaced"
            );
            assert!(read_member_unlock_password(
                &io,
                root,
                &vault_id,
                &params,
                "second password value"
            )
            .await
            .is_some());
            let password_before_fast = after_password["password"].clone();

            write_member_unlock_provider(
                &io,
                root,
                &vault_id,
                &account_hash,
                METHOD_BIOMETRIC,
                &[0u8; 16],
                &[0xEFu8; 32],
                7,
                &items_key_id,
                &person_id,
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("biometric");
            let after_fast = read_json(root);
            assert_eq!(
                after_fast["password"], password_before_fast,
                "setting a fast method must copy the password slot raw"
            );
            assert_eq!(after_fast["fast"]["method"], METHOD_BIOMETRIC);
        });
    }

    // Each slot carries its own cleartext epoch. Repairing one at a rotation
    // leaves the sibling stale, its own epoch is still readable, and repairing
    // the sibling copies the repaired slot raw.
    #[test]
    fn each_slot_carries_its_epoch_and_a_repair_keeps_the_sibling_stale_until_used() {
        crate::test_support::block_on(async {
            let tmp = ScopedTempDir::new("member-unlock-epochs").expect("temp dir");
            let io = crate::vault_io::StdVaultIo;
            let root = tmp.path();
            let vault_id = [0x14u8; 16];
            let account_hash = [0x25u8; 16];
            let items_key_id = [0x36u8; 16];
            let person_id = [0x47u8; 16];
            let old_group = [0x58u8; 32];
            let old_items = [0x69u8; 32];
            let new_group = [0x59u8; 32];
            let new_items = [0x6Au8; 32];
            let params = protocol::DEFAULT_V0_1_KDF_PARAMS;
            let p = pair();
            let pin_salt = [0xBCu8; 16];
            let pin_wrap = [0xDEu8; 32];

            write_member_unlock_password(
                &io,
                root,
                &vault_id,
                &account_hash,
                1,
                &items_key_id,
                &person_id,
                &params,
                "correct horse battery staple",
                &old_group,
                &old_items,
                &p,
            )
            .await
            .expect("password at epoch 1");
            write_member_unlock_provider(
                &io,
                root,
                &vault_id,
                &account_hash,
                METHOD_PIN,
                &pin_salt,
                &pin_wrap,
                1,
                &items_key_id,
                &person_id,
                &old_group,
                &old_items,
                &p,
            )
            .await
            .expect("pin at epoch 1");

            // A PIN unlock repairs only its own slot to epoch 2.
            write_member_unlock_provider(
                &io,
                root,
                &vault_id,
                &account_hash,
                METHOD_PIN,
                &pin_salt,
                &pin_wrap,
                2,
                &items_key_id,
                &person_id,
                &new_group,
                &new_items,
                &p,
            )
            .await
            .expect("repair pin");
            assert_eq!(member_unlock_store_epoch(&io, root).await, Some(2));
            let repaired_pin = read_member_unlock_with_wrap_key(&io, root, &vault_id, &pin_wrap)
                .await
                .expect("pin opens");
            assert_eq!(repaired_pin.group_key_epoch, 2);
            assert_eq!(*repaired_pin.items_key, new_items);
            let still_stale_password = read_member_unlock_password(
                &io,
                root,
                &vault_id,
                &params,
                "correct horse battery staple",
            )
            .await
            .expect("password still opens at its old epoch");
            assert_eq!(
                still_stale_password.group_key_epoch, 1,
                "the sibling slot is not silently bumped when the other is repaired"
            );
            assert_eq!(*still_stale_password.items_key, old_items);

            let before_sibling_repair = read_json(root);
            write_member_unlock_password(
                &io,
                root,
                &vault_id,
                &account_hash,
                2,
                &items_key_id,
                &person_id,
                &params,
                "correct horse battery staple",
                &new_group,
                &new_items,
                &p,
            )
            .await
            .expect("repair password at epoch 2");
            let after_sibling_repair = read_json(root);
            assert_eq!(
                after_sibling_repair["fast"], before_sibling_repair["fast"],
                "repairing the password slot copies the already-current fast slot raw"
            );
            let repaired_password = read_member_unlock_password(
                &io,
                root,
                &vault_id,
                &params,
                "correct horse battery staple",
            )
            .await
            .expect("password opens");
            assert_eq!(repaired_password.group_key_epoch, 2);
            assert_eq!(*repaired_password.items_key, new_items);
        });
    }

    #[test]
    fn clearing_the_fast_slot_keeps_the_password_and_refuses_without_one() {
        crate::test_support::block_on(async {
            let tmp = ScopedTempDir::new("member-unlock-clear-fast").expect("temp dir");
            let io = crate::vault_io::StdVaultIo;
            let root = tmp.path();
            let vault_id = [0x15u8; 16];
            let account_hash = [0x26u8; 16];
            let items_key_id = [0x37u8; 16];
            let person_id = [0x48u8; 16];
            let group_key = [0x5Au8; 32];
            let items_key = [0x6Bu8; 32];
            let params = protocol::DEFAULT_V0_1_KDF_PARAMS;
            let p = pair();

            write_member_unlock_password(
                &io,
                root,
                &vault_id,
                &account_hash,
                7,
                &items_key_id,
                &person_id,
                &params,
                "correct horse battery staple",
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("password");
            write_member_unlock_provider(
                &io,
                root,
                &vault_id,
                &account_hash,
                METHOD_PIN,
                &[0xBCu8; 16],
                &[0xDEu8; 32],
                7,
                &items_key_id,
                &person_id,
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("pin");
            assert!(clear_member_unlock_fast_slot(&io, root, &vault_id)
                .await
                .expect("clear fast"));
            assert_eq!(
                member_unlock_status(&io, root).await,
                MemberUnlockStatus {
                    password: true,
                    fast: None
                }
            );
            assert!(
                read_member_unlock_password(
                    &io,
                    root,
                    &vault_id,
                    &params,
                    "correct horse battery staple"
                )
                .await
                .is_some(),
                "clearing the fast slot keeps the password credential"
            );
            assert!(!clear_member_unlock_fast_slot(&io, root, &vault_id)
                .await
                .expect("second clear is a no-op"));

            // A fast-only store has no password to keep, so the fast-only removal
            // is refused rather than leaving a credential-less file behind.
            let fast_only = ScopedTempDir::new("member-unlock-clear-fast-only").expect("temp dir");
            write_member_unlock_provider(
                &io,
                fast_only.path(),
                &vault_id,
                &account_hash,
                METHOD_PIN,
                &[0xBCu8; 16],
                &[0xDEu8; 32],
                7,
                &items_key_id,
                &person_id,
                &group_key,
                &items_key,
                &p,
            )
            .await
            .expect("fast only");
            assert!(
                clear_member_unlock_fast_slot(&io, fast_only.path(), &vault_id)
                    .await
                    .is_err()
            );
            assert_eq!(
                member_unlock_status(&io, fast_only.path()).await,
                MemberUnlockStatus {
                    password: false,
                    fast: Some(METHOD_PIN.to_string())
                }
            );
        });
    }
}
