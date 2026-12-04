// SPDX-License-Identifier: AGPL-3.0-only
//! Test module for `desktop_commands.rs`, moved out of the production file
//! (audit 8.1 #26). Wired with `#[cfg(test)] #[path = "desktop_commands_tests.rs"]
//! mod tests;`, the `*_tests.rs` convention `protocol/src` and
//! `core/src/plugins/prefs` already use.

// Desktop-only commands under test (export / search / snapshot flush /
// attachment-reference scan) come from the enclosing module.
use super::*;
// The platform-agnostic CRUD core these tests also exercise lives in
// `myne-core`; pull in its commands + identifier + title helpers + types.
use myne_core::plugins::notes::commands::*;
use myne_core::plugins::notes::error::*;
use myne_core::plugins::notes::note_id::NoteId;
// `crate::paths` / `crate::test_support` / `crate::io_failure_kind` are
// re-exports of the matching `myne-core` modules, so the original `crate::`
// paths keep resolving in the desktop crate.
use crate::paths::notes_dir_under;
use crate::plugins::vault_unlock::state::{
    fixture_recovering_with_keys, fixture_unlocked_with_keys, test_vault_id, test_vault_id_b,
    VaultRuntimeState,
};
use crate::test_support::ScopedTempDir;
use std::path::Path;

/// A `Hooks` whose snapshot-capture / -purge methods delegate to the REAL
/// desktop snapshot store (exactly what `DesktopHooks` does), with every
/// other hook inert. Several tests in this module exercise the snapshot
/// side-effect that `note_update_with_dir` / `note_delete_with_dir` reach via
/// this seam, so the snapshot pair must be live; the index/sync side-effects
/// are irrelevant here. Avoids an `AppHandle` / `tauri::test` harness (TB9
/// Cargo.lock discipline) — the `ClampHooks` precedent in `prefs/mod.rs`.
#[derive(Default)]
struct SnapshotHooks {
    /// `(id, body)` per `search_upsert`, and the ids passed to
    /// `search_remove` — the pair test-audit #20 is about.
    search_upserts: std::sync::Mutex<Vec<(String, String)>>,
    search_removes: std::sync::Mutex<Vec<String>>,
}
impl myne_core::hooks::VaultLifecycleHooks for SnapshotHooks {
    fn hydrate_attachment_refs<'a>(
        &'a self,
        _: &'a VaultRuntimeState,
    ) -> myne_core::hooks::BoxFuture<'a> {
        Box::pin(std::future::ready(()))
    }
    fn hydrate_search_index<'a>(
        &'a self,
        _: &'a VaultRuntimeState,
    ) -> myne_core::hooks::BoxFuture<'a> {
        Box::pin(std::future::ready(()))
    }
    fn hydrate_spell<'a>(&'a self, _: &'a VaultRuntimeState) -> myne_core::hooks::BoxFuture<'a> {
        Box::pin(std::future::ready(()))
    }
    fn reclaim_stray_attachment_blobs<'a>(
        &'a self,
        _: &'a VaultRuntimeState,
    ) -> myne_core::hooks::BoxFuture<'a> {
        Box::pin(std::future::ready(()))
    }
    fn persist_search_index<'a>(
        &'a self,
        _: &'a VaultRuntimeState,
    ) -> myne_core::hooks::BoxFuture<'a> {
        Box::pin(std::future::ready(()))
    }
    fn index_note_attachments<'a>(
        &'a self,
        _: &'a VaultRuntimeState,
        _: &'a str,
        _: &'a str,
        _: &'a str,
    ) -> myne_core::hooks::BoxFuture<'a> {
        Box::pin(std::future::ready(()))
    }
    fn zeroize_search_index(&self) {}
    fn zeroize_spell(&self) {}
    fn zeroize_vault_indices(&self) {}
    fn zeroize_attachment_refs(&self) {}
    fn abort_active_recording(&self) {}
    fn pdf_export_teardown_on_lock(&self) {}
    fn agent_teardown_on_lock(&self) {}
    fn detached_windows_teardown_on_lock(&self) {}
    fn live_session_teardown_on_lock(&self) {}
    fn clear_staged_descriptor(&self) {}
    fn apply_screen_capture(&self, _: bool, _: &'static str) {}
    fn search_upsert(&self, id: &str, _: &str, body: &str) {
        self.search_upserts
            .lock()
            .expect("recorder mutex")
            .push((id.to_string(), body.to_string()));
    }
    fn search_remove(&self, id: &str) {
        self.search_removes
            .lock()
            .expect("recorder mutex")
            .push(id.to_string());
    }
    fn bump_local_change(&self) {}
    fn emit_snapshot_write_failed(&self, _: &str) {}
    fn emit_notes_deleted(&self, _: &str) {}
    // `effective_auto_lock_secs` deliberately not overridden: the trait's
    // default clamps (myne-md/myne#479). This body used to be the unclamped
    // `unwrap_or`, which is the exact shape that change removed from two
    // production clients, so a fixture carrying it handed the next author
    // the defect as the copyable example.
    fn hydrate_clipper_pairing(&self, _: &[protocol::PairedExtension]) {}
    fn preempt_inflight_backup<'a>(
        &'a self,
        _: &'a VaultRuntimeState,
    ) -> myne_core::hooks::BoxFuture<'a> {
        Box::pin(std::future::ready(()))
    }
    fn invalidate_quick_unlock(&self, _: &Path) {}
    fn capture_snapshot(
        &self,
        vault_root: &Path,
        note_uuid: &str,
        old_blob: &[u8],
        now_ms: u64,
        force: bool,
    ) -> bool {
        myne_core::snapshot_store::capture_snapshot_best_effort(
            vault_root, note_uuid, old_blob, now_ms, force,
        )
    }
    fn purge_note_snapshots(&self, vault_root: &Path, note_uuid: &str) -> std::io::Result<usize> {
        crate::snapshot_store::remove_all_note_snapshots(&vault_root.join("snapshots"), note_uuid)
    }
}

/// `Hooks` wired to the real desktop snapshot store for the CRUD `_with_dir`
/// calls these tests drive (the snapshot side-effect is the behavior under
/// test in several of them).
fn noop_hooks() -> myne_core::hooks::Hooks {
    std::sync::Arc::new(SnapshotHooks::default())
}

/// Byte-pattern items_byte from `fixture_unlocked_with_keys` so
/// production decode under the same fixture works.
const FIXTURE_ROOT_BYTE: u8 = 0x07;
const FIXTURE_ITEMS_BYTE: u8 = 0x09;
const FIXTURE_ITEMS_ID_BYTE: u8 = 0x01;

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("multi-thread runtime")
}

// ---- happy path: round-trip create + on-disk decode -----------------

#[test]
fn round_trip_create_then_protocol_decode_returns_same_plaintext() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-create-roundtrip").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let plaintext = "# happy path\nnote body";
        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            plaintext.to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("happy path must succeed");

        let note_id = NoteId::parse(&note_id_str).expect("returned id must be canonical");
        let on_disk = notes_dir.join(format!("{}.myn", note_id.as_uuid()));
        assert!(on_disk.is_file(), ".myn file must exist on disk");

        let blob = std::fs::read(&on_disk).unwrap();
        let items_key = [FIXTURE_ITEMS_BYTE; 32];
        let items_key_id = [FIXTURE_ITEMS_ID_BYTE; 16];
        let decrypted = protocol::decode_note(
            &blob,
            note_id.as_uuid().as_bytes(),
            &items_key,
            &items_key_id,
        )
        .expect("on-disk blob must decrypt under fixture keys");

        assert_eq!(decrypted.plaintext(), plaintext.as_bytes());
    });
}

// ---- MYND-96 snapshot creation hook (note_update) -------------------

#[test]
fn note_update_captures_snapshot_of_old_content() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-snapshot").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let v1 = "# v1\noriginal body";
        let id = note_create_with_dir(
            notes_dir.clone(),
            &state,
            v1.to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        let v2 = "# v2\nedited body";
        let outcome = note_update_with_dir(
            notes_dir.clone(),
            &state,
            &noop_hooks(),
            id.clone(),
            v2.to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        assert!(
            !outcome.snapshot_warning,
            "a successful snapshot must not raise the warning signal"
        );

        let note_id = NoteId::parse(&id).unwrap();
        let items_key = [FIXTURE_ITEMS_BYTE; 32];
        let items_key_id = [FIXTURE_ITEMS_ID_BYTE; 16];

        // Live note is v2.
        let live = std::fs::read(notes_dir.join(format!("{}.myn", note_id.as_uuid()))).unwrap();
        let live_dec = protocol::decode_note(
            &live,
            note_id.as_uuid().as_bytes(),
            &items_key,
            &items_key_id,
        )
        .unwrap();
        assert_eq!(live_dec.plaintext(), v2.as_bytes());

        // Exactly one snapshot, decrypting to v1 (the pre-edit content).
        let sdir = scratch.path().join("snapshots");
        let snaps =
            crate::snapshot_store::list_note_snapshots(&sdir, &note_id.as_uuid().to_string())
                .unwrap();
        assert_eq!(snaps.len(), 1, "first update must capture one snapshot");
        let snap_blob = std::fs::read(&snaps[0].path).unwrap();
        let snap_dec = protocol::decode_note(
            &snap_blob,
            note_id.as_uuid().as_bytes(),
            &items_key,
            &items_key_id,
        )
        .unwrap();
        assert_eq!(
            snap_dec.plaintext(),
            v1.as_bytes(),
            "snapshot must hold the pre-edit content"
        );
    });
}

#[test]
fn note_update_within_window_is_coalesced() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-coalesce").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let id = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "v1".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        note_update_with_dir(
            notes_dir.clone(),
            &state,
            &noop_hooks(),
            id.clone(),
            "v2".to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        // Second update lands within the ~5-min coalescing window → no new snapshot.
        note_update_with_dir(
            notes_dir.clone(),
            &state,
            &noop_hooks(),
            id.clone(),
            "v3".to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let note_id = NoteId::parse(&id).unwrap();
        let sdir = scratch.path().join("snapshots");
        let snaps =
            crate::snapshot_store::list_note_snapshots(&sdir, &note_id.as_uuid().to_string())
                .unwrap();
        assert_eq!(
            snaps.len(),
            1,
            "an update within the coalescing window must not add a snapshot"
        );
    });
}

// ---- MYND-85 transactional batch rewrite (§8.3 / WL-7) --------------

/// Helper: decode an on-disk `.myn` under the fixture keys and assert
/// its plaintext equals `expect`.
fn assert_on_disk_body(notes_dir: &Path, id: &str, expect: &str) {
    let note_id = NoteId::parse(id).unwrap();
    let blob = std::fs::read(notes_dir.join(format!("{}.myn", note_id.as_uuid()))).unwrap();
    let items_key = [FIXTURE_ITEMS_BYTE; 32];
    let items_key_id = [FIXTURE_ITEMS_ID_BYTE; 16];
    let dec = protocol::decode_note(
        &blob,
        note_id.as_uuid().as_bytes(),
        &items_key,
        &items_key_id,
    )
    .expect("on-disk blob must decrypt under fixture keys");
    assert_eq!(dec.plaintext(), expect.as_bytes());
}

#[test]
fn note_write_batch_rewrites_all_and_each_decrypts_to_new_body() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-batch-roundtrip").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        // Three existing notes (the renamed note + two inbound).
        let id_a = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "# Old Title\nbody A".into(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        let id_b = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "see [[Old Title]] here".into(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        let id_c = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "and [[Old Title|alias]] too".into(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        // Simulate the rename rewrite: renamed note's own title swap +
        // inbound link rewrites.
        let items: Vec<(String, Zeroizing<String>)> = vec![
            (id_a.clone(), Zeroizing::new("# New Title\nbody A".into())),
            (
                id_b.clone(),
                Zeroizing::new("see [[New Title]] here".into()),
            ),
            (
                id_c.clone(),
                Zeroizing::new("and [[New Title|alias]] too".into()),
            ),
        ];
        note_write_batch_with_dir(
            &myne_core::host::NoopHost,
            &myne_core::vault_io::StdVaultIo,
            notes_dir.clone(),
            &state,
            &items,
            0,
            &myne_core::plugins::live::LiveSessionRegistry::new(),
        )
        .await
        .expect("transactional batch must commit");

        assert_on_disk_body(&notes_dir, &id_a, "# New Title\nbody A");
        assert_on_disk_body(&notes_dir, &id_b, "see [[New Title]] here");
        assert_on_disk_body(&notes_dir, &id_c, "and [[New Title|alias]] too");

        // No transaction residue.
        let residue = std::fs::read_dir(&notes_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                let n = e.file_name();
                let n = n.to_string_lossy();
                n.ends_with(".tmp") || n == ".rename-journal"
            })
            .count();
        assert_eq!(residue, 0, "no .tmp / marker left after a committed batch");
    });
}

#[test]
fn note_write_batch_aborts_whole_set_when_one_note_missing() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-batch-abort").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let id_a = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "real A v1".into(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        // A canonical-but-nonexistent id (never created on disk).
        let phantom = NoteId::new_v7().as_uuid().to_string();

        let items: Vec<(String, Zeroizing<String>)> = vec![
            (id_a.clone(), Zeroizing::new("real A v2".into())),
            (phantom, Zeroizing::new("ghost".into())),
        ];
        let err = note_write_batch_with_dir(
            &myne_core::host::NoopHost,
            &myne_core::vault_io::StdVaultIo,
            notes_dir.clone(),
            &state,
            &items,
            0,
            &myne_core::plugins::live::LiveSessionRegistry::new(),
        )
        .await
        .expect_err("a missing note must abort the whole batch");
        assert!(
            matches!(err, NoteBatchError::NoteNotFound),
            "expected NoteNotFound, got {err:?}"
        );

        // The real note is UNCHANGED — the vault is left pre-rename.
        assert_on_disk_body(&notes_dir, &id_a, "real A v1");
        let residue = std::fs::read_dir(&notes_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                let n = e.file_name();
                let n = n.to_string_lossy();
                n.ends_with(".tmp") || n == ".rename-journal"
            })
            .count();
        assert_eq!(residue, 0, "aborted batch leaves no staged residue");
    });
}

/// A host whose `app_data_dir` is a scratch directory, with the active
/// vault root materialized so the `_from_host` path resolvers succeed.
fn host_with_vault(base: &Path) -> myne_core::host::test_host::TestHost {
    // Built through the resolver the production path uses, because
    // `test_vault_id()` is the legacy sentinel and the sentinel names
    // `<app_data_dir>/vault/`: a fixture that hardcoded
    // `vaults/<sentinel>/` would create a directory no resolver reads.
    let root = myne_core::paths::vault_root_for_id_from_base(&base.join("data"), test_vault_id());
    std::fs::create_dir_all(root.join("notes")).unwrap();
    myne_core::host::test_host::TestHost::new(base)
}

/// test-audit #20: a permanent delete under SYNC arrives here as an
/// ordinary `note_update` carrying a `deleted:` frontmatter stamp — not as
/// an unlink — and it must REMOVE the note from the search index rather
/// than re-index it.
///
/// What the old behaviour cost: the purged note's full body went back into
/// the live BM25 index on the way out, stayed there for the rest of the
/// session, and was sealed into the encrypted `vault.search` blob at lock.
/// The palette's only exclusion is the sidebar cache's `trashed:`
/// predicate, and a tombstoned note has already left that cache — so
/// nothing filtered it and the note kept answering searches until the next
/// unlock's hydrate happened to drop it.
#[test]
fn a_tombstoning_update_removes_the_note_from_the_search_index() {
    rt().block_on(async {
            let scratch = ScopedTempDir::new("tombstone-search-removal").unwrap();
            let host = host_with_vault(scratch.path());
            let recorder = std::sync::Arc::new(SnapshotHooks::default());
            let hooks: myne_core::hooks::Hooks = recorder.clone();
            let state = VaultRuntimeState::default();
            state
                .set_unlocked(
                    test_vault_id(),
                    fixture_unlocked_with_keys(
                        FIXTURE_ROOT_BYTE,
                        FIXTURE_ITEMS_BYTE,
                        FIXTURE_ITEMS_ID_BYTE,
                    ),
                )
                .await;

            const LIVE: &str = "---\ntitle: Secret\n---\n\nthe body that must not survive the purge\n";
            // The same shape `patchDeletedField` writes: a top-level `deleted:`
            // timestamp added to the existing frontmatter.
            const TOMBSTONE: &str =
                "---\ntitle: Secret\ndeleted: 2026-08-12T00:00:00Z\n---\n\nthe body that must not survive the purge\n";

            let id = note_create_from_host(
                &host,
                &state,
                &hooks,
                LIVE.to_string(),
                &myne_core::vault_io::StdVaultIo,
            )
            .await
            .expect("create");

            // A live edit still indexes — otherwise this test would pass on a
            // build where search_upsert was simply never called.
            assert!(
                recorder
                    .search_upserts
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|(seen, _)| seen == &id),
                "the live note must have been indexed in the first place"
            );
            recorder.search_upserts.lock().unwrap().clear();

            note_update_from_host(
                &host,
                &state,
                &hooks,
                id.clone(),
                TOMBSTONE.to_string(),
                None,
                &myne_core::vault_io::StdVaultIo,
                &myne_core::plugins::live::LiveSessionRegistry::new(),
            )
            .await
            .expect("tombstoning update");

            assert!(
                recorder.search_removes.lock().unwrap().contains(&id),
                "a tombstoning update must remove the note from the index"
            );
            assert!(
                recorder.search_upserts.lock().unwrap().is_empty(),
                "and must NOT re-index it: {:?}",
                recorder.search_upserts.lock().unwrap()
            );
        });
}

#[test]
fn note_write_batch_empty_is_a_noop() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-batch-empty").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;
        note_write_batch_with_dir(
            &myne_core::host::NoopHost,
            &myne_core::vault_io::StdVaultIo,
            notes_dir,
            &state,
            &[],
            0,
            &myne_core::plugins::live::LiveSessionRegistry::new(),
        )
        .await
        .expect("empty batch is a no-op success");
    });
}

#[test]
fn note_write_batch_rejected_when_slot_locked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-batch-locked").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        // Default slot is Empty (locked).
        let state = VaultRuntimeState::default();
        let items: Vec<(String, Zeroizing<String>)> = vec![(
            NoteId::new_v7().as_uuid().to_string(),
            Zeroizing::new("x".into()),
        )];
        let err = note_write_batch_with_dir(
            &myne_core::host::NoopHost,
            &myne_core::vault_io::StdVaultIo,
            notes_dir,
            &state,
            &items,
            0,
            &myne_core::plugins::live::LiveSessionRegistry::new(),
        )
        .await
        .expect_err("a locked slot must reject the batch");
        assert!(
            matches!(err, NoteBatchError::VaultNotUnlocked),
            "expected VaultNotUnlocked, got {err:?}"
        );
    });
}

#[test]
fn note_update_succeeds_even_if_snapshot_write_fails() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-snapshot-fail").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        // Sabotage: a regular file where `snapshots/` would go → create_dir_all
        // fails → best-effort snapshot is skipped, update must still succeed.
        std::fs::write(scratch.path().join("snapshots"), b"not a dir").unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let id = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "v1".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        let outcome = note_update_with_dir(
            notes_dir.clone(),
            &state,
            &noop_hooks(),
            id.clone(),
            "v2".to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("update must succeed despite a failing snapshot");
        assert!(
            outcome.snapshot_warning,
            "a failed snapshot must surface the non-blocking warning signal (SYNC-8)"
        );

        let note_id = NoteId::parse(&id).unwrap();
        let items_key = [FIXTURE_ITEMS_BYTE; 32];
        let items_key_id = [FIXTURE_ITEMS_ID_BYTE; 16];
        let live = std::fs::read(notes_dir.join(format!("{}.myn", note_id.as_uuid()))).unwrap();
        let dec = protocol::decode_note(
            &live,
            note_id.as_uuid().as_bytes(),
            &items_key,
            &items_key_id,
        )
        .unwrap();
        assert_eq!(dec.plaintext(), b"v2");
    });
}

// ---- MYND-96 force-flush (on-close / vault-lock) --------------------

#[test]
fn flush_force_captures_even_within_window() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-flush").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let id = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "v1".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        // First update captures one snapshot (of v1); we're now inside the window.
        note_update_with_dir(
            notes_dir.clone(),
            &state,
            &noop_hooks(),
            id.clone(),
            "v2".to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        // Flush force-captures the CURRENT state (v2) despite the window.
        let warn = note_snapshot_flush_with_dir(
            notes_dir.clone(),
            &state,
            id.clone(),
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        assert!(!warn);

        let note_id = NoteId::parse(&id).unwrap();
        let sdir = scratch.path().join("snapshots");
        let snaps =
            crate::snapshot_store::list_note_snapshots(&sdir, &note_id.as_uuid().to_string())
                .unwrap();
        assert_eq!(
            snaps.len(),
            2,
            "flush must force a snapshot even within the coalescing window"
        );
    });
}

#[test]
fn flush_missing_note_is_noop() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-flush-missing").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;
        let phantom = "01970e83-4f2f-7000-8000-000000000000".to_string();
        let warn =
            note_snapshot_flush_with_dir(notes_dir, &state, phantom, &myne_core::host::NoopHost)
                .await
                .unwrap();
        assert!(!warn, "flushing a missing note is a no-op, not a warning");
    });
}

#[test]
fn flush_rejects_when_locked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-flush-locked").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default(); // Slot::Empty
        let phantom = "01970e83-4f2f-7000-8000-000000000000".to_string();
        let r =
            note_snapshot_flush_with_dir(notes_dir, &state, phantom, &myne_core::host::NoopHost)
                .await;
        assert!(matches!(r, Err(NoteUpdateError::VaultNotUnlocked)));
    });
}

#[test]
fn delete_purges_note_snapshots() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-delete-purge").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let id = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "v1".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        note_update_with_dir(
            notes_dir.clone(),
            &state,
            &noop_hooks(),
            id.clone(),
            "v2".to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let note_id = NoteId::parse(&id).unwrap();
        let uuid = note_id.as_uuid().to_string();
        let sdir = scratch.path().join("snapshots");
        assert_eq!(
            crate::snapshot_store::list_note_snapshots(&sdir, &uuid)
                .unwrap()
                .len(),
            1,
            "precondition: one snapshot exists before delete"
        );

        // Permanent delete must purge the note's snapshots (cryptographic erase).
        note_delete_with_dir(
            notes_dir.clone(),
            &state,
            &noop_hooks(),
            id.clone(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        assert!(
            !notes_dir.join(format!("{uuid}.myn")).exists(),
            "the live note must be gone"
        );
        assert!(
            crate::snapshot_store::list_note_snapshots(&sdir, &uuid)
                .unwrap()
                .is_empty(),
            "delete must purge the note's snapshots (no orphan decryptable ciphertext)"
        );
    });
}

// ---- slot guards ----------------------------------------------------

#[test]
fn slot_empty_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-create-slot-empty").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default(); // Slot::Empty by default

        let result = note_create_with_dir(
            notes_dir,
            &state,
            "x".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteCreateError::VaultNotUnlocked)));
    });
}

#[test]
fn slot_recovering_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-create-slot-recovering").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_recovering(
                test_vault_id(),
                fixture_recovering_with_keys(0xAA, 0xBB, 0xCC),
            )
            .await;

        let result = note_create_with_dir(
            notes_dir,
            &state,
            "x".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteCreateError::VaultNotUnlocked)));
    });
}

// ---- 16 MiB boundary -----------------------------------------------

#[test]
fn plaintext_at_max_succeeds() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-create-max").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let plaintext = String::from_utf8(vec![b'a'; protocol::MAX_PLAINTEXT_LEN]).unwrap();
        let result = note_create_with_dir(
            notes_dir,
            &state,
            plaintext,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(
            result.is_ok(),
            "MAX_PLAINTEXT_LEN must succeed; got {result:?}"
        );
    });
}

#[test]
fn plaintext_above_max_returns_plaintext_too_large() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-create-above-max").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let plaintext = String::from_utf8(vec![b'a'; protocol::MAX_PLAINTEXT_LEN + 1]).unwrap();
        let result = note_create_with_dir(
            notes_dir,
            &state,
            plaintext,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteCreateError::PlaintextTooLarge)));
    });
}

// ---- defensive guards ------------------------------------------------

#[test]
fn notes_dir_resolution_failing_with_not_a_directory_returns_structural_variant() {
    // `note_create_with_dir` takes `notes_dir` already resolved,
    // so the `NotesDirNotADirectory` mapping lives in the outer
    // `note_create` (which calls `paths::notes_dir`). We exercise
    // the helper-layer surface that the outer matches: confirm
    // `paths::notes_dir_under` returns an IO error of the expected
    // kind when `<parent>/notes` is a regular file. The outer's
    // accept-list mapping (`NotADirectory | AlreadyExists`) is
    // verified at the `paths::tests::notes_dir_under_errors_when_path_is_a_file`
    // boundary, which is where the kind preservation is pinned.
    let scratch = ScopedTempDir::new("note-create-notes-is-file").unwrap();
    let conflict = scratch.path().join("notes");
    std::fs::write(&conflict, b"hostile").unwrap();
    let err = notes_dir_under(scratch.path()).expect_err("conflict must error");
    assert!(matches!(
        err.kind(),
        std::io::ErrorKind::NotADirectory | std::io::ErrorKind::AlreadyExists
    ));
}

// ---- concurrent vault_lock fair-queue --------------------------------

#[test]
fn note_create_concurrent_with_vault_lock_completes_cleanly() {
    // The deterministic properties: under multi-thread scheduling,
    // `note_create` and a concurrent `state.take()` (which is what
    // `vault_lock` does internally) both complete without deadlock,
    // and the terminal state is `Slot::Empty`. The fair-queue
    // ordering between read and write requests is a
    // `tokio::sync::RwLock` implementation guarantee — exercised
    // structurally by holding the read guard across spawn_blocking
    // + atomic_write in `note_create_with_dir`. The race outcome
    // (which task acquired its lock first) is non-deterministic
    // under multi-thread runtime; both orderings produce a valid
    // terminal state that this test pins.
    rt().block_on(async {
        use std::sync::Arc;

        let scratch = ScopedTempDir::new("note-create-concurrent-lock").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = Arc::new(VaultRuntimeState::default());
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let create_state = Arc::clone(&state);
        let create_dir = notes_dir.clone();
        let create = tokio::spawn(async move {
            note_create_with_dir(
                create_dir,
                &create_state,
                "concurrent".to_string(),
                &myne_core::vault_io::StdVaultIo,
                &myne_core::host::NoopHost,
            )
            .await
        });

        tokio::task::yield_now().await;

        let lock_state = Arc::clone(&state);
        let lock = tokio::spawn(async move { lock_state.take(test_vault_id()).await });

        let create_result = create.await.expect("create task joins");
        let lock_taken = lock.await.expect("lock task joins");

        // Lock observed `Slot::Unlocked(_)` regardless of which
        // task's lock-request reached the queue first — the
        // variant set at test start. Under fair queueing, the
        // write-lock (lock's `state.take()`) waits for any
        // outstanding read guard before it runs.
        assert!(
            matches!(
                lock_taken,
                crate::plugins::vault_unlock::state::Slot::Unlocked(_)
            ),
            "lock must take the Unlocked variant"
        );

        // After both tasks join, the slot is Empty (lock consumed
        // it; create never mutated the variant).
        assert_eq!(
            state.slot_kind(test_vault_id()).await,
            crate::plugins::vault_unlock::state::SlotKind::Empty,
        );

        // create's outcome depends on which task acquired its
        // lock first. Both orderings are valid; either proves no
        // deadlock + no state corruption:
        //   - `Ok(_)`                        → create ran first;
        //                                       lock waited for the
        //                                       read guard to drop.
        //   - `Err(VaultNotUnlocked)`        → lock ran first;
        //                                       create observed
        //                                       `Slot::Empty`.
        match create_result {
            Ok(_) => {}
            Err(NoteCreateError::VaultNotUnlocked) => {}
            Err(other) => panic!("unexpected create outcome: {other:?}"),
        }
    });
}

// =====================================================================
// note_read
// =====================================================================

/// Helper: write a v0.1 .myn blob with caller-supplied randomness
/// (tests need predictable bytes; `encode_new_note_blob_raw` is the
/// `_raw` surface in the protocol crate that takes nonces + item_key
/// as parameters). Used by the non-UTF-8 plaintext test below.
fn forge_note_blob_with_plaintext(
    notes_dir: &Path,
    items_key: &[u8; 32],
    items_key_id: &[u8; 16],
    plaintext: &[u8],
) -> (NoteId, PathBuf) {
    let note_id = NoteId::new_v7();
    let item_key = [0xAAu8; 32];
    let item_key_nonce = [0xBBu8; 24];
    let content_nonce = [0xCCu8; 24];
    let blob = protocol::encode_new_note_blob_raw(
        items_key,
        items_key_id,
        note_id.as_uuid().as_bytes(),
        &item_key,
        &item_key_nonce,
        &content_nonce,
        plaintext,
    )
    .expect("forge encode must succeed for raw input");
    let path = notes_dir.join(format!("{}.myn", note_id.as_uuid()));
    std::fs::write(&path, &blob).unwrap();
    (note_id, path)
}

// ---- happy round-trip with note_create -----------------------------

#[test]
fn round_trip_create_then_read_returns_same_plaintext() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-read-roundtrip").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let plaintext = "# round trip\nbody bytes";
        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            plaintext.to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let recovered = note_read_with_dir(
            notes_dir,
            &state,
            note_id_str,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("read of freshly created note must succeed");
        assert_eq!(recovered, plaintext);
    });
}

// ---- slot guards ---------------------------------------------------

#[test]
fn read_slot_empty_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-read-slot-empty").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();

        let result = note_read_with_dir(
            notes_dir,
            &state,
            "01970e83-4f2f-7000-8000-000000000000".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteReadError::VaultNotUnlocked)));
    });
}

#[test]
fn read_slot_recovering_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-read-slot-recovering").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_recovering(
                test_vault_id(),
                fixture_recovering_with_keys(0xAA, 0xBB, 0xCC),
            )
            .await;

        let result = note_read_with_dir(
            notes_dir,
            &state,
            "01970e83-4f2f-7000-8000-000000000000".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteReadError::VaultNotUnlocked)));
    });
}

// ---- strict NoteId parse rejects -----------------------------------

#[test]
fn read_invalid_note_id_wrong_length() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-read-id-len").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let result = note_read_with_dir(
            notes_dir,
            &state,
            "too-short".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteReadError::InvalidNoteId)));
    });
}

#[test]
fn read_invalid_note_id_uppercase() {
    // Filesystem case-sensitivity defense — APFS/ext4 inconsistency
    // structurally prevented at the parser before any path
    // concatenation (path-traversal-impossible by construction).
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-read-id-upper").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let result = note_read_with_dir(
            notes_dir,
            &state,
            "01970E83-4F2F-7000-8000-000000000000".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteReadError::InvalidNoteId)));
    });
}

#[test]
fn read_invalid_note_id_v4_uuid() {
    // Backend-gen v7-only contract is double-pinned: UI cannot
    // inject a v4 UUID and have it routed to a real file.
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-read-id-v4").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let result = note_read_with_dir(
            notes_dir,
            &state,
            "550e8400-e29b-41d4-a716-446655440000".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteReadError::InvalidNoteId)));
    });
}

// ---- NoteNotFound: valid v7 UUID, no file --------------------------

#[test]
fn read_note_not_found_for_valid_id_with_no_file() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-read-not-found").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        // Mint a fresh v7 UUID; no corresponding file on disk.
        let phantom = NoteId::new_v7();
        let result = note_read_with_dir(
            notes_dir,
            &state,
            phantom.to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteReadError::NoteNotFound)));
    });
}

// ---- AEAD failure: tampered byte returns CannotDecrypt --------------

#[test]
fn read_tampered_blob_returns_cannot_decrypt() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-read-tamper").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        // Create a real note, then tamper one byte of the on-disk
        // blob's content_nonce region (offset > 47, post-prefix) so
        // §6.4 inner-AEAD verification fails.
        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "untampered original".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        let path = notes_dir.join(format!(
            "{}.myn",
            NoteId::parse(&note_id_str).unwrap().as_uuid()
        ));
        let mut blob = std::fs::read(&path).unwrap();
        // Last byte sits in the inner ciphertext + CTX tag region;
        // flipping it invalidates the inner-AEAD CTX commitment.
        let last = blob.len() - 1;
        blob[last] ^= 0xFF;
        std::fs::write(&path, &blob).unwrap();

        let result = note_read_with_dir(
            notes_dir,
            &state,
            note_id_str,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteReadError::CannotDecrypt)));
    });
}

// ---- Post-AEAD UTF-8 boundary: InvalidPlaintextEncoding ------------

#[test]
fn read_non_utf8_plaintext_returns_invalid_plaintext_encoding() {
    // Use the protocol crate's `_raw` surface to forge a blob with
    // intentionally non-UTF-8 plaintext bytes ([0xFF, 0xFE]) under
    // the same items_key + items_key_id the fixture uses. The blob
    // is a valid v0.1 `.myn` (AEAD verifies); only the post-AEAD
    // UTF-8 conversion fails. This is the structural-corruption
    // distinguisher distinct from `CannotDecrypt`.
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-read-non-utf8").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let items_key = [FIXTURE_ITEMS_BYTE; 32];
        let items_key_id = [FIXTURE_ITEMS_ID_BYTE; 16];
        let bad_plaintext: &[u8] = &[0xFF, 0xFE]; // valid bytes, invalid UTF-8 prefix
        let (note_id, _path) =
            forge_note_blob_with_plaintext(&notes_dir, &items_key, &items_key_id, bad_plaintext);

        let result = note_read_with_dir(
            notes_dir,
            &state,
            note_id.to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(
            result,
            Err(NoteReadError::InvalidPlaintextEncoding)
        ));
    });
}

// ---- MYND-26 retroactive: notes_dir-as-regular-file behavioral pin --

// =====================================================================
// note_update
// =====================================================================

// ---- happy path: round-trip create + update + read ------------------

#[test]
fn round_trip_create_then_update_then_read_returns_updated_plaintext() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-roundtrip").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let original = "# original\nfirst body";
        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            original.to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        // Capture the original blob's prefix for the byte-identical pin
        // below. `protocol.md` §6.3: bytes 0..=47+N (where N = 64 in
        // v0.1: enc_item_key_len = 32 ct + 32 CTX tag) are byte-identical
        // across update revisions. Total prefix = 48 + 64 = 112 bytes.
        let note_id = NoteId::parse(&note_id_str).unwrap();
        let path = notes_dir.join(format!("{}.myn", note_id.as_uuid()));
        let original_blob = std::fs::read(&path).unwrap();
        const PREFIX_LEN: usize = 48 + 64;
        let original_prefix = original_blob[..PREFIX_LEN].to_vec();

        let updated = "# updated\nrewritten body bytes";
        note_update_with_dir(
            notes_dir.clone(),
            &state,
            &noop_hooks(),
            note_id_str.clone(),
            updated.to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("update must succeed on a fresh note");

        // Pin §6.3: bytes 0..=47+N must be byte-identical post-update.
        let updated_blob = std::fs::read(&path).unwrap();
        let updated_prefix = updated_blob[..PREFIX_LEN].to_vec();
        assert_eq!(
            original_prefix, updated_prefix,
            "bytes 0..=47+N must be byte-identical across update per protocol.md §6.3"
        );

        // The content tail (content_nonce + ciphertext_len + ciphertext)
        // MUST differ — fresh content_nonce + new plaintext.
        assert_ne!(
            original_blob[PREFIX_LEN..],
            updated_blob[PREFIX_LEN..],
            "content tail must change across update (fresh content_nonce + new plaintext)"
        );

        // Round-trip: post-update read returns the new plaintext.
        let recovered = note_read_with_dir(
            notes_dir,
            &state,
            note_id_str,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("read after update must succeed");
        assert_eq!(recovered, updated);
    });
}

// ---- slot guards ----------------------------------------------------

#[test]
fn update_slot_empty_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-slot-empty").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();

        // Valid v7 UUID so InvalidNoteId doesn't intercept the slot
        // guard (NoteId::parse runs before the slot check).
        let result = note_update_with_dir(
            notes_dir,
            &state,
            &noop_hooks(),
            "01970e83-4f2f-7000-8000-000000000000".to_string(),
            "x".to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteUpdateError::VaultNotUnlocked)));
    });
}

#[test]
fn update_slot_recovering_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-slot-recovering").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_recovering(
                test_vault_id(),
                fixture_recovering_with_keys(0xAA, 0xBB, 0xCC),
            )
            .await;

        let result = note_update_with_dir(
            notes_dir,
            &state,
            &noop_hooks(),
            "01970e83-4f2f-7000-8000-000000000000".to_string(),
            "x".to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteUpdateError::VaultNotUnlocked)));
    });
}

// ---- strict NoteId parse rejects -----------------------------------

#[test]
fn update_invalid_note_id_returns_invalid_note_id() {
    // Parser is exhaustively covered by `note_id::tests`; the host-
    // layer test pins that update routes the rejection to the public
    // `InvalidNoteId` variant before any path concatenation or slot
    // guard.
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-invalid-id").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let result = note_update_with_dir(
            notes_dir,
            &state,
            &noop_hooks(),
            "too-short".to_string(),
            "x".to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteUpdateError::InvalidNoteId)));
    });
}

// ---- NoteNotFound: valid v7 UUID, no file --------------------------

#[test]
fn update_note_not_found_for_valid_id_with_no_file() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-not-found").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        // Mint a fresh v7 UUID; no corresponding file on disk.
        // This is the autosave-after-delete race signal per the q1
        // decision in `decisions.md` 2026-05-07 "`note_update` error
        // surface".
        let phantom = NoteId::new_v7();
        let result = note_update_with_dir(
            notes_dir,
            &state,
            &noop_hooks(),
            phantom.to_string(),
            "x".to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteUpdateError::NoteNotFound)));
    });
}

// ---- AEAD failure: tampered byte returns CannotDecrypt --------------

#[test]
fn update_tampered_blob_returns_cannot_decrypt() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-tamper").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        // Create a real note, then tamper one byte of the on-disk
        // blob's inner ciphertext + CTX tag region so §6.4 inner-AEAD
        // verification fails on decode_note.
        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "untampered original".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        let path = notes_dir.join(format!(
            "{}.myn",
            NoteId::parse(&note_id_str).unwrap().as_uuid()
        ));
        let mut blob = std::fs::read(&path).unwrap();
        let last = blob.len() - 1;
        blob[last] ^= 0xFF;
        std::fs::write(&path, &blob).unwrap();

        let result = note_update_with_dir(
            notes_dir,
            &state,
            &noop_hooks(),
            note_id_str,
            "rewrite".to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteUpdateError::CannotDecrypt)));
    });
}

// ---- durability: never plaintext on disk; failed write keeps old ----
//
// The "no plaintext temp files" + "interrupted write keeps a valid
// blob" acceptance gate (MYND-88). The atomic_write mechanism itself is
// fault-injected in `atomic_write.rs::tests`; these exercise the same
// contract end-to-end through the note commands.

/// True if `haystack` contains `needle` as a contiguous byte run.
fn bytes_contain_run(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty()
        && needle.len() <= haystack.len()
        && haystack.windows(needle.len()).any(|w| w == needle)
}

/// Assert no file under `dir` contains `marker`; return how many files
/// were scanned (so callers can sanity-check the scan was non-empty).
fn assert_no_file_under_contains(dir: &std::path::Path, marker: &[u8]) -> usize {
    let mut scanned = 0;
    for entry in std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok()) {
        let path = entry.path();
        if path.is_file() {
            scanned += 1;
            let bytes = std::fs::read(&path).unwrap();
            assert!(
                !bytes_contain_run(&bytes, marker),
                "plaintext marker leaked into on-disk file {:?}",
                path.file_name()
            );
        }
    }
    scanned
}

const PLAINTEXT_CANARY: &str = "ZZ_PLAINTEXT_LEAK_CANARY_8675309";

#[test]
fn create_persists_only_ciphertext_no_plaintext_on_disk() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-create-no-plaintext").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let plaintext = format!("# leak check\n{PLAINTEXT_CANARY} body");
        note_create_with_dir(
            notes_dir.clone(),
            &state,
            plaintext,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("create must succeed");

        // Every file persisted under notes/ (the .myn blob plus any
        // leftover temp) must be ciphertext — the plaintext canary may
        // appear in none.
        let scanned = assert_no_file_under_contains(&notes_dir, PLAINTEXT_CANARY.as_bytes());
        assert!(scanned >= 1, "expected at least the .myn blob on disk");
    });
}

#[test]
fn update_persists_only_ciphertext_no_plaintext_on_disk() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-no-plaintext").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "# v1\nfirst body".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        let updated = format!("# v2\n{PLAINTEXT_CANARY} rewritten");
        note_update_with_dir(
            notes_dir.clone(),
            &state,
            &noop_hooks(),
            note_id_str,
            updated,
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("update must succeed");

        let scanned = assert_no_file_under_contains(&notes_dir, PLAINTEXT_CANARY.as_bytes());
        assert!(scanned >= 1, "expected at least the .myn blob on disk");
    });
}

/// A real OS write failure (read-only notes dir) on update returns a
/// closed typed `Io` error AND leaves the committed note intact — the
/// "old or new, never partial" recovery invariant, end to end.
#[cfg(unix)]
#[test]
fn update_in_readonly_dir_returns_io_error_and_keeps_old_note() {
    use crate::io_failure_kind::IoFailureKind;
    use std::os::unix::fs::PermissionsExt;
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-readonly").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let original = "# original\ndurable body";
        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            original.to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        // r-x only: creating the atomic_write temp inside now fails
        // with PermissionDenied. Read perms remain, so the pre-write
        // decode of the existing blob still succeeds.
        std::fs::set_permissions(&notes_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let result = note_update_with_dir(
            notes_dir.clone(),
            &state,
            &noop_hooks(),
            note_id_str.clone(),
            "rewrite that cannot land".to_string(),
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        // Restore write perms BEFORE asserting so a failing assert can
        // not skip the ScopedTempDir cleanup.
        std::fs::set_permissions(&notes_dir, std::fs::Permissions::from_mode(0o700)).unwrap();

        assert!(
            matches!(
                &result,
                Err(NoteUpdateError::Io {
                    io_error_kind: IoFailureKind::PermissionDenied
                })
            ),
            "expected Io PermissionDenied, got {result:?}"
        );

        // The committed note is byte-for-byte the original — a failed
        // update never corrupts or partially overwrites it.
        let recovered = note_read_with_dir(
            notes_dir,
            &state,
            note_id_str,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("note must still be readable after a failed update");
        assert_eq!(recovered, original);
    });
}

/// A read-only notes dir on create returns a closed typed `Io` error
/// and writes nothing — no `.myn`, no leftover `.tmp`.
#[cfg(unix)]
#[test]
fn create_in_readonly_dir_returns_io_error_and_writes_nothing() {
    use std::os::unix::fs::PermissionsExt;
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-create-readonly").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        std::fs::set_permissions(&notes_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let result = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "# never lands".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        // Snapshot the dir contents while still read-only, then restore.
        let entries: Vec<_> = std::fs::read_dir(&notes_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name())
            .collect();
        std::fs::set_permissions(&notes_dir, std::fs::Permissions::from_mode(0o700)).unwrap();

        assert!(
            matches!(&result, Err(NoteCreateError::Io { .. })),
            "expected Io error, got {result:?}"
        );
        assert!(
            entries.is_empty(),
            "a failed create must leave no .myn / .tmp behind, got {entries:?}"
        );
    });
}

// ---- 16 MiB boundary -----------------------------------------------

#[test]
fn update_plaintext_at_max_succeeds() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-max").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "small".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let big = String::from_utf8(vec![b'a'; protocol::MAX_PLAINTEXT_LEN]).unwrap();
        let result = note_update_with_dir(
            notes_dir,
            &state,
            &noop_hooks(),
            note_id_str,
            big,
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(
            result.is_ok(),
            "MAX_PLAINTEXT_LEN must succeed; got {result:?}"
        );
    });
}

#[test]
fn update_plaintext_above_max_returns_plaintext_too_large() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-update-above-max").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "small".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let too_big = String::from_utf8(vec![b'a'; protocol::MAX_PLAINTEXT_LEN + 1]).unwrap();
        let result = note_update_with_dir(
            notes_dir,
            &state,
            &noop_hooks(),
            note_id_str,
            too_big,
            None,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteUpdateError::PlaintextTooLarge)));
    });
}

// ---- concurrent vault_lock fair-queue --------------------------------

#[test]
fn update_concurrent_with_vault_lock_completes_cleanly() {
    // Mirror of `note_create_concurrent_with_vault_lock_completes_cleanly`.
    // The deterministic properties: under multi-thread scheduling,
    // `note_update` and a concurrent `state.take()` (which is what
    // `vault_lock` does internally) both complete without deadlock,
    // and the terminal state is `Slot::Empty`. Update's outcome
    // depends on which task acquired its lock first; both orderings
    // are valid and tested.
    rt().block_on(async {
        use std::sync::Arc;

        let scratch = ScopedTempDir::new("note-update-concurrent-lock").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = Arc::new(VaultRuntimeState::default());
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "initial body".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let update_state = Arc::clone(&state);
        let update_dir = notes_dir.clone();
        let update_id = note_id_str.clone();
        let update_task = tokio::spawn(async move {
            note_update_with_dir(
                update_dir,
                &update_state,
                &noop_hooks(),
                update_id,
                "rewrite".to_string(),
                None,
                &myne_core::vault_io::StdVaultIo,
                &myne_core::host::NoopHost,
            )
            .await
        });

        tokio::task::yield_now().await;

        let lock_state = Arc::clone(&state);
        let lock_task = tokio::spawn(async move { lock_state.take(test_vault_id()).await });

        let update_result = update_task.await.expect("update task joins");
        let lock_taken = lock_task.await.expect("lock task joins");

        assert!(
            matches!(
                lock_taken,
                crate::plugins::vault_unlock::state::Slot::Unlocked(_)
            ),
            "lock must take the Unlocked variant"
        );
        assert_eq!(
            state.slot_kind(test_vault_id()).await,
            crate::plugins::vault_unlock::state::SlotKind::Empty,
        );

        // Update outcome depends on which task acquired its lock first:
        //   - `Ok(())`                        → update ran first; lock
        //                                       waited for the read guard.
        //   - `Err(VaultNotUnlocked)`         → lock ran first; update
        //                                       observed `Slot::Empty`.
        match update_result {
            Ok(_) => {}
            Err(NoteUpdateError::VaultNotUnlocked) => {}
            Err(other) => panic!("unexpected update outcome: {other:?}"),
        }
    });
}

// =====================================================================
// note_delete
// =====================================================================

// ---- happy path: round-trip create + delete + read NoteNotFound ----

#[test]
fn round_trip_create_then_delete_then_read_returns_note_not_found() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-delete-roundtrip").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "to be deleted".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let path = notes_dir.join(format!(
            "{}.myn",
            NoteId::parse(&note_id_str).unwrap().as_uuid()
        ));
        assert!(path.is_file(), "file must exist pre-delete");

        note_delete_with_dir(
            notes_dir.clone(),
            &state,
            &noop_hooks(),
            note_id_str.clone(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("delete must succeed on a fresh note");

        // File is gone (cryptographic erase yapısal: enc_item_key
        // lived inside the .myn; unlink removes both ciphertext and
        // wrapped key in one operation).
        assert!(!path.exists(), "file must be removed post-delete");

        // Subsequent read returns NoteNotFound — the ledger / editor
        // route's natural affordance for a deleted note.
        let read_result = note_read_with_dir(
            notes_dir,
            &state,
            note_id_str,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(read_result, Err(NoteReadError::NoteNotFound)));
    });
}

// ---- idempotent contract: second delete returns NoteNotFound -------

#[test]
fn double_delete_returns_note_not_found_on_second_call() {
    // Strict at IPC, idempotent at UI — `decisions.md` 2026-05-07
    // "Note delete UX". Pin the IPC-side strictness here; the UI
    // fold to "note already gone" is editor-side and not in scope.
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-delete-idempotent").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "transient".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        note_delete_with_dir(
            notes_dir.clone(),
            &state,
            &noop_hooks(),
            note_id_str.clone(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("first delete must succeed");

        let second = note_delete_with_dir(
            notes_dir,
            &state,
            &noop_hooks(),
            note_id_str,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(second, Err(NoteDeleteError::NoteNotFound)));
    });
}

// ---- NoteNotFound: valid v7 UUID, no file --------------------------

#[test]
fn delete_note_not_found_for_valid_id_with_no_file() {
    // Autosave-after-delete race + cross-tab race: ledger view
    // deletes a note while the editor is still open; the editor's
    // subsequent close-prompt-driven delete call hits this path.
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-delete-not-found").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let phantom = NoteId::new_v7();
        let result = note_delete_with_dir(
            notes_dir,
            &state,
            &noop_hooks(),
            phantom.to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteDeleteError::NoteNotFound)));
    });
}

// ---- slot guards ----------------------------------------------------

#[test]
fn delete_slot_empty_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-delete-slot-empty").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();

        let result = note_delete_with_dir(
            notes_dir,
            &state,
            &noop_hooks(),
            "01970e83-4f2f-7000-8000-000000000000".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteDeleteError::VaultNotUnlocked)));
    });
}

#[test]
fn delete_slot_recovering_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-delete-slot-recovering").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_recovering(
                test_vault_id(),
                fixture_recovering_with_keys(0xAA, 0xBB, 0xCC),
            )
            .await;

        let result = note_delete_with_dir(
            notes_dir,
            &state,
            &noop_hooks(),
            "01970e83-4f2f-7000-8000-000000000000".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteDeleteError::VaultNotUnlocked)));
    });
}

// ---- strict NoteId parse rejects -----------------------------------

#[test]
fn delete_invalid_note_id_returns_invalid_note_id() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-delete-invalid-id").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let result = note_delete_with_dir(
            notes_dir,
            &state,
            &noop_hooks(),
            "too-short".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteDeleteError::InvalidNoteId)));
    });
}

// ---- defensive: notes_dir is a regular file ------------------------

#[test]
fn delete_notes_dir_not_a_directory_defensive_canary() {
    // Inner `note_delete_with_dir` takes `notes_dir` already
    // resolved; the outer `note_delete` maps `paths::notes_dir`
    // failures upstream. Here we exercise the spawn_blocking-side
    // defensive check directly: pass a path that resolves to a
    // regular file rather than a directory.
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-delete-notes-is-file").unwrap();
        let bogus_notes_dir = scratch.path().join("notes");
        std::fs::write(&bogus_notes_dir, b"hostile content").unwrap();

        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let phantom = NoteId::new_v7();
        let result = note_delete_with_dir(
            bogus_notes_dir,
            &state,
            &noop_hooks(),
            phantom.to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(
            result,
            Err(NoteDeleteError::NotesDirNotADirectory)
        ));
    });
}

// ---- concurrent vault_lock fair-queue --------------------------------

#[test]
fn delete_concurrent_with_vault_lock_completes_cleanly() {
    // Mirror of `note_create_concurrent_with_vault_lock_completes_cleanly`
    // and the update equivalent. Both task orderings produce a
    // valid `Slot::Empty` terminal state; delete's outcome depends
    // on which task acquired its lock first.
    rt().block_on(async {
        use std::sync::Arc;

        let scratch = ScopedTempDir::new("note-delete-concurrent-lock").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = Arc::new(VaultRuntimeState::default());
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "to be deleted".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let delete_state = Arc::clone(&state);
        let delete_dir = notes_dir.clone();
        let delete_id = note_id_str.clone();
        let delete_task = tokio::spawn(async move {
            note_delete_with_dir(
                delete_dir,
                &delete_state,
                &noop_hooks(),
                delete_id,
                &myne_core::vault_io::StdVaultIo,
                &myne_core::host::NoopHost,
            )
            .await
        });

        tokio::task::yield_now().await;

        let lock_state = Arc::clone(&state);
        let lock_task = tokio::spawn(async move { lock_state.take(test_vault_id()).await });

        let delete_result = delete_task.await.expect("delete task joins");
        let lock_taken = lock_task.await.expect("lock task joins");

        assert!(
            matches!(
                lock_taken,
                crate::plugins::vault_unlock::state::Slot::Unlocked(_)
            ),
            "lock must take the Unlocked variant"
        );
        assert_eq!(
            state.slot_kind(test_vault_id()).await,
            crate::plugins::vault_unlock::state::SlotKind::Empty,
        );

        //   - `Ok(())`                      → delete ran first; lock
        //                                     waited for the read guard.
        //   - `Err(VaultNotUnlocked)`       → lock ran first; delete
        //                                     observed `Slot::Empty`.
        match delete_result {
            Ok(()) => {}
            Err(NoteDeleteError::VaultNotUnlocked) => {}
            Err(other) => panic!("unexpected delete outcome: {other:?}"),
        }
    });
}

// ---- enumerate_notes_dir tests ---------------------------------------

#[test]
fn list_with_dir_empty_directory_returns_empty_vec() {
    let tmp = ScopedTempDir::new("list-empty").unwrap();
    let notes_dir = notes_dir_under(tmp.path()).unwrap();

    let result = enumerate_notes_dir(&notes_dir).unwrap();

    assert!(result.is_empty(), "empty notes/ must return empty Vec");
}

#[test]
fn list_with_dir_three_valid_files_returns_all_sorted() {
    let tmp = ScopedTempDir::new("list-three").unwrap();
    let notes_dir = notes_dir_under(tmp.path()).unwrap();

    let stems = [
        "01970e83-4f2f-7000-8000-000000000001",
        "01970e84-4f2f-7000-8000-000000000002",
        "01970e85-4f2f-7000-8000-000000000003",
    ];
    for stem in stems {
        std::fs::write(notes_dir.join(format!("{stem}.myn")), b"\0").unwrap();
    }

    let result = enumerate_notes_dir(&notes_dir).unwrap();

    assert_eq!(result.len(), 3);
    let result_strs: Vec<String> = result.iter().map(|id| format!("{id}")).collect();
    assert_eq!(result_strs, stems.to_vec());
}

#[test]
fn list_with_dir_reversed_insertion_order_still_returns_sorted() {
    // Cross-platform determinism pin: writing files in descending UUID
    // order must NOT yield a descending Vec. The backend sort is what
    // makes `Vec<NoteId>` honest as a sorted contract — POSIX `readdir`
    // order is unspecified per platform.
    let tmp = ScopedTempDir::new("list-reversed").unwrap();
    let notes_dir = notes_dir_under(tmp.path()).unwrap();

    let stems_descending = [
        "01970e85-4f2f-7000-8000-000000000003",
        "01970e84-4f2f-7000-8000-000000000002",
        "01970e83-4f2f-7000-8000-000000000001",
    ];
    for stem in stems_descending {
        std::fs::write(notes_dir.join(format!("{stem}.myn")), b"\0").unwrap();
    }

    let result = enumerate_notes_dir(&notes_dir).unwrap();
    let result_strs: Vec<String> = result.iter().map(|id| format!("{id}")).collect();

    assert_eq!(
        result_strs,
        vec![
            "01970e83-4f2f-7000-8000-000000000001",
            "01970e84-4f2f-7000-8000-000000000002",
            "01970e85-4f2f-7000-8000-000000000003",
        ]
    );
}

#[test]
fn list_with_dir_silently_skips_non_myn_orphan_files() {
    let tmp = ScopedTempDir::new("list-orphan").unwrap();
    let notes_dir = notes_dir_under(tmp.path()).unwrap();

    let valid_stem = "01970e83-4f2f-7000-8000-000000000001";
    std::fs::write(notes_dir.join(format!("{valid_stem}.myn")), b"\0").unwrap();
    std::fs::write(notes_dir.join(".DS_Store"), b"\0").unwrap();
    std::fs::write(notes_dir.join("random.txt"), b"hello").unwrap();
    std::fs::write(notes_dir.join("temp.tmp"), b"\0").unwrap();

    let result = enumerate_notes_dir(&notes_dir).unwrap();

    assert_eq!(result.len(), 1);
    assert_eq!(format!("{}", result[0]), valid_stem);
    // Tracing-level assertion (skip_orphan debug events fired exactly
    // 3 times) is Task 3's responsibility.
}

#[test]
fn list_with_dir_silently_skips_myn_files_with_malformed_uuid_stem() {
    let tmp = ScopedTempDir::new("list-malformed").unwrap();
    let notes_dir = notes_dir_under(tmp.path()).unwrap();

    let valid_stem = "01970e83-4f2f-7000-8000-000000000001";
    std::fs::write(notes_dir.join(format!("{valid_stem}.myn")), b"\0").unwrap();
    // v4 UUID — passes char/length/hyphen filters but `NoteId::parse`
    // rejects with `WrongVersion`.
    std::fs::write(
        notes_dir.join("550e8400-e29b-41d4-a716-446655440000.myn"),
        b"\0",
    )
    .unwrap();
    // Outright not a UUID — fails on hyphen positions.
    std::fs::write(notes_dir.join("not-a-uuid-at-all-stem-here.myn"), b"\0").unwrap();
    // Uppercase canonical form — rejected by `InvalidChar`.
    std::fs::write(
        notes_dir.join("01970E83-4F2F-7000-8000-000000000002.myn"),
        b"\0",
    )
    .unwrap();

    let result = enumerate_notes_dir(&notes_dir).unwrap();

    assert_eq!(result.len(), 1);
    assert_eq!(format!("{}", result[0]), valid_stem);
    // Tracing-level assertion (skip_malformed_uuid warn events fired
    // exactly 3 times) is Task 3's responsibility.
}

// ---- note_list_with_dir integration tests --------------------------
//
// These tests exercise the async slot-guarded wrapper (Task 4) — the
// outer `note_list` Tauri command's path-resolution layer is covered
// via `paths::tests::notes_dir_under_*` (the `<parent>/notes is a
// file` boundary). The wrapper layer is the meaningful coverage
// target: slot guard + `spawn_blocking` + io-error mapping +
// success-path tracing event.

#[test]
fn note_list_with_dir_slot_empty_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-list-slot-empty").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default(); // Slot::Empty by default

        let result = note_list_with_dir(
            notes_dir,
            &state,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteListError::VaultNotUnlocked)));
    });
}

#[test]
fn note_list_with_dir_slot_recovering_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-list-slot-recovering").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_recovering(
                test_vault_id(),
                fixture_recovering_with_keys(0xAA, 0xBB, 0xCC),
            )
            .await;

        let result = note_list_with_dir(
            notes_dir,
            &state,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteListError::VaultNotUnlocked)));
    });
}

#[test]
fn note_list_with_dir_path_is_file_returns_notes_dir_not_a_directory() {
    // Pass a regular-file path as `notes_dir` — `read_dir` errors
    // with `NotADirectory` and the wrapper's map_err routes it to
    // the structural variant. This is the test-seam-layer pin for
    // the `notes_dir_under` boundary; the outer `note_list` Tauri
    // command's path-resolution map_err lands the same variant
    // before reaching the wrapper.
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-list-notes-as-file").unwrap();
        let conflict = scratch.path().join("notes-as-file");
        std::fs::write(&conflict, b"hostile").unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let result = note_list_with_dir(
            conflict,
            &state,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteListError::NotesDirNotADirectory)));
    });
}

#[test]
fn note_list_concurrent_with_vault_lock_completes_cleanly() {
    // Mirrors `note_create_concurrent_with_vault_lock_completes_cleanly` /
    // `update_concurrent_with_vault_lock_completes_cleanly` /
    // `delete_concurrent_with_vault_lock_completes_cleanly`. Under
    // multi-thread scheduling, an in-flight `note_list_with_dir`
    // and a concurrent `state.take()` (the inner of `vault_lock`)
    // both complete without deadlock. Two terminal outcomes are
    // valid:
    //   - `Ok(_)`                       → list ran first; lock
    //                                     waited for the read guard.
    //   - `Err(VaultNotUnlocked)`       → lock ran first; list
    //                                     observed `Slot::Empty`.
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-list-concurrent-lock").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = std::sync::Arc::new(VaultRuntimeState::default());
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        // Pre-populate so the list does real work.
        for stem in [
            "01970e83-4f2f-7000-8000-000000000001",
            "01970e84-4f2f-7000-8000-000000000002",
        ] {
            std::fs::write(notes_dir.join(format!("{stem}.myn")), b"\0").unwrap();
        }

        let list_state = std::sync::Arc::clone(&state);
        let list_dir = notes_dir.clone();
        let list_task = tokio::spawn(async move {
            note_list_with_dir(
                list_dir,
                &list_state,
                &myne_core::vault_io::StdVaultIo,
                &myne_core::host::NoopHost,
            )
            .await
        });

        tokio::task::yield_now().await;

        let lock_state = std::sync::Arc::clone(&state);
        let lock_task = tokio::spawn(async move { lock_state.take(test_vault_id()).await });

        let list_result = list_task.await.expect("list task joins");
        let lock_taken = lock_task.await.expect("lock task joins");

        assert!(
            matches!(
                lock_taken,
                crate::plugins::vault_unlock::state::Slot::Unlocked(_)
            ),
            "lock must take the Unlocked variant"
        );
        assert_eq!(
            state.slot_kind(test_vault_id()).await,
            crate::plugins::vault_unlock::state::SlotKind::Empty,
        );

        match list_result {
            Ok(_) => {}
            Err(NoteListError::VaultNotUnlocked) => {}
            Err(other) => panic!("unexpected list outcome: {other:?}"),
        }
    });
}

// =====================================================================
// note_titles_batch
// =====================================================================

async fn make_unlocked_state_and_dir(slug: &str) -> (ScopedTempDir, PathBuf, VaultRuntimeState) {
    let scratch = ScopedTempDir::new(slug).unwrap();
    let notes_dir = notes_dir_under(scratch.path()).unwrap();
    let state = VaultRuntimeState::default();
    state
        .set_unlocked(
            test_vault_id(),
            fixture_unlocked_with_keys(
                FIXTURE_ROOT_BYTE,
                FIXTURE_ITEMS_BYTE,
                FIXTURE_ITEMS_ID_BYTE,
            ),
        )
        .await;
    (scratch, notes_dir, state)
}

async fn create_note_with(notes_dir: &Path, state: &VaultRuntimeState, plaintext: &str) -> String {
    note_create_with_dir(
        notes_dir.to_path_buf(),
        state,
        plaintext.to_string(),
        &myne_core::vault_io::StdVaultIo,
        &myne_core::host::NoopHost,
    )
    .await
    .expect("note_create must succeed in test setup")
}

// ---- happy path: mixed FM / H1 / both / neither --------------------

#[test]
fn batch_returns_per_item_slices_in_input_order() {
    rt().block_on(async {
        let (_scratch, notes_dir, state) = make_unlocked_state_and_dir("nt-batch-happy").await;

        // Four notes with distinct shapes.
        let id_a = create_note_with(&notes_dir, &state, "# Heading A\nbody a").await;
        let id_b = create_note_with(
            &notes_dir,
            &state,
            "---\ntitle: B Title\nupdated: 2026-01-01T00:00:00Z\n---\n\nbody b\n",
        )
        .await;
        let id_c = create_note_with(
            &notes_dir,
            &state,
            "---\ntags: [x]\n---\n\n# Heading C\nbody c\n",
        )
        .await;
        let id_d = create_note_with(&notes_dir, &state, "no heading, no fm\njust body\n").await;

        // Input order: B, D, A, C — verifies output ordering matches.
        let ids = vec![id_b.clone(), id_d.clone(), id_a.clone(), id_c.clone()];
        let results = note_titles_batch_with_dir(
            notes_dir,
            &state,
            ids.clone(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("batch must succeed at outer level");

        assert_eq!(results.len(), 4);
        // Position 0 — id_b (FM with title).
        let r0 = results[0].as_ref().expect("position 0 must be Ok");
        assert_eq!(r0.note_uuid, id_b);
        assert_eq!(
            r0.frontmatter_bytes.as_deref(),
            Some("title: B Title\nupdated: 2026-01-01T00:00:00Z\n")
        );
        assert!(r0.first_h1_line.is_none());
        // Position 1 — id_d (no fm, no h1).
        let r1 = results[1].as_ref().expect("position 1 must be Ok");
        assert_eq!(r1.note_uuid, id_d);
        assert!(r1.frontmatter_bytes.is_none());
        assert!(r1.first_h1_line.is_none());
        // Position 2 — id_a (H1 only).
        let r2 = results[2].as_ref().expect("position 2 must be Ok");
        assert_eq!(r2.note_uuid, id_a);
        assert!(r2.frontmatter_bytes.is_none());
        assert_eq!(r2.first_h1_line.as_deref(), Some("# Heading A"));
        // Position 3 — id_c (FM + H1).
        let r3 = results[3].as_ref().expect("position 3 must be Ok");
        assert_eq!(r3.note_uuid, id_c);
        assert_eq!(r3.frontmatter_bytes.as_deref(), Some("tags: [x]\n"));
        assert_eq!(r3.first_h1_line.as_deref(), Some("# Heading C"));
    });
}

// ---- cap exceeded --------------------------------------------------

#[test]
fn batch_cap_exceeded_returns_batch_too_large_with_cap_payload() {
    rt().block_on(async {
        let (_scratch, notes_dir, state) = make_unlocked_state_and_dir("nt-batch-cap").await;

        // 101 fake IDs — cap is 100 per NOTE_TITLES_BATCH_CAP.
        let ids: Vec<String> = (0..101)
            .map(|_| "00000000-0000-7000-8000-000000000000".to_string())
            .collect();
        let result = note_titles_batch_with_dir(
            notes_dir,
            &state,
            ids,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        match result {
            Err(NoteTitleBatchError::BatchTooLarge { cap }) => {
                assert_eq!(cap, NOTE_TITLES_BATCH_CAP);
            }
            other => panic!("expected BatchTooLarge, got {other:?}"),
        }
    });
}

#[test]
fn batch_at_cap_succeeds() {
    rt().block_on(async {
        let (_scratch, notes_dir, state) = make_unlocked_state_and_dir("nt-batch-at-cap").await;

        // Create one real note + pad with malformed IDs to reach the cap.
        // Per-item NoteNotFound for the malformed slots, Ok for the real.
        let real_id = create_note_with(&notes_dir, &state, "# At cap\n").await;
        let mut ids: Vec<String> = vec![real_id.clone()];
        for _ in 0..(NOTE_TITLES_BATCH_CAP - 1) {
            ids.push("not-a-uuid".to_string());
        }
        assert_eq!(ids.len(), NOTE_TITLES_BATCH_CAP);

        let results = note_titles_batch_with_dir(
            notes_dir,
            &state,
            ids,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("at-cap batch must succeed at outer level");
        assert_eq!(results.len(), NOTE_TITLES_BATCH_CAP);
        assert!(results[0].is_ok(), "real ID at position 0 must succeed");
        for (i, r) in results.iter().enumerate().skip(1) {
            assert!(
                matches!(r, Err(NoteTitleError::NoteNotFound)),
                "position {i} expected NoteNotFound, got {r:?}"
            );
        }
    });
}

// ---- slot guards ---------------------------------------------------

#[test]
fn batch_slot_empty_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("nt-batch-slot-empty").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default(); // Slot::Empty by default
        let result = note_titles_batch_with_dir(
            notes_dir,
            &state,
            vec![],
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteTitleBatchError::VaultNotUnlocked)));
    });
}

#[test]
fn batch_slot_recovering_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("nt-batch-slot-recovering").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_recovering(
                test_vault_id(),
                fixture_recovering_with_keys(0xAA, 0xBB, 0xCC),
            )
            .await;
        let result = note_titles_batch_with_dir(
            notes_dir,
            &state,
            vec![],
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(matches!(result, Err(NoteTitleBatchError::VaultNotUnlocked)));
    });
}

// ---- per-item failure modes ---------------------------------------

#[test]
fn batch_per_item_missing_file_surfaces_note_not_found() {
    rt().block_on(async {
        let (_scratch, notes_dir, state) = make_unlocked_state_and_dir("nt-batch-missing").await;

        // Create one note, then delete it BEFORE the batch — simulates the
        // note_list / note_titles_batch race.
        let id = create_note_with(&notes_dir, &state, "# Will vanish\n").await;
        let note_id = NoteId::parse(&id).unwrap();
        std::fs::remove_file(notes_dir.join(format!("{}.myn", note_id.as_uuid()))).unwrap();

        let results = note_titles_batch_with_dir(
            notes_dir,
            &state,
            vec![id.clone()],
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("outer must succeed");
        assert_eq!(results.len(), 1);
        assert!(matches!(results[0], Err(NoteTitleError::NoteNotFound)));
    });
}

#[test]
fn batch_per_item_malformed_id_surfaces_note_not_found() {
    rt().block_on(async {
        let (_scratch, notes_dir, state) =
            make_unlocked_state_and_dir("nt-batch-malformed-id").await;
        let results = note_titles_batch_with_dir(
            notes_dir,
            &state,
            vec!["not-a-valid-uuid".to_string()],
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("outer must succeed");
        assert_eq!(results.len(), 1);
        assert!(matches!(results[0], Err(NoteTitleError::NoteNotFound)));
    });
}

#[test]
fn batch_empty_input_returns_empty_results() {
    rt().block_on(async {
        let (_scratch, notes_dir, state) = make_unlocked_state_and_dir("nt-batch-empty").await;
        let results = note_titles_batch_with_dir(
            notes_dir,
            &state,
            vec![],
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("empty batch must succeed");
        assert!(results.is_empty());
    });
}

// ---- note_search (MYND-29 Task 5) -----------------------------------

#[test]
fn note_search_returns_ranked_results_when_unlocked() {
    rt().block_on(async {
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;
        let search = SearchIndexState::default();
        search.upsert("note-a", "Rust Guide", "rust async runtime");
        let results = note_search_core(&state, &search, "rust").await;
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].note_id, "note-a");
        assert_eq!(results[0].title, "Rust Guide");
    });
}

#[test]
fn note_search_returns_empty_when_locked() {
    rt().block_on(async {
        // Slot Empty (locked): even with a populated index, the gate
        // returns empty — no leak.
        let state = VaultRuntimeState::default();
        let search = SearchIndexState::default();
        search.upsert("note-a", "t", "rust");
        assert!(note_search_core(&state, &search, "rust").await.is_empty());
    });
}

#[test]
fn note_search_returns_empty_when_recovering() {
    rt().block_on(async {
        // Recovering is gated out for note ops (recovery-flow.md §4.1);
        // search gates it too.
        let state = VaultRuntimeState::default();
        state
            .set_recovering(
                test_vault_id(),
                fixture_recovering_with_keys(0xAA, 0xBB, 0xCC),
            )
            .await;
        let search = SearchIndexState::default();
        search.upsert("note-a", "t", "rust");
        assert!(note_search_core(&state, &search, "rust").await.is_empty());
    });
}

#[test]
fn note_search_caps_results_at_top_n() {
    rt().block_on(async {
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;
        let search = SearchIndexState::default();
        // More matching notes than the cap → the result set must be bounded.
        for i in 0..(NOTE_SEARCH_RESULT_CAP + 5) {
            search.upsert(&format!("note-{i:03}"), "rust note", "rust body text");
        }
        let results = note_search_core(&state, &search, "rust").await;
        assert_eq!(results.len(), NOTE_SEARCH_RESULT_CAP);
        // BM25-ordered: scores are non-increasing across the capped set.
        assert!(results.windows(2).all(|w| w[0].score >= w[1].score));
    });
}

#[test]
fn note_search_reports_matched_in_field() {
    rt().block_on(async {
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;
        let search = SearchIndexState::default();
        search.upsert("title-hit", "rust guide", "lorem ipsum");
        search.upsert("body-hit", "notes", "rust async");
        let results = note_search_core(&state, &search, "rust").await;
        let title_hit = results
            .iter()
            .find(|r| r.note_id == "title-hit")
            .expect("title-hit present");
        let body_hit = results
            .iter()
            .find(|r| r.note_id == "body-hit")
            .expect("body-hit present");
        assert!(title_hit.matched_in.title && !title_hit.matched_in.body);
        assert!(body_hit.matched_in.body && !body_hit.matched_in.title);
    });
}

// ---- multi-slot active-vault resolution (MYND-203 sub-feature 3) -----
//
// The note-CRUD commands carry NO `vault_id` IPC parameter; they resolve
// the active (sole `Unlocked`) vault internally via `slot_read_active()`.
// These two tests pin that seam at the CRUD layer: (a) a command with no
// vault_id operates on whichever vault is the sole `Unlocked` entry — even
// when that key is NOT the legacy sentinel `slot_read_active()` falls back
// to when nothing is unlocked — and (b) with no vault unlocked the command
// returns the clean `VaultNotUnlocked` guard error and does not panic.

#[test]
fn note_create_resolves_to_sole_unlocked_vault_without_vault_id() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-create-active-resolve").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        // Unlock under a NON-legacy id (`test_vault_id_b`, i.e. a
        // `vaults/<uuid>/`-style key), deliberately different from the
        // legacy sentinel `slot_read_active()` keys when no vault is
        // unlocked. If the CRUD seam keyed a hardcoded id instead of
        // resolving the active vault, this `note_create` would observe
        // an EMPTY slot and reject — so a successful create + round-trip
        // proves active-vault resolution.
        state
            .set_unlocked(
                test_vault_id_b(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        let plaintext = "# active vault\nresolved with no vault_id param";
        let id = note_create_with_dir(
            notes_dir.clone(),
            &state,
            plaintext.to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("note_create must operate on the sole Unlocked vault");

        // Round-trip read (also no vault_id param) returns the same body —
        // confirming both the create and read seams resolved the active
        // vault and used its `items_key`.
        let read_back = note_read_with_dir(
            notes_dir,
            &state,
            id,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .expect("note_read must operate on the sole Unlocked vault");
        assert_eq!(read_back, plaintext);
    });
}

#[test]
fn note_create_with_no_vault_unlocked_returns_clean_guard_no_panic() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-create-no-unlocked").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        // Empty slot map: NO vault unlocked or recovering. `active_vault_id`
        // resolves `None`, `slot_read_active` keys an absent entry and the
        // guard `Deref`s to `Slot::Empty`. The CRUD command must take the
        // clean guard branch (`VaultNotUnlocked`) — never panic / unwrap.
        let state = VaultRuntimeState::default();

        let result = note_create_with_dir(
            notes_dir,
            &state,
            "x".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await;
        assert!(
            matches!(result, Err(NoteCreateError::VaultNotUnlocked)),
            "no unlocked vault must yield the clean guard error, got {result:?}"
        );
    });
}

// =====================================================================
// note_export_as_markdown (MYND-115)
// =====================================================================

/// Fixture body deliberately stressing the verbatim contract:
/// frontmatter block, trailing whitespace on a line, markdown
/// escapes, a literal CRLF, and NO trailing newline — the export
/// must reproduce every byte without normalization.
const EXPORT_FIXTURE_PLAINTEXT: &str = "---\ntitle: Exported Note\nupdated: 2026-06-11T10:00:00Z\n---\n\n# Heading\n\nbody with \\*escapes\\* and trailing spaces   \nliteral CRLF here\r\n\ttab-indented last line, no trailing newline";

/// Set up an unlocked-state scratch vault with one note containing
/// [`EXPORT_FIXTURE_PLAINTEXT`]; returns (scratch, notes_dir, state,
/// note_id_str).
async fn export_fixture() -> (ScopedTempDir, PathBuf, VaultRuntimeState, String) {
    let scratch = ScopedTempDir::new("note-export").unwrap();
    let notes_dir = notes_dir_under(scratch.path()).unwrap();
    let state = VaultRuntimeState::default();
    state
        .set_unlocked(
            test_vault_id(),
            fixture_unlocked_with_keys(
                FIXTURE_ROOT_BYTE,
                FIXTURE_ITEMS_BYTE,
                FIXTURE_ITEMS_ID_BYTE,
            ),
        )
        .await;
    let note_id_str = note_create_with_dir(
        notes_dir.clone(),
        &state,
        EXPORT_FIXTURE_PLAINTEXT.to_string(),
        &myne_core::vault_io::StdVaultIo,
        &myne_core::host::NoopHost,
    )
    .await
    .expect("fixture note create must succeed");
    (scratch, notes_dir, state, note_id_str)
}

// ---- containment: a destination inside the app's own tree -----------
//
// The hazard TB3 records: `target_path` comes from the WebView, so a page
// that skipped the save dialog could name `vault.meta` or the diagnostic log
// and have note plaintext replace it. Each writer refuses, and the proof that
// matters is that the destination does not exist afterwards.

/// `vaults/<id>/vault.meta` under a scratch root, plus that root as the ONLY
/// guarded store, which is the shape the host passes in for the real three.
fn a_guarded_vault_meta() -> (ScopedTempDir, PathBuf, Vec<Result<PathBuf, ()>>) {
    let guarded = ScopedTempDir::new("guarded-export").unwrap();
    let target = guarded.path().join("vaults").join("v").join("vault.meta");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    let roots: Vec<Result<PathBuf, ()>> = vec![Ok(guarded.path().to_path_buf())];
    (guarded, target, roots)
}

#[test]
fn note_export_refuses_a_destination_inside_a_guarded_root() {
    rt().block_on(async {
        let (_scratch, notes_dir, state, note_id_str) = export_fixture().await;
        let (_guarded, target, roots) = a_guarded_vault_meta();

        let err = note_export_with_dir(notes_dir, &state, note_id_str, target.clone(), true, roots)
            .await
            .expect_err("a destination inside a guarded root must be refused");

        assert!(matches!(err, NoteExportError::InvalidDestination));
        assert!(
            !target.exists(),
            "the refused destination must not be created"
        );
    });
}

#[test]
fn html_export_refuses_a_destination_inside_a_guarded_root() {
    rt().block_on(async {
        let (_scratch, _notes_dir, state, _note_id) = export_fixture().await;
        let (_guarded, target, roots) = a_guarded_vault_meta();

        let err =
            note_export_text_to_path(&state, "<p>x</p>".to_string(), target.clone(), true, roots)
                .await
                .expect_err("a destination inside a guarded root must be refused");

        assert!(matches!(err, NoteExportError::InvalidDestination));
        assert!(
            !target.exists(),
            "the refused destination must not be created"
        );
    });
}

#[test]
fn attachment_export_refuses_a_directory_inside_a_guarded_root() {
    rt().block_on(async {
        let (scratch, _notes_dir, state, note_id_str) = export_fixture().await;
        let (_guarded, target, roots) = a_guarded_vault_meta();
        let dir = target.parent().unwrap().to_path_buf();

        let err = note_export_attachments_with_root(
            scratch.path().to_path_buf(),
            &state,
            note_id_str,
            dir.clone(),
            "note.md".to_string(),
            true,
            roots,
        )
        .await
        .expect_err("a directory inside a guarded root must be refused");

        assert!(matches!(
            err,
            NoteExportAttachmentsError::InvalidDestination
        ));
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            0,
            "the refused export wrote nothing into the guarded directory"
        );
    });
}

#[test]
fn html_attachment_export_refuses_a_directory_inside_a_guarded_root() {
    rt().block_on(async {
        let (scratch, _notes_dir, state, note_id_str) = export_fixture().await;
        let (_guarded, target, roots) = a_guarded_vault_meta();
        let dir = target.parent().unwrap().to_path_buf();

        let err = note_export_html_attachments_with_root(
            scratch.path().to_path_buf(),
            &state,
            note_id_str,
            "<p>x</p>".to_string(),
            dir.clone(),
            "note.html".to_string(),
            true,
            roots,
        )
        .await
        .expect_err("a directory inside a guarded root must be refused");

        assert!(matches!(
            err,
            NoteExportAttachmentsError::InvalidDestination
        ));
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            0,
            "the refused export wrote nothing into the guarded directory"
        );
    });
}

// ---- happy path: verbatim byte identity -----------------------------

#[test]
fn export_writes_bytes_identical_to_stored_plaintext() {
    rt().block_on(async {
        let (scratch, notes_dir, state, note_id_str) = export_fixture().await;
        // overwrite=false + absent target → writes (the false+absent
        // arm of the overwrite matrix rides the happy path).
        let target = scratch.path().join("exported.md");

        note_export_with_dir(
            notes_dir,
            &state,
            note_id_str,
            target.clone(),
            false,
            vec![],
        )
        .await
        .expect("export to an absent target must succeed");

        let on_disk = std::fs::read(&target).unwrap();
        assert_eq!(
            on_disk,
            EXPORT_FIXTURE_PLAINTEXT.as_bytes(),
            "exported bytes must be identical to the stored plaintext"
        );
        // No temp sibling left behind on the success path either
        // (naming-agnostic: the unclobbered helper's temps are
        // randomized `<name>.<pid>-<n>.tmp` siblings).
        assert!(no_tmp_residue(scratch.path()));
    });
}

/// `true` when `dir` holds no `*.tmp`-suffixed entry — the
/// naming-agnostic temp-residue probe (covers both the legacy
/// `<name>.tmp` shape and the unclobbered `<name>.<pid>-<n>.tmp`
/// shape).
fn no_tmp_residue(dir: &Path) -> bool {
    std::fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .all(|e| !e.file_name().to_string_lossy().ends_with(".tmp"))
}

// ---- overwrite matrix ------------------------------------------------

#[test]
fn export_overwrite_false_existing_target_rejects_and_leaves_target_untouched() {
    rt().block_on(async {
        let (scratch, notes_dir, state, note_id_str) = export_fixture().await;
        let target = scratch.path().join("exported.md");
        std::fs::write(&target, b"sentinel: pre-existing bytes").unwrap();

        let result = note_export_with_dir(
            notes_dir,
            &state,
            note_id_str,
            target.clone(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(result, Err(NoteExportError::TargetAlreadyExists)));

        // Target untouched (replace=false rejects BEFORE creating
        // the temp sibling) and no temp left behind.
        assert_eq!(
            std::fs::read(&target).unwrap(),
            b"sentinel: pre-existing bytes"
        );
        assert!(no_tmp_residue(scratch.path()));
    });
}

#[test]
fn export_overwrite_true_replaces_existing_target() {
    rt().block_on(async {
        let (scratch, notes_dir, state, note_id_str) = export_fixture().await;
        let target = scratch.path().join("exported.md");
        std::fs::write(&target, b"sentinel: pre-existing bytes").unwrap();

        note_export_with_dir(notes_dir, &state, note_id_str, target.clone(), true, vec![])
            .await
            .expect("export with overwrite=true must replace");
        assert_eq!(
            std::fs::read(&target).unwrap(),
            EXPORT_FIXTURE_PLAINTEXT.as_bytes()
        );
    });
}

// ---- 115-F1: user file shaped like a temp sibling survives -----------

/// A pre-existing USER file literally named `<target>.tmp` at the
/// export destination must survive byte-identical through BOTH
/// overwrite modes — the legacy fixed-temp-name `atomic_write`
/// would have truncated it and renamed it over the target.
#[test]
fn export_preexisting_user_tmp_sibling_survives_both_overwrite_modes() {
    rt().block_on(async {
        let (scratch, notes_dir, state, note_id_str) = export_fixture().await;
        let target = scratch.path().join("exported.md");
        let user_tmp = scratch.path().join("exported.md.tmp");
        std::fs::write(&user_tmp, b"user file, not a temp").unwrap();

        // overwrite=false + absent target: export succeeds AROUND
        // the user file.
        note_export_with_dir(
            notes_dir.clone(),
            &state,
            note_id_str.clone(),
            target.clone(),
            false,
            vec![],
        )
        .await
        .expect("export must succeed");
        assert_eq!(
            std::fs::read(&target).unwrap(),
            EXPORT_FIXTURE_PLAINTEXT.as_bytes()
        );
        assert_eq!(std::fs::read(&user_tmp).unwrap(), b"user file, not a temp");

        // overwrite=true over the existing target: user file STILL
        // untouched.
        note_export_with_dir(notes_dir, &state, note_id_str, target.clone(), true, vec![])
            .await
            .expect("export with overwrite=true must succeed");
        assert_eq!(
            std::fs::read(&target).unwrap(),
            EXPORT_FIXTURE_PLAINTEXT.as_bytes()
        );
        assert_eq!(std::fs::read(&user_tmp).unwrap(), b"user file, not a temp");
    });
}

// ---- slot guards -----------------------------------------------------

#[test]
fn export_slot_empty_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-export-slot-empty").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        let target = scratch.path().join("exported.md");

        let result = note_export_with_dir(
            notes_dir,
            &state,
            "01970e83-4f2f-7000-8000-000000000000".to_string(),
            target.clone(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(result, Err(NoteExportError::VaultNotUnlocked)));
        assert!(!target.exists());
    });
}

#[test]
fn export_slot_recovering_rejects_with_vault_not_unlocked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-export-slot-recovering").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_recovering(
                test_vault_id(),
                fixture_recovering_with_keys(0xAA, 0xBB, 0xCC),
            )
            .await;
        let target = scratch.path().join("exported.md");

        let result = note_export_with_dir(
            notes_dir,
            &state,
            "01970e83-4f2f-7000-8000-000000000000".to_string(),
            target.clone(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(result, Err(NoteExportError::VaultNotUnlocked)));
        assert!(!target.exists());
    });
}

// ---- strict NoteId parse before any fs touch -------------------------

#[test]
fn export_invalid_note_id_rejects_before_any_fs_touch() {
    rt().block_on(async {
        let (scratch, notes_dir, state, _note_id_str) = export_fixture().await;
        // Target under a MISSING parent: if the destination check (or
        // any fs touch) ran before the strict parse, this would surface
        // `InvalidDestination` instead of `InvalidNoteId`.
        let target = scratch.path().join("no-such-dir").join("exported.md");

        let result = note_export_with_dir(
            notes_dir,
            &state,
            "not-a-note-id".to_string(),
            target.clone(),
            true,
            vec![],
        )
        .await;
        assert!(matches!(result, Err(NoteExportError::InvalidNoteId)));
        assert!(!target.exists());
        assert!(!scratch.path().join("no-such-dir").exists());
    });
}

// ---- destination validation (backup precedent) -----------------------

#[test]
fn export_to_missing_parent_is_invalid_destination() {
    rt().block_on(async {
        let (scratch, notes_dir, state, note_id_str) = export_fixture().await;
        let target = scratch.path().join("no-such-dir").join("exported.md");

        let result = note_export_with_dir(
            notes_dir,
            &state,
            note_id_str,
            target.clone(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(result, Err(NoteExportError::InvalidDestination)));
        assert!(!target.exists());
    });
}

#[test]
fn export_to_parent_that_is_a_file_is_invalid_destination() {
    rt().block_on(async {
        let (scratch, notes_dir, state, note_id_str) = export_fixture().await;
        let not_a_dir = scratch.path().join("not-a-dir");
        std::fs::write(&not_a_dir, b"regular file").unwrap();
        let target = not_a_dir.join("exported.md");

        let result =
            note_export_with_dir(notes_dir, &state, note_id_str, target, false, vec![]).await;
        assert!(matches!(result, Err(NoteExportError::InvalidDestination)));
    });
}

// ---- missing note ------------------------------------------------------

#[test]
fn export_missing_note_is_note_not_found() {
    rt().block_on(async {
        let (scratch, notes_dir, state, _note_id_str) = export_fixture().await;
        let target = scratch.path().join("exported.md");

        let result = note_export_with_dir(
            notes_dir,
            &state,
            "01970e83-4f2f-7000-8000-000000000000".to_string(),
            target.clone(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(result, Err(NoteExportError::NoteNotFound)));
        assert!(!target.exists());
    });
}

// ---- post-AEAD UTF-8 boundary: never write garbage ---------------------

#[test]
fn export_non_utf8_plaintext_is_invalid_plaintext_encoding_and_writes_nothing() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-export-non-utf8").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;

        // Forge a valid v0.1 blob (AEAD verifies) whose plaintext is
        // not UTF-8 — same `_raw` surface as the `note_read` boundary
        // test above.
        let items_key = [FIXTURE_ITEMS_BYTE; 32];
        let items_key_id = [FIXTURE_ITEMS_ID_BYTE; 16];
        let bad_plaintext: &[u8] = &[0xFF, 0xFE];
        let (note_id, _path) =
            forge_note_blob_with_plaintext(&notes_dir, &items_key, &items_key_id, bad_plaintext);
        let target = scratch.path().join("exported.md");

        let result = note_export_with_dir(
            notes_dir,
            &state,
            note_id.to_string(),
            target.clone(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(
            result,
            Err(NoteExportError::InvalidPlaintextEncoding)
        ));
        // Corruption is surfaced, not exported: no target, no temp.
        assert!(!target.exists());
        assert!(no_tmp_residue(scratch.path()));
    });
}

// ---- corrupted blob: CannotDecrypt -------------------------------------

#[test]
fn export_corrupted_blob_is_cannot_decrypt_and_writes_nothing() {
    rt().block_on(async {
        let (scratch, notes_dir, state, note_id_str) = export_fixture().await;
        // Flip the last ciphertext byte → AEAD-tag failure.
        let note_id = NoteId::parse(&note_id_str).unwrap();
        let blob_path = notes_dir.join(format!("{}.myn", note_id.as_uuid()));
        let mut blob = std::fs::read(&blob_path).unwrap();
        let last = blob.len() - 1;
        blob[last] ^= 0xFF;
        std::fs::write(&blob_path, &blob).unwrap();
        let target = scratch.path().join("exported.md");

        let result = note_export_with_dir(
            notes_dir,
            &state,
            note_id_str,
            target.clone(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(result, Err(NoteExportError::CannotDecrypt)));
        assert!(!target.exists());
    });
}

// ---- forced write failure: no temp sibling ------------------------------

#[cfg(unix)]
#[test]
fn export_write_failure_leaves_no_temp_sibling() {
    use std::os::unix::fs::PermissionsExt;

    rt().block_on(async {
        let (scratch, notes_dir, state, note_id_str) = export_fixture().await;
        // Read-only destination directory: `atomic_write` fails at
        // temp-file creation (PermissionDenied) and must leave no
        // `.tmp` behind. (Same forcing approach as the read-only-dir
        // cases elsewhere; the `Fault` seam is private to
        // `atomic_write`'s own test mod.)
        let ro_dir = scratch.path().join("read-only");
        std::fs::create_dir(&ro_dir).unwrap();
        std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let target = ro_dir.join("exported.md");

        let result = note_export_with_dir(
            notes_dir,
            &state,
            note_id_str,
            target.clone(),
            false,
            vec![],
        )
        .await;

        // Restore perms BEFORE asserting so ScopedTempDir cleanup works
        // even if an assert fails.
        std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(
            result,
            Err(NoteExportError::Io {
                io_error_kind: crate::io_failure_kind::IoFailureKind::PermissionDenied,
            })
        ));
        assert!(!target.exists());
        // No residue under either temp naming; in fact nothing at all
        // landed in the destination dir.
        assert_eq!(std::fs::read_dir(&ro_dir).unwrap().count(), 0);
    });
}

// ---- mtime fidelity (SYNC-13, task 3) ------------------------------------

/// The epoch instant of [`EXPORT_FIXTURE_PLAINTEXT`]'s
/// `updated: 2026-06-11T10:00:00Z` line.
const EXPORT_FIXTURE_UPDATED_EPOCH: u64 = 1_781_172_000;

fn mtime_epoch_secs(path: &Path) -> u64 {
    std::fs::metadata(path)
        .unwrap()
        .modified()
        .unwrap()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn now_epoch_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

#[test]
fn export_sets_mtime_from_frontmatter_updated() {
    rt().block_on(async {
        let (scratch, notes_dir, state, note_id_str) = export_fixture().await;
        let target = scratch.path().join("exported.md");

        note_export_with_dir(
            notes_dir,
            &state,
            note_id_str,
            target.clone(),
            false,
            vec![],
        )
        .await
        .expect("export must succeed");

        // ±5 s tolerance for coarse-mtime filesystems (FAT's 2 s
        // granularity etc.); `set_modified` itself is exact.
        let mtime = mtime_epoch_secs(&target);
        assert!(
            mtime.abs_diff(EXPORT_FIXTURE_UPDATED_EPOCH) <= 5,
            "exported file mtime ({mtime}) must equal the frontmatter \
                 updated: instant ({EXPORT_FIXTURE_UPDATED_EPOCH})"
        );
    });
}

#[test]
fn export_without_updated_field_keeps_natural_export_time() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-export-mtime-absent").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;
        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "# no frontmatter\nbody".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        let target = scratch.path().join("exported.md");

        note_export_with_dir(
            notes_dir,
            &state,
            note_id_str,
            target.clone(),
            false,
            vec![],
        )
        .await
        .unwrap();

        let mtime = mtime_epoch_secs(&target);
        assert!(
            mtime.abs_diff(now_epoch_secs()) <= 120,
            "absent updated: must leave the natural export time (~now), got {mtime}"
        );
    });
}

#[test]
fn export_with_unparsable_updated_keeps_natural_export_time() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-export-mtime-bad").unwrap();
        let notes_dir = notes_dir_under(scratch.path()).unwrap();
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(
                test_vault_id(),
                fixture_unlocked_with_keys(
                    FIXTURE_ROOT_BYTE,
                    FIXTURE_ITEMS_BYTE,
                    FIXTURE_ITEMS_ID_BYTE,
                ),
            )
            .await;
        let note_id_str = note_create_with_dir(
            notes_dir.clone(),
            &state,
            "---\nupdated: yesterday-ish\n---\n\nbody".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        let target = scratch.path().join("exported.md");

        note_export_with_dir(
            notes_dir,
            &state,
            note_id_str,
            target.clone(),
            false,
            vec![],
        )
        .await
        .unwrap();

        let mtime = mtime_epoch_secs(&target);
        assert!(
            mtime.abs_diff(now_epoch_secs()) <= 120,
            "unparsable updated: must leave the natural export time (~now), got {mtime}"
        );
    });
}

// mtime-set FAILURE non-fatality: not portably forcible at this layer
// (the file was just created by us, so it is writable). Covered by
// code structure instead — `export_mtime::apply_updated_mtime`
// returns `()` (it cannot fail the export by construction) and its
// missing-file no-op is pinned by
// `export_mtime::tests::apply_on_missing_file_is_a_nonfatal_noop`.

// =====================================================================
// note_export_attachments (MYND-115 task 4)
// =====================================================================

use crate::plugins::attachments::commands::{attachment_import_with_dir, ImportSource};

/// Sniffable fixture payloads (PNG magic / `%PDF-` magic) with
/// distinct tails so distinct imports get distinct content-addressed
/// ids.
const ATT_PNG_A: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xA1, 0xA2];
const ATT_PNG_B: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xB1, 0xB2];
const ATT_PDF: &[u8] = b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n";

/// Seed a parse-passing `vault.meta` (the catalog AAD identity
/// source) at the vault root — mirror of the attachments plugin's
/// own test seeder.
fn seed_export_vault_meta(vault_root: &Path) {
    let meta = protocol::VaultMeta {
        account_number_hash: [0x33; protocol::VAULT_META_ACCOUNT_HASH_LEN],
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
        membership: None,
        person_binding: None,
    };
    std::fs::write(
        vault_root.join("vault.meta"),
        protocol::serialize_vault_meta(&meta),
    )
    .expect("seed vault.meta");
}

/// Unlocked-state scratch vault wired for the attachments-included
/// export: vault.meta + notes/ + an `out/` destination directory.
/// Returns (scratch, state); the vault root is `scratch.path()` and
/// the destination is `scratch.path()/out`.
async fn export_att_fixture() -> (ScopedTempDir, VaultRuntimeState) {
    let scratch = ScopedTempDir::new("note-export-att").unwrap();
    seed_export_vault_meta(scratch.path());
    notes_dir_under(scratch.path()).unwrap();
    std::fs::create_dir(scratch.path().join("out")).unwrap();
    let state = VaultRuntimeState::default();
    state
        .set_unlocked(
            test_vault_id(),
            fixture_unlocked_with_keys(
                FIXTURE_ROOT_BYTE,
                FIXTURE_ITEMS_BYTE,
                FIXTURE_ITEMS_ID_BYTE,
            ),
        )
        .await;
    (scratch, state)
}

/// Import inline bytes as an attachment under the fixture vault and
/// return the 64-hex content-addressed id.
async fn import_att(
    vault_root: &Path,
    state: &VaultRuntimeState,
    bytes: &[u8],
    filename: &str,
) -> String {
    attachment_import_with_dir(
        &myne_core::vault_io::StdVaultIo,
        &myne_core::host::test_host::TestHost::new("/nonexistent-desktop-cmds-test-host"),
        vault_root,
        state,
        ImportSource::Bytes {
            bytes: bytes.to_vec(),
            filename: Some(filename.to_string()),
        },
        myne_core::plugins::attachments::commands::scope_for_wire(None),
    )
    .await
    .expect("fixture attachment import must succeed")
    .id
}

/// Non-recursive listing of the destination dir's entry names,
/// sorted — the "nothing written" / side-by-side assertions.
fn dir_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

// ---- happy path: side-by-side + sanctioned rewrite -------------------

#[test]
fn export_attachments_writes_note_and_attachments_side_by_side_with_rewritten_embeds() {
    rt().block_on(async {
            let (scratch, state) = export_att_fixture().await;
            let vault_root = scratch.path().to_path_buf();
            let out = vault_root.join("out");
            let id_png = import_att(&vault_root, &state, ATT_PNG_A, "photo.png").await;
            let id_pdf = import_att(&vault_root, &state, ATT_PDF, "doc.pdf").await;

            let plaintext = format!(
                "---\ntitle: T\nupdated: 2026-06-11T10:00:00Z\n---\n\nintro ![[att:{id_png}|photo.png]] mid\n![[att:{id_pdf}|doc.pdf]]\ntail, no trailing newline"
            );
            let note_id = note_create_with_dir(
                vault_root.join("notes"),
                &state,
                plaintext.clone(),
            &myne_core::vault_io::StdVaultIo, &myne_core::host::NoopHost,)
            .await
            .unwrap();

            let count = note_export_attachments_with_root(
                vault_root.clone(),
                &state,
                note_id,
                out.clone(),
                "note.md".to_string(),
                false,
            vec![])
            .await
            .expect("attachments-included export must succeed");
            assert_eq!(count, 2);

            // Attachments side-by-side under their catalog filenames,
            // decrypted byte-for-byte.
            assert_eq!(std::fs::read(out.join("photo.png")).unwrap(), ATT_PNG_A);
            assert_eq!(std::fs::read(out.join("doc.pdf")).unwrap(), ATT_PDF);

            // The exported note: byte-exact expected plaintext — embeds
            // rewritten to `![[<final-filename>]]` (the importer
            // transform's inverse), every other byte preserved.
            let expected = "---\ntitle: T\nupdated: 2026-06-11T10:00:00Z\n---\n\nintro ![[photo.png]] mid\n![[doc.pdf]]\ntail, no trailing newline";
            assert_eq!(
                std::fs::read(out.join("note.md")).unwrap(),
                expected.as_bytes()
            );

            // mtime fidelity rides the same path (task 3 helper reuse).
            let mtime = mtime_epoch_secs(&out.join("note.md"));
            assert!(mtime.abs_diff(EXPORT_FIXTURE_UPDATED_EPOCH) <= 5);

            // Exactly the three expected files — no temp siblings.
            assert_eq!(dir_names(&out), vec!["doc.pdf", "note.md", "photo.png"]);

            // The vault's stored blob is NEVER modified by export.
            let note_id2 =
                NoteId::parse(dir_names(&vault_root.join("notes"))[0].trim_end_matches(".myn"))
                    .unwrap();
            let stored = std::fs::read(
                vault_root
                    .join("notes")
                    .join(format!("{}.myn", note_id2.as_uuid())),
            )
            .unwrap();
            let dec = protocol::decode_note(
                &stored,
                note_id2.as_uuid().as_bytes(),
                &[FIXTURE_ITEMS_BYTE; 32],
                &[FIXTURE_ITEMS_ID_BYTE; 16],
            )
            .unwrap();
            assert_eq!(dec.plaintext(), plaintext.as_bytes());
        });
}

// ---- deterministic suffix-dedup ---------------------------------------

#[test]
fn export_attachments_dedups_colliding_filenames_deterministically() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let vault_root = scratch.path().to_path_buf();
        let out = vault_root.join("out");
        // Two DIFFERENT attachments sharing the display filename,
        // plus a pre-existing file at the destination with that
        // same name.
        let id_a = import_att(&vault_root, &state, ATT_PNG_A, "photo.png").await;
        let id_b = import_att(&vault_root, &state, ATT_PNG_B, "photo.png").await;
        std::fs::write(out.join("photo.png"), b"sentinel: pre-existing").unwrap();

        let plaintext = format!("a ![[att:{id_a}|photo.png]] b ![[att:{id_b}|photo.png]] c");
        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            plaintext.clone(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let count = note_export_attachments_with_root(
            vault_root.clone(),
            &state,
            note_id,
            out.clone(),
            "note.md".to_string(),
            false,
            vec![],
        )
        .await
        .unwrap();
        assert_eq!(count, 2);

        // Deterministic: first appearance → " (1)", second → " (2)";
        // the pre-existing file is untouched.
        assert_eq!(
            std::fs::read(out.join("photo.png")).unwrap(),
            b"sentinel: pre-existing"
        );
        assert_eq!(std::fs::read(out.join("photo (1).png")).unwrap(), ATT_PNG_A);
        assert_eq!(std::fs::read(out.join("photo (2).png")).unwrap(), ATT_PNG_B);
        assert_eq!(
            std::fs::read(out.join("note.md")).unwrap(),
            b"a ![[photo (1).png]] b ![[photo (2).png]] c"
        );
    });
}

/// 115-F1 variant 2: an attachment whose FINAL name is `x.png.tmp`
/// written before its `x.png` sibling used to be destroyed by the
/// later write's fixed-name temp (`x.png` + `.tmp`); with the
/// unclobbered helper's randomized `create_new` temps both files
/// land intact and the embeds point at real files.
#[test]
fn export_attachments_tmp_shaped_final_name_survives_its_sibling() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let vault_root = scratch.path().to_path_buf();
        let out = vault_root.join("out");
        // Document order writes "x.png.tmp" FIRST, then "x.png".
        let id_tmpish = import_att(&vault_root, &state, ATT_PNG_A, "x.png.tmp").await;
        let id_plain = import_att(&vault_root, &state, ATT_PNG_B, "x.png").await;

        let plaintext = format!("a ![[att:{id_tmpish}|x.png.tmp]] b ![[att:{id_plain}|x.png]] c");
        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            plaintext,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let count = note_export_attachments_with_root(
            vault_root.clone(),
            &state,
            note_id,
            out.clone(),
            "note.md".to_string(),
            false,
            vec![],
        )
        .await
        .expect("export with a .tmp-shaped attachment name must succeed");
        assert_eq!(count, 2);

        // BOTH attachments landed intact — the later write's temp
        // never occupied (or destroyed) the earlier final name.
        assert_eq!(std::fs::read(out.join("x.png.tmp")).unwrap(), ATT_PNG_A);
        assert_eq!(std::fs::read(out.join("x.png")).unwrap(), ATT_PNG_B);
        assert_eq!(dir_names(&out), vec!["note.md", "x.png", "x.png.tmp"]);
        assert_eq!(
            std::fs::read(out.join("note.md")).unwrap(),
            b"a ![[x.png.tmp]] b ![[x.png]] c"
        );
    });
}

#[test]
fn export_attachments_same_id_referenced_twice_writes_one_file() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let vault_root = scratch.path().to_path_buf();
        let out = vault_root.join("out");
        let id = import_att(&vault_root, &state, ATT_PNG_A, "photo.png").await;

        let plaintext = format!("x ![[att:{id}|alias-one.png]] y ![[att:{id}]] z");
        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            plaintext,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let count = note_export_attachments_with_root(
            vault_root.clone(),
            &state,
            note_id,
            out.clone(),
            "note.md".to_string(),
            false,
            vec![],
        )
        .await
        .unwrap();

        // One id → one exported file, both spans rewritten to it.
        assert_eq!(count, 1);
        assert_eq!(dir_names(&out), vec!["note.md", "photo.png"]);
        assert_eq!(
            std::fs::read(out.join("note.md")).unwrap(),
            b"x ![[photo.png]] y ![[photo.png]] z"
        );
    });
}

// ---- default (no-embeds) path stays byte-verbatim ---------------------

#[test]
fn export_attachments_note_without_embeds_exports_byte_verbatim() {
    rt().block_on(async {
            let (scratch, state) = export_att_fixture().await;
            let vault_root = scratch.path().to_path_buf();
            let out = vault_root.join("out");
            // Includes a RAW media ref and a plain wikilink — neither is
            // a canonical form-C embed, so no byte may change.
            let plaintext = "---\ntitle: T\n---\n\n![[image.png]] and [[Other Note|alias]]\ntrailing spaces   \nno trailing newline";
            let note_id = note_create_with_dir(
                vault_root.join("notes"),
                &state,
                plaintext.to_string(),
            &myne_core::vault_io::StdVaultIo, &myne_core::host::NoopHost,)
            .await
            .unwrap();

            let count = note_export_attachments_with_root(
                vault_root.clone(),
                &state,
                note_id,
                out.clone(),
                "note.md".to_string(),
                false,
            vec![])
            .await
            .unwrap();

            assert_eq!(count, 0);
            assert_eq!(
                std::fs::read(out.join("note.md")).unwrap(),
                plaintext.as_bytes(),
                "no-embeds export must be byte-verbatim"
            );
            assert_eq!(dir_names(&out), vec!["note.md"]);
        });
}

// ---- all-or-nothing: missing / corrupt referenced attachment ----------

#[test]
fn export_attachments_missing_catalog_entry_errors_and_writes_nothing() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let vault_root = scratch.path().to_path_buf();
        let out = vault_root.join("out");
        // A real attachment AND a never-imported id: the validation
        // pass must fail the whole export before any write.
        let id_real = import_att(&vault_root, &state, ATT_PNG_A, "photo.png").await;
        let id_ghost = "f".repeat(64);

        let plaintext = format!("![[att:{id_real}|photo.png]] ![[att:{id_ghost}|ghost.png]]");
        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            plaintext,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let result = note_export_attachments_with_root(
            vault_root.clone(),
            &state,
            note_id,
            out.clone(),
            "note.md".to_string(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(
            result,
            Err(NoteExportAttachmentsError::AttachmentMissing)
        ));
        assert!(dir_names(&out).is_empty(), "nothing may be written");
    });
}

#[test]
fn export_attachments_corrupt_blob_errors_and_writes_nothing() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let vault_root = scratch.path().to_path_buf();
        let out = vault_root.join("out");
        let id = import_att(&vault_root, &state, ATT_PNG_A, "photo.png").await;
        // Flip the stored blob's last byte → AEAD-tag failure.
        let blob_path = vault_root.join("attachments").join(&id);
        let mut blob = std::fs::read(&blob_path).unwrap();
        let last = blob.len() - 1;
        blob[last] ^= 0xFF;
        std::fs::write(&blob_path, &blob).unwrap();

        let plaintext = format!("![[att:{id}|photo.png]]");
        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            plaintext,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let result = note_export_attachments_with_root(
            vault_root.clone(),
            &state,
            note_id,
            out.clone(),
            "note.md".to_string(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(
            result,
            Err(NoteExportAttachmentsError::AttachmentCorrupt)
        ));
        assert!(dir_names(&out).is_empty(), "nothing may be written");
    });
}

#[test]
fn export_attachments_missing_blob_file_is_attachment_missing() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let vault_root = scratch.path().to_path_buf();
        let out = vault_root.join("out");
        let id = import_att(&vault_root, &state, ATT_PNG_A, "photo.png").await;
        // Catalog entry stays; the blob file vanishes.
        std::fs::remove_file(vault_root.join("attachments").join(&id)).unwrap();

        let plaintext = format!("![[att:{id}|photo.png]]");
        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            plaintext,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let result = note_export_attachments_with_root(
            vault_root.clone(),
            &state,
            note_id,
            out.clone(),
            "note.md".to_string(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(
            result,
            Err(NoteExportAttachmentsError::AttachmentMissing)
        ));
        assert!(dir_names(&out).is_empty());
    });
}

// ---- note-file overwrite matrix (SYNC-2; note file ONLY) --------------

#[test]
fn export_attachments_note_overwrite_false_existing_rejects_and_writes_nothing() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let vault_root = scratch.path().to_path_buf();
        let out = vault_root.join("out");
        let id = import_att(&vault_root, &state, ATT_PNG_A, "photo.png").await;
        std::fs::write(out.join("note.md"), b"sentinel: pre-existing note").unwrap();

        let plaintext = format!("![[att:{id}|photo.png]]");
        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            plaintext,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let result = note_export_attachments_with_root(
            vault_root.clone(),
            &state,
            note_id,
            out.clone(),
            "note.md".to_string(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(
            result,
            Err(NoteExportAttachmentsError::TargetAlreadyExists)
        ));
        // The pre-check fires BEFORE the attachment writes: the
        // destination holds only the untouched sentinel.
        assert_eq!(dir_names(&out), vec!["note.md"]);
        assert_eq!(
            std::fs::read(out.join("note.md")).unwrap(),
            b"sentinel: pre-existing note"
        );
    });
}

#[test]
fn export_attachments_note_overwrite_true_replaces_note_file() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let vault_root = scratch.path().to_path_buf();
        let out = vault_root.join("out");
        let id = import_att(&vault_root, &state, ATT_PNG_A, "photo.png").await;
        std::fs::write(out.join("note.md"), b"sentinel: pre-existing note").unwrap();

        let plaintext = format!("![[att:{id}|photo.png]]");
        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            plaintext,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let count = note_export_attachments_with_root(
            vault_root.clone(),
            &state,
            note_id,
            out.clone(),
            "note.md".to_string(),
            true,
            vec![],
        )
        .await
        .expect("overwrite=true must replace the note file");
        assert_eq!(count, 1);
        assert_eq!(
            std::fs::read(out.join("note.md")).unwrap(),
            b"![[photo.png]]"
        );
        assert_eq!(std::fs::read(out.join("photo.png")).unwrap(), ATT_PNG_A);
    });
}

// ---- catalog-filename sanitation (traversal-shaped display name) ------

#[test]
fn export_attachments_sanitizes_traversal_shaped_catalog_filename() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let vault_root = scratch.path().to_path_buf();
        let out = vault_root.join("out");
        // The catalog display filename is free-form (rename allows
        // anything non-empty) — a separator-bearing name must NOT
        // escape the destination directory.
        let id = import_att(&vault_root, &state, ATT_PNG_A, "../escape.png").await;

        let plaintext = format!("![[att:{id}|x]]");
        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            plaintext,
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        note_export_attachments_with_root(
            vault_root.clone(),
            &state,
            note_id,
            out.clone(),
            "note.md".to_string(),
            false,
            vec![],
        )
        .await
        .unwrap();

        // Lands INSIDE `out/` under the sanitized name; nothing at
        // the traversal target.
        assert_eq!(dir_names(&out), vec![".._escape.png", "note.md"]);
        assert!(!vault_root.join("escape.png").exists());
        assert_eq!(
            std::fs::read(out.join("note.md")).unwrap(),
            b"![[.._escape.png]]"
        );
    });
}

// ---- guards ------------------------------------------------------------

#[test]
fn export_attachments_locked_vault_rejects() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("note-export-att-locked").unwrap();
        std::fs::create_dir(scratch.path().join("out")).unwrap();
        let state = VaultRuntimeState::default(); // Empty slot
        let result = note_export_attachments_with_root(
            scratch.path().to_path_buf(),
            &state,
            "01970e83-4f2f-7000-8000-000000000000".to_string(),
            scratch.path().join("out"),
            "note.md".to_string(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(
            result,
            Err(NoteExportAttachmentsError::VaultNotUnlocked)
        ));
        assert!(dir_names(&scratch.path().join("out")).is_empty());
    });
}

#[test]
fn export_attachments_invalid_note_id_rejects_before_any_fs_touch() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let result = note_export_attachments_with_root(
            scratch.path().to_path_buf(),
            &state,
            "not-a-note-id".to_string(),
            scratch.path().join("no-such-dir"),
            "note.md".to_string(),
            false,
            vec![],
        )
        .await;
        // InvalidNoteId, NOT InvalidDestination — the parse runs first.
        assert!(matches!(
            result,
            Err(NoteExportAttachmentsError::InvalidNoteId)
        ));
    });
}

#[test]
fn export_attachments_traversal_shaped_note_filename_rejects() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let out = scratch.path().join("out");
        for bad in ["", ".", "..", "../escape.md", "a/b.md", "a\\b.md"] {
            let result = note_export_attachments_with_root(
                scratch.path().to_path_buf(),
                &state,
                "01970e83-4f2f-7000-8000-000000000000".to_string(),
                out.clone(),
                bad.to_string(),
                false,
                vec![],
            )
            .await;
            assert!(
                matches!(result, Err(NoteExportAttachmentsError::InvalidNoteFilename)),
                "must reject note_filename {bad:?}"
            );
        }
        assert!(dir_names(&out).is_empty());
    });
}

#[test]
fn export_attachments_missing_target_dir_is_invalid_destination() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let plaintext = "body";
        let note_id = note_create_with_dir(
            scratch.path().join("notes"),
            &state,
            plaintext.to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        let result = note_export_attachments_with_root(
            scratch.path().to_path_buf(),
            &state,
            note_id,
            scratch.path().join("no-such-dir"),
            "note.md".to_string(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(
            result,
            Err(NoteExportAttachmentsError::InvalidDestination)
        ));
    });
}

#[test]
fn export_attachments_missing_note_is_note_not_found() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let out = scratch.path().join("out");
        let result = note_export_attachments_with_root(
            scratch.path().to_path_buf(),
            &state,
            "01970e83-4f2f-7000-8000-000000000000".to_string(),
            out.clone(),
            "note.md".to_string(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(
            result,
            Err(NoteExportAttachmentsError::NoteNotFound)
        ));
        assert!(dir_names(&out).is_empty());
    });
}

// (The pure export-naming helpers — sanitize / suffix-dedup /
// embed rewrite — moved to `crate::export_naming` with their
// tests.)

// =====================================================================
// note_export_html / note_export_html_attachments (MYND-340)
// =====================================================================

#[test]
fn html_referenced_attachment_ids_are_first_appearance_unique() {
    let a = "a".repeat(64);
    let b = "b".repeat(64);
    let html = format!(
        "<img src=\"attachment://{a}\"><img src=\"attachment://{b}\">\
             <img src=\"attachment://{a}\">"
    );
    // First-appearance order, de-duplicated.
    assert_eq!(html_referenced_attachment_ids(&html), vec![a.clone(), b]);
    // No refs → empty.
    assert!(html_referenced_attachment_ids("<p>plain</p>").is_empty());
    // A non-64-hex trailer is not accepted as an id (no infinite loop).
    assert!(html_referenced_attachment_ids("attachment://xyz").is_empty());
}

/// myne#306: a non-ASCII character immediately after `attachment://`.
///
/// The scanner advanced by one BYTE to break out of a malformed occurrence,
/// which lands mid-character when that character is multi-byte — a panic,
/// surfaced as `JoinFailure` ("try again") from a retry that could never
/// succeed. The whole roster here was ASCII, so nothing saw it.
#[test]
fn html_referenced_attachment_ids_survives_a_non_ascii_trailer() {
    // Each of these used to panic on the `&after[1..]` slice.
    for html in [
        "attachment://…",
        "attachment://ör",
        "attachment://画像",
        "attachment://\u{1F600}",
        // Nothing at all after the prefix — the other end of the same step.
        "attachment://",
    ] {
        assert!(
            html_referenced_attachment_ids(html).is_empty(),
            "{html:?} carries no id and must simply yield none"
        );
    }

    // …and a real id is still found when the noise sits beside it, in both
    // orders — the advance must not swallow a following occurrence.
    let a = "a".repeat(64);
    let html = format!("attachment://…<img src=\"attachment://{a}\">");
    assert_eq!(html_referenced_attachment_ids(&html), vec![a.clone()]);
    let html = format!("<img src=\"attachment://{a}\">attachment://画像");
    assert_eq!(html_referenced_attachment_ids(&html), vec![a]);
}

#[test]
fn export_text_to_path_writes_verbatim_under_unlocked_slot() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let out = scratch.path().join("out");
        let dest = out.join("doc.html");
        let document = "<!DOCTYPE html>\n<html><body><p>x</p></body></html>\n";

        note_export_text_to_path(&state, document.to_string(), dest.clone(), false, vec![])
            .await
            .expect("html write must succeed under an unlocked slot");

        assert_eq!(std::fs::read(&dest).unwrap(), document.as_bytes());
        // Atomic publish: no temp sibling.
        assert_eq!(dir_names(&out), vec!["doc.html"]);

        // overwrite=false against an existing target rejects, untouched.
        let again = note_export_text_to_path(
            &state,
            "REPLACEMENT".to_string(),
            dest.clone(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(again, Err(NoteExportError::TargetAlreadyExists)));
        assert_eq!(std::fs::read(&dest).unwrap(), document.as_bytes());

        // overwrite=true replaces.
        note_export_text_to_path(
            &state,
            "REPLACEMENT".to_string(),
            dest.clone(),
            true,
            vec![],
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"REPLACEMENT");
    });
}

#[test]
fn export_text_to_path_rejects_when_slot_is_locked() {
    rt().block_on(async {
        let scratch = ScopedTempDir::new("html-write-locked").unwrap();
        std::fs::create_dir(scratch.path().join("out")).unwrap();
        let state = VaultRuntimeState::default(); // Empty slot
        let res = note_export_text_to_path(
            &state,
            "<html></html>".to_string(),
            scratch.path().join("out").join("x.html"),
            false,
            vec![],
        )
        .await;
        assert!(matches!(res, Err(NoteExportError::VaultNotUnlocked)));
    });
}

#[test]
fn export_html_attachments_writes_sidecars_and_rewrites_srcs() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let vault_root = scratch.path().to_path_buf();
        let out = vault_root.join("out");
        // Two DIFFERENT images sharing a display filename → the second
        // sidecar dedups to "photo (1).png", and BOTH srcs rewrite.
        let id_a = import_att(&vault_root, &state, ATT_PNG_A, "photo.png").await;
        let id_b = import_att(&vault_root, &state, ATT_PNG_B, "photo.png").await;
        // A valid note id is required (bug-canary parse) even though
        // the HTML — not the note — carries the refs.
        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            "body".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();

        let doc = format!(
            "<!DOCTYPE html>\n<html><body>\
                 <img class=\"att-image\" src=\"attachment://{id_a}\" alt=\"a\">\
                 <img class=\"att-image\" src=\"attachment://{id_b}\" alt=\"b\">\
                 </body></html>\n"
        );

        let count = note_export_html_attachments_with_root(
            vault_root.clone(),
            &state,
            note_id,
            doc,
            out.clone(),
            "page.html".to_string(),
            false,
            vec![],
        )
        .await
        .expect("html attachments export must succeed");
        assert_eq!(count, 2);

        // Side-by-side sidecars, decrypted byte-for-byte, deduped.
        assert_eq!(std::fs::read(out.join("photo.png")).unwrap(), ATT_PNG_A);
        assert_eq!(std::fs::read(out.join("photo (1).png")).unwrap(), ATT_PNG_B);
        assert_eq!(
            dir_names(&out),
            vec!["page.html", "photo (1).png", "photo.png"]
        );

        // The HTML's attachment:// srcs are rewritten to the final
        // relative filenames (percent-encoded); the scheme is gone.
        let html = std::fs::read_to_string(out.join("page.html")).unwrap();
        assert!(!html.contains("attachment://"));
        assert!(html.contains("src=\"photo.png\""));
        assert!(html.contains("src=\"photo%20%281%29.png\""));
    });
}

#[test]
fn export_html_attachments_no_refs_writes_only_the_html() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let vault_root = scratch.path().to_path_buf();
        let out = vault_root.join("out");
        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            "body".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        let doc = "<!DOCTYPE html>\n<html><body><p>no images</p></body></html>\n";

        let count = note_export_html_attachments_with_root(
            vault_root.clone(),
            &state,
            note_id,
            doc.to_string(),
            out.clone(),
            "page.html".to_string(),
            false,
            vec![],
        )
        .await
        .unwrap();

        // No image refs → zero sidecars; the HTML is written verbatim
        // (no vault.meta / catalog read on this path).
        assert_eq!(count, 0);
        assert_eq!(dir_names(&out), vec!["page.html"]);
        assert_eq!(
            std::fs::read(out.join("page.html")).unwrap(),
            doc.as_bytes()
        );
    });
}

#[test]
fn export_html_attachments_rejects_traversal_shaped_filename() {
    rt().block_on(async {
        let (scratch, state) = export_att_fixture().await;
        let vault_root = scratch.path().to_path_buf();
        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            "body".to_string(),
            &myne_core::vault_io::StdVaultIo,
            &myne_core::host::NoopHost,
        )
        .await
        .unwrap();
        let res = note_export_html_attachments_with_root(
            vault_root.clone(),
            &state,
            note_id,
            "<html></html>".to_string(),
            vault_root.join("out"),
            "../escape.html".to_string(),
            false,
            vec![],
        )
        .await;
        assert!(matches!(
            res,
            Err(NoteExportAttachmentsError::InvalidNoteFilename)
        ));
    });
}
