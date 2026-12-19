// SPDX-License-Identifier: AGPL-3.0-only
//! Linux fingerprint wrap-key provider for quick-unlock (myne-md/myne#220,
//! spec §9.14.2 `provider_kind 0x03`).
//!
//! The 32-byte `wrap_key` is held only in this process's memory, keyed by
//! [`VaultId`], and is never written to disk, the Secret Service, the kernel
//! keyring or a file. It is minted at setup / post-unlock re-arm and released
//! by [`QuickUnlockProvider::retrieve`] only after fprintd reports a match.
//! The credential therefore does not survive a process restart: the first
//! unlock after a restart uses the master password and re-arms the session key.
//!
//! fprintd is reached over the system D-Bus only (`net.reactivated.Fprint`),
//! which is local IPC, not egress. No username, object path or key material is
//! logged.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use getrandom::getrandom;
use protocol::quick_unlock_blob::{PROVIDER_KIND_FINGERPRINT_LINUX, QUICK_UNLOCK_PIN_SALT_LEN};
use zeroize::Zeroizing;

use super::provider::{ProviderError, ProviderSecret, QuickUnlockProvider, WRAP_KEY_LEN};
use crate::vault_id::VaultId;

const FPRINTD_SERVICE: &str = "net.reactivated.Fprint";
const FPRINTD_MANAGER_PATH: &str = "/net/reactivated/Fprint/Manager";
const FPRINTD_MANAGER_INTERFACE: &str = "net.reactivated.Fprint.Manager";
const FPRINTD_DEVICE_INTERFACE: &str = "net.reactivated.Fprint.Device";
const VERIFY_TIMEOUT: Duration = Duration::from_secs(30);

/// Process-global session-only wrap keys, one per vault. Keyed by [`VaultId`]
/// so twin vaults of one account never share a key.
static SESSION_KEYS: OnceLock<Mutex<HashMap<VaultId, Zeroizing<[u8; WRAP_KEY_LEN]>>>> =
    OnceLock::new();

fn session_keys() -> &'static Mutex<HashMap<VaultId, Zeroizing<[u8; WRAP_KEY_LEN]>>> {
    SESSION_KEYS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_session_keys(
) -> std::sync::MutexGuard<'static, HashMap<VaultId, Zeroizing<[u8; WRAP_KEY_LEN]>>> {
    session_keys()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Whether a live session wrap key exists for `vault_id`.
pub(crate) fn session_key_present(vault_id: &VaultId) -> bool {
    lock_session_keys().contains_key(vault_id)
}

/// Drop the session wrap key for `vault_id` (zeroized on removal). Idempotent.
pub(crate) fn clear_session_key(vault_id: &VaultId) {
    lock_session_keys().remove(vault_id);
}

fn insert_session_key(vault_id: VaultId, wrap_key: &[u8; WRAP_KEY_LEN]) {
    lock_session_keys().insert(vault_id, Zeroizing::new(*wrap_key));
}

fn get_session_key(vault_id: &VaultId) -> Option<Zeroizing<[u8; WRAP_KEY_LEN]>> {
    lock_session_keys()
        .get(vault_id)
        .map(|key| Zeroizing::new(**key))
}

/// The fprintd operations the provider needs, behind a trait so tests can run
/// deterministically without fingerprint hardware or a system bus.
pub trait FingerprintVerifier: Send + Sync {
    /// Whether a default device with at least one enrolled finger is available.
    fn check_available(&self) -> Result<(), ProviderError>;

    /// Run one fingerprint verification, returning `Ok(())` only on a match.
    fn verify(&self) -> Result<(), ProviderError>;
}

fn log_linux_warn(op: &'static str, reason: &'static str) {
    tracing::warn!(
        stage = "quick_unlock_linux",
        op,
        reason,
        "Linux fingerprint operation failed"
    );
}

fn current_username() -> Result<String, ProviderError> {
    let user = std::env::var("USER")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("LOGNAME")
                .ok()
                .filter(|value| !value.is_empty())
        });
    match user {
        Some(user) => Ok(user),
        None => {
            log_linux_warn("username", "missing");
            Err(ProviderError::HardwareUnavailable)
        }
    }
}

fn run_fprintd<F, T>(op: &'static str, future: F) -> Result<T, ProviderError>
where
    F: Future<Output = Result<T, ProviderError>>,
{
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .map_err(|_| {
            log_linux_warn(op, "runtime");
            ProviderError::Backend
        })?;
    runtime.block_on(future)
}

async fn open_device() -> Result<(zbus::Proxy<'static>, String), ProviderError> {
    let connection = zbus::Connection::system().await.map_err(|_| {
        log_linux_warn("connect", "system_bus");
        ProviderError::HardwareUnavailable
    })?;
    let manager = zbus::Proxy::new(
        &connection,
        FPRINTD_SERVICE,
        FPRINTD_MANAGER_PATH,
        FPRINTD_MANAGER_INTERFACE,
    )
    .await
    .map_err(|_| {
        log_linux_warn("open_device", "manager");
        ProviderError::HardwareUnavailable
    })?;
    let path: zbus::zvariant::OwnedObjectPath =
        manager.call("GetDefaultDevice", &()).await.map_err(|_| {
            log_linux_warn("open_device", "default_device");
            ProviderError::HardwareUnavailable
        })?;
    let device: zbus::Proxy<'static> =
        zbus::Proxy::new(&connection, FPRINTD_SERVICE, path, FPRINTD_DEVICE_INTERFACE)
            .await
            .map_err(|_| {
                log_linux_warn("open_device", "device_proxy");
                ProviderError::HardwareUnavailable
            })?;
    let username = current_username()?;
    Ok((device, username))
}

#[async_trait::async_trait]
trait FprintdBus: Send + Sync {
    async fn list_enrolled_fingers(&self, username: &str) -> Result<Vec<String>, ProviderError>;
    async fn claim(&self, username: &str) -> Result<(), ProviderError>;
    async fn subscribe_verify_status(&self) -> Result<(), ProviderError>;
    async fn verify_start(&self) -> Result<(), ProviderError>;
    async fn next_verify_status(&self) -> Option<zbus::Message>;
    async fn verify_stop(&self);
    async fn release(&self);
}

struct ZbusFprintdDevice {
    device: zbus::Proxy<'static>,
    signals: tokio::sync::Mutex<Option<zbus::proxy::SignalStream<'static>>>,
}

impl ZbusFprintdDevice {
    fn new(device: zbus::Proxy<'static>) -> Self {
        Self {
            device,
            signals: tokio::sync::Mutex::new(None),
        }
    }
}

#[async_trait::async_trait]
impl FprintdBus for ZbusFprintdDevice {
    async fn list_enrolled_fingers(&self, username: &str) -> Result<Vec<String>, ProviderError> {
        self.device
            .call("ListEnrolledFingers", &(username,))
            .await
            .map_err(|_| {
                log_linux_warn("check_available", "list_enrolled");
                ProviderError::HardwareUnavailable
            })
    }

    async fn claim(&self, username: &str) -> Result<(), ProviderError> {
        self.device
            .call::<_, _, ()>("Claim", &(username,))
            .await
            .map_err(|_| {
                log_linux_warn("verify", "claim");
                ProviderError::HardwareUnavailable
            })
    }

    async fn subscribe_verify_status(&self) -> Result<(), ProviderError> {
        let signals: zbus::proxy::SignalStream<'static> = self
            .device
            .receive_signal("VerifyStatus")
            .await
            .map_err(|_| {
                log_linux_warn("verify", "subscribe");
                ProviderError::HardwareUnavailable
            })?;
        *self.signals.lock().await = Some(signals);
        Ok(())
    }

    async fn verify_start(&self) -> Result<(), ProviderError> {
        self.device
            .call::<_, _, ()>("VerifyStart", &("any",))
            .await
            .map_err(|_| {
                log_linux_warn("verify", "start");
                ProviderError::HardwareUnavailable
            })
    }

    async fn next_verify_status(&self) -> Option<zbus::Message> {
        use futures_util::StreamExt;
        let mut guard = self.signals.lock().await;
        let signals = guard.as_mut()?;
        signals.next().await
    }

    async fn verify_stop(&self) {
        let _ = self.device.call::<_, _, ()>("VerifyStop", &()).await;
    }

    async fn release(&self) {
        let _ = self.device.call::<_, _, ()>("Release", &()).await;
    }
}

async fn check_available_with(
    device: &dyn FprintdBus,
    username: &str,
) -> Result<(), ProviderError> {
    let fingers = device.list_enrolled_fingers(username).await?;
    if fingers.is_empty() {
        log_linux_warn("check_available", "no_enrolled_finger");
        return Err(ProviderError::BiometricAuthFailed);
    }
    Ok(())
}

async fn check_available_inner() -> Result<(), ProviderError> {
    let (device, username) = open_device().await?;
    let device = ZbusFprintdDevice::new(device);
    check_available_with(&device, &username).await
}

fn verify_status_result(message: &zbus::Message) -> Option<String> {
    let body = message.body();
    if let Ok((result, _done)) = body.deserialize::<(String, bool)>() {
        return Some(result);
    }
    body.deserialize::<String>().ok()
}

async fn verify_with_device(
    device: &dyn FprintdBus,
    username: &str,
    timeout: Duration,
) -> Result<(), ProviderError> {
    let result = async {
        device.claim(username).await?;
        device.subscribe_verify_status().await?;
        device.verify_start().await?;

        let wait = async {
            while let Some(message) = device.next_verify_status().await {
                match verify_status_result(&message).as_deref() {
                    Some("verify-match") => return Ok(()),
                    Some("verify-no-match") => return Err(ProviderError::BiometricAuthFailed),
                    Some("verify-disconnected") => return Err(ProviderError::HardwareUnavailable),
                    Some("verify-unknown-error") => return Err(ProviderError::Backend),
                    Some(_) => continue,
                    None => {
                        log_linux_warn("verify", "status_decode");
                        return Err(ProviderError::Backend);
                    }
                }
            }
            Err(ProviderError::HardwareUnavailable)
        };

        match tokio::time::timeout(timeout, wait).await {
            Ok(result) => result,
            Err(_) => {
                log_linux_warn("verify", "timeout");
                Err(ProviderError::UserCancelled)
            }
        }
    }
    .await;

    device.verify_stop().await;
    device.release().await;
    result
}

async fn verify_inner() -> Result<(), ProviderError> {
    let (device, username) = open_device().await?;
    let device = ZbusFprintdDevice::new(device);
    verify_with_device(&device, &username, VERIFY_TIMEOUT).await
}

/// Production verifier talking to fprintd on the system bus.
pub struct FprintdVerifier;

impl FingerprintVerifier for FprintdVerifier {
    fn check_available(&self) -> Result<(), ProviderError> {
        run_fprintd("check_available", check_available_inner())
    }

    fn verify(&self) -> Result<(), ProviderError> {
        run_fprintd("verify", verify_inner())
    }
}

/// The session-scoped Linux fingerprint provider.
pub struct LinuxFingerprintProvider {
    vault_id: VaultId,
    verifier: Arc<dyn FingerprintVerifier>,
}

impl LinuxFingerprintProvider {
    pub fn new(_account_number_hash: [u8; 16], vault_id: VaultId) -> Self {
        // The session map is keyed by VaultId only.
        Self {
            vault_id,
            verifier: Arc::new(FprintdVerifier),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_verifier(
        _account_number_hash: [u8; 16],
        vault_id: VaultId,
        verifier: Arc<dyn FingerprintVerifier>,
    ) -> Self {
        Self { vault_id, verifier }
    }
}

impl QuickUnlockProvider for LinuxFingerprintProvider {
    fn kind(&self) -> u8 {
        PROVIDER_KIND_FINGERPRINT_LINUX
    }

    fn create(&self) -> Result<ProviderSecret, ProviderError> {
        self.verifier.check_available()?;
        let mut wrap_key = Zeroizing::new([0u8; WRAP_KEY_LEN]);
        getrandom(wrap_key.as_mut_slice()).map_err(|_| ProviderError::Backend)?;
        insert_session_key(self.vault_id, &wrap_key);
        Ok(ProviderSecret {
            wrap_key,
            pin_salt: [0u8; QUICK_UNLOCK_PIN_SALT_LEN],
        })
    }

    fn retrieve(
        &self,
        _pin_salt: &[u8; QUICK_UNLOCK_PIN_SALT_LEN],
    ) -> Result<Zeroizing<[u8; WRAP_KEY_LEN]>, ProviderError> {
        if !session_key_present(&self.vault_id) {
            return Err(ProviderError::CredentialMissing);
        }
        self.verifier.verify()?;
        get_session_key(&self.vault_id).ok_or(ProviderError::CredentialMissing)
    }

    fn delete(&self) -> Result<(), ProviderError> {
        clear_session_key(&self.vault_id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const HASH: [u8; 16] = [0x5a; 16];
    const VAULT_A: &str = "0197c0de-0000-7000-8000-00000000001a";
    const VAULT_B: &str = "0197c0de-0000-7000-8000-00000000001b";
    const VAULT_C: &str = "0197c0de-0000-7000-8000-00000000001c";
    const VAULT_D: &str = "0197c0de-0000-7000-8000-00000000001d";
    const VAULT_E: &str = "0197c0de-0000-7000-8000-00000000001e";
    const VAULT_F: &str = "0197c0de-0000-7000-8000-00000000001f";

    fn vault(id: &str) -> VaultId {
        VaultId::parse(id).expect("test VaultId parses")
    }

    struct FakeVerifier {
        available: Result<(), ProviderError>,
        verify: Result<(), ProviderError>,
        available_calls: AtomicUsize,
        verify_calls: AtomicUsize,
    }

    impl FakeVerifier {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                available: Ok(()),
                verify: Ok(()),
                available_calls: AtomicUsize::new(0),
                verify_calls: AtomicUsize::new(0),
            })
        }

        fn failing_verify() -> Arc<Self> {
            Arc::new(Self {
                available: Ok(()),
                verify: Err(ProviderError::BiometricAuthFailed),
                available_calls: AtomicUsize::new(0),
                verify_calls: AtomicUsize::new(0),
            })
        }

        fn unavailable() -> Arc<Self> {
            Arc::new(Self {
                available: Err(ProviderError::HardwareUnavailable),
                verify: Ok(()),
                available_calls: AtomicUsize::new(0),
                verify_calls: AtomicUsize::new(0),
            })
        }
    }

    impl FingerprintVerifier for FakeVerifier {
        fn check_available(&self) -> Result<(), ProviderError> {
            self.available_calls.fetch_add(1, Ordering::SeqCst);
            self.available
        }

        fn verify(&self) -> Result<(), ProviderError> {
            self.verify_calls.fetch_add(1, Ordering::SeqCst);
            self.verify
        }
    }

    fn provider(id: &str, verifier: Arc<dyn FingerprintVerifier>) -> LinuxFingerprintProvider {
        LinuxFingerprintProvider::with_verifier(HASH, vault(id), verifier)
    }

    #[test]
    fn kind_is_fingerprint_linux() {
        let provider = provider(VAULT_A, FakeVerifier::new());
        assert_eq!(provider.kind(), 0x03);
        assert_eq!(provider.kind(), PROVIDER_KIND_FINGERPRINT_LINUX);
    }

    #[test]
    fn create_then_retrieve_returns_the_same_key() {
        let id = vault(VAULT_A);
        clear_session_key(&id);
        let verifier = FakeVerifier::new();
        let provider = provider(VAULT_A, verifier.clone());

        let secret = provider.create().expect("create");
        assert_eq!(verifier.available_calls.load(Ordering::SeqCst), 1);
        assert!(session_key_present(&id));

        let retrieved = provider
            .retrieve(&[0u8; QUICK_UNLOCK_PIN_SALT_LEN])
            .expect("retrieve");
        assert_eq!(retrieved.as_slice(), secret.wrap_key.as_slice());
        assert_eq!(verifier.verify_calls.load(Ordering::SeqCst), 1);

        clear_session_key(&id);
    }

    #[test]
    fn failed_verification_returns_the_error_and_no_key() {
        let id = vault(VAULT_B);
        clear_session_key(&id);
        let create_provider = provider(VAULT_B, FakeVerifier::new());
        create_provider.create().expect("create");

        let verifying_provider = provider(VAULT_B, FakeVerifier::failing_verify());
        assert_eq!(
            verifying_provider.retrieve(&[0u8; QUICK_UNLOCK_PIN_SALT_LEN]),
            Err(ProviderError::BiometricAuthFailed)
        );
        assert!(
            session_key_present(&id),
            "the session key is only released on a match"
        );
        clear_session_key(&id);
    }

    #[test]
    fn missing_session_key_returns_credential_missing_without_prompting() {
        let id = vault(VAULT_C);
        clear_session_key(&id);
        let verifier = FakeVerifier::new();
        let provider = provider(VAULT_C, verifier.clone());

        assert_eq!(
            provider.retrieve(&[0u8; QUICK_UNLOCK_PIN_SALT_LEN]),
            Err(ProviderError::CredentialMissing)
        );
        assert_eq!(
            verifier.verify_calls.load(Ordering::SeqCst),
            0,
            "no session key means no verification prompt"
        );
    }

    #[test]
    fn fresh_provider_after_clear_returns_credential_missing_even_with_succeeding_verifier() {
        let id = vault(VAULT_D);
        clear_session_key(&id);
        provider(VAULT_D, FakeVerifier::new())
            .create()
            .expect("create");
        clear_session_key(&id);

        let fresh = provider(VAULT_D, FakeVerifier::new());
        assert_eq!(
            fresh.retrieve(&[0u8; QUICK_UNLOCK_PIN_SALT_LEN]),
            Err(ProviderError::CredentialMissing)
        );
    }

    #[test]
    fn delete_clears_the_session_entry_idempotently() {
        let id = vault(VAULT_E);
        clear_session_key(&id);
        let provider = provider(VAULT_E, FakeVerifier::new());
        provider.create().expect("create");
        assert!(session_key_present(&id));

        assert_eq!(provider.delete(), Ok(()));
        assert!(!session_key_present(&id));
        assert_eq!(provider.delete(), Ok(()));
        assert_eq!(
            provider.retrieve(&[0u8; QUICK_UNLOCK_PIN_SALT_LEN]),
            Err(ProviderError::CredentialMissing)
        );
    }

    #[test]
    fn two_vault_ids_do_not_share_a_key() {
        let a = vault(VAULT_A);
        let b = vault(VAULT_B);
        clear_session_key(&a);
        clear_session_key(&b);
        let provider_a = provider(VAULT_A, FakeVerifier::new());
        let provider_b = provider(VAULT_B, FakeVerifier::new());

        let secret_a = provider_a.create().expect("create A");
        assert_eq!(
            provider_b.retrieve(&[0u8; QUICK_UNLOCK_PIN_SALT_LEN]),
            Err(ProviderError::CredentialMissing),
            "twin vault must not see the other's session key"
        );
        let secret_b = provider_b.create().expect("create B");
        assert_ne!(secret_a.wrap_key.as_slice(), secret_b.wrap_key.as_slice());
        assert_eq!(
            provider_a
                .retrieve(&[0u8; QUICK_UNLOCK_PIN_SALT_LEN])
                .expect("retrieve A")
                .as_slice(),
            secret_a.wrap_key.as_slice()
        );

        clear_session_key(&a);
        clear_session_key(&b);
    }

    #[test]
    fn unavailable_hardware_does_not_insert_a_session_key() {
        let id = vault(VAULT_F);
        clear_session_key(&id);
        let provider = provider(VAULT_F, FakeVerifier::unavailable());
        assert!(matches!(
            provider.create(),
            Err(ProviderError::HardwareUnavailable)
        ));
        assert!(!session_key_present(&id));
    }

    fn status_message_body<B>(body: &B) -> zbus::Message
    where
        B: serde::Serialize + zbus::zvariant::DynamicType,
    {
        zbus::Message::signal(
            "/net/reactivated/Fprint/Device/0",
            FPRINTD_DEVICE_INTERFACE,
            "VerifyStatus",
        )
        .expect("signal builder")
        .build(body)
        .expect("build signal")
    }

    fn tuple_status_message(result: &str) -> zbus::Message {
        let body = (result, false);
        status_message_body(&body)
    }

    fn string_status_message(result: &str) -> zbus::Message {
        let body = result;
        status_message_body(&body)
    }

    fn undecodable_status_message() -> zbus::Message {
        let body = 42u32;
        status_message_body(&body)
    }

    struct FakeFprintdDevice {
        fingers: Vec<String>,
        statuses: Mutex<std::collections::VecDeque<zbus::Message>>,
        hang: bool,
        calls: Mutex<Vec<&'static str>>,
    }

    impl FakeFprintdDevice {
        fn with_statuses(statuses: Vec<zbus::Message>) -> Self {
            Self {
                fingers: vec!["right-index-finger".to_string()],
                statuses: Mutex::new(statuses.into()),
                hang: false,
                calls: Mutex::new(Vec::new()),
            }
        }

        fn hanging() -> Self {
            Self {
                fingers: vec!["right-index-finger".to_string()],
                statuses: Mutex::new(std::collections::VecDeque::new()),
                hang: true,
                calls: Mutex::new(Vec::new()),
            }
        }

        fn record(&self, call: &'static str) {
            self.calls.lock().expect("calls lock").push(call);
        }

        fn calls(&self) -> Vec<&'static str> {
            self.calls.lock().expect("calls lock").clone()
        }
    }

    #[async_trait::async_trait]
    impl FprintdBus for FakeFprintdDevice {
        async fn list_enrolled_fingers(
            &self,
            _username: &str,
        ) -> Result<Vec<String>, ProviderError> {
            self.record("list_enrolled_fingers");
            Ok(self.fingers.clone())
        }

        async fn claim(&self, _username: &str) -> Result<(), ProviderError> {
            self.record("claim");
            Ok(())
        }

        async fn subscribe_verify_status(&self) -> Result<(), ProviderError> {
            self.record("subscribe");
            Ok(())
        }

        async fn verify_start(&self) -> Result<(), ProviderError> {
            self.record("start");
            Ok(())
        }

        async fn next_verify_status(&self) -> Option<zbus::Message> {
            if self.hang {
                self.record("next_hang");
                return std::future::pending::<Option<zbus::Message>>().await;
            }
            let next = self.statuses.lock().expect("statuses lock").pop_front();
            if next.is_some() {
                self.record("status");
            }
            next
        }

        async fn verify_stop(&self) {
            self.record("verify_stop");
        }

        async fn release(&self) {
            self.record("release");
        }
    }

    fn rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("current-thread runtime build")
    }

    #[test]
    fn verify_status_parses_tuple_and_string_bodies_and_rejects_bad_body() {
        assert_eq!(
            verify_status_result(&tuple_status_message("verify-match")).as_deref(),
            Some("verify-match")
        );
        assert_eq!(
            verify_status_result(&string_status_message("verify-disconnected")).as_deref(),
            Some("verify-disconnected")
        );
        assert_eq!(verify_status_result(&undecodable_status_message()), None);
    }

    #[test]
    fn check_available_requires_an_enrolled_finger() {
        rt().block_on(async {
            let mut device = FakeFprintdDevice::with_statuses(Vec::new());
            assert_eq!(check_available_with(&device, "tester").await, Ok(()));

            device.fingers.clear();
            assert_eq!(
                check_available_with(&device, "tester").await,
                Err(ProviderError::BiometricAuthFailed)
            );
            assert_eq!(
                device.calls(),
                vec!["list_enrolled_fingers", "list_enrolled_fingers"]
            );
        });
    }

    #[test]
    fn verify_sequence_maps_every_status_and_always_cleans_up() {
        rt().block_on(async {
            let cases: [(&str, Result<(), ProviderError>); 4] = [
                ("verify-match", Ok(())),
                ("verify-no-match", Err(ProviderError::BiometricAuthFailed)),
                (
                    "verify-disconnected",
                    Err(ProviderError::HardwareUnavailable),
                ),
                ("verify-unknown-error", Err(ProviderError::Backend)),
            ];
            for (status, expected) in cases {
                let device = FakeFprintdDevice::with_statuses(vec![tuple_status_message(status)]);
                let result = verify_with_device(&device, "tester", Duration::from_secs(1)).await;
                assert_eq!(result, expected, "status {status}");
                assert_eq!(
                    device.calls(),
                    vec![
                        "claim",
                        "subscribe",
                        "start",
                        "status",
                        "verify_stop",
                        "release"
                    ],
                    "status {status}"
                );
            }
        });
    }

    #[test]
    fn verify_sequence_ignores_non_terminal_statuses_until_match() {
        rt().block_on(async {
            let device = FakeFprintdDevice::with_statuses(vec![
                tuple_status_message("verify-progress"),
                string_status_message("verify-match"),
            ]);
            let result = verify_with_device(&device, "tester", Duration::from_secs(1)).await;
            assert_eq!(result, Ok(()));
            assert_eq!(
                device.calls(),
                vec![
                    "claim",
                    "subscribe",
                    "start",
                    "status",
                    "status",
                    "verify_stop",
                    "release"
                ]
            );
        });
    }

    #[test]
    fn verify_sequence_rejects_a_decode_failure_and_cleans_up() {
        rt().block_on(async {
            let device = FakeFprintdDevice::with_statuses(vec![undecodable_status_message()]);
            let result = verify_with_device(&device, "tester", Duration::from_secs(1)).await;
            assert_eq!(result, Err(ProviderError::Backend));
            assert_eq!(
                device.calls(),
                vec![
                    "claim",
                    "subscribe",
                    "start",
                    "status",
                    "verify_stop",
                    "release"
                ]
            );
        });
    }

    #[test]
    fn verify_sequence_times_out_and_cleans_up() {
        rt().block_on(async {
            let device = FakeFprintdDevice::hanging();
            let result = verify_with_device(&device, "tester", Duration::from_millis(10)).await;
            assert_eq!(result, Err(ProviderError::UserCancelled));
            assert_eq!(
                device.calls(),
                vec![
                    "claim",
                    "subscribe",
                    "start",
                    "next_hang",
                    "verify_stop",
                    "release"
                ]
            );
        });
    }
}
