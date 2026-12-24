// SPDX-License-Identifier: AGPL-3.0-only
//! Integration tests for the live-session core (`collab-editor-bridge` task 2).

use super::session::LiveSession;
use super::state::LiveSessionRegistry;
use crate::host::test_host::TestHost;
use crate::plugins::notes::crdt::{decode_note_blob, encode_note_blob};
use crate::test_support::{block_on, ScopedTempDir};
use crate::vault_io::{StdVaultIo, VaultIo};

const IO: StdVaultIo = StdVaultIo;

/// The actor every session in this file opens under. A session always has one now
/// (myne-md/myne#958), and it must NOT be the all-zero value: that is the value the
/// presence half used to seal when the vault had no identity, so a fixture built on it
/// would re-create the defect the reader exists to remove.
const TEST_ACTOR: [u8; 16] = [0x5Au8; 16];

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// An UNLOCKED runtime state, and the vault id a test session must be keyed by to
/// belong to it. The flush indexes only while the session's own vault is unlocked
/// (myne-md/myne#867 review), so a flush test on a default (locked) state would
/// assert nothing about indexing: its "no upsert" half would pass vacuously and
/// its "upsert" half would fail for a reason unrelated to the path under test.
async fn unlocked_state() -> (
    crate::plugins::vault_unlock::state::VaultRuntimeState,
    String,
) {
    use crate::plugins::vault_unlock::state::{
        fixture_unlocked_with_keys, test_vault_id, VaultRuntimeState,
    };
    let state = VaultRuntimeState::default();
    state
        .set_unlocked(test_vault_id(), fixture_unlocked_with_keys(1, 0x11, 0x22))
        .await;
    (state, test_vault_id().to_string())
}

/// `collab-verification` D7: the single-writer discipline covers the OTHER write
/// paths, not only `note_update`. A note a live session owns is refused by the
/// rename/move BATCH writer, so it never writes behind the session.
///
/// **The RESTORE half of this test changed sides, deliberately.** It used to assert
/// that the snapshot restore refuses a live-owned note too. That refusal is what
/// made the user's own undo — and the revision restore beside it — impossible on
/// any note that was open, so the restore now ROUTES THROUGH the session instead
/// (step 3 of `snapshot_restore_in`), keeping the session the writer while letting
/// the restore happen. The behavioural half lives in the two E2E scenarios that
/// measured the refusal: `e2e/agent-run.e2e.ts` (ag4, the run's revert) and
/// `e2e/crdt-history.e2e.ts` (ch1, revision restore). What is pinned HERE is that
/// the up-front refusal is gone, which is the assertion that flips if somebody
/// reinstates it.
///
/// Both guards used to run before any vault work, so a default (locked) state was
/// enough. That is still true of the batch half; the restore half now needs the
/// registry only, and a bogus revision id keeps it from doing vault work.
#[test]
fn a_live_note_is_refused_by_the_batch_writer_but_not_by_the_restore() {
    block_on(async {
        use zeroize::Zeroizing;
        let host = TestHost::new("/base");
        let (ik, ikid) = ([0x11u8; 32], [0x22u8; 16]);
        // A real UUIDv7: `NoteId::parse` is version-strict, so a repeated-nibble
        // fixture is refused as `InvalidNoteId` before the guard is reached.
        let uuid = *crate::plugins::notes::note_id::NoteId::new_v7()
            .as_uuid()
            .as_bytes();
        let base = encode_note_blob(
            "---\nupdated: 2026-08-11T09:00:00Z\n---\nbody\n",
            &ik,
            &ikid,
            &uuid,
            &[0xAAu8; 16],
            &host,
        )
        .expect("seal");
        let tmp = ScopedTempDir::new("live-refusal-paths").unwrap();
        let notes_dir = tmp.path().join("notes");
        IO.create_dir_all(&notes_dir).await.expect("mkdir");
        let note_id = uuid::Uuid::from_bytes(uuid).to_string();
        let session = LiveSession::open_from_blob(
            &base,
            "v".into(),
            note_id.clone(),
            uuid,
            TEST_ACTOR,
            &ik,
            &ikid,
        )
        .expect("open");
        let reg = LiveSessionRegistry::new();
        assert!(reg.insert(session), "the session is now open for the note");
        let state = crate::plugins::vault_unlock::state::VaultRuntimeState::default();

        let items: Vec<(String, Zeroizing<String>)> = vec![(
            note_id.clone(),
            Zeroizing::new("---\nupdated: 2026-08-11T09:00:00Z\n---\nRENAMED\n".into()),
        )];
        let batch = crate::plugins::notes::commands::note_write_batch_with_dir(
            &crate::host::NoopHost,
            &IO,
            notes_dir.clone(),
            &state,
            &items,
            0,
            &reg,
        )
        .await;
        assert!(
            matches!(
                batch,
                Err(crate::plugins::notes::error::NoteBatchError::LiveSessionOpen)
            ),
            "the batch writer must refuse a live note, got {batch:?}"
        );

        let hooks: crate::hooks::Hooks = std::sync::Arc::new(crate::hooks::NoopHooks);
        // A BOGUS revision id, so the restore cannot succeed. What matters here is
        // that it now gets as far as LOOKING for the revision: the up-front refusal
        // of a live-owned note is gone (see this test's own doc), and the write that
        // follows routes through the session instead.
        let restored = crate::plugins::snapshots::commands::snapshot_restore_in(
            notes_dir.clone(),
            &state,
            &hooks,
            note_id.clone(),
            "bogus-snapshot".into(),
            &IO,
            &host,
            Some(&reg),
        )
        .await;
        assert!(
            !matches!(
                restored,
                Err(crate::plugins::snapshots::error::SnapshotError::LiveSessionOpen)
            ),
            "the restore must no longer refuse a live-owned note up front, got {restored:?}"
        );
    });
}

/// A session opens from an existing `NC05` blob, its edit persists through
/// `flush` as a valid `NC05` blob carrying the edit, and the revision is authored
/// under THIS device's actor (`SYNC-42`), not the creating device's.
#[test]
fn a_session_opens_edits_and_flushes_under_the_device_actor() {
    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid, uuid) = ([0x11u8; 32], [0x22u8; 16], [0x33u8; 16]);
        const DEVICE_A: [u8; 16] = [0xAAu8; 16];
        const DEVICE_B: [u8; 16] = [0xBBu8; 16];
        let base = encode_note_blob("# Title\n\nfirst.\n", &ik, &ikid, &uuid, &DEVICE_A, &host)
            .expect("seal base");

        let tmp = ScopedTempDir::new("live-session").unwrap();
        let notes_dir = tmp.path().join("notes");
        IO.create_dir_all(&notes_dir).await.expect("mkdir");

        let mut session = LiveSession::open_from_blob(
            &base,
            "vault-1".into(),
            "note-1".into(),
            uuid,
            DEVICE_B,
            &ik,
            &ikid,
        )
        .expect("open");
        assert!(!session.is_dirty(), "a freshly opened session matches disk");

        session
            .apply_body_markdown("# Title\n\nfirst.\nsecond.\n", 5_000)
            .expect("edit");
        assert!(session.is_dirty(), "an edit is dirty");

        session
            .flush(&IO, &notes_dir, &ik, &ikid)
            .await
            .expect("flush");
        assert!(!session.is_dirty(), "flush records the heads durable");

        // The durable file is a valid NC05 blob carrying the edit.
        let on_disk = IO.read(&notes_dir.join("note-1.myn")).await.expect("read");
        assert_eq!(on_disk[0..4], *protocol::NC05_MAGIC);
        assert_eq!(
            decode_note_blob(&on_disk, &uuid, &ik, &ikid).expect("decode"),
            "# Title\n\nfirst.\nsecond.\n"
        );

        // The edit is authored under device B, not A.
        let hist = crate::plugins::notes::crdt::crdt_note_history(&on_disk, &uuid, &ik, &ikid)
            .expect("history");
        assert_eq!(hist[0].actor_hex, hex_lower(&DEVICE_A));
        assert_eq!(
            hist.last().unwrap().actor_hex,
            hex_lower(&DEVICE_B),
            "the session edit is authored under the session device"
        );
    });
}

/// The flush is the ONE place a live-owned note's save reaches the live indexes
/// (myne-md/myne#867). Both call sites (the editor's whole-markdown save and the
/// sync cycle's post-pull merge) go through `flush_live_session_to_dir`, so this
/// asserts the shared mechanism rather than either caller: a live-owned note never
/// took the stateless `note_update` path (`SYNC-33`), so content typed in it was
/// unfindable for the rest of the session and the lock-time persist sealed it.
#[test]
fn a_flush_feeds_the_live_indexes_for_every_caller() {
    use crate::test_support::{IndexCall, RecordingHooks};
    block_on(async {
        let fixture = live_flush_fixture("live-index-flush", true).await;
        let rec = RecordingHooks::new();
        let hooks: crate::hooks::Hooks = rec.clone();
        crate::plugins::live::commands::flush_live_session_to_dir(
            &IO,
            &fixture.notes_dir,
            &fixture.reg,
            crate::plugins::live::commands::LiveIndexCtx {
                state: &fixture.state,
                hooks: &hooks,
                now_ms: 0,
            },
            false,
            &fixture.items_key,
            &fixture.items_key_id,
            &fixture.note_id,
        )
        .await
        .expect("flush");

        let calls = rec.index_calls();
        assert_eq!(
            calls.len(),
            2,
            "a flush owes search_upsert + index_note_attachments, got {calls:?}"
        );
        match &calls[0] {
            IndexCall::SearchUpsert {
                note_id: id, body, ..
            } => {
                assert_eq!(id, &fixture.note_id, "the body doc is keyed by the note id");
                assert!(body.contains("body edited"), "the saved body is indexed");
            }
            other => panic!("first call must be search_upsert, got {other:?}"),
        }
        assert!(
            matches!(&calls[1], IndexCall::IndexAttachments { note_id: id, .. } if id == &fixture.note_id),
            "second call must be index_note_attachments for the note, got {:?}",
            calls[1]
        );

        // A second flush with nothing dirty must NOT re-index: the disk did not
        // move, so the counter-assertion is what keeps this from passing merely
        // because the index ran unconditionally.
        crate::plugins::live::commands::flush_live_session_to_dir(
            &IO,
            &fixture.notes_dir,
            &fixture.reg,
            crate::plugins::live::commands::LiveIndexCtx {
                state: &fixture.state,
                hooks: &hooks,
                now_ms: 0,
            },
            false,
            &fixture.items_key,
            &fixture.items_key_id,
            &fixture.note_id,
        )
        .await
        .expect("second flush");
        assert_eq!(
            rec.index_calls().len(),
            2,
            "a no-op flush (nothing dirty) must not re-index"
        );
    });
}

async fn flush_bump_counts(local_edit: bool) -> (u64, u64) {
    use crate::hooks::test_hooks::CountingHooks;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    let fixture = live_flush_fixture("live-flush-bump", true).await;
    let bumps = Arc::new(AtomicU64::new(0));
    let hooks: crate::hooks::Hooks = Arc::new(CountingHooks::new(bumps.clone()));
    crate::plugins::live::commands::flush_live_session_to_dir(
        &IO,
        &fixture.notes_dir,
        &fixture.reg,
        crate::plugins::live::commands::LiveIndexCtx {
            state: &fixture.state,
            hooks: &hooks,
            now_ms: 0,
        },
        local_edit,
        &fixture.items_key,
        &fixture.items_key_id,
        &fixture.note_id,
    )
    .await
    .expect("flush");
    let after_dirty = bumps.load(Ordering::Relaxed);
    crate::plugins::live::commands::flush_live_session_to_dir(
        &IO,
        &fixture.notes_dir,
        &fixture.reg,
        crate::plugins::live::commands::LiveIndexCtx {
            state: &fixture.state,
            hooks: &hooks,
            now_ms: 0,
        },
        local_edit,
        &fixture.items_key,
        &fixture.items_key_id,
        &fixture.note_id,
    )
    .await
    .expect("second flush");
    (after_dirty, bumps.load(Ordering::Relaxed))
}

/// An editor save must open the coalesced sync push window (myne-md/myne#212).
#[test]
fn a_local_live_flush_bumps_the_sync_counter() {
    let (after_save, after_noop) = block_on(flush_bump_counts(true));
    assert_eq!(after_save, 1, "an editor save must open the push window");
    assert_eq!(after_noop, 1, "a flush that wrote nothing must not bump");
}

/// The post-pull merge writes the server's own content back, so it must not push.
#[test]
fn a_pull_merge_flush_does_not_bump_the_sync_counter() {
    let (after_merge, after_noop) = block_on(flush_bump_counts(false));
    assert_eq!(
        after_merge, 0,
        "a pull-merge flush must not open the push window"
    );
    assert_eq!(after_noop, 0, "a nothing-dirty merge flush must not bump");
}

/// An UNLOCKED vault rooted under a temp host, with one open session for a note.
/// The command path resolves `<data>/vault/notes` from this host, so a test can
/// drive the real command entry points instead of hand-calling the flush they
/// call. The fixture records one durable-write target because the index flush,
/// the bump mechanism and the command paths all share it.
struct LiveFlushFixture {
    _tmp: ScopedTempDir,
    host: TestHost,
    state: crate::plugins::vault_unlock::state::VaultRuntimeState,
    reg: LiveSessionRegistry,
    notes_dir: std::path::PathBuf,
    items_key: [u8; 32],
    items_key_id: [u8; 16],
    note_id: String,
}

async fn live_flush_fixture(label: &str, dirty: bool) -> LiveFlushFixture {
    let tmp = ScopedTempDir::new(label).unwrap();
    let host = TestHost::new(tmp.path());
    let vault_root = tmp.path().join("data").join("vault");
    IO.create_dir_all(&vault_root).await.expect("mkdir vault");
    let notes_dir = vault_root.join("notes");
    IO.create_dir_all(&notes_dir).await.expect("mkdir notes");

    let (items_key, items_key_id) = ([0x11u8; 32], [0x22u8; 16]);
    let uuid = *crate::plugins::notes::note_id::NoteId::new_v7()
        .as_uuid()
        .as_bytes();
    let note_id = uuid::Uuid::from_bytes(uuid).to_string();
    let base = encode_note_blob(
        "---\ntitle: T\n---\nbody\n",
        &items_key,
        &items_key_id,
        &uuid,
        &[0xAAu8; 16],
        &host,
    )
    .expect("seal");
    let (state, vault_id) = unlocked_state().await;
    let mut session = LiveSession::open_from_blob(
        &base,
        vault_id,
        note_id.clone(),
        uuid,
        TEST_ACTOR,
        &items_key,
        &items_key_id,
    )
    .expect("open");
    if dirty {
        session
            .apply_body_markdown("---\ntitle: T\n---\nbody edited\n", 5_000)
            .expect("edit");
    }
    let reg = LiveSessionRegistry::new();
    assert!(reg.insert(session), "the session is open for the note");
    LiveFlushFixture {
        _tmp: tmp,
        host,
        state,
        reg,
        notes_dir,
        items_key,
        items_key_id,
        note_id,
    }
}

/// The two local command paths under test. Both flush a session with
/// `local_edit = true`; only the command that reaches the flush differs.
enum LocalCommand {
    Patch,
    Close,
}

/// Run one local command against the fixture and return its bump count.
async fn local_command_bumps(label: &str, command: LocalCommand) -> u64 {
    use crate::hooks::test_hooks::CountingHooks;
    use crate::plugins::live::commands::{
        live_session_close_from_host, live_session_patch_frontmatter_from_host,
    };
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    let dirty = matches!(command, LocalCommand::Close);
    let fixture = live_flush_fixture(label, dirty).await;
    let bumps = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let hooks: crate::hooks::Hooks = Arc::new(CountingHooks::new(bumps.clone()));
    match command {
        LocalCommand::Patch => {
            live_session_patch_frontmatter_from_host(
                &fixture.host,
                &fixture.state,
                &fixture.reg,
                &hooks,
                &IO,
                fixture.note_id,
                "---\ntitle: T\n---\nbody edited\n".into(),
                None,
                None,
            )
            .await
            .expect("patch");
        }
        LocalCommand::Close => {
            assert!(
                fixture
                    .reg
                    .with_note_mut(&fixture.note_id, |s| s.is_dirty())
                    .expect("open"),
                "the close must have a local edit to flush"
            );
            live_session_close_from_host(
                &fixture.host,
                &fixture.state,
                &fixture.reg,
                &hooks,
                &IO,
                fixture.note_id,
            )
            .await
            .expect("close");
        }
    }
    bumps.load(Ordering::Relaxed)
}

/// The editor's save command is a LOCAL edit, so it must open exactly one push
/// window. This drives `live_session_patch_frontmatter_from_host` itself: the
/// mechanism test above hand-passes `local_edit`, so flipping the command's
/// literal would keep that one green while the editor stopped pushing.
#[test]
fn a_local_patch_command_bumps_the_sync_counter_exactly_once() {
    let bumps = block_on(local_command_bumps(
        "live-command-patch-bump",
        LocalCommand::Patch,
    ));
    assert_eq!(
        bumps, 1,
        "one local save command must open exactly one push window"
    );
}

/// Closing a session whose local edit is still dirty flushes through the same
/// command path, so it owes the same single push window.
#[test]
fn a_local_close_command_bumps_the_sync_counter_exactly_once() {
    let bumps = block_on(local_command_bumps(
        "live-command-close-bump",
        LocalCommand::Close,
    ));
    assert_eq!(
        bumps, 1,
        "one local close command must open exactly one push window"
    );
}

/// The indexed body is the body that REACHED DISK, not whatever the session holds
/// a disk-write later (myne-md/myne#867 review).
///
/// The flush used to seal the document under the registry lock, write it OUTSIDE
/// the lock, and then re-read the body in a SECOND acquisition to feed the
/// indexes. Anything that merged into the session during the write (a sync pull's
/// `apply_remote_change`, a peer revision) landed in between, so the index
/// described a document that never reached disk. The body now travels WITH the
/// sealed blob, captured under the same acquisition as the seal.
///
/// The fixture is that window itself: a `VaultIo` that mutates the open session
/// while it writes. Under the old shape the indexed body carries the mutation;
/// under this one it cannot, because the text was taken before the write.
#[test]
fn a_flush_indexes_the_body_that_reached_disk_not_a_later_session_state() {
    use crate::test_support::{IndexCall, RecordingHooks};
    use crate::vault_io::{IoResult, WriteOpts};

    /// Delegates every call to `StdVaultIo` except `write`, which lands a
    /// RAM-only edit on the open session first.
    struct MutatesDuringWrite<'a> {
        registry: &'a LiveSessionRegistry,
        note_id: &'a str,
    }

    #[async_trait::async_trait]
    impl VaultIo for MutatesDuringWrite<'_> {
        async fn read(&self, path: &std::path::Path) -> IoResult<Vec<u8>> {
            IO.read(path).await
        }

        async fn read_prefix(&self, path: &std::path::Path, len: usize) -> IoResult<Vec<u8>> {
            IO.read_prefix(path, len).await
        }

        async fn write(
            &self,
            path: &std::path::Path,
            bytes: &[u8],
            opts: WriteOpts,
        ) -> IoResult<()> {
            let _ = self.registry.with_note_mut(self.note_id, |s| {
                s.apply_body_markdown("---\ntitle: T\n---\nRAM ONLY\n", 9_000)
            });
            IO.write(path, bytes, opts).await
        }

        async fn remove_file(&self, path: &std::path::Path) -> IoResult<()> {
            IO.remove_file(path).await
        }

        async fn remove_dir_all(&self, path: &std::path::Path) -> IoResult<()> {
            IO.remove_dir_all(path).await
        }

        async fn create_dir_all(&self, path: &std::path::Path) -> IoResult<()> {
            IO.create_dir_all(path).await
        }

        async fn read_dir(
            &self,
            path: &std::path::Path,
        ) -> IoResult<Vec<crate::vault_io::DirEntry>> {
            IO.read_dir(path).await
        }

        async fn exists(&self, path: &std::path::Path) -> IoResult<bool> {
            IO.exists(path).await
        }

        async fn is_dir(&self, path: &std::path::Path) -> IoResult<bool> {
            IO.is_dir(path).await
        }

        async fn stat(
            &self,
            path: &std::path::Path,
        ) -> IoResult<Option<crate::vault_io::FileStat>> {
            IO.stat(path).await
        }

        async fn rename(&self, from: &std::path::Path, to: &std::path::Path) -> IoResult<()> {
            IO.rename(from, to).await
        }
    }

    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid) = ([0x11u8; 32], [0x22u8; 16]);
        let uuid = *crate::plugins::notes::note_id::NoteId::new_v7()
            .as_uuid()
            .as_bytes();
        let note_id = uuid::Uuid::from_bytes(uuid).to_string();
        let base = encode_note_blob(
            "---\ntitle: T\n---\nbody\n",
            &ik,
            &ikid,
            &uuid,
            &[0xAAu8; 16],
            &host,
        )
        .expect("seal");
        let tmp = ScopedTempDir::new("live-index-race").unwrap();
        let notes_dir = tmp.path().join("notes");
        IO.create_dir_all(&notes_dir).await.expect("mkdir");
        let (state, vault_id) = unlocked_state().await;

        let mut session = LiveSession::open_from_blob(
            &base,
            vault_id.clone(),
            note_id.clone(),
            uuid,
            TEST_ACTOR,
            &ik,
            &ikid,
        )
        .expect("open");
        session
            .apply_body_markdown("---\ntitle: T\n---\nbody edited\n", 5_000)
            .expect("edit");
        let reg = LiveSessionRegistry::new();
        assert!(reg.insert(session), "the session is open for the note");

        let rec = RecordingHooks::new();
        let hooks: crate::hooks::Hooks = rec.clone();
        let io = MutatesDuringWrite {
            registry: &reg,
            note_id: &note_id,
        };
        crate::plugins::live::commands::flush_live_session_to_dir(
            &io,
            &notes_dir,
            &reg,
            crate::plugins::live::commands::LiveIndexCtx {
                state: &state,
                hooks: &hooks,
                now_ms: 0,
            },
            false,
            &ik,
            &ikid,
            &note_id,
        )
        .await
        .expect("flush");

        // What actually reached disk, read back through the real IO.
        let blob = IO
            .read(&notes_dir.join(format!("{note_id}.myn")))
            .await
            .expect("read back");
        let on_disk = decode_note_blob(&blob, &uuid, &ik, &ikid).expect("decode");
        assert!(
            on_disk.contains("body edited") && !on_disk.contains("RAM ONLY"),
            "the fixture must have written the sealed body, got {on_disk:?}"
        );

        let calls = rec.index_calls();
        let indexed = calls.iter().find_map(|c| match c {
            IndexCall::SearchUpsert { body, .. } => Some(body.clone()),
            _ => None,
        });
        let indexed = indexed.expect("the flush indexes the body");
        assert!(
            indexed.contains("body edited") && !indexed.contains("RAM ONLY"),
            "the index must describe the body that reached disk, got {indexed:?}"
        );
    });
}

/// The registry attaches rather than duplicating: a second open for the same
/// `(vault, note)` is refused and the existing session is reused (`SYNC-34`).
#[test]
fn the_registry_attaches_instead_of_opening_a_second_session() {
    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid, uuid) = ([0x11u8; 32], [0x22u8; 16], [0x33u8; 16]);
        let base = encode_note_blob("body", &ik, &ikid, &uuid, &[0xAAu8; 16], &host).expect("seal");
        let reg = LiveSessionRegistry::new();

        let mk = || {
            LiveSession::open_from_blob(
                &base,
                "vault-1".into(),
                "note-1".into(),
                uuid,
                TEST_ACTOR,
                &ik,
                &ikid,
            )
            .expect("open")
        };
        assert!(reg.insert(mk()), "first open inserts");
        assert!(!reg.insert(mk()), "second open for the same key is refused");
        assert_eq!(reg.len(), 1, "exactly one session for the key");
        assert!(reg.is_open("vault-1", "note-1"));

        // The one session is reachable by its key and takes an edit.
        reg.with_session_mut("vault-1", "note-1", |s| {
            s.apply_body_markdown("body edited", 1).expect("edit")
        })
        .expect("session present");
        assert!(reg
            .with_session_mut("vault-1", "note-1", |s| s.is_dirty())
            .expect("present"));

        assert!(reg.remove("vault-1", "note-1").is_some());
        assert!(reg.is_empty(), "remove leaves nothing");
    });
}

/// The command inners return their typed errors before any vault work: apply and
/// close on a note with no session are `NotOpen`; a malformed note id is
/// `InvalidNoteId`. This is the IPC-round-trip's error half without a Tauri
/// runtime (the success half is [`a_session_opens_edits_and_flushes_under_the_device_actor`]).
#[test]
fn live_command_inners_return_typed_errors() {
    use crate::plugins::live::commands::{
        live_session_close_from_host, live_session_open_from_host,
        live_session_patch_frontmatter_from_host, LiveSessionCommandError,
    };
    block_on(async {
        let host = TestHost::new("/base");
        let state = crate::plugins::vault_unlock::state::VaultRuntimeState::default();
        let reg = LiveSessionRegistry::new();
        let hooks: crate::hooks::Hooks = std::sync::Arc::new(crate::hooks::NoopHooks);
        let id = crate::plugins::notes::note_id::NoteId::new_v7().to_string();

        assert!(matches!(
            live_session_patch_frontmatter_from_host(
                &host,
                &state,
                &reg,
                &hooks,
                &IO,
                id.clone(),
                String::new(),
                None,
                None
            )
            .await,
            Err(LiveSessionCommandError::NotOpen)
        ));
        assert!(matches!(
            live_session_close_from_host(&host, &state, &reg, &hooks, &IO, id).await,
            Err(LiveSessionCommandError::NotOpen)
        ));
        assert!(matches!(
            live_session_open_from_host(&host, &state, &reg, &IO, "not-a-uuid".into()).await,
            Err(LiveSessionCommandError::InvalidNoteId)
        ));
    });
}

/// §6 C1: a local splice through the session round-trips byte-exact, apply,
/// flush, decode the durable `NC05` blob, and the markdown equals the expected
/// text (the bridge forwards text verbatim; it never normalizes or reconstructs).
#[test]
fn a_local_splice_round_trips_the_markdown_byte_exact() {
    use crate::plugins::live::apply_local::LocalSplice;
    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid, uuid) = ([0x11u8; 32], [0x22u8; 16], [0x33u8; 16]);
        let base =
            encode_note_blob("body line\n", &ik, &ikid, &uuid, &[0xAAu8; 16], &host).expect("seal");
        let tmp = ScopedTempDir::new("live-c1").unwrap();
        let notes_dir = tmp.path().join("notes");
        IO.create_dir_all(&notes_dir).await.expect("mkdir");

        let mut session = LiveSession::open_from_blob(
            &base,
            "v".into(),
            "n".into(),
            uuid,
            TEST_ACTOR,
            &ik,
            &ikid,
        )
        .expect("open");
        // Insert "more " before "body" (UTF-16 offset 0..0) and change "line"->"lines".
        session
            .apply_splices(
                &[
                    LocalSplice {
                        from: 0,
                        to: 0,
                        insert: "more ".into(),
                    },
                    LocalSplice {
                        from: 5,
                        to: 9,
                        insert: "lines".into(),
                    },
                ],
                1,
            )
            .expect("splice");
        session
            .flush(&IO, &notes_dir, &ik, &ikid)
            .await
            .expect("flush");

        let on_disk = IO.read(&notes_dir.join("n.myn")).await.expect("read");
        assert_eq!(
            decode_note_blob(&on_disk, &uuid, &ik, &ikid).expect("decode"),
            "more body lines\n"
        );
    });
}

/// While a live session owns a note, a stateless `note_update` is refused with
/// the typed `LiveSessionOpen` before any work, the single-writer invariant
/// (`SYNC-33`). The refusal fires before `notes_dir` resolution, so it needs no
/// vault; only the registry matters.
#[test]
fn note_update_is_refused_while_a_live_session_owns_the_note() {
    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid, uuid) = ([0x11u8; 32], [0x22u8; 16], [0x33u8; 16]);
        let base = encode_note_blob("body", &ik, &ikid, &uuid, &[0xAAu8; 16], &host).expect("seal");
        let reg = LiveSessionRegistry::new();
        assert!(reg.insert(
            LiveSession::open_from_blob(
                &base,
                "vault-1".into(),
                "note-1".into(),
                uuid,
                TEST_ACTOR,
                &ik,
                &ikid,
            )
            .expect("open")
        ));

        let state = crate::plugins::vault_unlock::state::VaultRuntimeState::default();
        let hooks = std::sync::Arc::new(crate::hooks::NoopHooks) as crate::hooks::Hooks;
        let result = crate::plugins::notes::commands::note_update_from_host(
            &host,
            &state,
            &hooks,
            "note-1".to_string(),
            "new body".to_string(),
            None,
            &IO,
            &reg,
        )
        .await;
        assert!(
            matches!(
                result,
                Err(crate::plugins::notes::error::NoteUpdateError::LiveSessionOpen)
            ),
            "a live-owned note must refuse note_update, got {result:?}"
        );

        // A note with no session is not refused by this check (it falls through to
        // the ordinary path, which here fails earlier on the absent vault).
        let free = crate::plugins::notes::commands::note_update_from_host(
            &host,
            &state,
            &hooks,
            "note-2".to_string(),
            "new body".to_string(),
            None,
            &IO,
            &reg,
        )
        .await;
        assert!(
            !matches!(
                free,
                Err(crate::plugins::notes::error::NoteUpdateError::LiveSessionOpen)
            ),
            "a note with no live session must not be refused as live-open"
        );
    });
}

/// `clear` (the teardown) drops every session, so no decrypted session survives
/// a vault-leaving hook.
#[test]
fn clear_drops_every_open_session() {
    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid, uuid) = ([0x11u8; 32], [0x22u8; 16], [0x33u8; 16]);
        let base = encode_note_blob("body", &ik, &ikid, &uuid, &[0xAAu8; 16], &host).expect("seal");
        let reg = LiveSessionRegistry::new();
        for note in ["note-1", "note-2"] {
            assert!(reg.insert(
                LiveSession::open_from_blob(
                    &base,
                    "vault-1".into(),
                    note.into(),
                    uuid,
                    TEST_ACTOR,
                    &ik,
                    &ikid,
                )
                .expect("open")
            ));
        }
        assert_eq!(reg.len(), 2);
        reg.clear();
        assert!(reg.is_empty(), "teardown drops every session");
    });
}

/// Task 7: a session opening on a note that carries an `updated:` stamp records it
/// as the running maximum, and a body edit keeps it, the value the durable
/// boundary will write so both devices converge.
#[test]
fn the_session_observes_the_updated_stamp() {
    let host = TestHost::new("/base");
    let (ik, ikid, uuid) = ([0x11u8; 32], [0x22u8; 16], [0x33u8; 16]);
    const NOTE: &str = "---\nupdated: 2026-08-11T09:00:00Z\n---\nX\n";
    let base = encode_note_blob(NOTE, &ik, &ikid, &uuid, &[0xAAu8; 16], &host).expect("seal");
    let mut session =
        LiveSession::open_from_blob(&base, "v".into(), "n".into(), uuid, TEST_ACTOR, &ik, &ikid)
            .expect("open");

    assert_eq!(session.durable_updated(), Some("2026-08-11T09:00:00Z"));
    // Body starts at 38; a body-only edit must not lower the observed stamp.
    session
        .apply_splices(
            &[crate::plugins::live::apply_local::LocalSplice {
                from: 38,
                to: 38,
                insert: "Y".into(),
            }],
            1,
        )
        .expect("apply");
    assert_eq!(session.durable_updated(), Some("2026-08-11T09:00:00Z"));
}

/// Task 7: the durable boundary stamps the MAX-OBSERVED `updated:`, not whatever
/// the incoming markdown carried, an earlier incoming stamp does not lower it.
#[test]
fn the_durable_boundary_stamps_the_max_observed_updated() {
    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid, uuid) = ([0x11u8; 32], [0x22u8; 16], [0x33u8; 16]);
        let base = encode_note_blob(
            "---\nupdated: 2026-08-11T09:00:00Z\n---\nbody\n",
            &ik,
            &ikid,
            &uuid,
            &[0xAAu8; 16],
            &host,
        )
        .expect("seal");
        let tmp = ScopedTempDir::new("live-max-updated").unwrap();
        let notes_dir = tmp.path().join("notes");
        IO.create_dir_all(&notes_dir).await.expect("mkdir");
        let mut session = LiveSession::open_from_blob(
            &base,
            "v".into(),
            "n".into(),
            uuid,
            TEST_ACTOR,
            &ik,
            &ikid,
        )
        .expect("open");

        // An incoming patch carrying an EARLIER stamp must not lower the max.
        session
            .apply_body_markdown("---\nupdated: 2026-08-11T08:00:00Z\n---\nbody edited\n", 1)
            .expect("patch");
        session
            .flush(&IO, &notes_dir, &ik, &ikid)
            .await
            .expect("flush");
        let on_disk = IO.read(&notes_dir.join("n.myn")).await.expect("read");
        assert_eq!(
            decode_note_blob(&on_disk, &uuid, &ik, &ikid).expect("decode"),
            "---\nupdated: 2026-08-11T09:00:00Z\n---\nbody edited\n"
        );
        assert_eq!(session.durable_updated(), Some("2026-08-11T09:00:00Z"));
    });
}

/// The MAX-OBSERVED rule's OTHER direction (`collab-verification` D8): a LATER
/// incoming stamp must ADVANCE the maximum. The test above pins only the "an
/// earlier stamp does not lower it" half, and re-stamping the old maximum satisfies
/// that; this shape is what froze `updated:` at the blob's opening value on every
/// save, a persisted user-visible field.
#[test]
fn a_later_updated_stamp_advances_the_maximum() {
    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid, uuid) = ([0x11u8; 32], [0x22u8; 16], [0x44u8; 16]);
        let base = encode_note_blob(
            "---\nupdated: 2026-08-11T09:00:00Z\n---\nbody\n",
            &ik,
            &ikid,
            &uuid,
            &[0xAAu8; 16],
            &host,
        )
        .expect("seal");
        let tmp = ScopedTempDir::new("live-max-updated-later").unwrap();
        let notes_dir = tmp.path().join("notes");
        IO.create_dir_all(&notes_dir).await.expect("mkdir");
        let mut session = LiveSession::open_from_blob(
            &base,
            "v".into(),
            "n".into(),
            uuid,
            TEST_ACTOR,
            &ik,
            &ikid,
        )
        .expect("open");

        session
            .apply_body_markdown("---\nupdated: 2026-08-11T10:00:00Z\n---\nbody edited\n", 1)
            .expect("patch");
        session
            .flush(&IO, &notes_dir, &ik, &ikid)
            .await
            .expect("flush");
        let on_disk = IO.read(&notes_dir.join("n.myn")).await.expect("read");
        assert_eq!(
            decode_note_blob(&on_disk, &uuid, &ik, &ikid).expect("decode"),
            "---\nupdated: 2026-08-11T10:00:00Z\n---\nbody edited\n",
            "a later stamp must be persisted, not the frozen earlier maximum"
        );
        assert_eq!(session.durable_updated(), Some("2026-08-11T10:00:00Z"));
    });
}

/// `collab-editor-bridge` task 4, on the SHIPPED path: a local edit reaches the
/// session as the whole re-derived markdown (`apply_body_markdown`), and the CRDT
/// layer records the minimal change, not a whole-body replace. This is why the
/// client-side splice converter was removed: the property is enforced here, so it
/// is pinned here. A one-word edit's change must be far smaller than a
/// whole-body rewrite's.
#[test]
fn a_small_local_edit_records_a_minimal_change_not_a_whole_body_replace() {
    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid, uuid) = ([0x11u8; 32], [0x22u8; 16], [0x77u8; 16]);
        let body: String = (0..40).map(|i| format!("line {i} of the body\n")).collect();
        let original = format!("---\nupdated: 2026-08-11T09:00:00Z\n---\n{body}");
        let base =
            encode_note_blob(&original, &ik, &ikid, &uuid, &[0xAAu8; 16], &host).expect("seal");
        let mut session = LiveSession::open_from_blob(
            &base,
            "v".into(),
            "n".into(),
            uuid,
            TEST_ACTOR,
            &ik,
            &ikid,
        )
        .expect("open");
        // Drop anything the open itself captured, so the next change is the edit.
        let _ = session.take_outgoing_changes();

        let edited = original.replacen("line 0", "LINE 0", 1);
        session.apply_body_markdown(&edited, 1).expect("edit");
        let small = session
            .take_outgoing_changes()
            .pop()
            .expect("a local change is captured")
            .len();

        let replaced: String = (0..40)
            .map(|i| format!("ROW {i} replaced the body\n"))
            .collect();
        let whole = format!("---\nupdated: 2026-08-11T09:00:01Z\n---\n{replaced}");
        session.apply_body_markdown(&whole, 2).expect("rewrite");
        let big = session
            .take_outgoing_changes()
            .pop()
            .expect("the rewrite change is captured")
            .len();

        assert!(
            small * 4 < big,
            "a one-word edit ({small} bytes) must be far smaller than a whole-body \
             rewrite ({big} bytes); a whole-body replace for a local edit would carry \
             the body again and be comparable"
        );
    });
}

/// Apply UTF-16-offset splices to a string (ASCII fixture: offsets == char
/// indices). Descending by `from` keeps earlier offsets valid.
fn apply_utf16(doc: &str, splices: &[crate::plugins::live::apply_local::LocalSplice]) -> String {
    let mut chars: Vec<char> = doc.chars().collect();
    let mut ordered = splices.to_vec();
    ordered.sort_by_key(|s| std::cmp::Reverse(s.from));
    for s in ordered {
        chars.splice(s.from..s.to, s.insert.chars());
    }
    chars.into_iter().collect()
}

/// Task 7 pull-on-poke: a pulled durable revision merges into the open session and
/// the returned body diff reconstructs the merged text.
#[test]
fn merge_pulled_merges_a_peer_revision_into_the_session() {
    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid, uuid) = ([0x11u8; 32], [0x22u8; 16], [0x33u8; 16]);
        const BASE: &str = "---\ntitle: T\n---\nbase\n";
        const PEER: &str = "---\ntitle: T\n---\nbase\npeer\n";
        let base = encode_note_blob(BASE, &ik, &ikid, &uuid, &[0xAAu8; 16], &host).expect("seal");
        let mut session = LiveSession::open_from_blob(
            &base,
            "v".into(),
            "n".into(),
            uuid,
            TEST_ACTOR,
            &ik,
            &ikid,
        )
        .expect("open");
        let peer = crate::plugins::notes::crdt::encode_note_edit(
            &base, PEER, None, &ik, &ikid, &uuid, &host,
        )
        .expect("peer edit");

        let splices = session.merge_pulled(&peer.blob, &ik, &ikid).expect("merge");
        assert_eq!(
            apply_utf16(BASE, &splices),
            PEER,
            "the diff reconstructs the merge"
        );

        let tmp = ScopedTempDir::new("live-merge-pulled").unwrap();
        let notes_dir = tmp.path().join("notes");
        IO.create_dir_all(&notes_dir).await.expect("mkdir");
        session
            .flush(&IO, &notes_dir, &ik, &ikid)
            .await
            .expect("flush");
        let on_disk = IO.read(&notes_dir.join("n.myn")).await.expect("read");
        assert_eq!(
            decode_note_blob(&on_disk, &uuid, &ik, &ikid).expect("decode"),
            PEER
        );
    });
}

/// Task 7, remove-wins: a pulled revision carrying the `deleted:` tombstone is
/// adopted VERBATIM, the live session does not resurrect the note by merging.
#[test]
fn merge_pulled_adopts_a_remote_tombstone_verbatim() {
    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid, uuid) = ([0x11u8; 32], [0x22u8; 16], [0x33u8; 16]);
        const BASE: &str = "---\ntitle: T\n---\nbase\n";
        const DELETED: &str = "---\ntitle: T\ndeleted: 2026-08-11T09:00:00Z\n---\nbase\n";
        let base = encode_note_blob(BASE, &ik, &ikid, &uuid, &[0xAAu8; 16], &host).expect("seal");
        let mut session = LiveSession::open_from_blob(
            &base,
            "v".into(),
            "n".into(),
            uuid,
            TEST_ACTOR,
            &ik,
            &ikid,
        )
        .expect("open");
        let peer = crate::plugins::notes::crdt::encode_note_edit(
            &base, DELETED, None, &ik, &ikid, &uuid, &host,
        )
        .expect("peer delete");

        let _ = session.merge_pulled(&peer.blob, &ik, &ikid).expect("merge");

        let tmp = ScopedTempDir::new("live-merge-tomb").unwrap();
        let notes_dir = tmp.path().join("notes");
        IO.create_dir_all(&notes_dir).await.expect("mkdir");
        session
            .flush(&IO, &notes_dir, &ik, &ikid)
            .await
            .expect("flush");
        let on_disk = IO.read(&notes_dir.join("n.myn")).await.expect("read");
        assert_eq!(
            decode_note_blob(&on_disk, &uuid, &ik, &ikid).expect("decode"),
            DELETED,
            "a tombstone is adopted verbatim"
        );
    });
}

/// Task 7: the pending-merge splice queue drains once and is dropped by teardown.
#[test]
fn pending_remote_splices_round_trip_and_clear() {
    let reg = LiveSessionRegistry::new();
    let s = || crate::plugins::live::apply_local::LocalSplice {
        from: 0,
        to: 0,
        insert: "x".into(),
    };
    reg.set_pending_splices("n1", vec![s()]);
    assert_eq!(reg.take_pending_splices("n1").len(), 1, "queued once");
    assert!(
        reg.take_pending_splices("n1").is_empty(),
        "draining empties the slot"
    );
    reg.set_pending_splices("n2", vec![s()]);
    reg.clear();
    assert!(
        reg.take_pending_splices("n2").is_empty(),
        "the vault-leaving teardown drops pending splices too"
    );
}

/// A flushed TOMBSTONE is removed from the search index, not upserted into it
/// (test-audit #20, now on the live path). With sync configured a permanent
/// delete is a `deleted:` stamp written through `noteUpdate`, which a live-owned
/// note routes into its session, so the flush is where the purge reaches the
/// index. Upserting it put the purged body back into search and the lock sealed
/// it into `vault.search`.
#[test]
fn a_flushed_tombstone_is_removed_from_search_not_upserted() {
    use crate::test_support::{IndexCall, RecordingHooks};
    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid) = ([0x11u8; 32], [0x22u8; 16]);
        let uuid = *crate::plugins::notes::note_id::NoteId::new_v7()
            .as_uuid()
            .as_bytes();
        let note_id = uuid::Uuid::from_bytes(uuid).to_string();
        let base = encode_note_blob(
            "---\ntitle: T\n---\nsecret body\n",
            &ik,
            &ikid,
            &uuid,
            &[0xAAu8; 16],
            &host,
        )
        .expect("seal");
        let tmp = ScopedTempDir::new("live-index-tombstone").unwrap();
        let notes_dir = tmp.path().join("notes");
        IO.create_dir_all(&notes_dir).await.expect("mkdir");
        let (state, vault_id) = unlocked_state().await;

        let mut session = LiveSession::open_from_blob(
            &base,
            vault_id.clone(),
            note_id.clone(),
            uuid,
            TEST_ACTOR,
            &ik,
            &ikid,
        )
        .expect("open");
        session
            .apply_body_markdown(
                "---\ntitle: T\ndeleted: 2026-10-16T12:00:00Z\n---\nsecret body\n",
                5_000,
            )
            .expect("tombstone");
        let reg = LiveSessionRegistry::new();
        assert!(reg.insert(session), "the session is open for the note");

        let rec = RecordingHooks::new();
        let hooks: crate::hooks::Hooks = rec.clone();
        crate::plugins::live::commands::flush_live_session_to_dir(
            &IO,
            &notes_dir,
            &reg,
            crate::plugins::live::commands::LiveIndexCtx {
                state: &state,
                hooks: &hooks,
                now_ms: 0,
            },
            false,
            &ik,
            &ikid,
            &note_id,
        )
        .await
        .expect("flush");

        let calls = rec.index_calls();
        assert!(
            calls
                .iter()
                .any(|c| matches!(c, IndexCall::SearchRemove { note_id: id } if id == &note_id)),
            "a tombstone must leave the search index, got {calls:?}"
        );
        assert!(
            !calls.iter().any(|c| matches!(
                c,
                IndexCall::SearchUpsert { .. } | IndexCall::IndexAttachments { .. }
            )),
            "a tombstone must not be re-indexed, got {calls:?}"
        );
    });
}

/// A flush that is past its disk write when the vault locks must not put the note
/// back into the search index the lock just wiped (myne-md/myne#867 review).
///
/// The lock path drops the slot and zeroizes the search index before it clears
/// the live sessions, so the session is still registered when the flush comes
/// back from its write. The old guard asked only "is the session still open", got
/// yes, and upserted the note's title and body into the freshly emptied index.
/// The fixture is that window itself: a `VaultIo` whose `write` locks the vault
/// (drops its slot) and leaves the session registered, exactly the state the lock
/// path is in between its two hooks.
#[test]
fn a_flush_that_outlives_a_lock_does_not_reindex_the_note() {
    use crate::plugins::vault_unlock::state::{test_vault_id, VaultRuntimeState};
    use crate::test_support::{IndexCall, RecordingHooks};
    use crate::vault_io::{IoResult, WriteOpts};

    /// Delegates every call to `StdVaultIo` except `write`, which locks the vault
    /// first.
    struct LocksDuringWrite<'a> {
        state: &'a VaultRuntimeState,
    }

    #[async_trait::async_trait]
    impl VaultIo for LocksDuringWrite<'_> {
        async fn read(&self, path: &std::path::Path) -> IoResult<Vec<u8>> {
            IO.read(path).await
        }

        async fn read_prefix(&self, path: &std::path::Path, len: usize) -> IoResult<Vec<u8>> {
            IO.read_prefix(path, len).await
        }

        async fn write(
            &self,
            path: &std::path::Path,
            bytes: &[u8],
            opts: WriteOpts,
        ) -> IoResult<()> {
            drop(self.state.take(test_vault_id()).await);
            IO.write(path, bytes, opts).await
        }

        async fn remove_file(&self, path: &std::path::Path) -> IoResult<()> {
            IO.remove_file(path).await
        }

        async fn remove_dir_all(&self, path: &std::path::Path) -> IoResult<()> {
            IO.remove_dir_all(path).await
        }

        async fn create_dir_all(&self, path: &std::path::Path) -> IoResult<()> {
            IO.create_dir_all(path).await
        }

        async fn read_dir(
            &self,
            path: &std::path::Path,
        ) -> IoResult<Vec<crate::vault_io::DirEntry>> {
            IO.read_dir(path).await
        }

        async fn exists(&self, path: &std::path::Path) -> IoResult<bool> {
            IO.exists(path).await
        }

        async fn is_dir(&self, path: &std::path::Path) -> IoResult<bool> {
            IO.is_dir(path).await
        }

        async fn stat(
            &self,
            path: &std::path::Path,
        ) -> IoResult<Option<crate::vault_io::FileStat>> {
            IO.stat(path).await
        }

        async fn rename(&self, from: &std::path::Path, to: &std::path::Path) -> IoResult<()> {
            IO.rename(from, to).await
        }
    }

    block_on(async {
        let host = TestHost::new("/base");
        let (ik, ikid) = ([0x11u8; 32], [0x22u8; 16]);
        let uuid = *crate::plugins::notes::note_id::NoteId::new_v7()
            .as_uuid()
            .as_bytes();
        let note_id = uuid::Uuid::from_bytes(uuid).to_string();
        let base = encode_note_blob(
            "---\ntitle: T\n---\nbody\n",
            &ik,
            &ikid,
            &uuid,
            &[0xAAu8; 16],
            &host,
        )
        .expect("seal");
        let tmp = ScopedTempDir::new("live-index-lock-race").unwrap();
        let notes_dir = tmp.path().join("notes");
        IO.create_dir_all(&notes_dir).await.expect("mkdir");
        let (state, vault_id) = unlocked_state().await;

        let mut session = LiveSession::open_from_blob(
            &base,
            vault_id.clone(),
            note_id.clone(),
            uuid,
            TEST_ACTOR,
            &ik,
            &ikid,
        )
        .expect("open");
        session
            .apply_body_markdown("---\ntitle: T\n---\nsecret typed before the lock\n", 5_000)
            .expect("edit");
        let reg = LiveSessionRegistry::new();
        assert!(reg.insert(session), "the session is open for the note");

        let rec = RecordingHooks::new();
        let hooks: crate::hooks::Hooks = rec.clone();
        crate::plugins::live::commands::flush_live_session_to_dir(
            &LocksDuringWrite { state: &state },
            &notes_dir,
            &reg,
            crate::plugins::live::commands::LiveIndexCtx {
                state: &state,
                hooks: &hooks,
                now_ms: 0,
            },
            false,
            &ik,
            &ikid,
            &note_id,
        )
        .await
        .expect("flush");

        // The fixture must have reached the state the defect needs: the vault
        // locked AND the session still registered. Without the second half this
        // is the session-gone case the old guard already handled.
        assert_eq!(
            state.slot_kind(test_vault_id()).await,
            crate::plugins::vault_unlock::state::SlotKind::Empty,
            "the write must have locked the vault"
        );
        assert!(
            reg.is_note_open(&note_id),
            "the session must still be registered, or this tests the wrong window"
        );
        // The user's edit still reaches disk: the lock refuses the index, not the
        // durable write that was already under way.
        let blob = IO
            .read(&notes_dir.join(format!("{note_id}.myn")))
            .await
            .expect("read back");
        assert!(decode_note_blob(&blob, &uuid, &ik, &ikid)
            .expect("decode")
            .contains("secret typed before the lock"));

        let calls = rec.index_calls();
        assert!(
            !calls.iter().any(|c| matches!(
                c,
                IndexCall::SearchUpsert { .. } | IndexCall::IndexAttachments { .. }
            )),
            "a flush that outlives a lock must not index the note, got {calls:?}"
        );
    });
}

/// myne-md/myne#849: a whole-text save from a buffer that never saw a peer's
/// change no longer deletes it. With `base` declared, the save is merged over the
/// session instead of replacing it.
#[test]
fn a_stale_whole_text_save_keeps_a_peers_change() {
    use super::commands::patch_session;
    let reg = LiveSessionRegistry::new();
    let (s, id) = session_over("first\nsecond\n");
    assert!(reg.insert(s));
    // A peer's change lands in the session; the client's buffer never saw it.
    reg.with_note_mut(&id, |s| s.apply_body_markdown("first\nsecond\npeer\n", 1))
        .expect("open")
        .expect("peer");
    patch_session(
        &reg,
        &id,
        "first, edited\nsecond\n".into(),
        None,
        Some("first\nsecond\n"),
        2,
    )
    .expect("merge");
    assert_eq!(session_text(&reg, &id), "first, edited\nsecond\npeer\n");
    // Without `base` the save replaces, as before (the legacy contract).
    patch_session(&reg, &id, "first\n".into(), None, None, 3).expect("replace");
    assert_eq!(session_text(&reg, &id), "first\n");
}

/// myne-md/myne#849 D7: two producers (the awareness supervisor and the sync
/// cycle) merge into one session from two threads while a pane drains. Every
/// queued list must be in the order its apply ran, so the pane's document,
/// replayed from the drains alone, ends equal to the session's text. Applying and
/// queueing under separate lock holds let them interleave as apply A, apply B,
/// queue B, queue A, and the pane then placed text at the wrong offsets.
#[test]
fn concurrent_appliers_queue_in_apply_order() {
    use crate::plugins::live::apply_remote::diff_splices;
    use std::sync::atomic::{AtomicBool, Ordering};
    for round in 0..20u64 {
        let reg = LiveSessionRegistry::new();
        let start = "body\n";
        let (session, note_id) = session_over(start);
        assert!(reg.insert(session));
        let done = AtomicBool::new(false);
        let applier = |seed: u64, tag: char| {
            let mut x = seed;
            for i in 0..150u64 {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                reg.apply_and_queue(&note_id, |s| {
                    let before = s.markdown()?;
                    let chars: Vec<char> = before.chars().collect();
                    let at = (x as usize) % (chars.len() + 1);
                    let mut after: String = chars[..at].iter().collect();
                    after.push(tag);
                    after.extend(&chars[at..]);
                    s.apply_body_markdown(&after, i)?;
                    let now = s.markdown()?;
                    Ok::<_, crate::plugins::live::LiveSessionError>((
                        diff_splices(&before, &now),
                        (),
                    ))
                })
                .expect("open")
                .expect("apply");
            }
        };
        let pane = std::thread::scope(|scope| {
            let a = scope.spawn(|| applier(0x9E37_79B9 ^ round, 'a'));
            let b = scope.spawn(|| applier(0x85EB_CA6B ^ (round << 7), 'b'));
            let drainer = scope.spawn(|| {
                let mut pane = start.to_string();
                while !done.load(Ordering::Acquire) {
                    pane = replay(&pane, &reg.take_pending_splices(&note_id));
                    std::thread::yield_now();
                }
                pane
            });
            a.join().expect("a");
            b.join().expect("b");
            done.store(true, Ordering::Release);
            drainer.join().expect("drainer")
        });
        let pane = replay(&pane, &reg.take_pending_splices(&note_id));
        let session_text = reg
            .with_note_mut(&note_id, |s| s.markdown())
            .expect("open")
            .expect("text");
        assert_eq!(pane.chars().count(), start.chars().count() + 300);
        assert_eq!(pane, session_text, "round {round}");
    }
}

/// `live_session_read` (myne-md/myne#849) answers from the SESSION, not the disk:
/// an open note returns its current whole markdown, including text applied to the
/// session that was never flushed, and a note with no session is `NotOpen`.
#[test]
fn live_session_read_returns_the_session_text_or_not_open() {
    use super::commands::{live_session_read_from_host, LiveSessionCommandError};
    let host = TestHost::new("/base");
    let (ik, ikid) = ([0x11u8; 32], [0x22u8; 16]);
    let uuid = *crate::plugins::notes::note_id::NoteId::new_v7()
        .as_uuid()
        .as_bytes();
    let note_id = uuid::Uuid::from_bytes(uuid).to_string();
    let blob = encode_note_blob("body\n", &ik, &ikid, &uuid, &[0xAAu8; 16], &host).expect("seal");
    let reg = LiveSessionRegistry::new();

    assert!(matches!(
        live_session_read_from_host(&reg, note_id.clone()),
        Err(LiveSessionCommandError::NotOpen)
    ));
    assert!(matches!(
        live_session_read_from_host(&reg, "not-a-uuid".into()),
        Err(LiveSessionCommandError::InvalidNoteId)
    ));

    assert!(reg.insert(
        LiveSession::open_from_blob(
            &blob,
            "v".into(),
            note_id.clone(),
            uuid,
            TEST_ACTOR,
            &ik,
            &ikid
        )
        .expect("open")
    ));
    assert_eq!(
        live_session_read_from_host(&reg, note_id.clone()).expect("open session"),
        "body\n"
    );
    // An edit applied to the session but not flushed is what the read returns.
    reg.with_note_mut(&note_id, |s| s.apply_body_markdown("body\npeer\n", 1))
        .expect("open")
        .expect("apply");
    assert_eq!(
        live_session_read_from_host(&reg, note_id.clone()).expect("open session"),
        "body\npeer\n"
    );
    // After the lock teardown there is no session to read.
    reg.clear();
    assert!(matches!(
        live_session_read_from_host(&reg, note_id),
        Err(LiveSessionCommandError::NotOpen)
    ));
}

/// myne-md/myne#849 D8: the expected-base guard on the live write path. A
/// matching hash (either hex case) applies; a mismatch writes nothing and answers
/// `BaseMismatch`; an absent hash applies as before.
#[test]
fn patch_session_honours_the_expected_base_hash() {
    use super::commands::{patch_session, LiveSessionCommandError};
    let reg = LiveSessionRegistry::new();
    let (s, id) = session_over("body\n");
    assert!(reg.insert(s));

    patch_session(
        &reg,
        &id,
        "body\nmine\n".into(),
        Some(&sha_hex("body\n").to_uppercase()),
        None,
        1,
    )
    .expect("a matching hash applies");
    assert_eq!(session_text(&reg, &id), "body\nmine\n");

    let err = patch_session(
        &reg,
        &id,
        "clobber\n".into(),
        Some(&sha_hex("body\n")),
        None,
        2,
    )
    .expect_err("a stale hash is refused");
    assert!(matches!(err, LiveSessionCommandError::BaseMismatch));
    assert_eq!(
        serde_json::to_string(&err).unwrap(),
        r#"{"kind":"BaseMismatch"}"#,
        "the same JSON the note_update keep-both path reads"
    );
    assert_eq!(session_text(&reg, &id), "body\nmine\n", "nothing written");

    patch_session(&reg, &id, "no guard\n".into(), None, None, 3).expect("absent hash");
    assert_eq!(session_text(&reg, &id), "no guard\n");
}

/// myne-md/myne#849: a batch queued for a session must not outlive it. Composed
/// onto the next session's first batch it would replay a merge the reopened
/// document already holds.
#[test]
fn pending_splices_are_dropped_with_their_session() {
    let x = || {
        vec![crate::plugins::live::apply_local::LocalSplice {
            from: 0,
            to: 0,
            insert: "x".into(),
        }]
    };
    // Closing (`remove_note`) drops the queue.
    let reg = LiveSessionRegistry::new();
    let (s, id) = session_over("body\n");
    assert!(reg.insert(s));
    reg.set_pending_splices(&id, x());
    assert!(reg.remove_note(&id).is_some());
    assert!(reg.take_pending_splices(&id).is_empty(), "remove_note");

    // `remove` by key drops it too.
    let (s, id) = session_over("body\n");
    assert!(reg.insert(s));
    reg.set_pending_splices(&id, x());
    assert!(reg.remove("v", &id).is_some());
    assert!(reg.take_pending_splices(&id).is_empty(), "remove");

    // A fresh session for a note with a stale queued batch starts empty.
    let (s, id) = session_over("body\n");
    reg.set_pending_splices(&id, x());
    assert!(reg.insert(s));
    assert!(reg.take_pending_splices(&id).is_empty(), "insert");

    // An ATTACH (the key is already open) keeps the live session's queue.
    let (s, id) = session_over("body\n");
    // A second `LiveSession` for the SAME note id, which is what an attach offers.
    let dup_key_session = {
        let host = TestHost::new("/base");
        let (ik, ikid) = ([0x11u8; 32], [0x22u8; 16]);
        let uuid = *uuid::Uuid::parse_str(&id).unwrap().as_bytes();
        let blob = encode_note_blob("body\n", &ik, &ikid, &uuid, &[0xAAu8; 16], &host).unwrap();
        LiveSession::open_from_blob(&blob, "v".into(), id.clone(), uuid, TEST_ACTOR, &ik, &ikid)
            .unwrap()
    };
    assert!(reg.insert(s));
    reg.set_pending_splices(&id, x());
    assert!(!reg.insert(dup_key_session), "already open");
    assert_eq!(reg.take_pending_splices(&id), x(), "attach keeps the queue");
}

/// Apply `splices` to `doc` (UTF-16 offsets), the pane's side of a drain.
fn replay(doc: &str, splices: &[crate::plugins::live::apply_local::LocalSplice]) -> String {
    crate::plugins::live::compose::apply_splices_to_text(doc, splices)
}

/// A session for a fresh v7 note over `text`, plus its note id.
fn session_over(text: &str) -> (LiveSession, String) {
    let host = TestHost::new("/base");
    let (ik, ikid) = ([0x11u8; 32], [0x22u8; 16]);
    let uuid = *crate::plugins::notes::note_id::NoteId::new_v7()
        .as_uuid()
        .as_bytes();
    let note_id = uuid::Uuid::from_bytes(uuid).to_string();
    let blob = encode_note_blob(text, &ik, &ikid, &uuid, &[0xAAu8; 16], &host).expect("seal");
    let s = LiveSession::open_from_blob(
        &blob,
        "v".into(),
        note_id.clone(),
        uuid,
        TEST_ACTOR,
        &ik,
        &ikid,
    )
    .expect("open");
    (s, note_id)
}

fn session_text(reg: &LiveSessionRegistry, id: &str) -> String {
    reg.with_note_mut(id, |s| s.markdown())
        .expect("open")
        .expect("text")
}

fn sha_hex(s: &str) -> String {
    use sha2::{Digest, Sha256};
    hex_lower(&Sha256::digest(s.as_bytes()))
}

/// The lock teardown both clients call forgets the presence label too
/// (myne-md/myne#849): `live_session_set_presence` writes it onto the awareness
/// signal, and clearing only the registry left it alive into the next vault.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[test]
fn the_lock_teardown_clears_sessions_and_the_presence_label() {
    use crate::plugins::sync::awareness_listener::AwarenessSignal;
    let reg = LiveSessionRegistry::new();
    let sig = AwarenessSignal::default();
    sig.set_local_label(Some("Kyzu's phone".into()));
    reg.set_pending_splices(
        "n1",
        vec![crate::plugins::live::apply_local::LocalSplice {
            from: 0,
            to: 0,
            insert: "x".into(),
        }],
    );
    super::teardown_on_lock(Some(&reg), Some(&sig));
    assert_eq!(sig.local_label(), None, "the label must not survive a lock");
    assert!(reg.take_pending_splices("n1").is_empty());
    // A client that manages neither is a no-op, not a panic.
    super::teardown_on_lock(None, None);
}

/// The command itself refuses a mismatch BEFORE its flush, so nothing reaches the
/// disk either: on a locked state the flush's preamble would answer
/// `VaultNotUnlocked`, and the answer is `BaseMismatch` instead.
#[test]
fn the_patch_command_refuses_a_stale_base_before_any_write() {
    use super::commands::{live_session_patch_frontmatter_from_host, LiveSessionCommandError};
    block_on(async {
        let host = TestHost::new("/base");
        let state = crate::plugins::vault_unlock::state::VaultRuntimeState::default();
        let reg = LiveSessionRegistry::new();
        let hooks: crate::hooks::Hooks = std::sync::Arc::new(crate::hooks::NoopHooks);
        let (s, id) = session_over("body\n");
        assert!(reg.insert(s));
        let r = live_session_patch_frontmatter_from_host(
            &host,
            &state,
            &reg,
            &hooks,
            &IO,
            id.clone(),
            "clobber\n".into(),
            Some(sha_hex("something else\n")),
            None,
        )
        .await;
        assert!(
            matches!(r, Err(LiveSessionCommandError::BaseMismatch)),
            "{r:?}"
        );
        assert_eq!(session_text(&reg, &id), "body\n");
    });
}

/// Three consecutive local commits drain in commit order, and a peer applying
/// those change bytes in the same order observes the intermediate texts.
#[test]
fn consecutive_local_commits_drain_in_order() {
    let host = TestHost::new("/base");
    // codeql[rust/hard-coded-cryptographic-value]
    let (ik, ikid, uuid) = ([0x11u8; 32], [0x22u8; 16], [0x33u8; 16]);
    let base = encode_note_blob("start\n", &ik, &ikid, &uuid, &[0xAAu8; 16], &host).expect("seal");
    let mut session =
        LiveSession::open_from_blob(&base, "v".into(), "n".into(), uuid, TEST_ACTOR, &ik, &ikid)
            .expect("open");
    let mut peer = LiveSession::open_from_blob(
        &base,
        "v".into(),
        "n".into(),
        uuid,
        [0xBBu8; 16],
        &ik,
        &ikid,
    )
    .expect("open peer");
    let _ = session.take_outgoing_changes();

    for (i, ch) in ["A", "B", "C"].into_iter().enumerate() {
        session
            .apply_splices(
                &[crate::plugins::live::apply_local::LocalSplice {
                    from: 6 + i,
                    to: 6 + i,
                    insert: ch.into(),
                }],
                (i + 1) as u64,
            )
            .expect("apply");
    }
    let changes = session.take_outgoing_changes();
    assert_eq!(changes.len(), 3, "one queued change per local commit");
    assert!(session.take_outgoing_changes().is_empty(), "drained");

    for (change, expected) in changes.iter().zip(["start\nA", "start\nAB", "start\nABC"]) {
        peer.apply_remote_change(change).expect("peer applies");
        assert_eq!(
            peer.markdown().expect("peer text"),
            expected,
            "changes must apply in commit order"
        );
    }
}

/// Overflow clears the whole chain and suppresses live sends until the next
/// durable flush; the flush itself still writes the complete document.
#[test]
fn outgoing_change_overflow_suppresses_until_durable_flush() {
    block_on(async {
        let (mut session, note_id) = session_over("start\n");
        let uuid = *uuid::Uuid::parse_str(&note_id).unwrap().as_bytes();
        // codeql[rust/hard-coded-cryptographic-value]
        let (ik, ikid) = ([0x11u8; 32], [0x22u8; 16]);
        let tmp = ScopedTempDir::new("live-outgoing-cap").unwrap();
        let notes_dir = tmp.path().join("notes");
        IO.create_dir_all(&notes_dir).await.expect("mkdir");

        for i in 0..=super::session::MAX_OUTGOING_CHANGES {
            session
                .apply_splices(
                    &[crate::plugins::live::apply_local::LocalSplice {
                        from: 6 + i,
                        to: 6 + i,
                        insert: "x".into(),
                    }],
                    (i + 1) as u64,
                )
                .expect("apply");
        }
        assert!(session.outgoing_changes_suppressed());
        assert_eq!(session.outgoing_change_overflows(), 1);
        assert!(
            session.take_outgoing_changes().is_empty(),
            "the partial dependency chain is cleared"
        );

        session
            .apply_splices(
                &[crate::plugins::live::apply_local::LocalSplice {
                    from: 0,
                    to: 0,
                    insert: "Y".into(),
                }],
                9_000,
            )
            .expect("apply while suppressed");
        assert!(
            session.take_outgoing_changes().is_empty(),
            "captures stay suppressed until the durable flush"
        );

        session
            .flush(&IO, &notes_dir, &ik, &ikid)
            .await
            .expect("durable flush");
        assert!(
            !session.outgoing_changes_suppressed(),
            "the durable flush re-enables live sends"
        );
        let on_disk = IO
            .read(&notes_dir.join(format!("{note_id}.myn")))
            .await
            .expect("read");
        let disk_text = decode_note_blob(&on_disk, &uuid, &ik, &ikid).expect("decode");
        assert!(
            disk_text.contains('Y'),
            "the durable flush still persisted the edit"
        );

        session
            .apply_splices(
                &[crate::plugins::live::apply_local::LocalSplice {
                    from: 0,
                    to: 0,
                    insert: "Z".into(),
                }],
                9_100,
            )
            .expect("apply after flush");
        assert_eq!(
            session.take_outgoing_changes().len(),
            1,
            "a post-flush change is captured again"
        );
    });
}

#[test]
fn apply_splices_command_requires_unlocked_slot_and_open_session() {
    use super::commands::{live_session_apply_splices_from_host, LiveSessionCommandError};
    use crate::plugins::live::apply_local::LocalSplice;
    block_on(async {
        let host = TestHost::new("/base");
        let reg = LiveSessionRegistry::new();
        let (s, id) = session_over("body\n");
        assert!(reg.insert(s));

        let locked = crate::plugins::vault_unlock::state::VaultRuntimeState::default();
        let r = live_session_apply_splices_from_host(
            &host,
            &locked,
            &reg,
            id.clone(),
            vec![LocalSplice {
                from: 0,
                to: 0,
                insert: "X".into(),
            }],
            None,
        )
        .await;
        assert!(
            matches!(r, Err(LiveSessionCommandError::VaultNotUnlocked)),
            "{r:?}"
        );
        assert_eq!(
            session_text(&reg, &id),
            "body\n",
            "locked call must not mutate"
        );

        let (state, _) = unlocked_state().await;
        let empty = LiveSessionRegistry::new();
        let r =
            live_session_apply_splices_from_host(&host, &state, &empty, id.clone(), vec![], None)
                .await;
        assert!(matches!(r, Err(LiveSessionCommandError::NotOpen)), "{r:?}");

        let r = live_session_apply_splices_from_host(
            &host,
            &state,
            &reg,
            "not-a-uuid".into(),
            vec![],
            None,
        )
        .await;
        assert!(
            matches!(r, Err(LiveSessionCommandError::InvalidNoteId)),
            "{r:?}"
        );
    });
}

#[test]
fn apply_splices_command_guards_base_and_writes_no_files() {
    use super::commands::{live_session_apply_splices_from_host, LiveSessionCommandError};
    use crate::plugins::live::apply_local::LocalSplice;
    block_on(async {
        let tmp = ScopedTempDir::new("live-apply-no-write").unwrap();
        let host = TestHost::new(tmp.path());
        let (state, _) = unlocked_state().await;
        let reg = LiveSessionRegistry::new();
        let (s, id) = session_over("body\n");
        assert!(reg.insert(s));

        let mismatch = live_session_apply_splices_from_host(
            &host,
            &state,
            &reg,
            id.clone(),
            vec![LocalSplice {
                from: 0,
                to: 0,
                insert: "X".into(),
            }],
            Some(sha_hex("other\n")),
        )
        .await;
        assert!(
            matches!(mismatch, Err(LiveSessionCommandError::BaseMismatch)),
            "{mismatch:?}"
        );
        assert_eq!(
            session_text(&reg, &id),
            "body\n",
            "mismatch must not mutate"
        );
        assert!(reg
            .with_note_mut(&id, |s| s.take_outgoing_changes())
            .unwrap()
            .is_empty());

        let applied = live_session_apply_splices_from_host(
            &host,
            &state,
            &reg,
            id.clone(),
            vec![LocalSplice {
                from: 0,
                to: 0,
                insert: "X".into(),
            }],
            Some(sha_hex("body\n")),
        )
        .await
        .expect("matching base applies");
        assert_eq!(applied, "Xbody\n");
        assert_eq!(session_text(&reg, &id), "Xbody\n");
        assert!(
            IO.read_dir(tmp.path())
                .await
                .expect("list temp dir")
                .is_empty(),
            "apply_splices must not write vault files or flush"
        );
    });
}

#[test]
fn apply_splices_command_maps_utf16_and_splice_errors() {
    use super::commands::{live_session_apply_splices_from_host, LiveSessionCommandError};
    use crate::plugins::live::apply_local::{ApplyLocalError, LocalSplice};
    block_on(async {
        let host = TestHost::new("/base");
        let (state, _) = unlocked_state().await;
        let reg = LiveSessionRegistry::new();
        let (s, id) = session_over("a😀b\n");
        assert!(reg.insert(s));

        let inside = live_session_apply_splices_from_host(
            &host,
            &state,
            &reg,
            id.clone(),
            vec![LocalSplice {
                from: 2,
                to: 2,
                insert: "x".into(),
            }],
            None,
        )
        .await;
        assert!(
            matches!(inside, Err(LiveSessionCommandError::NotOnCharBoundary)),
            "{inside:?}"
        );
        assert_eq!(session_text(&reg, &id), "a😀b\n");

        let inverted = live_session_apply_splices_from_host(
            &host,
            &state,
            &reg,
            id.clone(),
            vec![LocalSplice {
                from: 4,
                to: 3,
                insert: String::new(),
            }],
            None,
        )
        .await;
        assert!(
            matches!(inverted, Err(LiveSessionCommandError::OutOfBounds)),
            "{inverted:?}"
        );

        let applied = live_session_apply_splices_from_host(
            &host,
            &state,
            &reg,
            id.clone(),
            vec![LocalSplice {
                from: 3,
                to: 3,
                insert: "X".into(),
            }],
            None,
        )
        .await
        .expect("offset after non-BMP emoji applies");
        assert_eq!(applied, "a😀Xb\n");
        assert_eq!(session_text(&reg, &id), "a😀Xb\n");
        assert!(matches!(
            LiveSessionCommandError::from(ApplyLocalError::Malformed),
            LiveSessionCommandError::Malformed
        ));
    });
}

#[test]
fn apply_splices_command_drops_frontmatter_only_splice() {
    use super::commands::live_session_apply_splices_from_host;
    use crate::plugins::live::apply_local::LocalSplice;
    block_on(async {
        let host = TestHost::new("/base");
        let (state, _) = unlocked_state().await;
        let reg = LiveSessionRegistry::new();
        let original = "---\ntitle: T\n---\nBody\n";
        let (s, id) = session_over(original);
        assert!(reg.insert(s));

        let applied = live_session_apply_splices_from_host(
            &host,
            &state,
            &reg,
            id.clone(),
            vec![LocalSplice {
                from: 4,
                to: 9,
                insert: "X".into(),
            }],
            None,
        )
        .await
        .expect("frontmatter-only splice is a no-op");
        assert_eq!(applied, original);
        assert_eq!(session_text(&reg, &id), original);
        assert!(reg
            .with_note_mut(&id, |s| s.take_outgoing_changes())
            .unwrap()
            .is_empty());
    });
}
