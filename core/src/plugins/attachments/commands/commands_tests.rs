// SPDX-License-Identifier: AGPL-3.0-only
//! Test module for `commands`, moved out of the production file (audit 8.1 #35)
//! and wired from `commands/mod.rs` as
//! `#[cfg(test)] #[path = "commands_tests.rs"] mod tests;`, the same shape as
//! `protocol/src/prefs.rs`.
//!
//! `use super::*` reaches the shared catalog layer and the re-export surface.
//! Helpers that live in a sibling submodule are reached by their full
//! `super::<module>::` path, so a test-local wrapper of the same name keeps
//! shadowing the production one exactly as it did in the single file.

use super::cleanup::{vault_conversations_may_be_person_scoped, StrayReclaimOutcome};
use super::import::{attachment_import_error_kind, rename_extension_for_content_type};
use super::read::attachment_export_error_kind;
use super::*;
// The v0.1 frame is the common case; a generation-specific seed spells out
// `crate::test_support::seed_vault_meta(.., SeededMeta::V02)` instead, so the
// frame a fixture writes is visible where it is written.
use crate::plugins::vault_unlock::state::{
    fixture_unlocked_with_keys, test_vault_id, VaultRuntimeState,
};
use crate::test_support::seed_real_vault_meta as seed_vault_meta;
use crate::test_support::ScopedTempDir;
use crate::test_support::SeededMeta;
use protocol::{derive_subkey, SubkeyRole, VAULT_META_ACCOUNT_HASH_LEN};

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime build")
}

const SEED_ROOT: u8 = 0x42;
const SEED_ITEMS: u8 = 0x99;
const SEED_ITEMS_ID: u8 = 1;
const SEED_ACCOUNT_HASH: u8 = 0x33;

// A minimal valid PNG payload (8-byte signature is enough for the
// sniffer; the blob codec accepts arbitrary bytes).
const PNG_BYTES: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4];
const PDF_BYTES: &[u8] = b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n";

async fn unlocked_state() -> VaultRuntimeState {
    let state = VaultRuntimeState::default();
    state
        .set_unlocked(
            test_vault_id(),
            fixture_unlocked_with_keys(SEED_ROOT, SEED_ITEMS, SEED_ITEMS_ID),
        )
        .await;
    state
}

async fn temp_vault() -> (ScopedTempDir, VaultRuntimeState) {
    let tmp = ScopedTempDir::new("attach-it").expect("scoped tempdir");
    seed_vault_meta(tmp.path(), SEED_ACCOUNT_HASH);
    let state = unlocked_state().await;
    (tmp, state)
}

/// **The predicate must answer TRUE for `NTV6`, and that is the half the
/// round-seven version got wrong** (review round eight): the B2B frame is the
/// one generation whose conversations are person-private, and its base prefix
/// carries `membership: None` BY CONSTRUCTION
/// (`serialize_vault_meta_ntv6` refuses a base with one), so a predicate that
/// only asked about membership answered `false` on exactly the vaults it
/// exists for. A fixture seeded with an `NTV5` meta could never have caught it.
#[test]
fn an_ntv6_vault_is_treated_as_person_scoped() {
    let tmp = ScopedTempDir::new("attach-ntv6-scope").expect("scoped tempdir");
    let base = protocol::VaultMeta {
        account_number_hash: [SEED_ACCOUNT_HASH; VAULT_META_ACCOUNT_HASH_LEN],
        kdf_params: protocol::DEFAULT_V0_1_KDF_PARAMS,
        random_salt_password: [1u8; 16],
        random_salt_recovery: [2u8; 16],
        nonce_password_wrap: [3u8; 24],
        enc_root_key_password: [4u8; 64],
        nonce_recovery_wrap: [5u8; 24],
        enc_root_key_recovery: [6u8; 64],
        items_key_id: [7u8; 16],
        items_key_nonce: [8u8; 24],
        enc_items_key: [9u8; 64],
        // `NTV6` cannot carry one, which is the whole point.
        membership: None,
        person_binding: None,
    };
    let ntv6 = protocol::serialize_vault_meta_ntv6(&protocol::B2bVaultMeta {
        base,
        group_key_nonce: [0x0C; 24],
        enc_group_key: [0x0D; 64],
        group_key_epoch: 1,
        signed_roster_envelope: vec![0x0E; 200],
    })
    .expect("serialize NTV6");
    std::fs::write(tmp.path().join("vault.meta"), ntv6).unwrap();

    assert_eq!(
        rt().block_on(vault_conversations_may_be_person_scoped(io(), tmp.path())),
        Some(true),
        "an NTV6 vault keeps conversations per person, so the sweep cannot prove completeness"
    );

    // Control: the same fixture without the B2B frame is not withheld, or the
    // assertion above would pass for every vault.
    crate::test_support::seed_vault_meta(tmp.path(), SEED_ACCOUNT_HASH, SeededMeta::V02);
    assert_eq!(
        rt().block_on(vault_conversations_may_be_person_scoped(io(), tmp.path())),
        Some(false)
    );
}

async fn temp_vault_v0_2() -> (ScopedTempDir, VaultRuntimeState) {
    let tmp = ScopedTempDir::new("attach-it-v0-2").expect("scoped tempdir");
    crate::test_support::seed_vault_meta(tmp.path(), SEED_ACCOUNT_HASH, SeededMeta::V02);
    let state = unlocked_state().await;
    (tmp, state)
}

// ── the two seams, filled in for the ~180 call sites below ──────────────
//
// Task 44 gave every core here `io: &dyn VaultIo` and (where it needs a
// clock) `host: &dyn HostCtx`. Rewriting each call site to thread both would
// have buried the behavioural diff in mechanical noise, so the shims below
// shadow the now-wider cores with the OLD signatures and supply the real
// `StdVaultIo` — the same move task 45 made for `themes`.
//
// They are shims, not fakes: every one drives the production function
// against a real temp directory. A stub `VaultIo` would only have proved the
// signatures compile.

fn io() -> &'static crate::vault_io::StdVaultIo {
    &crate::vault_io::StdVaultIo
}

/// A host whose clock is the REAL wall clock.
///
/// [`TestHost`]'s default is a fixed synthetic epoch, which is the right
/// default for a test that asserts on time — but these tests assert
/// `created_at` / `deleted_at` against `SystemTime::now()`-shaped
/// expectations, exactly as the production `now_unix_secs()` they replaced
/// produced. Pinning the clock here would have changed what the suite tests
/// rather than what the code does.
fn host() -> crate::host::test_host::TestHost {
    let h = crate::host::test_host::TestHost::new("/nonexistent-attachments-test-host");
    h.set_now(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    );
    h
}

async fn attachment_import_with_dir(
    vault_dir: &Path,
    state: &VaultRuntimeState,
    source: ImportSource,
) -> Result<ImportedAttachment, AttachmentImportError> {
    super::attachment_import_with_dir(
        io(),
        &host(),
        vault_dir,
        state,
        source,
        super::IngestPolicy::fresh().scope,
    )
    .await
}

// Unused by this module's own tests (the desktop crate's `import_desktop`
// tests are the ones that inject a real extractor), kept so the shim set
// covers the full core surface rather than only what today's tests happen
// to reach.
#[allow(dead_code)]
async fn attachment_import_with_dir_ext<F>(
    vault_dir: &Path,
    state: &VaultRuntimeState,
    source: ImportSource,
    created_at_override: Option<u64>,
    extract: F,
) -> Result<ImportedAttachment, AttachmentImportError>
where
    F: Fn(&str, &str, &[u8]) -> ExtractedText + Send + 'static,
{
    super::attachment_import_with_dir_ext(
        io(),
        &host(),
        vault_dir,
        state,
        source,
        super::IngestPolicy {
            created_at_override,
            compression: super::IngestCompression::Apply,
            scope: AttachmentScope::Library,
        },
        extract,
    )
    .await
}

async fn catalog_list_with_dir(
    vault_dir: &Path,
    state: &VaultRuntimeState,
) -> Result<Vec<CatalogEntry>, CatalogListError> {
    super::read::catalog_list_with_dir(io(), vault_dir, state).await
}

async fn attachment_unused_list_with_dir(
    vault_dir: &Path,
    state: &VaultRuntimeState,
    now: u64,
) -> Result<Vec<CatalogEntry>, AttachmentUnusedListError> {
    // **The session first**: a locked NTV6 vault has a `vault.meta` on disk, so
    // the shared-vault predicate below would answer "shared" and the user would be
    // told the conversations could not be read instead of being asked to unlock
    // (review round ten).
    if !matches!(
        &*state.slot_read_active().await,
        crate::plugins::vault_unlock::state::Slot::Unlocked(_)
    ) {
        return Err(AttachmentUnusedListError::Locked);
    }
    super::cleanup::attachment_unused_list_with_dir(io(), vault_dir, state, now).await
}

async fn attachment_clean_unused_with_dir(
    vault_dir: &Path,
    state: &VaultRuntimeState,
    ids: Vec<String>,
) -> Result<CleanResult, AttachmentCleanUnusedError> {
    super::cleanup::attachment_clean_unused_with_dir(io(), &host(), vault_dir, state, ids).await
}

async fn attachment_delete_with_dir(
    vault_dir: &Path,
    state: &VaultRuntimeState,
    id: String,
) -> Result<(), AttachmentDeleteError> {
    super::crud::attachment_delete_with_dir(io(), &host(), vault_dir, state, id).await
}

async fn attachment_rename_with_dir(
    vault_dir: &Path,
    state: &VaultRuntimeState,
    id: String,
    filename: String,
) -> Result<(), AttachmentRenameError> {
    super::crud::attachment_rename_with_dir(io(), &host(), vault_dir, state, id, filename).await
}

/// The catalog as it is on disk, decoded with the vault's own key, so a test
/// can assert a field the IPC view does not carry (the causal version). The
/// key comes from the live state rather than from a copied constant, so the
/// assertion is about the bytes this vault wrote.
async fn read_catalog_raw(vault_dir: &Path, state: &VaultRuntimeState) -> AttachmentsCatalog {
    let (_guard, shared, _vmh) = state
        .hold_unlocked_shared_singleton_material()
        .await
        .expect("state is unlocked");
    let (meta_version, account_number_hash) =
        match read_account_number_hash(io(), &vault_dir.join("vault.meta")).await {
            Ok(Ok(pair)) => pair,
            _ => panic!("vault.meta must read"),
        };
    let catalog_key = shared.derive(meta_version, SubkeyRole::AttachmentsCatalogKey);
    read_catalog(
        &vault_dir.join("vault.attachments"),
        &catalog_key,
        &account_number_hash,
    )
    .await
    .unwrap()
}

async fn attachment_set_folders_with_dir(
    vault_dir: &Path,
    state: &VaultRuntimeState,
    assignments: Vec<super::AttachmentFolderAssignment>,
) -> Result<(), AttachmentPlacementError> {
    super::crud::attachment_set_folders_with_dir(io(), &host(), vault_dir, state, assignments).await
}

async fn attachment_export_with_dir(
    vault_dir: &Path,
    state: &VaultRuntimeState,
    id: &str,
    destination: PathBuf,
    overwrite: bool,
) -> Result<(), AttachmentExportError> {
    // The vault's own root as the single guarded root: enough for every
    // assertion the suite makes, and the app-data root the host command adds
    // only widens the refusal.
    let roots = [Ok(vault_dir.to_path_buf())];
    super::read::attachment_export_with_dir(
        io(),
        vault_dir,
        &roots,
        state,
        id,
        destination,
        overwrite,
    )
    .await
}

async fn rewrite_catalog_dropping_unused(
    vault_dir: &Path,
    catalog_key: &[u8; 32],
    account_number_hash: &[u8; CATALOG_BLOB_ACCOUNT_HASH_LEN],
    requested: &[String],
    referenced: &std::collections::HashSet<String>,
) -> Result<(Vec<(String, u64)>, usize), AttachmentCleanUnusedError> {
    let catalog_path = vault_dir.join("vault.attachments");
    let mut catalog =
        super::read_catalog_for_write(io(), &catalog_path, catalog_key, account_number_hash)
            .await
            .map_err(|e| match e {
                CatalogWriteRefusal::Io(io_error_kind) => {
                    AttachmentCleanUnusedError::Io { io_error_kind }
                }
                CatalogWriteRefusal::Undecodable => AttachmentCleanUnusedError::CatalogUndecodable,
            })?;
    super::cleanup::rewrite_catalog_dropping_unused(
        io(),
        &host(),
        &catalog_path,
        catalog_key,
        account_number_hash,
        MetaVersion::V0_1,
        &mut catalog,
        requested,
        referenced,
    )
    .await
}

async fn reclaim_stray_blobs(
    vault_dir: &Path,
    catalog_key: &[u8; 32],
    account_number_hash: &[u8; CATALOG_BLOB_ACCOUNT_HASH_LEN],
) -> StrayReclaimOutcome {
    super::cleanup::reclaim_stray_blobs(io(), vault_dir, catalog_key, account_number_hash).await
}

async fn reclaim_stray_blobs_in_dir(
    attachments_dir: &Path,
    valid_ids: &std::collections::HashSet<String>,
) -> Result<usize, IoFailureKind> {
    super::cleanup::reclaim_stray_blobs_in_dir(io(), attachments_dir, valid_ids).await
}

#[allow(dead_code)]
async fn read_catalog(
    catalog_path: &Path,
    catalog_key: &[u8; 32],
    account_number_hash: &[u8; CATALOG_BLOB_ACCOUNT_HASH_LEN],
) -> Result<AttachmentsCatalog, IoFailureKind> {
    super::read_catalog(
        io(),
        catalog_path,
        catalog_key,
        account_number_hash,
        MetaVersion::V0_1,
    )
    .await
}

// Eager-text-extraction → MYE1-cache tests (MYND-328) moved to the desktop
// crate (`src-tauri/.../attachments/import_desktop.rs`): they exercise the
// desktop-only `lopdf`/`zip`/`quick-xml` extractor via
// `attachment_import_with_dir_ext`, which lives here but takes the extractor
// as an injected closure. The core `attachment_import_with_dir` used by these
// slots is extraction-free (no-op extractor), so an in-core assertion of "the
// MYE1 cache exists after import" cannot hold without the desktop producer.

// ---- hex round-trip ------------------------------------------------

#[test]
fn hex_encode_decode_round_trips() {
    let id = [0xAB; ATTACHMENT_ID_LEN];
    let hex = hex_encode(&id);
    assert_eq!(hex.len(), 64);
    assert_eq!(hex_decode_id(&hex), Some(id));
}

#[test]
fn hex_decode_rejects_wrong_length_and_uppercase() {
    assert!(hex_decode_id("abcd").is_none());
    assert!(hex_decode_id(&"A".repeat(64)).is_none()); // uppercase
    assert!(hex_decode_id(&"g".repeat(64)).is_none()); // non-hex
}

// ---- attachment_export (MYND-173) ----------------------------------

/// An import into a MIGRATED vault must write the vault's own generation.
///
/// This is the defect class the magic-detecting decoders hide: writing an
/// `MYA1` blob into an `NTV5` vault fails nothing. The blob decodes, the
/// catalog decodes, export round-trips, and every existing test here stays
/// green — the vault just quietly stops being one generation, against
/// §10.4.1 point 2. So the assertion has to be on the MAGIC BYTES on disk;
/// asserting behaviour cannot see this at all.
#[test]
fn attachment_import_writes_the_vaults_own_generation() {
    rt().block_on(async {
        let (tmp, state) = temp_vault_v0_2().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("shot.png".to_string()),
            },
        )
        .await
        .expect("import into a migrated vault succeeds");

        let blob =
            std::fs::read(tmp.path().join("attachments").join(&imported.id)).expect("blob on disk");
        assert_eq!(
            &blob[0..4],
            protocol::ATTACHMENT_BLOB_V0_2_MAGIC.as_slice(),
            "an attachment imported into an NTV5 vault must be MYA5, not MYA1"
        );

        // The catalog beside it was already version-routed; assert it too so
        // the pair cannot drift back apart.
        let catalog = std::fs::read(tmp.path().join("vault.attachments")).expect("catalog");
        assert_eq!(
            &catalog[0..4],
            protocol::CATALOG_BLOB_V0_2_MAGIC.as_slice(),
            "the catalog of a migrated vault must be MYC5"
        );
    });
}

// ---- ImportSource::BytesB64 (the mobile file picker's arm) --------

/// The base64 arm must store BYTE-IDENTICAL bytes to the array arm.
///
/// The two arms are one payload in two encodings, and the encoding is the
/// part no type checks: the array arm arrives as a `Vec<u8>` by
/// deserialization, this one as a `String` this module decodes. A decoder
/// that dropped or padded a byte would produce a different content-addressed
/// id — that is, a different attachment, silently, and one the user's next
/// import of the same file would not dedup against.
#[test]
fn the_base64_arm_stores_the_same_bytes_as_the_array_arm() {
    rt().block_on(async {
        let (tmp_a, state_a) = temp_vault().await;
        let array_arm = attachment_import_with_dir(
            tmp_a.path(),
            &state_a,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("shot.png".to_string()),
            },
        )
        .await
        .expect("the array arm imports");

        let (tmp_b0, state_b) = temp_vault().await;
        let base64_arm = attachment_import_with_dir(
            tmp_b0.path(),
            &state_b,
            ImportSource::BytesB64 {
                bytes_b64: B64.encode(PNG_BYTES),
                filename: Some("shot.png".to_string()),
            },
        )
        .await
        .expect("the base64 arm imports");

        assert_eq!(
            array_arm.id, base64_arm.id,
            "the same bytes must content-address to the same id"
        );
        assert_eq!(array_arm.size, base64_arm.size);
    });
}

/// A payload that will not decode is REFUSED, not imported as zero bytes.
///
/// The failure this pins: a decode that answered an empty `Vec` for a bad
/// input would store a zero-byte attachment under a valid content-addressed
/// id — a "success" indistinguishable from a broken file, and one the real
/// bytes would not dedup against on the next import.
#[test]
fn the_base64_arm_refuses_an_undecodable_payload() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let err = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::BytesB64 {
                bytes_b64: "not base64!!!".to_string(),
                filename: Some("shot.png".to_string()),
            },
        )
        .await
        .expect_err("an undecodable payload is not an import");
        assert!(matches!(err, AttachmentImportError::UnsupportedType));
        // The refusal happens while materializing the source, before the
        // pipeline writes anything, so the vault has no attachment blob.
        assert!(
            !tmp.path().join("attachments").exists(),
            "a refused payload must leave no blob behind"
        );
    });
}

#[test]
fn export_round_trips_imported_bytes() {
    // Import opaque bytes, export them to a user destination, and
    // assert the written file is byte-identical to the input.
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let payload = b"opaque generic file \x00\x01\x02 contents".to_vec();
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: payload.clone(),
                filename: Some("report.docx".to_string()),
            },
        )
        .await
        .expect("import succeeds");
        assert_eq!(imported.content_type, "application/octet-stream");

        let out = ScopedTempDir::new("attach-export-out").unwrap();
        let dest = out.path().join("report.docx");
        attachment_export_with_dir(tmp.path(), &state, &imported.id, dest.clone(), false)
            .await
            .expect("export succeeds");

        assert_eq!(std::fs::read(&dest).unwrap(), payload);
    });
}

#[test]
fn export_rejects_when_locked() {
    rt().block_on(async {
        let tmp = ScopedTempDir::new("attach-export-locked").unwrap();
        seed_vault_meta(tmp.path(), SEED_ACCOUNT_HASH);
        let state = VaultRuntimeState::default(); // Empty slot
        let out = ScopedTempDir::new("attach-export-out").unwrap();
        let result = attachment_export_with_dir(
            tmp.path(),
            &state,
            &"0".repeat(64),
            out.path().join("x.bin"),
            false,
        )
        .await;
        assert!(matches!(result, Err(AttachmentExportError::Locked)));
        assert!(!out.path().join("x.bin").exists());
    });
}

#[test]
fn export_unknown_id_is_not_found() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let out = ScopedTempDir::new("attach-export-out").unwrap();
        // Valid lowercase-hex id that was never imported.
        let result = attachment_export_with_dir(
            tmp.path(),
            &state,
            &"0".repeat(64),
            out.path().join("x.bin"),
            false,
        )
        .await;
        assert!(matches!(result, Err(AttachmentExportError::NotFound)));
        assert!(!out.path().join("x.bin").exists());
    });
}

#[test]
fn export_malformed_id_is_invalid() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let out = ScopedTempDir::new("attach-export-out").unwrap();
        let result = attachment_export_with_dir(
            tmp.path(),
            &state,
            "not-a-hex-id",
            out.path().join("x.bin"),
            false,
        )
        .await;
        assert!(matches!(result, Err(AttachmentExportError::InvalidId)));
    });
}

#[test]
fn export_existing_target_respects_overwrite_consent() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: b"v1 bytes".to_vec(),
                filename: Some("f.bin".to_string()),
            },
        )
        .await
        .expect("import");

        let out = ScopedTempDir::new("attach-export-out").unwrap();
        let dest = out.path().join("f.bin");
        // Pre-existing file at the destination.
        std::fs::write(&dest, b"pre-existing user file").unwrap();

        // overwrite=false rejects and leaves the existing file intact.
        let blocked =
            attachment_export_with_dir(tmp.path(), &state, &imported.id, dest.clone(), false).await;
        assert!(matches!(
            blocked,
            Err(AttachmentExportError::TargetAlreadyExists)
        ));
        assert_eq!(std::fs::read(&dest).unwrap(), b"pre-existing user file");

        // overwrite=true replaces it with the decrypted bytes.
        attachment_export_with_dir(tmp.path(), &state, &imported.id, dest.clone(), true)
            .await
            .expect("overwrite export succeeds");
        assert_eq!(std::fs::read(&dest).unwrap(), b"v1 bytes");
    });
}

#[test]
fn export_rejects_invalid_destination() {
    // A destination whose parent directory does not exist is rejected
    // cleanly (export-suite parity) before any decrypt.
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: b"bytes".to_vec(),
                filename: Some("f.bin".to_string()),
            },
        )
        .await
        .expect("import");
        let out = ScopedTempDir::new("attach-export-out").unwrap();
        let bad = out.path().join("no-such-dir").join("f.bin");
        let result = attachment_export_with_dir(tmp.path(), &state, &imported.id, bad, false).await;
        assert!(matches!(
            result,
            Err(AttachmentExportError::InvalidDestination)
        ));
    });
}

#[test]
fn export_rejects_a_destination_inside_a_guarded_root() {
    // The containment half, which this command did not have while its own
    // comment claimed export-suite parity. The destination is
    // WebView-supplied and the writer renames over an existing path, so
    // without this a page that skipped the save dialog could overwrite
    // `vault.meta` with attachment bytes.
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: b"bytes".to_vec(),
                filename: Some("f.bin".to_string()),
            },
        )
        .await
        .expect("import");
        let before = std::fs::read(tmp.path().join("vault.meta")).expect("meta on disk");

        let result = attachment_export_with_dir(
            tmp.path(),
            &state,
            &imported.id,
            tmp.path().join("vault.meta"),
            true,
        )
        .await;
        assert!(matches!(
            result,
            Err(AttachmentExportError::InvalidDestination)
        ));
        assert_eq!(
            std::fs::read(tmp.path().join("vault.meta")).expect("meta still on disk"),
            before,
            "the refused destination must be untouched"
        );
    });
}

#[test]
fn export_error_kind_covers_every_variant() {
    // Drift guard mirroring import_error_kind_covers_every_variant.
    use crate::io_failure_kind::IoFailureKind;
    let cases = [
        (AttachmentExportError::Locked, "Locked"),
        (AttachmentExportError::InvalidId, "InvalidId"),
        (AttachmentExportError::NotFound, "NotFound"),
        (AttachmentExportError::Corrupt, "Corrupt"),
        (
            AttachmentExportError::TargetAlreadyExists,
            "TargetAlreadyExists",
        ),
        (
            AttachmentExportError::InvalidDestination,
            "InvalidDestination",
        ),
        (AttachmentExportError::InvalidVaultMeta, "InvalidVaultMeta"),
        (
            AttachmentExportError::Io {
                io_error_kind: IoFailureKind::Other,
            },
            "Io",
        ),
        (AttachmentExportError::JoinFailure, "JoinFailure"),
    ];
    for (e, label) in cases {
        assert_eq!(attachment_export_error_kind(&e), label);
    }
}

// ---- slot gate -----------------------------------------------------

#[test]
fn import_rejects_when_locked() {
    rt().block_on(async {
        let tmp = ScopedTempDir::new("attach-locked").unwrap();
        seed_vault_meta(tmp.path(), SEED_ACCOUNT_HASH);
        let state = VaultRuntimeState::default(); // Empty slot
        let result = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("a.png".to_string()),
            },
        )
        .await;
        assert!(matches!(result, Err(AttachmentImportError::Locked)));
    });
}

#[test]
fn catalog_list_rejects_when_locked() {
    rt().block_on(async {
        let tmp = ScopedTempDir::new("attach-list-locked").unwrap();
        let state = VaultRuntimeState::default();
        let result = catalog_list_with_dir(tmp.path(), &state).await;
        assert!(matches!(result, Err(CatalogListError::Locked)));
    });
}

#[test]
fn delete_rejects_when_locked() {
    rt().block_on(async {
        let tmp = ScopedTempDir::new("attach-del-locked").unwrap();
        let state = VaultRuntimeState::default();
        let result = attachment_delete_with_dir(tmp.path(), &state, "0".repeat(64)).await;
        assert!(matches!(result, Err(AttachmentDeleteError::Locked)));
    });
}

// ---- cap + allowlist ----------------------------------------------

#[test]
fn import_rejects_oversize() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        // One byte over the cap. PNG header so it would otherwise pass
        // the sniff — proves cap is checked before sniff is irrelevant
        // (cap is first).
        let mut bytes = vec![0u8; MAX_ATTACHMENT_IMPORT_LEN + 1];
        bytes[..8].copy_from_slice(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
        let result = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes,
                filename: None,
            },
        )
        .await;
        assert!(matches!(
            result,
            Err(AttachmentImportError::Oversize { cap_bytes }) if cap_bytes == MAX_ATTACHMENT_IMPORT_LEN
        ));
    });
}

#[test]
fn import_accepts_unsupported_type_as_octet_stream() {
    // MYND-173: a type the sniffer does not recognize is no longer
    // rejected — it is stored as an opaque attachment with
    // `application/octet-stream`, the real filename, and the real size.
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: b"not a known file type at all".to_vec(),
                filename: Some("mystery.docx".to_string()),
            },
        )
        .await
        .expect("opaque import succeeds");

        assert!(!imported.deduplicated);
        assert_eq!(imported.content_type, "application/octet-stream");
        assert_eq!(imported.filename, "mystery.docx");
        assert_eq!(imported.size, b"not a known file type at all".len() as u64);
        assert_eq!(imported.id.len(), 64);

        // Blob + catalog are on disk and the row lists with octet-stream.
        assert!(tmp.path().join("attachments").join(&imported.id).exists());
        let rows = catalog_list_with_dir(tmp.path(), &state)
            .await
            .expect("list succeeds");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].content_type, "application/octet-stream");
        assert_eq!(rows[0].filename, "mystery.docx");
    });
}

#[test]
fn import_byte_source_without_filename_gets_bin_extension() {
    // An octet-stream byte-source with no caller filename falls back to
    // the generic `attachment.bin` auto-name (auto_filename `_` arm).
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: b"\x00\x01\x02 opaque blob".to_vec(),
                filename: None,
            },
        )
        .await
        .expect("opaque import succeeds");
        assert_eq!(imported.content_type, "application/octet-stream");
        assert_eq!(imported.filename, "attachment.bin");
    });
}

// ---- happy path + dedup -------------------------------------------

#[test]
fn import_stores_blob_and_catalog_then_lists() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("photo.png".to_string()),
            },
        )
        .await
        .expect("import succeeds");

        assert!(!imported.deduplicated);
        assert_eq!(imported.content_type, "image/png");
        assert_eq!(imported.filename, "photo.png");
        assert_eq!(imported.size, PNG_BYTES.len() as u64);
        assert_eq!(imported.id.len(), 64);
        // Not a decodable image (see the module-level fixture note), so no
        // compression fires — the insert-time-notice signal stays silent.
        assert_eq!(imported.original_size, None);
        assert!(!imported.container_changed);

        // Blob is on disk at attachments/<id>.
        let blob_path = tmp.path().join("attachments").join(&imported.id);
        assert!(blob_path.exists(), "blob must be written");
        // Catalog is on disk.
        assert!(tmp.path().join("vault.attachments").exists());

        // catalog_list returns the row.
        let rows = catalog_list_with_dir(tmp.path(), &state)
            .await
            .expect("list succeeds");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, imported.id);
        assert_eq!(rows[0].filename, "photo.png");
        assert_eq!(rows[0].content_type, "image/png");
    });
}

#[test]
fn import_dedups_identical_bytes() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let first = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("first.png".to_string()),
            },
        )
        .await
        .expect("first import");
        assert!(!first.deduplicated);

        // Same bytes, different filename → dedup hit, ORIGINAL metadata
        // returned (filename stays "first.png").
        let second = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("second.png".to_string()),
            },
        )
        .await
        .expect("second import");
        assert!(second.deduplicated, "identical bytes must dedup");
        assert_eq!(second.id, first.id);
        assert_eq!(second.filename, "first.png", "dedup returns original entry");

        // Still exactly one catalog row.
        let rows = catalog_list_with_dir(tmp.path(), &state).await.unwrap();
        assert_eq!(rows.len(), 1);
    });
}

#[test]
fn import_distinct_bytes_make_distinct_ids() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let a = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: None,
            },
        )
        .await
        .unwrap();
        let b = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PDF_BYTES.to_vec(),
                filename: None,
            },
        )
        .await
        .unwrap();
        assert_ne!(a.id, b.id);
        assert_eq!(a.content_type, "image/png");
        assert_eq!(b.content_type, "application/pdf");
        // Auto-filenames from the sniffed type.
        assert_eq!(a.filename, "attachment.png");
        assert_eq!(b.filename, "attachment.pdf");
        let rows = catalog_list_with_dir(tmp.path(), &state).await.unwrap();
        assert_eq!(rows.len(), 2);
    });
}

// ---- path-source import -------------------------------------------

#[test]
fn import_from_path_reads_the_file() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let src = tmp.path().join("source-image.png");
        std::fs::write(&src, PNG_BYTES).unwrap();
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Path {
                path: src.to_string_lossy().to_string(),
            },
        )
        .await
        .expect("path import succeeds");
        // Display filename derived from the path's final component.
        assert_eq!(imported.filename, "source-image.png");
        assert_eq!(imported.content_type, "image/png");
    });
}

// ---- delete --------------------------------------------------------

#[test]
fn delete_removes_blob_and_catalog_entry() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("doomed.png".to_string()),
            },
        )
        .await
        .unwrap();
        let blob_path = tmp.path().join("attachments").join(&imported.id);
        assert!(blob_path.exists());

        attachment_delete_with_dir(tmp.path(), &state, imported.id.clone())
            .await
            .expect("delete succeeds");

        assert!(!blob_path.exists(), "blob must be unlinked");
        let rows = catalog_list_with_dir(tmp.path(), &state).await.unwrap();
        assert!(rows.is_empty(), "catalog entry must be removed");
    });
}

#[test]
fn delete_absent_id_is_idempotent_ok() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        // Valid-shape id that was never imported.
        let id = "ab".repeat(32);
        let result = attachment_delete_with_dir(tmp.path(), &state, id).await;
        assert!(result.is_ok(), "deleting an absent id is idempotent Ok");
    });
}

// ---- rename --------------------------------------------------------

#[test]
fn rename_updates_catalog_filename() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("old.png".to_string()),
            },
        )
        .await
        .unwrap();

        attachment_rename_with_dir(
            tmp.path(),
            &state,
            imported.id.clone(),
            "  renamed.png  ".to_string(),
        )
        .await
        .expect("rename succeeds");

        // The blob is untouched; only the catalog filename changes (trimmed).
        let rows = catalog_list_with_dir(tmp.path(), &state).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, imported.id);
        assert_eq!(rows[0].filename, "renamed.png");
    });
}

// ---- attachment_set_folders (myne-md/myne#1075) --------------------

#[test]
fn set_folders_files_an_attachment_and_bumps_its_version() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("ders.pdf".to_string()),
            },
        )
        .await
        .unwrap();
        assert_eq!(imported.size, PNG_BYTES.len() as u64);

        attachment_set_folders_with_dir(
            tmp.path(),
            &state,
            vec![super::AttachmentFolderAssignment {
                id: imported.id.clone(),
                // Display case is preserved and the trailing slash is added:
                // this is a path a person sees, not a matching key.
                folder: "  Ders Notları  ".to_string(),
            }],
        )
        .await
        .expect("placement succeeds");

        let rows = catalog_list_with_dir(tmp.path(), &state).await.unwrap();
        assert_eq!(rows[0].folder, "Ders Notları/");

        // A move is a mutation of the id, so it must outrank a stale copy.
        let entries = read_catalog_raw(tmp.path(), &state).await;
        assert_eq!(entries.entries[&imported.id].version, 2);
    });
}

#[test]
fn set_folders_to_the_same_folder_writes_nothing() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("a.png".to_string()),
            },
        )
        .await
        .unwrap();
        let id = imported.id.clone();
        let place = |folder: &str| super::AttachmentFolderAssignment {
            id: id.clone(),
            folder: folder.to_string(),
        };
        attachment_set_folders_with_dir(tmp.path(), &state, vec![place("Inbox/")])
            .await
            .expect("first placement");
        attachment_set_folders_with_dir(tmp.path(), &state, vec![place("Inbox/")])
            .await
            .expect("second placement is a no-op");
        let entries = read_catalog_raw(tmp.path(), &state).await;
        // Import is 1, the first placement 2, and the no-op adds nothing.
        assert_eq!(entries.entries[&id].version, 2);
    });
}

#[test]
fn set_folders_refuses_a_path_that_is_not_canonical() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("a.png".to_string()),
            },
        )
        .await
        .unwrap();
        for bad in ["../escape/", "a/../b/", "back\\slash/"] {
            let result = attachment_set_folders_with_dir(
                tmp.path(),
                &state,
                vec![super::AttachmentFolderAssignment {
                    id: imported.id.clone(),
                    folder: bad.to_string(),
                }],
            )
            .await;
            assert!(
                matches!(result, Err(AttachmentPlacementError::InvalidFolder)),
                "{bad} must be refused, got {result:?}"
            );
        }
        // And nothing was written by any of them.
        let rows = catalog_list_with_dir(tmp.path(), &state).await.unwrap();
        assert_eq!(rows[0].folder, "");
    });
}

#[test]
fn set_folders_is_all_or_nothing_on_a_bad_row() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("a.png".to_string()),
            },
        )
        .await
        .unwrap();
        let result = attachment_set_folders_with_dir(
            tmp.path(),
            &state,
            vec![
                super::AttachmentFolderAssignment {
                    id: imported.id.clone(),
                    folder: "Inbox/".to_string(),
                },
                super::AttachmentFolderAssignment {
                    id: imported.id.clone(),
                    folder: "../no/".to_string(),
                },
            ],
        )
        .await;
        assert!(matches!(
            result,
            Err(AttachmentPlacementError::InvalidFolder)
        ));
        let rows = catalog_list_with_dir(tmp.path(), &state).await.unwrap();
        assert_eq!(
            rows[0].folder, "",
            "the good row must not have landed either"
        );
    });
}

#[test]
fn rename_absent_id_is_not_found() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let id = "ab".repeat(32); // valid shape, never imported
        let result = attachment_rename_with_dir(tmp.path(), &state, id, "x.png".to_string()).await;
        assert!(matches!(
            result,
            Err(AttachmentRenameError::AttachmentNotFound)
        ));
    });
}

#[test]
fn rename_rejects_invalid_id() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let result =
            attachment_rename_with_dir(tmp.path(), &state, "not-hex".to_string(), "x".into()).await;
        assert!(matches!(result, Err(AttachmentRenameError::InvalidId)));
    });
}

#[test]
fn rename_rejects_empty_filename() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let id = "ab".repeat(32);
        let result = attachment_rename_with_dir(tmp.path(), &state, id, "   ".to_string()).await;
        assert!(matches!(result, Err(AttachmentRenameError::EmptyFilename)));
    });
}

#[test]
fn rename_rejects_when_locked() {
    rt().block_on(async {
        let tmp = ScopedTempDir::new("attach-rename-locked").unwrap();
        seed_vault_meta(tmp.path(), SEED_ACCOUNT_HASH);
        let state = VaultRuntimeState::default(); // empty slot
        let result =
            attachment_rename_with_dir(tmp.path(), &state, "ab".repeat(32), "x.png".to_string())
                .await;
        assert!(matches!(result, Err(AttachmentRenameError::Locked)));
    });
}

#[test]
fn delete_rejects_invalid_id() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let result = attachment_delete_with_dir(tmp.path(), &state, "not-hex".to_string()).await;
        assert!(matches!(result, Err(AttachmentDeleteError::InvalidId)));
    });
}

// ---- catalog_list fall-back-to-empty ------------------------------

#[test]
fn catalog_list_empty_when_no_catalog_file() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let rows = catalog_list_with_dir(tmp.path(), &state)
            .await
            .expect("absent catalog → empty list");
        assert!(rows.is_empty());
    });
}

#[test]
fn catalog_list_empty_when_catalog_tampered() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        // Seed a valid catalog via an import, then corrupt it.
        attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: None,
            },
        )
        .await
        .unwrap();
        let catalog_path = tmp.path().join("vault.attachments");
        let mut bytes = std::fs::read(&catalog_path).unwrap();
        // Flip a ciphertext byte past the 34-byte header.
        bytes[40] ^= 0xFF;
        std::fs::write(&catalog_path, &bytes).unwrap();

        let rows = catalog_list_with_dir(tmp.path(), &state)
            .await
            .expect("tampered catalog → empty list (§9.10.4)");
        assert!(rows.is_empty());
    });
}

// ── myne#308: an undecodable catalog must not be REBUILT from empty ────
//
// §9.10.4's fall-back-to-empty is right for a reader (the library shows
// empty, the ciphertext and the blobs are intact, and a backup or a sync
// peer's §11.4 union merge can still repair it) and destructive for a
// writer. Import used it, so one flipped byte plus one paste replaced the
// only record of every other attachment's content type, filename, size and
// created-at with a valid single-entry catalog — and armed the next unlock's
// stray-blob reclaim to unlink every blob the new catalog did not name.
#[test]
fn import_refuses_to_rewrite_an_undecodable_catalog() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("first.png".into()),
            },
        )
        .await
        .unwrap();
        let catalog_path = tmp.path().join("vault.attachments");
        let mut corrupt = std::fs::read(&catalog_path).unwrap();
        corrupt[40] ^= 0xFF; // one ciphertext byte, past the 34-byte header
        std::fs::write(&catalog_path, &corrupt).unwrap();

        // A second import must REFUSE rather than rebuild.
        let err = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                // Different bytes → a different id, so this is a genuine
                // second entry rather than a dedup hit.
                bytes: [PNG_BYTES, b"second"].concat(),
                filename: Some("second.png".into()),
            },
        )
        .await
        .expect_err("import must refuse an undecodable catalog");
        assert!(
            matches!(err, AttachmentImportError::CatalogUndecodable),
            "expected CatalogUndecodable, got {err:?}"
        );

        // …and the on-disk ciphertext is byte-identical, so restoring it
        // from a backup — or a peer's merge — still recovers every entry.
        assert_eq!(
            std::fs::read(&catalog_path).unwrap(),
            corrupt,
            "the refusal must leave the catalog untouched"
        );
    });
}

/// The base case must keep working: a vault that has never had a catalog.
/// Refusing there would make the FIRST import impossible.
#[test]
fn import_into_a_vault_with_no_catalog_still_succeeds() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        assert!(!tmp.path().join("vault.attachments").exists());
        attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: None,
            },
        )
        .await
        .expect("absent catalog is the §9.10.4 base case, not a refusal");
        assert!(tmp.path().join("vault.attachments").exists());
    });
}

// ---- error_kind helper drift --------------------------------------

#[test]
fn import_error_kind_covers_every_variant() {
    assert_eq!(
        attachment_import_error_kind(&AttachmentImportError::Locked),
        "Locked"
    );
    assert_eq!(
        attachment_import_error_kind(&AttachmentImportError::Oversize { cap_bytes: 1 }),
        "Oversize"
    );
    assert_eq!(
        attachment_import_error_kind(&AttachmentImportError::UnsupportedType),
        "UnsupportedType"
    );
    assert_eq!(
        attachment_import_error_kind(&AttachmentImportError::InvalidVaultMeta),
        "InvalidVaultMeta"
    );
    assert_eq!(
        attachment_import_error_kind(&AttachmentImportError::EncodeFailed),
        "EncodeFailed"
    );
    assert_eq!(
        attachment_import_error_kind(&AttachmentImportError::JoinFailure),
        "JoinFailure"
    );
    assert_eq!(
        attachment_import_error_kind(&AttachmentImportError::Io {
            io_error_kind: crate::io_failure_kind::IoFailureKind::Other
        }),
        "Io"
    );
}

// ---- round-trip: decode the stored blob with the codec ------------

#[test]
fn imported_blob_decodes_under_the_vault_keys() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: PNG_BYTES.to_vec(),
                filename: Some("rt.png".to_string()),
            },
        )
        .await
        .unwrap();

        // Recompute the vault keys the same way the fixture does.
        let items_key = [SEED_ITEMS; 32];
        let items_key_id = [SEED_ITEMS_ID; 16];
        let id = hex_decode_id(&imported.id).unwrap();
        let blob = std::fs::read(tmp.path().join("attachments").join(&imported.id)).unwrap();
        let plaintext = protocol::decode_attachment_blob(
            &blob,
            &id,
            imported.content_type.as_bytes(),
            &items_key,
            &items_key_id,
        )
        .expect("stored blob must decode under the vault's items_key");
        assert_eq!(plaintext.as_slice(), PNG_BYTES);
    });
}

// ---- ingest-time compression (task 6, ingest-image-compression) ---

/// A real, decodable, downscale-eligible PNG (3000x1500, exceeding the
/// transform's long-edge ceiling), built by `compress.rs`'s own fixture
/// builder so the "`Uncompressed` DEFLATE, so the re-encode reliably wins
/// instead of depending on the PNG encoder's compression luck" trick is
/// stated once and both suites move together if the ceiling does.
fn make_oversized_png() -> Vec<u8> {
    compress::make_png(
        3000,
        1500,
        image::codecs::png::CompressionType::Uncompressed,
    )
}

/// A `Hooks` that no-ops every lifecycle call — same helper shape as
/// `prefs::commands::tests::noop_hooks`, duplicated here rather than
/// exposed cross-module since it is a one-line `Arc::new`.
fn noop_hooks() -> crate::hooks::Hooks {
    std::sync::Arc::new(crate::hooks::NoopHooks)
}

#[test]
fn import_compresses_oversized_png_and_stores_final_bytes() {
    // Acceptance: "the stored id and catalog `size` reflect the
    // compressed bytes." The preference defaults on, so a real
    // downscale-eligible PNG must be re-encoded before the id/size are
    // computed, not the original bytes.
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let png = make_oversized_png();
        let (expected_bytes, expected_content_type) =
            match compress::compress_for_import(&png, "image/png") {
                CompressOutcome::Compressed {
                    bytes,
                    content_type,
                } => (bytes, content_type),
                CompressOutcome::Unchanged => {
                    panic!("fixture must compress for this test to mean anything")
                }
            };

        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: png.clone(),
                filename: Some("screenshot.png".to_string()),
            },
        )
        .await
        .expect("import succeeds");

        assert_eq!(imported.content_type, expected_content_type);
        assert_eq!(imported.size, expected_bytes.len() as u64);
        assert!(imported.size < png.len() as u64);
        // Container changed (png -> webp): filename extension follows.
        assert_eq!(imported.filename, "screenshot.webp");
        // Insert-time-notice signal: a fresh, actually-compressed import
        // carries the pre-compression size and flags the container swap.
        assert_eq!(imported.original_size, Some(png.len() as u64));
        assert!(imported.container_changed);

        let items_key = [SEED_ITEMS; 32];
        let items_key_id = [SEED_ITEMS_ID; 16];
        let id = hex_decode_id(&imported.id).unwrap();
        let blob = std::fs::read(tmp.path().join("attachments").join(&imported.id)).unwrap();
        let plaintext = protocol::decode_attachment_blob(
            &blob,
            &id,
            imported.content_type.as_bytes(),
            &items_key,
            &items_key_id,
        )
        .expect("stored blob decodes under the vault's items_key");
        assert_eq!(
            plaintext.as_slice(),
            expected_bytes.as_slice(),
            "stored plaintext must be the COMPRESSED bytes, not the original"
        );
    });
}

#[test]
fn import_dedups_after_compression() {
    // Acceptance: "importing the same source twice deduplicates to one
    // blob." Dedup keys on the id computed from the POST-compression
    // bytes, and the transform is deterministic (task 1), so two
    // imports of the same source must collide.
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let png = make_oversized_png();
        let first = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: png.clone(),
                filename: None,
            },
        )
        .await
        .expect("first import succeeds");
        assert!(!first.deduplicated);
        assert!(
            first.original_size.is_some(),
            "the fresh import actually compressed"
        );

        let second = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: png,
                filename: None,
            },
        )
        .await
        .expect("second import succeeds");
        assert!(second.deduplicated);
        assert_eq!(second.id, first.id);
        // A dedup hit must never carry the insert-time-notice signal —
        // whatever compression happened, happened on the FIRST import.
        assert_eq!(second.original_size, None);
        assert!(!second.container_changed);

        let rows = catalog_list_with_dir(tmp.path(), &state)
            .await
            .expect("list succeeds");
        assert_eq!(rows.len(), 1, "compression must not defeat dedup");
    });
}

#[test]
fn import_with_preference_off_is_byte_identical() {
    // Acceptance: "with the preference off, import is byte-identical to
    // pre-feature behaviour."
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        crate::plugins::prefs::commands::set_attachment_compression_enabled_with_dir(
            tmp.path(),
            &state,
            &noop_hooks(),
            false,
            io(),
            &host(),
        )
        .await
        .expect("setter succeeds");

        let png = make_oversized_png();
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: png.clone(),
                filename: Some("screenshot.png".to_string()),
            },
        )
        .await
        .expect("import succeeds");

        assert_eq!(imported.content_type, "image/png");
        assert_eq!(imported.size, png.len() as u64);
        assert_eq!(imported.filename, "screenshot.png");
        // Preference off: no transform ran, so no notice signal either.
        assert_eq!(imported.original_size, None);
        assert!(!imported.container_changed);

        let items_key = [SEED_ITEMS; 32];
        let items_key_id = [SEED_ITEMS_ID; 16];
        let id = hex_decode_id(&imported.id).unwrap();
        let blob = std::fs::read(tmp.path().join("attachments").join(&imported.id)).unwrap();
        let plaintext = protocol::decode_attachment_blob(
            &blob,
            &id,
            imported.content_type.as_bytes(),
            &items_key,
            &items_key_id,
        )
        .expect("stored blob decodes under the vault's items_key");
        assert_eq!(plaintext.as_slice(), png.as_slice());
    });
}

#[test]
fn import_with_undecodable_prefs_blob_never_compresses() {
    // Acceptance: "an unreadable prefs blob results in NO compression."
    //
    // This is the case the fail-closed gate exists for, and it is the one
    // that is easy to believe is already covered when it is not. § 9.5.5
    // degrades an undecodable `vault.prefs` to DEFAULTS, and the default of
    // `attachment_compression_enabled` is `true` — so a gate reading the
    // plain `PrefsView` would compress here while looking, at the call
    // site, exactly like a user who left the switch on. The vault is
    // otherwise entirely healthy: `vault.meta` is valid, the slot is
    // unlocked, and the import SUCCEEDS. Only the prefs blob is damaged.
    //
    // The import still storing the ORIGINAL bytes is the whole assertion.
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        // A real prefs write first, so the file exists and the failure is
        // `Undecodable` rather than `Absent` — the two are different
        // answers (absent means "never changed the default", which IS an
        // answer; undecodable means nobody can read what they chose).
        crate::plugins::prefs::commands::set_attachment_compression_enabled_with_dir(
            tmp.path(),
            &state,
            &noop_hooks(),
            true,
            io(),
            &host(),
        )
        .await
        .expect("setter succeeds");
        let prefs_path = tmp.path().join("vault.prefs");
        assert!(prefs_path.exists(), "the blob must exist to be corrupted");
        std::fs::write(&prefs_path, b"MYP1 but not really, this will not decode").unwrap();

        let png = make_oversized_png();
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: png.clone(),
                filename: Some("screenshot.png".to_string()),
            },
        )
        .await
        .expect("a damaged prefs blob must not fail the import");

        assert_eq!(
            imported.size,
            png.len() as u64,
            "the ORIGINAL bytes must be stored when the preference cannot be read"
        );
        assert_eq!(imported.content_type, "image/png");
        assert_eq!(imported.filename, "screenshot.png");
        assert_eq!(imported.original_size, None);
        assert!(!imported.container_changed);

        let items_key = [SEED_ITEMS; 32];
        let items_key_id = [SEED_ITEMS_ID; 16];
        let id = hex_decode_id(&imported.id).unwrap();
        let blob = std::fs::read(tmp.path().join("attachments").join(&imported.id)).unwrap();
        let plaintext = protocol::decode_attachment_blob(
            &blob,
            &id,
            imported.content_type.as_bytes(),
            &items_key,
            &items_key_id,
        )
        .expect("stored blob decodes under the vault's items_key");
        assert_eq!(plaintext.as_slice(), png.as_slice());
    });
}

#[test]
fn import_with_absent_prefs_blob_still_compresses() {
    // The other side of the gate, and the reason it keys on the read's
    // ORIGIN rather than on "did the read succeed". A vault that has never
    // opened Settings has no `vault.prefs` at all — the standard state of
    // every fresh vault — and "never changed the default" is an answer, not
    // a damaged blob. Failing closed there would ship the feature disabled
    // for exactly the users who never turned it off.
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        assert!(
            !tmp.path().join("vault.prefs").exists(),
            "this test's premise is a vault with no prefs blob"
        );

        let png = make_oversized_png();
        let imported = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: png.clone(),
                filename: Some("screenshot.png".to_string()),
            },
        )
        .await
        .expect("import succeeds");

        assert!(
            imported.original_size.is_some(),
            "an absent prefs blob means the default (on), so the transform must run"
        );
        assert!(imported.size < png.len() as u64);
    });
}

#[test]
fn import_with_corrupt_vault_meta_fails_before_any_blob_is_written() {
    // Adjacent to the two above, and deliberately kept separate: a corrupt
    // `vault.meta` is not a prefs failure, it is an import failure. The
    // `account_number_hash` the catalog AAD binds is unreadable, so there
    // is no correct blob to write and the whole import fails closed.
    rt().block_on(async {
        let tmp = ScopedTempDir::new("attach-compress-unreadable-meta").expect("tempdir");
        // Deliberately corrupt vault.meta (too short to parse) rather
        // than seeding a valid one.
        std::fs::write(tmp.path().join("vault.meta"), b"not a real vault.meta").unwrap();
        let state = unlocked_state().await;

        let png = make_oversized_png();
        let result = attachment_import_with_dir(
            tmp.path(),
            &state,
            ImportSource::Bytes {
                bytes: png,
                filename: None,
            },
        )
        .await;
        assert!(
            matches!(
                result,
                Err(AttachmentImportError::InvalidVaultMeta)
                    | Err(AttachmentImportError::Io { .. })
            ),
            "expected the corrupt vault.meta to fail the import closed, got {result:?}"
        );
        assert!(
            !tmp.path().join("attachments").exists(),
            "no blob may be written when the import fails before compression can run"
        );
    });
}

#[test]
fn rename_extension_swaps_a_real_extension_and_appends_otherwise() {
    // The ordinary case: a container change makes `screenshot.png` a lie
    // (PRD story 17), so the extension follows the bytes.
    assert_eq!(
        rename_extension_for_content_type("screenshot.png", "image/webp"),
        "screenshot.webp"
    );
    // Only the LAST extension moves; a dotted stem is part of the name.
    assert_eq!(
        rename_extension_for_content_type("v1.2.final.png", "image/webp"),
        "v1.2.final.webp"
    );
    // No extension at all: append rather than invent a stem.
    assert_eq!(
        rename_extension_for_content_type("screenshot", "image/webp"),
        "screenshot.webp"
    );
    // A LEADING dot is not an extension separator. Splitting on it would
    // leave an empty stem and store the attachment as a bare `.webp`,
    // discarding the user's whole filename — a rename that loses more than
    // it fixes.
    assert_eq!(
        rename_extension_for_content_type(".hidden", "image/webp"),
        ".hidden.webp"
    );
    assert_eq!(
        rename_extension_for_content_type(".hidden.png", "image/webp"),
        ".hidden.webp"
    );
}

// Touch the SubkeyRole import so the catalog KEK derivation is
// exercised against a known role (compile-level: the import is used
// by every command; this is a belt assertion the role exists).
#[test]
fn catalog_kek_role_is_distinct_from_id_hmac() {
    let root = [SEED_ROOT; 32];
    let kek = derive_subkey(&root, SubkeyRole::AttachmentsCatalogKey);
    let id_hmac = derive_subkey(&root, SubkeyRole::AttachmentsIdHmac);
    assert_ne!(*kek, *id_hmac);
}

// ---- attachment_unused_list (MYND-171) ----------------------------

/// A PNG payload tagged with a distinguishing byte: distinct tags yield
/// distinct content-addressed ids (identical bytes would dedup to one).
fn png_with_tag(tag: u8) -> Vec<u8> {
    let mut v = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    v.push(tag);
    v
}

async fn import_tagged(tmp: &ScopedTempDir, state: &VaultRuntimeState, tag: u8) -> String {
    attachment_import_with_dir(
        tmp.path(),
        state,
        ImportSource::Bytes {
            bytes: png_with_tag(tag),
            filename: Some(format!("a{tag}.png")),
        },
    )
    .await
    .expect("import")
    .id
}

/// Import with an explicit scope: the `Chat` arm is the paste path, whose
/// row no note refers to (myne-md/myne#913).
async fn import_tagged_scoped(
    tmp: &ScopedTempDir,
    state: &VaultRuntimeState,
    tag: u8,
    scope: AttachmentScope,
) -> String {
    super::attachment_import_with_dir(
        io(),
        &host(),
        tmp.path(),
        state,
        ImportSource::Bytes {
            bytes: png_with_tag(tag),
            filename: Some(format!("a{tag}.png")),
        },
        scope,
    )
    .await
    .expect("import")
    .id
}

async fn create_note(notes_dir: &Path, state: &VaultRuntimeState, body: &str) -> String {
    std::fs::create_dir_all(notes_dir).unwrap();
    crate::plugins::notes::commands::note_create_with_dir(
        notes_dir.to_path_buf(),
        state,
        body.to_string(),
        &crate::vault_io::StdVaultIo,
        &crate::host::NoopHost,
    )
    .await
    .expect("note_create")
}

/// Seal `body` as a `.myn` blob bound to `note_id` — the same encoding a
/// snapshot carries, which is why the scan can decode both with one key.
async fn encode_note_for_test(state: &VaultRuntimeState, note_id: &str, body: &str) -> Vec<u8> {
    let (_guard, items_key, items_key_id, _root) = state
        .hold_unlocked_attachment_material()
        .await
        .expect("the fixture vault must be unlocked");
    let uuid = uuid::Uuid::parse_str(note_id).expect("note uuid");
    protocol::encode_new_note(&items_key, &items_key_id, uuid.as_bytes(), body.as_bytes())
        .expect("encode note")
}

/// Unused ids as an order-independent set (the command returns catalog
/// `BTreeMap` order; tests assert membership, not order).
async fn unused_ids(
    tmp: &ScopedTempDir,
    state: &VaultRuntimeState,
) -> std::collections::BTreeSet<String> {
    // u64::MAX disables the SYNC-10 grace window so these tests see every
    // never-referenced attachment regardless of its (just-set) created_at.
    attachment_unused_list_with_dir(tmp.path(), state, u64::MAX)
        .await
        .expect("unused_list")
        .into_iter()
        .map(|e| e.id)
        .collect()
}

#[test]
fn unused_list_rejects_when_locked() {
    rt().block_on(async {
        let tmp = ScopedTempDir::new("attach-unused-locked").unwrap();
        let state = VaultRuntimeState::default(); // Empty slot
        let result = attachment_unused_list_with_dir(tmp.path(), &state, u64::MAX).await;
        assert!(matches!(result, Err(AttachmentUnusedListError::Locked)));
    });
}

#[test]
fn unused_list_empty_when_no_attachments() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        assert!(unused_ids(&tmp, &state).await.is_empty());
    });
}

#[test]
fn unused_list_reports_never_referenced_and_orphaned() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let notes_dir = tmp.path().join("notes");
        let a = import_tagged(&tmp, &state, 1).await;
        let b = import_tagged(&tmp, &state, 2).await;

        // `a` referenced by a note; `b` imported but never inserted →
        // the never-referenced import IS unused.
        let _note_a = create_note(&notes_dir, &state, &format!("![[att:{a}]]")).await;
        assert_eq!(
            unused_ids(&tmp, &state).await,
            std::collections::BTreeSet::from([b.clone()])
        );

        // Reference `b` too → nothing unused.
        let note_b = create_note(&notes_dir, &state, &format!("![[att:{b}]]")).await;
        assert!(unused_ids(&tmp, &state).await.is_empty());

        // Delete the note referencing `b` (orphan it) → `b` unused again.
        std::fs::remove_file(notes_dir.join(format!("{note_b}.myn"))).unwrap();
        assert_eq!(
            unused_ids(&tmp, &state).await,
            std::collections::BTreeSet::from([b.clone()])
        );

        // `a` is never offered for cleanup — it stayed referenced.
        assert!(!unused_ids(&tmp, &state).await.contains(&a));
    });
}

#[test]
fn unused_list_withholds_recently_added_within_grace() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let t0 = host().now_unix_secs();
        // A never-referenced import — "unused", but freshly added (e.g. a
        // just-shared, not-yet-filed file). SYNC-10: it must not appear in
        // the Clean-Unused review until the grace window elapses.
        let a = import_tagged(&tmp, &state, 3).await;

        // Within the grace window → withheld.
        let within = attachment_unused_list_with_dir(
            tmp.path(),
            &state,
            t0 + UNUSED_CLEANUP_GRACE_SECS - 10,
        )
        .await
        .expect("unused_list");
        assert!(
            !within.iter().any(|e| e.id == a),
            "recent import is withheld"
        );

        // Past the grace window → offered for cleanup again.
        let past = attachment_unused_list_with_dir(
            tmp.path(),
            &state,
            t0 + UNUSED_CLEANUP_GRACE_SECS + 10,
        )
        .await
        .expect("unused_list");
        assert!(
            past.iter().any(|e| e.id == a),
            "aged-out import is cleanable"
        );
    });
}

#[test]
fn unused_list_excludes_deduped_shared_attachment() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let notes_dir = tmp.path().join("notes");
        let a = import_tagged(&tmp, &state, 7).await;
        // Two notes embed the SAME content-addressed id (one shared
        // blob); the second uses the alias form to exercise that parse.
        let n1 = create_note(&notes_dir, &state, &format!("![[att:{a}]]")).await;
        let _n2 = create_note(&notes_dir, &state, &format!("see ![[att:{a}|pic]] ok")).await;

        // Remove the first note; the second still references `a`.
        std::fs::remove_file(notes_dir.join(format!("{n1}.myn"))).unwrap();
        assert!(
            unused_ids(&tmp, &state).await.is_empty(),
            "a shared attachment must not be listed unused while any note references it"
        );
    });
}

#[test]
fn unused_list_fail_closed_on_unreadable_note() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let notes_dir = tmp.path().join("notes");
        // `_a` would be unused — but an unreadable note must abort the
        // whole computation rather than risk a false "unused" verdict.
        let _a = import_tagged(&tmp, &state, 9).await;
        let nid = create_note(&notes_dir, &state, "plain note, no embeds").await;
        // Corrupt the blob in place → decode fails → fail-closed.
        std::fs::write(
            notes_dir.join(format!("{nid}.myn")),
            b"not a valid MY01 blob",
        )
        .unwrap();
        let result = attachment_unused_list_with_dir(tmp.path(), &state, u64::MAX).await;
        assert!(matches!(
            result,
            Err(AttachmentUnusedListError::NoteScanFailed)
        ));
    });
}

// ---- attachment_clean_unused (MYND-171) ---------------------------

fn blob_exists(tmp: &ScopedTempDir, id: &str) -> bool {
    tmp.path().join("attachments").join(id).exists()
}

async fn catalog_ids(tmp: &ScopedTempDir, state: &VaultRuntimeState) -> Vec<String> {
    catalog_list_with_dir(tmp.path(), state)
        .await
        .expect("catalog_list")
        .into_iter()
        .map(|e| e.id)
        .collect()
}

#[test]
fn clean_unused_erases_orphan_and_reports_counts() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let a = import_tagged(&tmp, &state, 1).await; // unused, 9 bytes
        assert!(blob_exists(&tmp, &a));

        let result = attachment_clean_unused_with_dir(tmp.path(), &state, vec![a.clone()])
            .await
            .expect("clean");
        assert_eq!(
            result,
            CleanResult {
                deleted: 1,
                skipped: 0,
                bytes_reclaimed: png_with_tag(1).len() as u64,
            }
        );
        // Catalog entry dropped + blob unlinked.
        assert!(!catalog_ids(&tmp, &state).await.contains(&a));
        assert!(!blob_exists(&tmp, &a));
    });
}

#[test]
fn clean_unused_skips_referenced_toctou() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let notes_dir = tmp.path().join("notes");
        let a = import_tagged(&tmp, &state, 2).await;
        // A note references `a` — simulates a note that gained the
        // reference between the review list and the confirm.
        create_note(&notes_dir, &state, &format!("![[att:{a}]]")).await;

        let result = attachment_clean_unused_with_dir(tmp.path(), &state, vec![a.clone()])
            .await
            .expect("clean");
        assert_eq!(
            result,
            CleanResult {
                deleted: 0,
                skipped: 1,
                bytes_reclaimed: 0,
            }
        );
        // Still-referenced attachment is untouched.
        assert!(catalog_ids(&tmp, &state).await.contains(&a));
        assert!(blob_exists(&tmp, &a));
    });
}

/// #257: a snapshot is a restorable copy of a note, so an attachment it
/// embeds is still referenced. The scan walked `notes/` only, so removing
/// the embed from the LIVE note was enough to have the blob classified
/// "not used in any note" and erased — while `snapshot_restore` would
/// happily bring the old body back, embed span and all, pointing at a blob
/// that no longer exists.
#[test]
fn clean_unused_keeps_an_attachment_a_snapshot_still_embeds() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let notes_dir = tmp.path().join("notes");
        let a = import_tagged(&tmp, &state, 7).await;

        // The live note does NOT reference the attachment; a snapshot of an
        // earlier revision does. This is the ordinary shape of "I removed
        // the image from the note but the history still has it".
        let nid = create_note(&notes_dir, &state, "the current body, image removed").await;
        let snapshots_dir = tmp.path().join("snapshots");
        std::fs::create_dir_all(&snapshots_dir).unwrap();
        // A snapshot is sealed under the NOTE's uuid, exactly like the live
        // note — which is what lets the scan decode it with no new key.
        let snap_uuid = "01930000-0000-7000-8000-0000000000aa";
        let blob = encode_note_for_test(
            &state,
            &nid,
            &format!("an earlier revision ![[att:{a}]] with the image"),
        )
        .await;
        std::fs::write(snapshots_dir.join(format!("{nid}__{snap_uuid}.myn")), &blob).unwrap();

        let result = attachment_clean_unused_with_dir(tmp.path(), &state, vec![a.clone()])
            .await
            .expect("clean");
        assert_eq!(
            result,
            CleanResult {
                deleted: 0,
                skipped: 1,
                bytes_reclaimed: 0,
            },
            "an attachment a restorable snapshot embeds is still referenced"
        );
        assert!(blob_exists(&tmp, &a), "the blob must survive the sweep");
    });
}

/// The fail-closed posture extends to the second corpus: a snapshot we
/// cannot read means we cannot determine the unused set, so nothing is
/// erased. Skipping it silently is what would under-count references.
#[test]
fn clean_unused_fail_closed_on_unreadable_snapshot() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let notes_dir = tmp.path().join("notes");
        let a = import_tagged(&tmp, &state, 8).await;
        let nid = create_note(&notes_dir, &state, "plain note").await;

        let snapshots_dir = tmp.path().join("snapshots");
        std::fs::create_dir_all(&snapshots_dir).unwrap();
        let snap_uuid = "01930000-0000-7000-8000-0000000000bb";
        std::fs::write(
            snapshots_dir.join(format!("{nid}__{snap_uuid}.myn")),
            b"corrupt snapshot blob",
        )
        .unwrap();

        let result = attachment_clean_unused_with_dir(tmp.path(), &state, vec![a.clone()]).await;
        assert!(matches!(
            result,
            Err(AttachmentCleanUnusedError::NoteScanFailed)
        ));
        assert!(blob_exists(&tmp, &a), "an aborted sweep erases nothing");
    });
}

#[test]
fn clean_unused_fail_closed_on_unreadable_note() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let notes_dir = tmp.path().join("notes");
        let a = import_tagged(&tmp, &state, 3).await; // would be erased
        let nid = create_note(&notes_dir, &state, "plain note").await;
        std::fs::write(notes_dir.join(format!("{nid}.myn")), b"corrupt blob").unwrap();

        let result = attachment_clean_unused_with_dir(tmp.path(), &state, vec![a.clone()]).await;
        assert!(matches!(
            result,
            Err(AttachmentCleanUnusedError::NoteScanFailed)
        ));
        // Nothing erased — the corrupt note aborted the whole sweep.
        assert!(catalog_ids(&tmp, &state).await.contains(&a));
        assert!(blob_exists(&tmp, &a));
    });
}

/// **A conversation counts as a reference** (myne-md/myne#913).
///
/// The note scan cannot see a chat attachment's only reference, so reading
/// notes alone made every pasted file look unreferenced seven days later.
/// The sweep now reads the conversations too, which is what makes BOTH
/// directions true: a file a live conversation names is never offered, and a
/// file nothing names (a discarded paste, or one whose conversation was
/// deleted) is not stranded forever with no erasure path.
#[test]
fn unused_list_counts_a_conversation_as_a_reference() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let named = import_tagged_scoped(&tmp, &state, 31, AttachmentScope::Chat).await;
        let orphan = import_tagged_scoped(&tmp, &state, 32, AttachmentScope::Chat).await;
        // The payload is the client's own shape; this crate only needs it to
        // be an object with `turns`, and the id is found by the hex scan.
        let payload = format!("{{\"turns\":[{{\"attachments\":[{{\"id\":\"{named}\"}}]}}]}}");
        crate::plugins::chats::commands::chats_create_with_dir(
            io(),
            tmp.path(),
            &state,
            &noop_hooks(),
            crate::plugins::chats::commands::ChatsCreateRequest {
                first_turn_payload: &payload,
                now_unix_millis: 1_700_000_000_000,
                requested_id_hex: None,
                note_id: None,
                folder: None,
            },
        )
        .await
        .expect("create conversation");

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + UNUSED_CLEANUP_GRACE_SECS
            + 1;
        let listed = attachment_unused_list_with_dir(tmp.path(), &state, now)
            .await
            .expect("list");
        let ids: Vec<&str> = listed.iter().map(|entry| entry.id.as_str()).collect();

        assert!(
            !ids.contains(&named.as_str()),
            "a file a live conversation names is never offered: {ids:?}"
        );
        assert!(
            ids.contains(&orphan.as_str()),
            "a chat row nothing names is offered, or it can never be erased: {ids:?}"
        );
    });
}

/// And the sweep itself makes the same call, because the ids come back from
/// the caller: a named file is skipped, an orphan is erased.
#[test]
fn clean_unused_skips_a_chat_attachment_a_conversation_names() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let named = import_tagged_scoped(&tmp, &state, 33, AttachmentScope::Chat).await;
        let orphan = import_tagged_scoped(&tmp, &state, 34, AttachmentScope::Chat).await;
        let payload = format!("{{\"turns\":[{{\"attachments\":[{{\"id\":\"{named}\"}}]}}]}}");
        crate::plugins::chats::commands::chats_create_with_dir(
            io(),
            tmp.path(),
            &state,
            &noop_hooks(),
            crate::plugins::chats::commands::ChatsCreateRequest {
                first_turn_payload: &payload,
                now_unix_millis: 1_700_000_000_000,
                requested_id_hex: None,
                note_id: None,
                folder: None,
            },
        )
        .await
        .expect("create conversation");

        let result = attachment_clean_unused_with_dir(
            tmp.path(),
            &state,
            vec![named.clone(), orphan.clone()],
        )
        .await
        .expect("clean");

        assert_eq!(result.deleted, 1, "only the orphan is erased");
        assert_eq!(result.skipped, 1);
        assert!(blob_exists(&tmp, &named), "the named file survives");
        assert!(!blob_exists(&tmp, &orphan), "the orphan is erased");
    });
}

/// **A conversation that cannot be read withholds every chat row**
/// (myne-md/myne#913, review round four).
///
/// The round-three fix added a fail-safe flag, and the round-three code still
/// defeated it: the candidate set came from a catalog read whose failure was
/// swallowed into an empty set, the scan answered "nothing referenced", and
/// the flag stayed true. The candidates are the REQUESTED ids now, so the
/// only way to reach "could not establish references" is an unreadable
/// conversation, which this test constructs. The erase is irreversible, so
/// the assertion is that it does not happen.
#[test]
fn clean_unused_refuses_chat_rows_when_conversations_cannot_be_read() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let pasted = import_tagged_scoped(&tmp, &state, 35, AttachmentScope::Chat).await;
        let conversation = crate::plugins::chats::commands::chats_create_with_dir(
            io(),
            tmp.path(),
            &state,
            &noop_hooks(),
            crate::plugins::chats::commands::ChatsCreateRequest {
                first_turn_payload: "{\"turns\":[]}",
                now_unix_millis: 1_700_000_000_000,
                requested_id_hex: None,
                note_id: None,
                folder: None,
            },
        )
        .await
        .expect("create conversation");
        std::fs::write(
            tmp.path().join("chats").join(&conversation),
            b"not a MYJ1 blob",
        )
        .unwrap();

        // **A library row too**, named only by the (unreadable) conversation:
        // a file picked with `+` and never embedded in a note. Narrowing the
        // refusal to chat-scoped rows is what round five fixed.
        let library = import_tagged(&tmp, &state, 36).await;
        let result = attachment_clean_unused_with_dir(
            tmp.path(),
            &state,
            vec![pasted.clone(), library.clone()],
        )
        .await;

        assert!(
            matches!(
                result,
                Err(AttachmentCleanUnusedError::ConversationScanFailed)
            ),
            "the sweep refuses rather than erasing against a corpus it could not read"
        );
        assert!(blob_exists(&tmp, &pasted));
        assert!(blob_exists(&tmp, &library));
    });
}

/// **A shared vault refuses the sweep entirely** (myne-md/myne#913, review
/// rounds seven and eight).
///
/// A conversation turn is the only reference an attachment picked with `+`
/// has, and on a B2B (`NTV6`) vault the conversations are person-scoped: a
/// member's live in a private container and an owner cannot read any
/// member's. So a successful scan proves ONE person's references while the
/// catalog row and the blob are shared. The first version of this guard
/// withheld only CHAT-scoped rows, which left a LIBRARY row picked into a
/// conversation erasable on another person's confirmation; the sweep refuses
/// for every row now.
///
/// Reddens against the narrower guard: the library row would be deleted.
#[test]
fn a_shared_vault_refuses_the_sweep_for_every_scope() {
    rt().block_on(async {
        let tmp = ScopedTempDir::new("attach-shared").expect("scoped tempdir");
        crate::test_support::seed_vault_meta(
            tmp.path(),
            SEED_ACCOUNT_HASH,
            SeededMeta::V02WithMembership,
        );
        let state = unlocked_state().await;
        let pasted = import_tagged_scoped(&tmp, &state, 41, AttachmentScope::Chat).await;
        let picked = import_tagged(&tmp, &state, 42).await;

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + UNUSED_CLEANUP_GRACE_SECS
            + 1;
        let listed = attachment_unused_list_with_dir(tmp.path(), &state, now).await;
        assert!(
            matches!(
                listed,
                Err(AttachmentUnusedListError::ConversationsNotProvable)
            ),
            "a shared vault must refuse the list, not narrow it"
        );

        let cleaned = attachment_clean_unused_with_dir(
            tmp.path(),
            &state,
            vec![pasted.clone(), picked.clone()],
        )
        .await;
        assert!(
            matches!(
                cleaned,
                Err(AttachmentCleanUnusedError::ConversationScanFailed)
            ),
            "a shared vault must refuse the sweep: {cleaned:?}"
        );
        assert!(blob_exists(&tmp, &pasted));
        assert!(blob_exists(&tmp, &picked));
    });
}

#[test]
fn clean_unused_rejects_invalid_id() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let result =
            attachment_clean_unused_with_dir(tmp.path(), &state, vec!["not-hex".into()]).await;
        assert!(matches!(result, Err(AttachmentCleanUnusedError::InvalidId)));
    });
}

#[test]
fn clean_unused_idempotent_when_blob_already_gone() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let a = import_tagged(&tmp, &state, 4).await;
        // Blob vanished out-of-band (e.g. a prior interrupted sweep);
        // the catalog still lists it.
        std::fs::remove_file(tmp.path().join("attachments").join(&a)).unwrap();

        let result = attachment_clean_unused_with_dir(tmp.path(), &state, vec![a.clone()])
            .await
            .expect("clean");
        assert_eq!(
            result,
            CleanResult {
                deleted: 1,
                skipped: 0,
                bytes_reclaimed: 0, // blob already gone — no bytes freed now
            }
        );
        assert!(!catalog_ids(&tmp, &state).await.contains(&a));
    });
}

#[test]
fn rewrite_catalog_dropping_unused_is_catalog_first() {
    // Simulates a crash AFTER the catalog rewrite but BEFORE the blob
    // unlinks: the catalog must already be updated (entry dropped) while
    // the blob still sits on disk as a catalog-less stray file — the
    // recoverable state the unlock-time scan (task 3) reclaims. Proves
    // catalog-first ordering without a panic seam.
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let a = import_tagged(&tmp, &state, 5).await;

        let catalog_key = derive_subkey(&[SEED_ROOT; 32], SubkeyRole::AttachmentsCatalogKey);
        let account_number_hash = [SEED_ACCOUNT_HASH; CATALOG_BLOB_ACCOUNT_HASH_LEN];
        let referenced = std::collections::HashSet::<String>::new();

        let (survivors, skipped) = rewrite_catalog_dropping_unused(
            tmp.path(),
            &catalog_key,
            &account_number_hash,
            std::slice::from_ref(&a),
            &referenced,
        )
        .await
        .expect("catalog rewrite");

        assert_eq!(skipped, 0);
        assert_eq!(survivors, vec![(a.clone(), png_with_tag(5).len() as u64)]);
        // Catalog-first: entry already dropped on disk...
        assert!(!catalog_ids(&tmp, &state).await.contains(&a));
        // ...but the blob is untouched (the unlink step hasn't run) —
        // a stray file for the unlock-time scan, NOT a dangling entry.
        assert!(blob_exists(&tmp, &a));
    });
}

// ---- unlock-time stray-blob reclaim (MYND-171, task 3) ------------

#[test]
fn reclaim_stray_blobs_in_dir_removes_only_catalog_less_hex() {
    rt().block_on(async {
        let tmp = ScopedTempDir::new("attach-stray-dir").unwrap();
        let dir = tmp.path().join("attachments");
        std::fs::create_dir_all(&dir).unwrap();
        let stray = "a".repeat(64); // 64-hex, NOT cataloged → removed
        let cataloged = "b".repeat(64); // 64-hex, cataloged → kept
        std::fs::write(dir.join(&stray), b"x").unwrap();
        std::fs::write(dir.join(&cataloged), b"x").unwrap();
        std::fs::write(dir.join("notes.txt"), b"x").unwrap(); // non-hex → kept
        std::fs::write(dir.join("c".repeat(63)), b"x").unwrap(); // wrong length → kept

        let valid: std::collections::HashSet<String> = std::iter::once(cataloged.clone()).collect();
        let removed = reclaim_stray_blobs_in_dir(&dir, &valid).await.unwrap();

        assert_eq!(removed, 1);
        assert!(!dir.join(&stray).exists(), "catalog-less hex blob removed");
        assert!(dir.join(&cataloged).exists(), "cataloged id preserved");
        assert!(dir.join("notes.txt").exists(), "non-hex left untouched");
        assert!(
            dir.join("c".repeat(63)).exists(),
            "wrong-length left untouched"
        );
    });
}

#[test]
fn reclaim_stray_blobs_in_dir_empty_when_absent() {
    rt().block_on(async {
        let tmp = ScopedTempDir::new("attach-stray-absent").unwrap();
        let dir = tmp.path().join("attachments"); // never created
        let valid = std::collections::HashSet::new();
        assert_eq!(reclaim_stray_blobs_in_dir(&dir, &valid).await.unwrap(), 0);
    });
}

#[test]
fn reclaim_stray_blobs_removes_stray_keeps_cataloged_with_good_catalog() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let a = import_tagged(&tmp, &state, 1).await; // cataloged
        let stray = "f".repeat(64);
        std::fs::write(tmp.path().join("attachments").join(&stray), b"x").unwrap();

        let catalog_key = derive_subkey(&[SEED_ROOT; 32], SubkeyRole::AttachmentsCatalogKey);
        let account_number_hash = [SEED_ACCOUNT_HASH; CATALOG_BLOB_ACCOUNT_HASH_LEN];
        let outcome = reclaim_stray_blobs(tmp.path(), &catalog_key, &account_number_hash).await;

        match outcome {
            StrayReclaimOutcome::Removed(n) => assert_eq!(n, 1),
            _ => panic!("expected Removed(1)"),
        }
        assert!(blob_exists(&tmp, &a), "cataloged blob preserved");
        assert!(
            !tmp.path().join("attachments").join(&stray).exists(),
            "catalog-less stray blob removed"
        );
    });
}

#[test]
fn reclaim_stray_blobs_fail_closed_on_undecodable_catalog() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let a = import_tagged(&tmp, &state, 1).await; // real catalog + blob
        let stray = "f".repeat(64);
        std::fs::write(tmp.path().join("attachments").join(&stray), b"x").unwrap();

        // Corrupt the catalog: present-but-undecodable MUST abort the scan
        // (otherwise every blob looks stray → mass deletion on unlock).
        std::fs::write(tmp.path().join("vault.attachments"), b"garbage not MYC1").unwrap();

        let catalog_key = derive_subkey(&[SEED_ROOT; 32], SubkeyRole::AttachmentsCatalogKey);
        let account_number_hash = [SEED_ACCOUNT_HASH; CATALOG_BLOB_ACCOUNT_HASH_LEN];
        let outcome = reclaim_stray_blobs(tmp.path(), &catalog_key, &account_number_hash).await;

        assert!(matches!(
            outcome,
            StrayReclaimOutcome::SkipUndecodableCatalog
        ));
        // Nothing removed — both the cataloged blob AND the stray survive.
        assert!(blob_exists(&tmp, &a));
        assert!(tmp.path().join("attachments").join(&stray).exists());
    });
}

// ---- the corpus-completeness gate (phase3-web-client task 89) ----------
//
// The gated operation is a cryptographic erase whose tombstone PROPAGATES:
// the desktop pulls it and erases its own copy, and the server drops the body
// at horizon-GC. So the tests below are all about the two ways this can be
// wrong — refusing when it should not (breaking a working desktop feature)
// and permitting when it should not (destroying attachments across every
// device the account has).

/// Seed an enrolled-but-incomplete `sync-state.json`.
async fn seed_sync_state(dir: &std::path::Path, complete: bool) {
    use crate::plugins::sync::state::SyncState;
    let s = SyncState {
        device_id_hex: Some("aa".repeat(16)),
        corpus_complete: complete,
        ..Default::default()
    };
    std::fs::write(dir.join("sync-state.json"), serde_json::to_vec(&s).unwrap()).unwrap();
}

#[test]
fn unused_list_refuses_while_the_corpus_is_incomplete() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let _a = import_tagged(&tmp, &state, 1).await;
        seed_sync_state(tmp.path(), false).await;

        let result = attachment_unused_list_with_dir(tmp.path(), &state, u64::MAX).await;

        // Typed refusal, NOT an empty list. An empty list reads as "nothing
        // to clean", which is the second-worst answer — it is wrong AND it
        // looks like the good outcome.
        assert!(
            matches!(result, Err(AttachmentUnusedListError::CorpusIncomplete)),
            "expected CorpusIncomplete; got {result:?}"
        );
    });
}

#[test]
fn clean_unused_refuses_while_the_corpus_is_incomplete_and_touches_nothing() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let a = import_tagged(&tmp, &state, 1).await;
        let catalog_before = std::fs::read(tmp.path().join("vault.attachments")).unwrap();
        seed_sync_state(tmp.path(), false).await;

        let result = attachment_clean_unused_with_dir(tmp.path(), &state, vec![a.clone()]).await;

        assert!(
            matches!(result, Err(AttachmentCleanUnusedError::CorpusIncomplete)),
            "expected CorpusIncomplete; got {result:?}"
        );
        // The whole point: a refused sweep leaves the catalog, the manifest
        // and every blob exactly as they were. Asserted on BYTES — a
        // re-serialised catalog with the same entries would be a rewrite
        // this command has no business performing.
        assert!(
            blob_exists(&tmp, &a),
            "the blob must survive a refused sweep"
        );
        assert_eq!(
            std::fs::read(tmp.path().join("vault.attachments")).unwrap(),
            catalog_before,
            "the catalog must be byte-unchanged by a refused sweep"
        );
    });
}

/// The regression that would break desktop. A vault that never enrolled has
/// nothing missing — its local copy IS the corpus — so gating it would
/// disable a working feature to protect against a state it cannot enter.
#[test]
fn a_vault_that_never_enrolled_is_not_gated() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let _a = import_tagged(&tmp, &state, 1).await;
        // No sync-state.json at all.
        let result = attachment_unused_list_with_dir(tmp.path(), &state, u64::MAX).await;
        assert!(
            result.is_ok(),
            "an unsynced vault must not be gated; got {result:?}"
        );
    });
}

#[test]
fn a_device_that_proved_completeness_is_not_gated() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let _a = import_tagged(&tmp, &state, 1).await;
        seed_sync_state(tmp.path(), true).await;
        let result = attachment_unused_list_with_dir(tmp.path(), &state, u64::MAX).await;
        assert!(
            result.is_ok(),
            "a complete corpus must not be gated; got {result:?}"
        );
    });
}

/// phase3-web-client task 90: a web session must never reclaim a desktop
/// session's `MYE1` extracted-text cache.
///
/// The unlock-time stray scan is the only thing in the vault that deletes
/// files nobody asked it to delete, so it is the one that could do this — and
/// `attachments-text/<id-hex>` is *shaped exactly like* what it hunts: a
/// canonical 64-char lowercase-hex filename with no catalog entry of its own.
/// The only reason it survives is that the scan is handed `attachments/` and
/// never walks a sibling. That is a one-argument invariant, which is why it
/// gets a test rather than a comment: "scan the whole vault root for stray
/// hex blobs" is a plausible future simplification, and it would silently
/// erase the search cache of every attachment on the machine.
///
/// Driven through the same entry point the unlock pipeline uses, with a
/// deliberately catalog-less MYE1 file — the worst case, since a cataloged
/// one would be protected by the valid-id set for the wrong reason.
#[test]
fn reclaim_stray_blobs_never_touches_the_mye1_text_cache() {
    rt().block_on(async {
        let (tmp, state) = temp_vault().await;
        let a = import_tagged(&tmp, &state, 1).await; // cataloged attachment
        let stray = "f".repeat(64);
        std::fs::write(tmp.path().join("attachments").join(&stray), b"x").unwrap();

        // A desktop session's MYE1 caches: one for the cataloged attachment,
        // one whose attachment is gone from the catalog entirely.
        let text_dir = tmp.path().join("attachments-text");
        std::fs::create_dir_all(&text_dir).unwrap();
        std::fs::write(text_dir.join(&a), b"MYE1 cached text for a live one").unwrap();
        std::fs::write(text_dir.join(&stray), b"MYE1 cached text, no catalog").unwrap();

        let catalog_key = derive_subkey(&[SEED_ROOT; 32], SubkeyRole::AttachmentsCatalogKey);
        let account_number_hash = [SEED_ACCOUNT_HASH; CATALOG_BLOB_ACCOUNT_HASH_LEN];
        let outcome = reclaim_stray_blobs(tmp.path(), &catalog_key, &account_number_hash).await;

        // The scan did its job on `attachments/` …
        match outcome {
            StrayReclaimOutcome::Removed(n) => assert_eq!(n, 1),
            _ => panic!("expected Removed(1)"),
        }
        assert!(!tmp.path().join("attachments").join(&stray).exists());

        // … and left `attachments-text/` entirely alone, including the entry
        // whose attachment it just reclaimed. Deleting THAT one would even
        // look defensible; it is still not this scan's call, because the
        // deletion paths that own MYE1 erasure (`attachment_delete`,
        // `attachment_clean_unused`, the sync tombstone) all go through
        // `text_cache::remove_extracted` and are keyed to a user action.
        assert!(
            text_dir.join(&a).exists(),
            "MYE1 cache of a cataloged attachment must survive the stray scan"
        );
        assert!(
            text_dir.join(&stray).exists(),
            "MYE1 cache is not a stray blob — the scan must not walk this directory"
        );
    });
}
