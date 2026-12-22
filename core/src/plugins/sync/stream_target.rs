// SPDX-License-Identifier: AGPL-3.0-only
//! The credential and vault scope a sync request or live stream addresses.
//!
//! Both the sync cycle and the two long-lived stream listeners used to resolve
//! "which token and which vault namespace" independently. They drifted on a
//! person-born vault: the cycle addressed the published namespace with the
//! person token while `/sync/awareness` and `/sync/poke` kept using the
//! per-vault token or the person's own namespace. The result was two devices
//! on the same shared vault never exchanging frames.
//!
//! This module is the one resolver. A person-born vault always uses the person
//! token and carries its published namespace as the `account` selector, even
//! when a membership `sync-token` file exists on disk. A legacy vault has no
//! namespace and keeps the token-store credential with no selector. A missing
//! required credential answers `None`, which the callers already treat as "no
//! stream/snapshot yet" rather than an error.

use std::path::Path;

use crate::host::HostCtx;
use crate::plugins::sync::devices::hex16;
use crate::plugins::sync::state::read_sync_state;
use crate::plugins::sync::token_store::{default_store, TokenStore as _};
use crate::vault_io::VaultIo;

/// Where a sync stream should connect and under which vault scope.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamTarget {
    /// Lowercase hex bearer token for the stream.
    pub token_hex: String,
    /// Lowercase 32-char vault namespace (`?account=`) or `None` on a legacy vault.
    pub account_hex: Option<String>,
}

/// The person session's device token, as raw bytes.
///
/// Read per use rather than cached: the token is rotated by re-enrolment and by
/// a person-key rotation, and a cached copy would outlive the credential it
/// names. `None` on an absent file (no identity on this device), an all-zero or
/// unparseable one, or an empty token (an identity that never registered).
pub async fn person_token_bytes(io: &dyn VaultIo, host: &dyn HostCtx) -> Option<Vec<u8>> {
    let path = super::person_auth::person_auth_path_for_read(host).ok()?;
    let auth = super::person_auth::read_person_auth(io, &path)
        .await
        .ok()??;
    if auth.token_hex.is_empty() {
        return None;
    }
    // One lowercase-hex contract (audit T6.10(c)); a hand-rolled copy here was
    // the third one in the crate.
    let out = protocol::hex::decode_lower_vec(&auth.token_hex)?;
    (!out.is_empty()).then_some(out)
}

/// The published vault namespace, if this vault is person-born.
///
/// `sync-state.json`'s `namespace_hex` is a cache and `vault.meta` is the
/// authority, so an absent or malformed cache falls back to the frame through
/// `person_discovery::person_frame_namespace`. That helper answers `None` for
/// legacy frames, whose offset-6 bytes are the account hash their own
/// credential already names.
pub async fn resolve_published_namespace(
    io: &dyn VaultIo,
    vault_root: &Path,
    cached_namespace_hex: Option<&str>,
) -> Option<[u8; 16]> {
    match cached_namespace_hex.and_then(hex16) {
        Some(namespace) => Some(namespace),
        None => super::person_discovery::person_frame_namespace(io, vault_root).await,
    }
}

/// Resolve the stream credential from an already-known namespace.
///
/// A person-born vault (`Some(namespace)`) takes the person token and carries
/// the namespace as `account_hex`; the token-store membership file is
/// deliberately ignored there. A legacy vault (`None`) takes the token-store
/// credential and sends no `account` selector.
pub async fn resolve_stream_target_from_namespace(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    vault_root: &Path,
    namespace: Option<[u8; 16]>,
) -> Option<StreamTarget> {
    match namespace {
        Some(namespace) => {
            let token = person_token_bytes(io, host).await?;
            Some(StreamTarget {
                token_hex: protocol::hex::encode_lower(&token),
                account_hex: Some(protocol::hex::encode_lower(&namespace)),
            })
        }
        None => {
            let token = default_store().read(io, vault_root).await.ok().flatten()?;
            Some(StreamTarget {
                token_hex: protocol::hex::encode_lower(&token),
                account_hex: None,
            })
        }
    }
}

/// Resolve the target for a vault root: state cache, then `vault.meta`.
pub async fn resolve_stream_target(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    vault_root: &Path,
) -> Option<StreamTarget> {
    let cached = read_sync_state(io, vault_root)
        .await
        .ok()
        .and_then(|state| state.namespace_hex);
    let namespace = resolve_published_namespace(io, vault_root, cached.as_deref()).await;
    resolve_stream_target_from_namespace(host, io, vault_root, namespace).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::test_host::TestHost;
    use crate::plugins::sync::person_auth::{
        person_auth_path_for_read, write_person_auth, PersonAuth,
    };
    use crate::plugins::sync::state::{write_sync_state, SyncState};
    use crate::test_support::{block_on, ScopedTempDir};
    use crate::vault_io::{StdVaultIo, WriteOpts};

    const NAMESPACE: [u8; 16] = [0x42; 16];

    async fn seed_frame(root: &Path, magic: &[u8; 4], namespace: Option<[u8; 16]>) {
        let mut bytes = magic.to_vec();
        bytes.extend_from_slice(&[0u8; 2]);
        bytes.extend_from_slice(namespace.unwrap_or([0u8; 16]).as_slice());
        StdVaultIo
            .write(&root.join("vault.meta"), &bytes, WriteOpts::default())
            .await
            .expect("write vault.meta");
    }

    async fn seed_person_token(host: &TestHost, token_hex: &str) {
        let path = person_auth_path_for_read(host).expect("person auth path");
        StdVaultIo
            .create_dir_all(path.parent().expect("config dir"))
            .await
            .expect("create config dir");
        write_person_auth(
            &StdVaultIo,
            &path,
            &PersonAuth {
                token_hex: token_hex.to_string(),
                registered: true,
                ..PersonAuth::default()
            },
        )
        .await
        .expect("write person auth");
    }

    async fn seed_token_store(root: &Path, token: &[u8]) {
        default_store()
            .store(&StdVaultIo, root, token)
            .await
            .expect("store token");
    }

    #[test]
    fn person_born_vault_prefers_person_token_and_account_even_with_token_file() {
        block_on(async {
            let tmp = ScopedTempDir::new("stream-target-person").unwrap();
            let root = tmp.path().join("vault");
            StdVaultIo.create_dir_all(&root).await.unwrap();
            let host = TestHost::with_dirs(tmp.path(), tmp.path().join("config"));
            let ns_hex = protocol::hex::encode_lower(&NAMESPACE);
            let person_token = vec![0xAB; 24];
            let membership_token = vec![0xCD; 24];

            seed_frame(
                &root,
                &protocol::vault_meta_ntv8::VAULT_META_NTV8_MAGIC,
                Some(NAMESPACE),
            )
            .await;
            seed_person_token(&host, &protocol::hex::encode_lower(&person_token)).await;
            seed_token_store(&root, &membership_token).await;
            write_sync_state(
                &StdVaultIo,
                &root,
                &SyncState {
                    namespace_hex: Some(ns_hex.clone()),
                    ..SyncState::default()
                },
            )
            .await
            .unwrap();

            let target = resolve_stream_target(&host, &StdVaultIo, &root)
                .await
                .expect("person-born target");
            assert_eq!(
                target.token_hex,
                protocol::hex::encode_lower(&person_token),
                "the person token wins even when sync-token exists"
            );
            assert_eq!(target.account_hex.as_deref(), Some(ns_hex.as_str()));
        });
    }

    #[test]
    fn person_born_vault_without_state_cache_reads_namespace_from_frame() {
        block_on(async {
            let tmp = ScopedTempDir::new("stream-target-frame").unwrap();
            let root = tmp.path().join("vault");
            StdVaultIo.create_dir_all(&root).await.unwrap();
            let host = TestHost::with_dirs(tmp.path(), tmp.path().join("config"));
            let ns_hex = protocol::hex::encode_lower(&NAMESPACE);
            let person_token = vec![0x11; 16];

            seed_frame(
                &root,
                &protocol::vault_meta_ntv7::VAULT_META_NTV7_MAGIC,
                Some(NAMESPACE),
            )
            .await;
            seed_person_token(&host, &protocol::hex::encode_lower(&person_token)).await;

            let target = resolve_stream_target(&host, &StdVaultIo, &root)
                .await
                .expect("fallback frame target");
            assert_eq!(target.token_hex, protocol::hex::encode_lower(&person_token));
            assert_eq!(target.account_hex.as_deref(), Some(ns_hex.as_str()));
        });
    }

    #[test]
    fn legacy_vault_uses_token_store_and_no_account_selector() {
        block_on(async {
            let tmp = ScopedTempDir::new("stream-target-legacy").unwrap();
            let root = tmp.path().join("vault");
            StdVaultIo.create_dir_all(&root).await.unwrap();
            let host = TestHost::with_dirs(tmp.path(), tmp.path().join("config"));
            let device_token = vec![0xEE; 32];
            let person_token = vec![0x99; 16];

            seed_frame(&root, &protocol::VAULT_META_V0_2_MAGIC, None).await;
            seed_token_store(&root, &device_token).await;
            seed_person_token(&host, &protocol::hex::encode_lower(&person_token)).await;

            let target = resolve_stream_target(&host, &StdVaultIo, &root)
                .await
                .expect("legacy target");
            assert_eq!(
                target.token_hex,
                protocol::hex::encode_lower(&device_token),
                "a legacy vault keeps the token-store credential"
            );
            assert_eq!(target.account_hex, None);
        });
    }

    #[test]
    fn missing_required_token_returns_none() {
        block_on(async {
            let tmp = ScopedTempDir::new("stream-target-missing").unwrap();
            let root = tmp.path().join("vault");
            StdVaultIo.create_dir_all(&root).await.unwrap();
            let host = TestHost::with_dirs(tmp.path(), tmp.path().join("config"));

            seed_frame(
                &root,
                &protocol::vault_meta_ntv8::VAULT_META_NTV8_MAGIC,
                Some(NAMESPACE),
            )
            .await;
            assert_eq!(resolve_stream_target(&host, &StdVaultIo, &root).await, None);

            seed_frame(&root, &protocol::VAULT_META_V0_2_MAGIC, None).await;
            assert_eq!(resolve_stream_target(&host, &StdVaultIo, &root).await, None);
        });
    }
}
