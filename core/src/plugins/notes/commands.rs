// SPDX-License-Identifier: AGPL-3.0-only
//! Tauri commands for the `notes` plugin.
//!
//! `note_create` mints a backend-side [`NoteId::new_v7`], AEAD-encrypts
//! the plaintext via `protocol::encode_new_note` on a
//! `tokio::task::spawn_blocking` thread, and atomically writes the
//! `.myn` blob via `atomic_write::atomic_write(.., replace=false)` so
//! the destination is created-only (the canary defense against
//! backend-gen UUIDv7 collision).
//!
//! `note_read` mirrors the flow: strict-parse the UI-supplied `NoteId`
//! string, read + AEAD-decrypt via `protocol::decode_note` on a
//! `spawn_blocking` thread, and apply the UTF-8 boundary check at the
//! command layer (codec stays content_type-agnostic).
//!
//! Both commands pattern-match `Slot::Unlocked(uv) => ...` only;
//! `Slot::Recovering` is structurally rejected at compile time per
//! `recovery-flow.md` §4.1. `items_key` is cloned out of the slot
//! into a `Zeroizing<[u8; 32]>` and moved into the blocking closure;
//! `vault_lock` waits for in-flight ops via `tokio::sync::RwLock`
//! fair queueing — no extra synchronization primitive needed.
//!
//! Spec touchpoints:
//! - `protocol.md` §6.2 (per-note encryption flow)
//! - `protocol.md` §3.3 (three-level wrapping)
//! - `protocol.md` §9.1 (vault layout — `.myn` filename is the
//!   canonical UUIDv7)
//!
//! See: ../../AGENTS.md "Secret-handling logging discipline".

use crate::host::HostCtx;
use crate::io_failure_kind::{from_io_error_kind, IoFailureKind};
use crate::paths;
use crate::plugins::vault_unlock::state::{Slot, VaultRuntimeState};
use crate::vault_io::{VaultIo, WriteOpts};
use protocol::{decode_note, encode_new_note, encode_update, DecryptError, ProtocolError};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Instant;
// Tauri types serve only the cfg-gated IPC wrappers (task 79, Option B).
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
use crate::host::tauri_host::TauriHost;
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
use tauri::{AppHandle, Runtime, State};
use tokio::sync::Mutex;
use zeroize::Zeroizing;

use super::daily_match::{
    fm_archived_value_strict, fm_deleted_value_strict, fm_trashed_value_strict,
};
use super::drawing_text::{is_drawing, project_drawing_text};
use super::error::{
    note_set_field_error_kind, NoteBatchError, NoteCreateError, NoteDeleteError, NoteListError,
    NoteReadBatchError, NoteReadError, NoteSetFieldError, NoteTitleBatchError, NoteTitleError,
    NoteUpdateError,
};
use super::note_id::NoteId;
use super::title_extract::{extract_title_slices, resolve_note_title};

/// Map a failed `<vault>/notes/` resolution for the six commands whose error
/// enum has a dedicated `NotesDirNotADirectory` arm. The accept-list is the one
/// pinned by `paths::notes_dir_under`'s tests: a non-directory entry is the
/// structural refusal, everything else is an IO failure.
fn map_notes_dir_error<E>(
    error: std::io::Error,
    command: &'static str,
    not_a_directory: E,
    io: impl FnOnce(IoFailureKind) -> E,
) -> E {
    match error.kind() {
        std::io::ErrorKind::NotADirectory | std::io::ErrorKind::AlreadyExists => {
            tracing::error!(
                stage = "notes_dir",
                error_kind = "NotesDirNotADirectory",
                command,
                "notes_dir resolution conflicted with a non-dir entry"
            );
            not_a_directory
        }
        other => {
            let io_kind = from_io_error_kind(other);
            tracing::error!(
                stage = "notes_dir",
                error_kind = "Io",
                io_failure_kind = ?io_kind,
                command,
                "notes_dir resolution failed"
            );
            io(io_kind)
        }
    }
}

/// The same resolution failure for a command whose enum has no structural arm
/// (`note_set_field` reports every failure as `Io`).
fn map_notes_dir_io<E>(
    error: std::io::Error,
    command: &'static str,
    io: impl FnOnce(IoFailureKind) -> E,
) -> E {
    let io_kind = from_io_error_kind(error.kind());
    tracing::error!(
        stage = "notes_dir",
        error_kind = "Io",
        io_failure_kind = ?io_kind,
        command,
        "notes_dir resolution failed"
    );
    io(io_kind)
}

/// Create a new encrypted `.myn` note. See module-level docs for the
/// full pipeline narration.
///
/// Returns the canonical lowercase-hyphenated 36-char `NoteId` string
/// on success — the UI never produces a `NoteId`, only consumes one
/// returned by this command (see `decisions.md` 2026-05-07
/// "Note UUIDv7 backend-gen; UI never names the destination").
pub async fn note_create_from_host(
    host: &dyn HostCtx,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    plaintext: String,
    io: &dyn VaultIo,
) -> Result<String, NoteCreateError> {
    // First-line Plaintext-IPC wrap (`src-tauri/AGENTS.md`): the index needs
    // the body AFTER the core consumes its own copy, so bound this retained
    // copy to a `Zeroizing` wrapper — it wipes on every early-return and at
    // function exit (after the post-write `upsert`) rather than lingering as a
    // plain `String` across the `.await`. The core takes a fresh plain clone
    // and re-wraps it first-line.
    let plaintext = Zeroizing::new(plaintext);
    // Resolve `<vault>/notes/` (lazy `create_dir_all`); map both
    // `NotADirectory` and `AlreadyExists` to the structural defensive
    // variant per the accept-list pinned in `paths::notes_dir_under`'s
    // tests.
    let notes_dir = paths::notes_dir_for_host_io(host, io, state.active_vault_id().await)
        .await
        .map_err(|e| {
            map_notes_dir_error(
                e,
                "note_create",
                NoteCreateError::NotesDirNotADirectory,
                |io_error_kind| NoteCreateError::Io { io_error_kind },
            )
        })?;
    // MYND-29 Task 4: incremental in-RAM index update — index after a
    // successful write so the new note is searchable in-session without a
    // rebuild. Title is best-effort H1; body is the full plaintext. (The
    // index is plaintext-derived RAM; the lock path clears it — Task 8.)
    let result = note_create_with_dir(notes_dir, state, (*plaintext).clone(), io, host).await;
    if let Ok(id) = &result {
        let title = resolve_note_title(plaintext.as_bytes()).unwrap_or_default();
        // MYND-448a: the note body is indexed UNFOLDED; each embedded attachment
        // is indexed as its OWN doc (`index_note_attachments`) so an
        // attachment-content hit surfaces as a distinct result, not folded into
        // the note.
        // SF5 (MYND-502): a `kind: drawing` body is Excalidraw scene JSON, not
        // markdown — index its projected text elements, never the raw JSON
        // (SYNC-4 body-only guard) and never scan it for attachment docs. An
        // empty/malformed scene → title-only.
        if is_drawing(plaintext.as_bytes()) {
            let body = project_drawing_text(plaintext.as_bytes()).unwrap_or_default();
            hooks.search_upsert(id, &title, &body);
        } else {
            hooks.search_upsert(id, &title, &plaintext);
            hooks
                .index_note_attachments(state, id, &title, &plaintext)
                .await;
        }
        // MYND-424: mark the sync loop dirty so the new note pushes (soft dep).
        hooks.bump_local_change();
        // The MCP change journal: every note write the vault sees appends its id
        // here so `vault_changes` reports UI, CLI and agent edits alike.
        crate::plugins::mcp::changes::record_change(id, "created", host.now_unix_millis());
    }
    result
}

/// IPC wrapper. Delegates; the name and payload the frontend sends are
/// unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn note_create<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    hooks: State<'_, crate::hooks::Hooks>,
    plaintext: String,
) -> Result<String, NoteCreateError> {
    note_create_from_host(
        &TauriHost::new(app),
        state.inner(),
        hooks.inner(),
        plaintext,
        &crate::vault_io::StdVaultIo,
    )
    .await
}

/// Inner — pure-and-testable helper. Tauri-aware path resolution is
/// the [`note_create`] caller's responsibility; this fn takes
/// `notes_dir` directly so tests exercise the full pipeline (slot
/// guard → AEAD → atomic_write) under a `ScopedTempDir` without
/// spinning up a Tauri runtime.
///
/// Mirrors the `vault_unlock::commands::unlock_with_path` shape.
pub async fn note_create_with_dir(
    notes_dir: PathBuf,
    state: &VaultRuntimeState,
    plaintext: String,
    io: &dyn VaultIo,
    host: &dyn HostCtx,
) -> Result<String, NoteCreateError> {
    // First non-doc statement: bound the lifetime of plaintext bytes
    // to a `Zeroizing<String>` wrapper. Every early-return path drops
    // the wrapper and zeroes the bytes (see
    // `src-tauri/AGENTS.md` "Secret-handling logging discipline").
    let plaintext = Zeroizing::new(plaintext);

    // Acquire the slot read guard and HOLD it across spawn_blocking +
    // atomic_write. `tokio::sync::RwLock`'s fair queueing makes
    // `vault_lock`'s subsequent write-lock request wait for this guard
    // to drop, so an in-flight `note_create` cannot race with
    // `vault_lock` taking the slot mid-write (`decisions.md` 2026-05-07
    // "Note AEAD ops"). The guard drops at the function-exit `drop(slot)`
    // below — or any early-return on its way out.
    let slot = state.slot_read_active().await;
    let (items_key, items_key_id) = match &*slot {
        Slot::Unlocked(uv) => (uv.items_key.clone(), uv.items_key_id),
        Slot::Empty | Slot::Recovering { .. } | Slot::ImportSource { .. } => {
            tracing::debug!(
                stage = "slot_check",
                outcome = "vault_locked",
                "note_create rejected: slot is not Unlocked"
            );
            return Err(NoteCreateError::VaultNotUnlocked);
        }
    };
    tracing::debug!(stage = "slot_check", outcome = "vault_unlocked");

    // Mint NoteId server-side — UI never produces this.
    let note_id = NoteId::new_v7();
    let note_uuid_bytes = *note_id.as_uuid().as_bytes();

    // The new note's seal format follows the vault's generation: a migrated
    // (v0.2 / `NTV5`) vault writes `NC05` — the CRDT format the migration
    // produced and that `note_read`/`note_update` dispatch on — so new content
    // gets the Automerge merge the migration exists to enable rather than
    // reverting to the `MY01` keep-both model (a resting mixed state §10.4.1
    // rule 2 forbids). The unlocked slot carries no `MetaVersion`, so read it
    // from `vault.meta` the same per-op way prefs/themes/dictionary/attachments
    // do; an absent/unreadable meta falls back to v0.1 (the pre-migration
    // default), so a test fixture with no `vault.meta` keeps writing `MY01`.
    let is_v0_2 = match notes_dir.parent() {
        Some(vault_root) => match io.read(&vault_root.join("vault.meta")).await {
            Ok(bytes) => protocol::meta_version_of(&bytes) == Some(protocol::MetaVersion::V0_2),
            Err(_) => false,
        },
        None => false,
    };
    // The Automerge actor for an NC05 note: this device's stable identity
    // (`SYNC-42`), derived from the persisted `device_id`, falling back to a fresh
    // CSPRNG actor when the vault has no device identity (never enrolled /
    // local-only). Resolved here so a getrandom failure surfaces before the
    // blocking hop, and so the note is attributed to the device that created it.
    let actor = if is_v0_2 {
        let device_id = match notes_dir.parent() {
            Some(vault_root) => {
                // The ONE device-actor read (myne-md/myne#958): the vault's enrolment
                // id, else the person credential's, so a person-born vault attributes
                // its notes instead of drawing a new actor for every save.
                crate::plugins::sync::device_actor::durable_device_id(host, io, vault_root).await
            }
            None => None,
        };
        match crate::plugins::sync::crdt_doc::note_actor_bytes(device_id) {
            Ok(a) => a,
            Err(_) => {
                tracing::error!(
                    stage = "encode",
                    error_kind = "JoinFailure",
                    "note_create failed to derive an NC05 actor id for this device"
                );
                return Err(NoteCreateError::JoinFailure);
            }
        }
    } else {
        [0u8; 16]
    };

    // AEAD on a background thread. `Zeroizing<String>` and
    // `Zeroizing<[u8; 32]>` move into the closure; both drop and zero
    // their bytes on closure exit. The slot read guard remains in the
    // outer task across this `.await` — its lifetime is bounded by
    // `state`, not the closure. The note's content timestamp (`now_millis`) is
    // pre-read so the NC05 branch need not move `host` across the hop.
    let started_ms = host.monotonic_millis();
    let now_millis = host.now_unix_millis();
    let blob_result = crate::task::run_blocking(move || {
        if is_v0_2 {
            let save = crate::plugins::notes::crdt::encode_note_at_millis(
                plaintext.as_str(),
                &actor,
                now_millis,
            );
            protocol::encode_crdt_note_blob(&items_key, &items_key_id, &note_uuid_bytes, &save)
        } else {
            encode_new_note(
                &items_key,
                &items_key_id,
                &note_uuid_bytes,
                plaintext.as_bytes(),
            )
        }
    })
    .await;
    let duration_ms = host.monotonic_millis().saturating_sub(started_ms);

    let blob = match blob_result {
        Err(_join_err) => {
            tracing::error!(
                stage = "spawn_blocking_join",
                error_kind = "JoinFailure",
                "note_create encode panicked or runtime shutdown"
            );
            return Err(NoteCreateError::JoinFailure);
        }
        Ok(Err(ProtocolError::PlaintextTooLarge)) => {
            tracing::debug!(
                stage = "encode",
                error_kind = "PlaintextTooLarge",
                "note_create rejected: plaintext exceeds MAX_PLAINTEXT_LEN"
            );
            return Err(NoteCreateError::PlaintextTooLarge);
        }
        Ok(Err(_other_protocol_err)) => {
            // v0.1 fixed parameters make AEAD seal failure
            // unreachable: `items_key` is 32 bytes by type, nonces are
            // 24 bytes from `getrandom`, AAD widths are compile-time
            // const, plaintext boundary already passed. If this fires,
            // it's a v0.1 invariant violation; surface as JoinFailure
            // (panic-equivalent semantic) and let the user retry.
            tracing::error!(
                stage = "encode",
                error_kind = "JoinFailure",
                "note_create encode_new_note returned an unreachable ProtocolError under v0.1 fixed params"
            );
            return Err(NoteCreateError::JoinFailure);
        }
        Ok(Ok(blob)) => blob,
    };
    tracing::debug!(
        stage = "encode",
        duration_ms = duration_ms,
        "note_create AEAD seal succeeded"
    );

    // Atomic write with create-only semantic. The defensive
    // `replace=false` guarantees `<dest>` did not exist; backend-gen
    // UUIDv7 collision is astronomically improbable so the canary
    // never fires in normal flow.
    let dest = notes_dir.join(format!("{}.myn", note_id.as_uuid()));
    // Create-only through the IO seam. `WriteOpts::create_new()` carries the
    // `replace = false` semantic the old `atomic_write` call had.
    //
    // **The `AlreadyExists` / `NotADirectory` distinctions are recovered by
    // ASKING, not by widening the seam's error vocabulary.** `IoFailureKind` is
    // a closed four-variant enum that crosses the IPC boundary and is matched
    // exhaustively in TypeScript (`src/lib/stage.ts`), so a fifth variant would
    // be a two-language change to every consumer — to express two conditions
    // that are cheaply *observable* on an already-failing path. One `exists`
    // call answers both:
    //
    //   dest exists            -> the UUIDv7-collision canary (`NoteAlreadyExists`)
    //   parent does not exist  -> the notes dir is missing or not a directory
    //
    // Same shape as `note_list`'s `NotesDirNotADirectory` recovery. The cost is
    // one extra call, only when the write already failed; the alternative cost
    // was a serialized-enum change reaching `src/types/`.
    if let Err(io_error_kind) = io.write(&dest, &blob, WriteOpts::create_new()).await {
        let mapped = if io.exists(&dest).await.unwrap_or(false) {
            NoteCreateError::NoteAlreadyExists
        } else if !io.is_dir(&notes_dir).await.unwrap_or(true) {
            NoteCreateError::NotesDirNotADirectory
        } else {
            NoteCreateError::Io { io_error_kind }
        };
        tracing::error!(
            stage = "atomic_write",
            error_kind = note_create_error_kind(&mapped),
            "note_create atomic_write failed"
        );
        return Err(mapped);
    }

    // Explicit drop — make the lock-release point visible to readers
    // (the implicit end-of-fn drop would do the same). After this
    // line, `vault_lock`'s queued write-lock request can proceed.
    drop(slot);

    tracing::debug!(stage = "success", event = "note_created");
    Ok(note_id.as_uuid().to_string())
}

/// Static-string label for [`NoteCreateError`] variants — emitted via
/// `tracing` without crossing the IPC boundary. Mirrors the
/// `vault_unlock`'s `protocol_error_kind` discipline (see
/// `src-tauri/AGENTS.md` "Secret-handling logging discipline" closed-
/// enum mapping rule). A new variant compile-fails this match, so
/// drift between the public enum and the tracing label is structurally
/// caught.
pub fn note_create_error_kind(e: &NoteCreateError) -> &'static str {
    match e {
        NoteCreateError::VaultNotUnlocked => "VaultNotUnlocked",
        NoteCreateError::NoteAlreadyExists => "NoteAlreadyExists",
        NoteCreateError::PlaintextTooLarge => "PlaintextTooLarge",
        NoteCreateError::NotesDirNotADirectory => "NotesDirNotADirectory",
        NoteCreateError::Io { .. } => "Io",
        NoteCreateError::JoinFailure => "JoinFailure",
    }
}

/// Read + AEAD-decrypt an existing `.myn` note by [`NoteId`] string.
///
/// Returns the canonical UTF-8 markdown plaintext on success. UI never
/// produces `NoteId` values — only consumes ones returned by
/// [`note_create`]; this command's strict-parse step
/// ([`NoteId::parse`]) doubly enforces that contract for any UI that
/// hands back an unexpected string (`InvalidNoteId` is a bug-canary
/// per `decisions.md` 2026-05-07).
///
/// Failure modes (closed-enum surface, `decisions.md` 2026-04-26
/// unlock-error-discipline pattern):
/// - `InvalidNoteId` — strict parse rejected (sub-cause via tracing).
/// - `VaultNotUnlocked` — slot is `Empty` or `Recovering`.
/// - `NoteNotFound` — file at `<vault>/notes/<note_id>.myn` missing.
/// - `Io` — other filesystem failure.
/// - `CannotDecrypt` — AEAD-tag failure on `decode_note` (non-
///   distinguishing per `protocol.md` §6.4; codec emits its own
///   sub-cause via `tracing`).
/// - `InvalidPlaintextEncoding` — AEAD passed but plaintext is not
///   valid UTF-8 (structural-corruption / foreign-writer suspicion;
///   distinct from `CannotDecrypt`).
/// - `JoinFailure` — `spawn_blocking` panic / runtime shutdown.
pub async fn note_read_from_host(
    host: &dyn HostCtx,
    state: &VaultRuntimeState,
    note_id: String,
    io: &dyn VaultIo,
) -> Result<String, NoteReadError> {
    let notes_dir = paths::notes_dir_for_host_io(host, io, state.active_vault_id().await)
        .await
        .map_err(|e| {
            map_notes_dir_error(
                e,
                "note_read",
                NoteReadError::NotesDirNotADirectory,
                |io_error_kind| NoteReadError::Io { io_error_kind },
            )
        })?;
    note_read_with_dir(notes_dir, state, note_id, io, host).await
}

/// IPC wrapper. Delegates; the name and payload the frontend sends are
/// unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn note_read<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    note_id: String,
) -> Result<String, NoteReadError> {
    note_read_from_host(
        &TauriHost::new(app),
        state.inner(),
        note_id,
        &crate::vault_io::StdVaultIo,
    )
    .await
}

/// Decrypt one `.myn` blob to its UTF-8 markdown, accepting BOTH note
/// generations (`MY01` and `NC05`), with the command layer's error mapping.
///
/// The single decode, shared with `note_read`: a second copy of the NC05/MY01
/// branch is where the two would drift, and a drift here would make a note
/// readable alone but blank in the list.
///
/// Runs on the blocking pool: `AutoCommit::load` is CPU-bound and a CRDT
/// note's `save()` grows with its edit history.
fn decode_read_blob(
    blob: Vec<u8>,
    note_uuid_bytes: [u8; protocol::blob::NOTE_UUID_LEN],
    items_key: Zeroizing<[u8; protocol::AEAD_KEY_LEN]>,
    items_key_id: [u8; protocol::blob::ITEMS_KEY_ID_LEN],
) -> Result<String, NoteReadError> {
    // NC05 dispatch: a migrated CRDT note decodes through the single-`Text`
    // Automerge bridge, not the `MY01` codec. Branch on the cleartext magic
    // BEFORE the `MY01` decode.
    if crate::plugins::notes::crdt::is_nc05_blob(&blob) {
        use crate::plugins::notes::crdt::DecodeNoteBlobError;
        return match crate::plugins::notes::crdt::decode_note_blob(
            &blob,
            &note_uuid_bytes,
            &items_key,
            &items_key_id,
        ) {
            // Same non-distinguishing §6.4 collapse as the `MY01` arm: the
            // codec logged the sub-cause; the IPC surface sees only
            // `CannotDecrypt`.
            Err(DecodeNoteBlobError::CannotDecrypt) => {
                tracing::debug!(
                    stage = "decode",
                    outcome = "cannot_decrypt",
                    "note read: NC05 decode returned CannotDecrypt"
                );
                Err(NoteReadError::CannotDecrypt)
            }
            // The AEAD opened but the payload was not a well-formed
            // single-`Text` document — structural corruption, the CRDT
            // analogue of a non-UTF-8 `MY01` plaintext.
            Err(DecodeNoteBlobError::Malformed) => {
                tracing::error!(
                    stage = "decode",
                    error_kind = "InvalidPlaintextEncoding",
                    "note read: NC05 payload was not a valid single-Text document"
                );
                Err(NoteReadError::InvalidPlaintextEncoding)
            }
            Ok(markdown) => Ok(markdown),
        };
    }

    let decrypted = decode_note(&blob, &note_uuid_bytes, &items_key, &items_key_id).map_err(
        |_: DecryptError| {
            // The codec emitted its sub-cause via
            // `tracing::debug!(stage = ?cause, ...)` from inside
            // `decode_note`; the host adds a parallel non-distinguishing
            // event without re-introducing the distinguisher at the IPC
            // boundary (`protocol.md` §6.4 preserved).
            tracing::debug!(
                stage = "decode",
                outcome = "cannot_decrypt",
                "note read: decode_note returned CannotDecrypt"
            );
            NoteReadError::CannotDecrypt
        },
    )?;

    // UTF-8 boundary at the command layer (codec stays content_type-agnostic
    // per the Q4 grilling decision). The intermediate `to_vec()` allocation
    // is non-Zeroizing — accepted under the V8-leak-dominance argument in
    // `decisions.md` 2026-05-07: V8-side retention strictly dominates this
    // Rust-side window. The original plaintext bytes inside `decrypted`
    // (`Zeroizing<Vec<u8>>`) wipe on `decrypted`'s drop.
    let utf8_check = String::from_utf8(decrypted.plaintext().to_vec());
    drop(decrypted);
    utf8_check.map_err(|_| {
        tracing::error!(
            stage = "utf8_check",
            error_kind = "InvalidPlaintextEncoding",
            "note read: post-AEAD plaintext is not valid UTF-8 — structural corruption suspected"
        );
        NoteReadError::InvalidPlaintextEncoding
    })
}

/// Inner — pure-and-testable helper. Mirror of [`note_create_with_dir`].
pub async fn note_read_with_dir(
    notes_dir: PathBuf,
    state: &VaultRuntimeState,
    note_id: String,
    io: &dyn VaultIo,
    host: &dyn HostCtx,
) -> Result<String, NoteReadError> {
    // Strict-parse FIRST — before any path concatenation. Sub-cause
    // emits to `tracing::debug!(stage = ?cause)` for ops debugging;
    // IPC sees only the single `InvalidNoteId` variant per
    // `decisions.md` 2026-05-07.
    let note_id = NoteId::parse(&note_id).map_err(|cause| {
        tracing::debug!(stage = ?cause, "note_read note_id strict-parse failed");
        NoteReadError::InvalidNoteId
    })?;
    tracing::debug!(stage = "note_id_parse", outcome = "ok");

    // Slot guard. Held across spawn_blocking + file read so vault_lock
    // waits for in-flight decrypts via `tokio::sync::RwLock` fair
    // queueing — same load-bearing pattern as `note_create_with_dir`.
    let slot = state.slot_read_active().await;
    let (items_key, items_key_id) = match &*slot {
        Slot::Unlocked(uv) => (uv.items_key.clone(), uv.items_key_id),
        Slot::Empty | Slot::Recovering { .. } | Slot::ImportSource { .. } => {
            tracing::debug!(
                stage = "slot_check",
                outcome = "vault_locked",
                "note_read rejected: slot is not Unlocked"
            );
            return Err(NoteReadError::VaultNotUnlocked);
        }
    };
    tracing::debug!(stage = "slot_check", outcome = "vault_unlocked");

    let path = notes_dir.join(format!("{}.myn", note_id.as_uuid()));
    let note_uuid_bytes = *note_id.as_uuid().as_bytes();

    // File read AND AEAD decrypt run together inside spawn_blocking —
    // `std::fs::read` is synchronous and reads up to ~16 MiB on a
    // 16 MiB-cap blob; running it on the async runtime thread would
    // block all other tokio tasks for the read window. Bundling read +
    // decode keeps both blocking ops on the worker thread; the slot
    // read guard remains in the outer task and the fair-queue
    // semantics for `vault_lock` are preserved.
    let started_ms = host.monotonic_millis();
    // The blob read moved OUT of `run_blocking` and onto the IO seam (task 13).
    // The comment above still holds for the half that stayed: the AEAD decode is
    // CPU-bound and belongs on the blocking pool. The read does not — the seam's
    // native arm dispatches its own, and the wasm arm's read is genuinely async.
    //
    // The slot read guard is still held across both, so `vault_lock`'s queued
    // write-lock request continues to wait for an in-flight decrypt.
    let blob = match io.read(&path).await {
        Ok(bytes) => bytes,
        Err(IoFailureKind::NotFound) => {
            tracing::error!(
                stage = "read_blob",
                error_kind = "NoteNotFound",
                "note_read blob read failed"
            );
            return Err(NoteReadError::NoteNotFound);
        }
        Err(io_error_kind) => {
            tracing::error!(
                stage = "read_blob",
                error_kind = "Io",
                "note_read blob read failed"
            );
            return Err(NoteReadError::Io { io_error_kind });
        }
    };

    // NC05 dispatch (automerge-sync-migration): a migrated CRDT note decodes
    // through the single-`Text` Automerge bridge, not the `MY01` codec. The
    // branch lives in `decode_read_blob` so `note_read_batch` decodes exactly
    // the same way; the AEAD + automerge `load()` stays on the blocking pool
    // (a CRDT note's `save()` grows with edit history).
    let join_result = crate::task::run_blocking(move || {
        decode_read_blob(blob, note_uuid_bytes, items_key, items_key_id)
    })
    .await;
    let duration_ms = host.monotonic_millis().saturating_sub(started_ms);

    let plaintext = match join_result {
        Err(_join_err) => {
            tracing::error!(
                stage = "spawn_blocking_join",
                error_kind = "JoinFailure",
                "note_read read+decode panicked or runtime shutdown"
            );
            return Err(NoteReadError::JoinFailure);
        }
        Ok(Err(e)) => return Err(e),
        Ok(Ok(plaintext)) => plaintext,
    };
    tracing::debug!(
        stage = "decode",
        duration_ms = duration_ms,
        "note_read read + AEAD verification + decrypt succeeded"
    );

    drop(slot);

    tracing::debug!(stage = "success", event = "note_read");
    Ok(plaintext)
}

/// Per-call ceiling for [`note_read_batch`]: one IPC call for a vault well past
/// the owner's 396 notes, with a response still under a few megabytes. A larger
/// vault chunks at this value; the caller owns the chunking, as with
/// `note_titles_batch`.
pub const NOTE_READ_BATCH_CAP: usize = 512;

/// Items one batch keeps in flight on native. Each is one file read plus one
/// blocking Automerge decode, so eight keeps the blocking pool busy without
/// turning a 512-item chunk into a thread burst.
#[cfg(not(target_arch = "wasm32"))]
pub const NOTE_READ_BATCH_CONCURRENCY: usize = 8;

/// Read and decrypt a set of notes in one command, preserving input order.
///
/// The mobile unlock path. One `note_read` per note is one WebView IPC round
/// trip, so a 400-note vault paid 400 of them before the list could paint.
///
/// Per-item failures stay at their own index as [`NoteReadError`]; a single
/// unreadable note must not blank the other 511. The outer error covers only
/// the conditions that stop the call before any item is read.
pub async fn note_read_batch_from_host(
    host: &dyn HostCtx,
    state: &VaultRuntimeState,
    ids: Vec<String>,
    io: &dyn VaultIo,
) -> Result<Vec<Result<String, NoteReadError>>, NoteReadBatchError> {
    if ids.len() > NOTE_READ_BATCH_CAP {
        tracing::warn!(
            stage = "cap_check",
            requested = ids.len(),
            cap = NOTE_READ_BATCH_CAP,
            "note_read_batch rejected: input exceeds per-call cap"
        );
        return Err(NoteReadBatchError::BatchTooLarge {
            cap: NOTE_READ_BATCH_CAP,
        });
    }
    let notes_dir = paths::notes_dir_for_host_io(host, io, state.active_vault_id().await)
        .await
        .map_err(|e| {
            map_notes_dir_error(
                e,
                "note_read_batch",
                NoteReadBatchError::NotesDirNotADirectory,
                |io_error_kind| NoteReadBatchError::Io { io_error_kind },
            )
        })?;
    note_read_batch_with_dir(notes_dir, state, ids, io).await
}

/// IPC wrapper. Delegates; the command name and payload the WebView sends are
/// the contract.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn note_read_batch<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    ids: Vec<String>,
) -> Result<Vec<Result<String, NoteReadError>>, NoteReadBatchError> {
    note_read_batch_from_host(
        &TauriHost::new(app),
        state.inner(),
        ids,
        &crate::vault_io::StdVaultIo,
    )
    .await
}

/// Inner — pure-and-testable helper. Holds the slot read guard across the
/// whole batch, so `vault_lock` waits for the in-flight decrypts through the
/// same fair-queue rule as `note_read_with_dir`.
pub async fn note_read_batch_with_dir(
    notes_dir: PathBuf,
    state: &VaultRuntimeState,
    ids: Vec<String>,
    io: &dyn VaultIo,
) -> Result<Vec<Result<String, NoteReadError>>, NoteReadBatchError> {
    let slot = state.slot_read_active().await;
    let (items_key, items_key_id) = match &*slot {
        Slot::Unlocked(uv) => (uv.items_key.clone(), uv.items_key_id),
        Slot::Empty | Slot::Recovering { .. } | Slot::ImportSource { .. } => {
            tracing::debug!(
                stage = "slot_check",
                outcome = "vault_locked",
                "note_read_batch rejected: slot is not Unlocked"
            );
            return Err(NoteReadBatchError::VaultNotUnlocked);
        }
    };
    let results = batch_read_notes(&notes_dir, ids, &items_key, &items_key_id, io).await;
    drop(slot);
    let ok_count = results.iter().filter(|r| r.is_ok()).count();
    tracing::debug!(
        stage = "success",
        event = "note_read_batched",
        count = results.len(),
        ok_count = ok_count,
        "note_read_batch completed"
    );
    Ok(results)
}

/// Per-item work for one batch, bounded-parallel on native and sequential on
/// wasm (one thread, exclusive OPFS handles).
async fn batch_read_notes(
    notes_dir: &std::path::Path,
    ids: Vec<String>,
    items_key: &Zeroizing<[u8; protocol::AEAD_KEY_LEN]>,
    items_key_id: &[u8; protocol::blob::ITEMS_KEY_ID_LEN],
    io: &dyn crate::vault_io::VaultIo,
) -> Vec<Result<String, NoteReadError>> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        use futures_util::stream::{self, StreamExt};
        stream::iter(ids)
            .map(|id_str| async move {
                read_and_decode_note(notes_dir, id_str, items_key, items_key_id, io).await
            })
            .buffered(NOTE_READ_BATCH_CONCURRENCY)
            .collect()
            .await
    }

    #[cfg(target_arch = "wasm32")]
    {
        let mut results = Vec::with_capacity(ids.len());
        for id_str in ids {
            results
                .push(read_and_decode_note(notes_dir, id_str, items_key, items_key_id, io).await);
        }
        results
    }
}

/// One batch item: parse the id, read its blob, decode on the blocking pool.
async fn read_and_decode_note(
    notes_dir: &std::path::Path,
    id_str: String,
    items_key: &Zeroizing<[u8; protocol::AEAD_KEY_LEN]>,
    items_key_id: &[u8; protocol::blob::ITEMS_KEY_ID_LEN],
    io: &dyn crate::vault_io::VaultIo,
) -> Result<String, NoteReadError> {
    let note_id = NoteId::parse(&id_str).map_err(|cause| {
        tracing::debug!(stage = ?cause, "note_read_batch note_id strict-parse failed");
        NoteReadError::InvalidNoteId
    })?;
    let path = notes_dir.join(format!("{}.myn", note_id.as_uuid()));
    let blob = match io.read(&path).await {
        Ok(bytes) => bytes,
        Err(IoFailureKind::NotFound) => return Err(NoteReadError::NoteNotFound),
        Err(io_error_kind) => return Err(NoteReadError::Io { io_error_kind }),
    };
    let note_uuid_bytes = *note_id.as_uuid().as_bytes();
    let items_key = items_key.clone();
    let items_key_id = *items_key_id;
    match crate::task::run_blocking(move || {
        decode_read_blob(blob, note_uuid_bytes, items_key, items_key_id)
    })
    .await
    {
        Ok(res) => res,
        Err(_join_err) => {
            tracing::error!(
                stage = "spawn_blocking_join",
                error_kind = "JoinFailure",
                "note_read_batch per-item task panicked or runtime shutdown"
            );
            Err(NoteReadError::JoinFailure)
        }
    }
}

/// Static-string label for [`NoteReadError`] variants — same
/// discipline as [`note_create_error_kind`].
pub fn note_read_error_kind(e: &NoteReadError) -> &'static str {
    match e {
        NoteReadError::NoteNotFound => "NoteNotFound",
        NoteReadError::InvalidNoteId => "InvalidNoteId",
        NoteReadError::VaultNotUnlocked => "VaultNotUnlocked",
        NoteReadError::CannotDecrypt => "CannotDecrypt",
        NoteReadError::InvalidPlaintextEncoding => "InvalidPlaintextEncoding",
        NoteReadError::NotesDirNotADirectory => "NotesDirNotADirectory",
        NoteReadError::Io { .. } => "Io",
        NoteReadError::JoinFailure => "JoinFailure",
    }
}

/// In-process serializer for every note-blob WRITE that must be atomic with
/// respect to its own read (read → decode → guard → re-encode → write). There
/// are **three** such writers, and the list is the contract:
///
/// 1. [`note_update_with_dir`] — one note, expected-base guarded;
/// 2. `sync::orchestrator::apply_pulled_note_blob` — one note, nonce guarded;
/// 3. [`note_write_batch_with_dir`] — N notes under the §8.3 transaction, with
///    no per-note guard at all (myne#302). Its read and its publish are
///    separated by the whole encode pipeline, so it is the writer with the
///    widest window and the one with the least to fall back on.
///
/// Without the lock these interleave and a guard's decision goes stale between
/// its check and its write — or, for the batch, a concurrent write lands inside
/// the window and is overwritten by a body re-encoded from the plaintext that
/// preceded it, with no conflict, no `BaseMismatch` and a sync baseline that
/// now names a version disk does not hold.
///
/// `OnceLock<Mutex<()>>`, lazily initialized — same shape as
/// `attachments::commands::catalog_write_mutex` / prefs `write_mutex`.
/// Review invariant: NEVER held across network I/O (the orchestrator locks
/// per-blob, download outside the lock).
pub(crate) fn notes_write_mutex() -> &'static Mutex<()> {
    static M: OnceLock<Mutex<()>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(()))
}

/// Strict 64-hex → 32-byte parse for the expected-base hash. `None` on any
/// malformation — the only writer is our own autosave hook, so a bad value is
/// a frontend bug; the caller logs the canary and skips the guard (fail-open
/// to legacy overwrite beats manufacturing a spurious conflict from a bug).
///
/// Strict now means STRICT (`protocol::hex::decode_lower`): the doc above
/// always said so, but the body accepted uppercase `A`–`F` through
/// `is_ascii_hexdigit` and the idea that one hash had two spellings is exactly
/// the divergence R1.2 removed.
pub(crate) fn parse_base_hash_hex(s: &str) -> Option<[u8; 32]> {
    protocol::hex::decode_lower(s)
}

/// Update an existing encrypted `.myn` note in place. See module-level
/// docs for the broader pipeline narration.
///
/// **Pipeline:**
/// 1. First-line `Zeroizing::new(plaintext)` Plaintext-IPC discipline.
/// 2. Strict [`NoteId::parse`] — UI bug-canary; sub-cause via tracing.
/// 3. Slot read guard + `Slot::Unlocked(uv)` match (clone `items_key`
///    + `items_key_id` into Zeroizing wrappers; reject `Empty` /
///      `Recovering` as `VaultNotUnlocked`). Guard held across
///      `spawn_blocking + atomic_write` so `vault_lock` fair-queues per
///      `decisions.md` 2026-05-07 "Note AEAD ops".
/// 4. `spawn_blocking { std::fs::read → decode_note → encode_update }`
///    — `encode_update` consumes the [`protocol::DecryptedNote`] handle
///    (typestate "one decode, one update"); fresh `content_nonce` is
///    generated internally by the convenience wrapper; bytes 0..47+N
///    of the new blob are byte-identical to the previous blob per
///    `protocol.md` §6.3.
/// 5. `atomic_write(replace=true)` — `decisions.md` 2026-05-07
///    `atomic_write` durability + `replace:bool` parameter pin.
/// 6. Drop guard, emit `event = "note_updated"`.
///
/// **Failure mapping** (closed-enum, drift-free MYND-26 mirror per
/// `decisions.md` 2026-05-07 "`note_update` error surface"):
/// - `InvalidNoteId` — strict parse rejected (sub-cause via tracing).
/// - `VaultNotUnlocked` — slot is `Empty` or `Recovering`.
/// - `NoteNotFound` — `<vault>/notes/<id>.myn` missing during read
///   (autosave-after-delete race signal; q1 decision keeps this
///   distinct from `CannotDecrypt`).
/// - `CannotDecrypt` — AEAD-tag failure on `decode_note`; non-
///   distinguishing per `protocol.md` §6.4.
/// - `PlaintextTooLarge` — `protocol::ProtocolError::PlaintextTooLarge`
///   from `encode_update`; cap is sole canonical enforcement in the
///   protocol crate (no host-side pre-check).
/// - `NotesDirNotADirectory` — `<vault>/notes` is a regular file
///   (defensive bug-canary parallel to MYND-26).
/// - `Io` — residual filesystem failure.
/// - `JoinFailure` — `spawn_blocking` panic / runtime shutdown,
///   absorbing v0.1-unreachable `ProtocolError::Csprng` /
///   `ProtocolError::AeadFailure` paths defensively.
// Eight arguments (host, state, hooks, note id, plaintext, expected base, io, live
// registry), the three-layer core command shape plus the single-writer registry,
// the same count every `*_from_host` in this tree already runs at.
#[allow(clippy::too_many_arguments)]
pub async fn note_update_from_host(
    host: &dyn HostCtx,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    note_id: String,
    plaintext: String,
    expected_base_hash_hex: Option<String>,
    io: &dyn VaultIo,
    registry: &crate::plugins::live::LiveSessionRegistry,
) -> Result<(), NoteUpdateError> {
    // Single-writer refusal (`SYNC-33`, `collab-editor-bridge`): while a live
    // co-editing session owns this note it IS the only durable writer, so a
    // stateless save is refused rather than racing the session's persistence.
    // Checked before any work; nothing is written.
    if registry.is_note_open(&note_id) {
        tracing::debug!(
            stage = "live_session",
            outcome = "refused",
            "note_update refused: a live co-editing session owns this note"
        );
        return Err(NoteUpdateError::LiveSessionOpen);
    }
    // First-line Plaintext-IPC wrap (`src-tauri/AGENTS.md`): bound the
    // index-feeding copy to `Zeroizing` so it wipes on every early-return and
    // at function exit rather than lingering as a plain `String` across the
    // `.await`. The core takes a fresh plain clone and re-wraps it first-line.
    let plaintext = Zeroizing::new(plaintext);
    let notes_dir = paths::notes_dir_for_host_io(host, io, state.active_vault_id().await)
        .await
        .map_err(|e| {
            map_notes_dir_error(
                e,
                "note_update",
                NoteUpdateError::NotesDirNotADirectory,
                |io_error_kind| NoteUpdateError::Io { io_error_kind },
            )
        })?;
    // Expected-base guard input (§11.3 ms-race closure): strict-parse or skip.
    // A malformed value is a frontend bug — canary-trace + fail-open to the
    // legacy overwrite (never manufacture a spurious BaseMismatch from a bug).
    let expected_base_hash = match expected_base_hash_hex.as_deref() {
        None => None,
        Some(s) => match parse_base_hash_hex(s) {
            Some(h) => Some(h),
            None => {
                tracing::error!(
                    stage = "base_guard",
                    outcome = "malformed_hash",
                    "note_update expected_base_hash_hex failed strict parse — guard skipped"
                );
                None
            }
        },
    };
    // MYND-29 Task 4: re-index the edited note (replace semantics drop the
    // stale terms and add the new ones) after a successful write.
    let result = note_update_with_dir(
        notes_dir,
        state,
        hooks,
        note_id.clone(),
        (*plaintext).clone(),
        expected_base_hash,
        io,
        host,
    )
    .await;
    match result {
        Ok(outcome) => {
            // MYND-29: re-index the edited note after a successful write.
            // MYND-448a: note body indexed UNFOLDED; embedded attachments are
            // re-indexed as their own docs (dropping any no longer embedded).
            let title = resolve_note_title(plaintext.as_bytes()).unwrap_or_default();
            // A TOMBSTONE is a removal from the index, not a re-index of it
            // (test-audit #20). With sync configured, a permanent delete is not
            // an unlink — `deleteNoteRouted` writes a `deleted:` frontmatter
            // stamp through this very command, so a purge arrives here as an
            // ordinary update. Upserting it put the purged note's FULL BODY back
            // into the live BM25 index, where it stayed for the rest of the
            // session and was then sealed into `vault.search` at lock. The only
            // thing keeping it out of the palette was the sidebar cache's
            // `trashed:` predicate, and a tombstoned note has already left that
            // cache — so the predicate could not filter it and the note kept
            // answering searches until the next unlock's hydrate dropped it.
            //
            // `fm_deleted_value_strict` is the same strict reader the daily-note
            // matcher uses, so "is this deleted" has one answer in this crate.
            let fm_bytes = extract_title_slices(plaintext.as_bytes()).frontmatter_bytes;
            let tombstoned = fm_bytes.and_then(fm_deleted_value_strict).is_some();
            if tombstoned {
                hooks.search_remove(&note_id);
            } else if is_drawing(plaintext.as_bytes()) {
                let body = project_drawing_text(plaintext.as_bytes()).unwrap_or_default();
                hooks.search_upsert(&note_id, &title, &body);
            } else {
                hooks.search_upsert(&note_id, &title, &plaintext);
                hooks
                    .index_note_attachments(state, &note_id, &title, &plaintext)
                    .await;
            }
            // MYND-424: mark the sync loop dirty so the coalesced push fires
            // (soft dependency — a no-op when the sync plugin isn't registered).
            hooks.bump_local_change();
            crate::plugins::mcp::changes::record_change(
                &note_id,
                "updated",
                host.now_unix_millis(),
            );
            // myne-md/myne#839: a soft-trash or archive takes the note out of
            // the live tree exactly as a permanent delete does, so a detached
            // (pop-out) window holding it must reach the same terminal state.
            // Before this it did not: `trashNote`/`archiveNote` are ordinary
            // `note_update` writes and only the hard-delete path emitted
            // `notes://deleted`, so the pop-out stayed open and its next
            // autosave wrote its stale buffer back without the just-set
            // `trashed:`/`archived:` field, resurrecting the note the user had
            // removed. Emitting through `HostCtx` (not the desktop-only hooks)
            // means every client inherits the behaviour, and folding in the
            // `deleted:` tombstone closes the same gap for the routed permanent
            // delete, which also arrives here as a plain update. Payload is the
            // note id only, never plaintext, matching the hard-delete event.
            let removed_from_live_tree = tombstoned
                || fm_bytes.and_then(fm_trashed_value_strict).is_some()
                || fm_bytes.and_then(fm_archived_value_strict).is_some();
            if removed_from_live_tree {
                host.emit(
                    NOTES_DELETED_EVENT,
                    crate::host::EventPayload::Text(note_id.clone()),
                );
            }
            // SYNC-8: a best-effort snapshot failure is surfaced non-blockingly
            // (the note itself saved fine). The frontend shows it on the
            // save-status channel; the IPC return stays `Ok(())`.
            if outcome.snapshot_warning {
                hooks.emit_snapshot_write_failed(&note_id);
            }
            Ok(())
        }
        Err(e) => Err(e),
    }
}

/// IPC wrapper. Delegates; the name and payload the frontend sends are
/// unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn note_update<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    hooks: State<'_, crate::hooks::Hooks>,
    registry: State<'_, crate::plugins::live::LiveSessionRegistry>,
    note_id: String,
    plaintext: String,
    expected_base_hash_hex: Option<String>,
) -> Result<(), NoteUpdateError> {
    note_update_from_host(
        &TauriHost::new(app),
        state.inner(),
        hooks.inner(),
        note_id,
        plaintext,
        expected_base_hash_hex,
        &crate::vault_io::StdVaultIo,
        registry.inner(),
    )
    .await
}

/// Tauri event emitted (non-blocking) when a note saved successfully but its
/// best-effort pre-overwrite snapshot could not be written (SYNC-8). Payload is
/// the note id. The frontend surfaces this on the save-status channel; it never
/// blocks editing and never implies the live note was lost.
pub const SNAPSHOT_WRITE_FAILED_EVENT: &str = "snapshot://write-failed";

/// Tauri event emitted (non-blocking) when a note leaves the live tree: a hard
/// delete, a soft-trash, an archive, or the `deleted:` tombstone the routed
/// permanent delete writes (myne-md/myne#681; the soft-removal half is
/// myne-md/myne#839). Payload is the note id. A detached (pop-out) note window
/// holding that id shows the terminal "removed elsewhere" state instead of
/// autosaving its stale buffer back; every other window ignores an id it does not
/// hold. The change/rename reload path reuses the existing `sync://changed`
/// instead (removals are one-shot, so this needs its own event and is not the
/// autosave path).
pub const NOTES_DELETED_EVENT: &str = "notes://deleted";

/// Internal outcome of [`note_update_with_dir`] — carries a non-blocking
/// snapshot-failure signal out to the `note_update` wrapper without changing the
/// IPC contract (which stays `Result<(), NoteUpdateError>`).
#[derive(Debug, Default)]
pub struct NoteUpdateOutcome {
    /// True if the best-effort pre-overwrite snapshot could not be written. The
    /// note itself saved correctly.
    pub snapshot_warning: bool,
}

/// Inner — pure-and-testable helper. Mirror of
/// [`note_create_with_dir`] / [`note_read_with_dir`].
///
/// `expected_base_hash` (the §11.3 expected-base guard): when `Some`, the
/// SHA-256 of the CURRENT on-disk plaintext must equal it or the update is
/// rejected as [`NoteUpdateError::BaseMismatch`] with **no write, no snapshot,
/// no index touch** — a sync pull-apply advanced the note underneath the
/// editor and the caller resolves via local keep-both. `None` = legacy
/// last-write-wins (every non-autosave caller, snapshots restore, mobile).
// Clippy's arity limit (8/7), and it is pointing at something real rather than
// being noise: `io` and `host` now travel TOGETHER through every ported
// signature in this crate, which means they are one concept wearing two
// parameters.
//
// The right fix is a `Platform<'a> { io: &'a dyn VaultIo, host: &'a dyn HostCtx }`
// passed as a single argument — it would shorten every signature the port has
// touched, and it would make the pairing explicit instead of conventional.
// Deliberately NOT done inside this port: it is a wide mechanical change across
// work that is currently green and uncommitted, and bundling a refactor into a
// migration is how both become unreviewable.
//
// Recorded as debt with the fix named, so this `allow` is a decision rather
// than a silenced lint.
#[allow(
    clippy::too_many_arguments,
    reason = "seam pair; see the Platform struct note above"
)]
pub async fn note_update_with_dir(
    notes_dir: PathBuf,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    note_id: String,
    plaintext: String,
    expected_base_hash: Option<[u8; 32]>,
    io: &dyn VaultIo,
    host: &dyn HostCtx,
) -> Result<NoteUpdateOutcome, NoteUpdateError> {
    // Phase 1 — inputs: the Plaintext-IPC wrap (`src-tauri/AGENTS.md`), then the
    // strict id parse before any path concatenation.
    let plaintext = Zeroizing::new(plaintext);
    let note_id = update_note_id(&note_id)?;

    // Phase 2 — guards. The slot read guard is held across `spawn_blocking +
    // atomic_write`, so `vault_lock` fair-queues behind it (`decisions.md`
    // 2026-05-07 "Note AEAD ops").
    let slot = state.slot_read_active().await;
    let (items_key, items_key_id) = match &*slot {
        Slot::Unlocked(uv) => (uv.items_key.clone(), uv.items_key_id),
        Slot::Empty | Slot::Recovering { .. } | Slot::ImportSource { .. } => {
            tracing::debug!(
                stage = "slot_check",
                outcome = "vault_locked",
                "note_update rejected: slot is not Unlocked"
            );
            return Err(NoteUpdateError::VaultNotUnlocked);
        }
    };
    tracing::debug!(stage = "slot_check", outcome = "vault_unlocked");

    // Serialize against the sync pull-apply writer. Acquired AFTER the slot
    // guard — the only site taking both, so the slot→notes order cannot invert
    // (see `notes_write_mutex`). CPU-only under the lock.
    let notes_guard = notes_write_mutex().lock().await;

    // Phase 3 — plan: the path, the name bound into the AEAD, and the MYND-96
    // snapshot inputs (`vault_root` is the parent of `notes/`).
    let path = notes_dir.join(format!("{}.myn", note_id.as_uuid()));
    let note_uuid_bytes = *note_id.as_uuid().as_bytes();
    let note_uuid_str = note_id.as_uuid().to_string();
    let vault_root = notes_dir.parent().map(|p| p.to_path_buf());
    // The single wall-clock read, fed to the snapshot coalescing gate. A WALL
    // clock on purpose: the gate compares against a timestamp persisted in a
    // previous session, which a monotonic reading cannot be compared to, and
    // `SystemTime::now()` panics on wasm32 so it comes through the host seam.
    let now_ms = host.now_unix_millis();
    // This device's Automerge actor (`SYNC-42`), resolved here because the
    // blocking closure is `'static`. `None` keeps the document's inherited actor.
    let device_actor = match vault_root.as_deref() {
        Some(root) => crate::plugins::sync::device_actor::durable_device_id(host, io, root).await,
        None => None,
    };
    // Clone the `Arc` so the snapshot hook moves into the blocking closure.
    let hooks = hooks.clone();
    // The read IS inside the measured window: `duration_ms` spans read + decode +
    // encode, as before.
    let started_ms = host.monotonic_millis();

    // Phase 4 — read. On the IO seam and outside the blocking pool, as in
    // `note_read`: only decode and re-encode are CPU-hop work.
    let blob_bytes = read_update_blob(io, &path).await?;

    // Phase 5 — NC05 (automerge-sync-migration): a migrated CRDT note edits
    // through the single-`Text` bridge, NOT `MY01`'s `encode_update`, and per
    // ASM-12→B captures **no snapshot** — the change-graph *is* its history. The
    // arm returns, so its moves do not consume the `MY01` bindings below.
    if crate::plugins::notes::crdt::is_nc05_blob(&blob_bytes) {
        let joined = crate::task::run_blocking(move || {
            nc05_update_blob(
                blob_bytes,
                plaintext,
                expected_base_hash,
                device_actor,
                items_key,
                items_key_id,
                note_uuid_bytes,
                now_ms,
            )
        })
        .await;
        let duration_ms = host.monotonic_millis().saturating_sub(started_ms);
        let new_blob = join_note_update(joined, "note_update NC05")?;
        write_note_blob(io, &notes_dir, &path, &new_blob, "note_update NC05").await?;
        // Explicit drops: notes-write mutex first, then the slot guard.
        drop(notes_guard);
        drop(slot);
        tracing::debug!(
            stage = "success",
            event = "note_updated",
            note_type = "nc05",
            duration_ms = duration_ms,
        );
        // A CRDT note captures no snapshot → never a snapshot warning.
        return Ok(NoteUpdateOutcome {
            snapshot_warning: false,
        });
    }

    // Phase 6 — MY01: decode, base guard, re-encode and the pre-overwrite
    // snapshot, on the blocking pool.
    let joined = crate::task::run_blocking(move || {
        my01_update_blob(
            blob_bytes,
            plaintext,
            expected_base_hash,
            vault_root,
            note_uuid_str,
            now_ms,
            &hooks,
            items_key,
            items_key_id,
            note_uuid_bytes,
        )
    })
    .await;
    let duration_ms = host.monotonic_millis().saturating_sub(started_ms);
    let (new_blob, snapshot_warning) = join_note_update(joined, "note_update")?;
    tracing::debug!(
        stage = "encode_update",
        duration_ms = duration_ms,
        "note_update read + AEAD verify + re-encrypt succeeded"
    );

    // Phase 7 — commit, release, report. Bytes 0..47+N stay byte-identical to the
    // previous blob (`decisions.md` 2026-05-07 atomic_write).
    write_note_blob(io, &notes_dir, &path, &new_blob, "note_update").await?;

    // Explicit drops: notes-write mutex first, then the slot guard.
    drop(notes_guard);
    drop(slot);

    tracing::debug!(stage = "success", event = "note_updated");
    Ok(NoteUpdateOutcome { snapshot_warning })
}

// ── `note_update` phases ────────────────────────────────────────────────────
//
// The arms differ only in the codec (an Automerge whole-`Text` update or an AEAD
// re-seal). The §11.3 base guard, the blocking-hop mapping and the write tail
// were copied into both, so each is one helper now, taking the arm's log label
// so both keep the message they always had.

/// Strict [`NoteId`] parse — the UI bug-canary. The sub-cause rides
/// `tracing::debug!` only; the IPC error stays the coarse `InvalidNoteId`.
fn update_note_id(raw: &str) -> Result<NoteId, NoteUpdateError> {
    let note_id = NoteId::parse(raw).map_err(|cause| {
        tracing::debug!(stage = ?cause, "note_update note_id strict-parse failed");
        NoteUpdateError::InvalidNoteId
    })?;
    tracing::debug!(stage = "note_id_parse", outcome = "ok");
    Ok(note_id)
}

/// Read the current on-disk blob. `NotFound` is `NoteNotFound` (the
/// autosave-after-delete race, q1), everything else `Io`; both log first.
async fn read_update_blob(io: &dyn VaultIo, path: &Path) -> Result<Vec<u8>, NoteUpdateError> {
    match io.read(path).await {
        Ok(bytes) => Ok(bytes),
        Err(IoFailureKind::NotFound) => {
            tracing::error!(
                stage = "read_blob",
                error_kind = "NoteNotFound",
                "note_update blob read failed"
            );
            Err(NoteUpdateError::NoteNotFound)
        }
        Err(io_error_kind) => {
            tracing::error!(
                stage = "read_blob",
                error_kind = "Io",
                "note_update blob read failed"
            );
            Err(NoteUpdateError::Io { io_error_kind })
        }
    }
}

/// The §11.3 expected-base guard: the on-disk plaintext must still be the base
/// the caller edited from, or the update is refused with **no write, no snapshot,
/// no index touch**. Checked before the snapshot and the re-encode.
///
/// The hash VALUE is plaintext-derived and never logged (outcome only), and the
/// comparison is plain `==`: both sides are the same trust domain. `label` is the
/// arm's log name (`note_update` / `note_update NC05`).
fn check_expected_base(
    disk_plaintext: &[u8],
    expected: [u8; 32],
    label: &str,
) -> Result<(), NoteUpdateError> {
    use sha2::{Digest, Sha256};
    let disk_hash: [u8; 32] = Sha256::digest(disk_plaintext).into();
    if disk_hash != expected {
        tracing::debug!(
            stage = "base_guard",
            outcome = "mismatch",
            phase = label,
            "rejected: on-disk base advanced past the caller's declared base"
        );
        return Err(NoteUpdateError::BaseMismatch);
    }
    tracing::debug!(stage = "base_guard", outcome = "match");
    Ok(())
}

/// Map a blocking-hop outcome: a panicked or shut-down worker is `JoinFailure`,
/// a typed error passes through. `label` keeps each arm's log text.
fn join_note_update<T>(
    joined: Result<Result<T, NoteUpdateError>, crate::task::JoinError>,
    label: &str,
) -> Result<T, NoteUpdateError> {
    match joined {
        Err(_join_err) => {
            tracing::error!(
                stage = "spawn_blocking_join",
                error_kind = "JoinFailure",
                phase = label,
                "read+decode+encode panicked or runtime shutdown"
            );
            Err(NoteUpdateError::JoinFailure)
        }
        Ok(Err(e)) => Err(e),
        Ok(Ok(value)) => Ok(value),
    }
}

/// The shared write tail: commit one encrypted blob to `path`.
///
/// `WriteOpts::default()` is the `replace = true` semantic, and the native seam
/// delegates to the same `atomic_write`, so durability is unchanged.
/// `NotesDirNotADirectory` is recovered by asking, as in `note_create`: the seam's
/// closed vocabulary has no such variant and `is_dir` answers it directly.
async fn write_note_blob(
    io: &dyn VaultIo,
    notes_dir: &Path,
    path: &Path,
    blob: &[u8],
    label: &str,
) -> Result<(), NoteUpdateError> {
    if let Err(io_error_kind) = io.write(path, blob, WriteOpts::default()).await {
        let mapped = if !io.is_dir(notes_dir).await.unwrap_or(true) {
            NoteUpdateError::NotesDirNotADirectory
        } else {
            NoteUpdateError::Io { io_error_kind }
        };
        tracing::error!(
            stage = "atomic_write",
            error_kind = note_update_error_kind(&mapped),
            phase = label,
            "atomic_write failed"
        );
        return Err(mapped);
    }
    Ok(())
}

/// The `NC05` arm's CPU half (blocking pool): decode the Automerge document,
/// apply the base guard to the markdown it decodes to, re-encode a whole-`Text`
/// update that preserves change-graph ancestry.
///
/// The decode stays INSIDE the guard: with no declared base there is nothing to
/// compare, and a save must not pay for a decode it does not need.
///
/// Eight arguments is the set the inline closure this replaces captured.
#[allow(
    clippy::too_many_arguments,
    reason = "the blob, the plaintext, the guard input, the device actor and the seal triple; exactly the set the inline closure captured"
)]
fn nc05_update_blob(
    blob_bytes: Vec<u8>,
    plaintext: Zeroizing<String>,
    expected_base_hash: Option<[u8; 32]>,
    device_actor: Option<[u8; 16]>,
    items_key: Zeroizing<[u8; 32]>,
    items_key_id: [u8; 16],
    note_uuid_bytes: [u8; 16],
    now_ms: u64,
) -> Result<Vec<u8>, NoteUpdateError> {
    use crate::plugins::notes::crdt::{CrdtNoteOpError, DecodeNoteBlobError};
    if let Some(expected) = expected_base_hash {
        let base_md = crate::plugins::notes::crdt::decode_note_blob(
            &blob_bytes,
            &note_uuid_bytes,
            &items_key,
            &items_key_id,
        )
        .map_err(|e| match e {
            // Non-distinguishing §6.4 collapse: either the base could not be
            // read, so the guard cannot be evaluated safely.
            DecodeNoteBlobError::CannotDecrypt | DecodeNoteBlobError::Malformed => {
                NoteUpdateError::CannotDecrypt
            }
        })?;
        check_expected_base(base_md.as_bytes(), expected, "note_update NC05")?;
    }
    let upd = crate::plugins::notes::crdt::encode_note_edit_at_millis(
        &blob_bytes,
        &plaintext,
        device_actor.as_ref(),
        &items_key,
        &items_key_id,
        &note_uuid_bytes,
        now_ms,
    )
    .map_err(|e| match e {
        CrdtNoteOpError::TooLarge => NoteUpdateError::PlaintextTooLarge,
        CrdtNoteOpError::CannotDecrypt | CrdtNoteOpError::Malformed => {
            NoteUpdateError::CannotDecrypt
        }
        // Entropy failure while re-sealing — the CRDT analogue of the `MY01`
        // arm's unreachable-ProtocolError → JoinFailure. `RevisionNotFound`
        // belongs to the history reader, not to a write; it cannot arise here and
        // collapses the same way.
        CrdtNoteOpError::Csprng | CrdtNoteOpError::RevisionNotFound => NoteUpdateError::JoinFailure,
    })?;
    Ok(upd.blob)
}

/// The `MY01` arm's CPU half (blocking pool): decode, apply the base guard,
/// re-seal with a fresh nonce, and capture the MYND-96 pre-overwrite snapshot of
/// the OLD blob.
///
/// `encode_update` consumes the [`protocol::DecryptedNote`] handle and pulls its
/// nonce from `getrandom` (typestate "one decode, one update"). The returned bool
/// is "the snapshot failed" (SYNC-8) — a non-blocking warning; the note saved.
#[allow(
    clippy::too_many_arguments,
    reason = "the blob, the plaintext, the guard input, the snapshot triple, the hooks seam and the seal triple; exactly the set the inline closure captured"
)]
fn my01_update_blob(
    blob: Vec<u8>,
    plaintext: Zeroizing<String>,
    expected_base_hash: Option<[u8; 32]>,
    vault_root: Option<PathBuf>,
    note_uuid_str: String,
    now_ms: u64,
    hooks: &crate::hooks::Hooks,
    items_key: Zeroizing<[u8; 32]>,
    items_key_id: [u8; 16],
    note_uuid_bytes: [u8; 16],
) -> Result<(Vec<u8>, bool), NoteUpdateError> {
    // Parameter order matches `note_read_with_dir`: (blob, note_uuid, items_key,
    // items_key_id). `decode_note` emits its sub-cause via `tracing::debug!`; the
    // event below stays non-distinguishing (`protocol.md` §6.4).
    let decrypted = decode_note(&blob, &note_uuid_bytes, &items_key, &items_key_id).map_err(
        |_: DecryptError| {
            tracing::debug!(
                stage = "decode_note",
                outcome = "cannot_decrypt",
                "note_update decode_note returned CannotDecrypt"
            );
            NoteUpdateError::CannotDecrypt
        },
    )?;
    if let Some(expected) = expected_base_hash {
        check_expected_base(decrypted.plaintext(), expected, "note_update")?;
    }
    match encode_update(decrypted, plaintext.as_bytes()) {
        Ok(new_blob) => {
            // MYND-96: snapshot the OLD content (`blob`, the verbatim
            // pre-overwrite `.myn`), gated by the coalescing window and
            // best-effort. The bool rides out with the new blob, so the save is
            // never affected.
            let snapshot_warning = match vault_root.as_deref() {
                Some(root) => {
                    hooks.capture_snapshot(
                        root,
                        &note_uuid_str,
                        &blob,
                        now_ms,
                        /* force = */ false,
                    )
                }
                None => false,
            };
            Ok((new_blob, snapshot_warning))
        }
        Err(ProtocolError::PlaintextTooLarge) => {
            tracing::debug!(
                stage = "encode_update",
                error_kind = "PlaintextTooLarge",
                "note_update rejected: plaintext exceeds MAX_PLAINTEXT_LEN"
            );
            Err(NoteUpdateError::PlaintextTooLarge)
        }
        Err(_other_protocol_err) => {
            // v0.1 fixed parameters make AEAD seal failure unreachable (key and
            // nonce widths are typed, AAD widths are const, the plaintext boundary
            // is already checked). If this fires it is an invariant violation:
            // surface as JoinFailure, the panic-equivalent semantic.
            tracing::error!(
                stage = "encode_update",
                error_kind = "JoinFailure",
                "note_update encode_update returned an unreachable ProtocolError under v0.1 fixed params"
            );
            Err(NoteUpdateError::JoinFailure)
        }
    }
}

/// Static-string label for [`NoteUpdateError`] variants — same
/// drift-detector discipline as [`note_create_error_kind`] /
/// [`note_read_error_kind`]. A new variant compile-fails this match.
pub fn note_update_error_kind(e: &NoteUpdateError) -> &'static str {
    match e {
        NoteUpdateError::VaultNotUnlocked => "VaultNotUnlocked",
        NoteUpdateError::InvalidNoteId => "InvalidNoteId",
        NoteUpdateError::NoteNotFound => "NoteNotFound",
        NoteUpdateError::PlaintextTooLarge => "PlaintextTooLarge",
        NoteUpdateError::CannotDecrypt => "CannotDecrypt",
        NoteUpdateError::NotesDirNotADirectory => "NotesDirNotADirectory",
        NoteUpdateError::Io { .. } => "Io",
        NoteUpdateError::JoinFailure => "JoinFailure",
        NoteUpdateError::BaseMismatch => "BaseMismatch",
        NoteUpdateError::LiveSessionOpen => "LiveSessionOpen",
    }
}

/// Outcome of a successful [`note_set_field`].
///
/// Carries the pre-write snapshot id the caller needs for a grouped undo, and
/// nothing else: the new field value is the one the caller asked for, and
/// echoing the whole note back would cross the IPC boundary with plaintext
/// nobody asked for.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NoteSetFieldOutcome {
    /// The pre-write snapshot captured before the overwrite, when one was
    /// captured. `None` means the coalescing window skipped it (or the note is
    /// a CRDT note, which captures no snapshots because its change graph IS its
    /// history), so a bulk undo must report the note as not restorable from
    /// that action rather than pretending it has a restore point.
    pub snapshot_id: Option<String>,
    /// The note's plaintext after the write, `Zeroizing` so it wipes on drop.
    /// Returned rather than re-read so the caller can index and hand it to a
    /// pane without a second decrypt; it never crosses the IPC boundary.
    pub plaintext: Zeroizing<String>,
}

/// `note_set_field` — the host-owned, view-scoped field write (`view-manifests`,
/// stories 19-20).
///
/// A saved view is data that can arrive from another person's file, so the
/// authority to write a note's property is the HOST's, not the view's: the
/// caller names the view, the field and the value it believes is there, and this
/// command decides. Four checks run, in this order, and every one of them
/// refuses rather than repairs:
///
/// 1. **the view is approved on this device** (`is_view_approved`: the stored
///    approval must equal the definition's current `version`),
/// 2. **the field is a reserved marker** — `archived` / `trashed` / `deleted`
///    are refused even when a view declares them, because a property write must
///    never be able to move a note out of the live tree,
/// 3. **the field is in the view's `write_fields`**,
/// 4. **the field's value on disk equals the expected one** — after NFC folding,
///    with a quoted and an unquoted occurrence of the same text treated as
///    equal, so a refusal means the VALUE changed and never that the quoting
///    did.
///
/// Unlock is a precondition rather than a check, since nothing can be read
/// without it: a locked vault refuses at the slot guard before any of the above
/// runs, and that is the more conservative answer (it tells a locked caller
/// nothing about the note).
///
/// **The precondition is value-anchored, not whole-note**, and that is the
/// design. A table view can set `status` on a note whose body somebody is
/// editing: the body is not this command's concern, the field is, so a
/// body-only concurrent change does not block the write while a same-field
/// change does. That is also why the check and the write happen under one
/// acquisition of [`notes_write_mutex`] — a compare-then-write with the lock
/// released between the two would be exactly the race the comparison exists to
/// close.
///
/// The splice is [`super::frontmatter_patch::set_string_field`], a callable
/// function rather than the inside of this command: `external-mcp-connection`
/// needs the identical splice behind a connection-scoped writer, and a copy of
/// it would be a second opinion about quoting, multi-line values and inline
/// comments. The approval/declaration/precondition checks and the command body
/// stay here.
#[allow(
    clippy::too_many_arguments,
    reason = "the four field-write inputs (note, view, field, expected/new value) plus the seam pair; see note_update_with_dir"
)]
/// The host-side entry to [`note_set_field_check_with_dir`]: the refusals a field
/// write can answer before it reads the note.
///
/// The disk writer's preflight keeps the live-session refusal: an open session is
/// the single durable writer, so answering `Ok` here would promise a write the disk
/// path refuses below. MCP uses [`note_set_field_authorization_from_host`] instead,
/// because its adapter handles that open session explicitly.
pub async fn note_set_field_check_from_host(
    host: &dyn HostCtx,
    state: &VaultRuntimeState,
    note_id: String,
    view_id: String,
    field: String,
    io: &dyn VaultIo,
    registry: &crate::plugins::live::LiveSessionRegistry,
) -> Result<(), NoteSetFieldError> {
    let notes_dir = paths::notes_dir_for_host_io(host, io, state.active_vault_id().await)
        .await
        .map_err(|e| {
            map_notes_dir_io(e, "note_set_field", |io_error_kind| NoteSetFieldError::Io {
                io_error_kind,
            })
        })?;
    note_set_field_check_with_dir(&notes_dir, state, &note_id, &view_id, &field, io, registry)
        .await
        .map(|_| ())
}

/// The session-independent authority checks for MCP's live-aware field writer.
/// Unlike [`note_set_field_check_from_host`], this deliberately does not refuse an
/// open session: the MCP adapter patches that session through its own single-writer
/// path. View approval, field declaration and every other refusal remain identical.
pub async fn note_set_field_authorization_from_host(
    host: &dyn HostCtx,
    state: &VaultRuntimeState,
    note_id: String,
    view_id: String,
    field: String,
    io: &dyn VaultIo,
) -> Result<(), NoteSetFieldError> {
    let notes_dir = paths::notes_dir_for_host_io(host, io, state.active_vault_id().await)
        .await
        .map_err(|e| {
            map_notes_dir_io(e, "note_set_field", |io_error_kind| NoteSetFieldError::Io {
                io_error_kind,
            })
        })?;
    note_set_field_authorization_with_dir(&notes_dir, state, &note_id, &view_id, &field, io)
        .await
        .map(|_| ())
}

#[allow(clippy::too_many_arguments)]
pub async fn note_set_field_from_host(
    host: &dyn HostCtx,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    note_id: String,
    view_id: String,
    field: String,
    expected_value: Option<String>,
    new_value: String,
    io: &dyn VaultIo,
    registry: &crate::plugins::live::LiveSessionRegistry,
) -> Result<NoteSetFieldOutcome, NoteSetFieldError> {
    let notes_dir = paths::notes_dir_for_host_io(host, io, state.active_vault_id().await)
        .await
        .map_err(|e| {
            map_notes_dir_io(e, "note_set_field", |io_error_kind| NoteSetFieldError::Io {
                io_error_kind,
            })
        })?;
    let outcome = note_set_field_with_dir(
        notes_dir,
        state,
        hooks,
        note_id.clone(),
        view_id,
        field,
        expected_value,
        new_value,
        io,
        host,
        registry,
    )
    .await?;
    // Post-write side-effects live here, beside `note_update`'s, so a field
    // write refreshes the same surfaces a body write does: the live search index
    // (a `title:` field changes the resolved title) and the sync dirty-bump.
    // `notes://deleted` is deliberately NOT emitted: the reserved markers are
    // refused above, so the live-tree state cannot change, and re-emitting it
    // for a note that was already archived would close pop-out windows for a
    // note nobody removed.
    let title = resolve_note_title(outcome.plaintext.as_bytes()).unwrap_or_default();
    if !is_drawing(outcome.plaintext.as_bytes()) {
        hooks.search_upsert(&note_id, &title, &outcome.plaintext);
    }
    hooks.bump_local_change();
    crate::plugins::mcp::changes::record_change(&note_id, "updated", host.now_unix_millis());
    Ok(outcome)
}

/// IPC wrapper. The registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
#[allow(
    clippy::too_many_arguments,
    reason = "a Tauri command's parameters are its IPC payload; the count is the caller's shape, not a design choice"
)]
pub async fn note_set_field<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    hooks: State<'_, crate::hooks::Hooks>,
    registry: State<'_, crate::plugins::live::LiveSessionRegistry>,
    note_id: String,
    view_id: String,
    field: String,
    expected_value: Option<String>,
    new_value: String,
) -> Result<Option<String>, NoteSetFieldError> {
    note_set_field_from_host(
        &TauriHost::new(app),
        state.inner(),
        hooks.inner(),
        note_id,
        view_id,
        field,
        expected_value,
        new_value,
        &crate::vault_io::StdVaultIo,
        registry.inner(),
    )
    .await
    .map(|outcome| outcome.snapshot_id)
}

/// The read-only half of [`note_set_field_with_dir`]: every refusal the write can
/// make before it reads the note or changes a byte.
///
/// **Split out for the MCP door** (`plugins::mcp::intent`), which has to know
/// whether the write will be refused BEFORE it takes the restore point that makes
/// the write undoable: a snapshot for a write that never happens is an undo entry
/// for nothing (`myne-md/myne#86`). The write calls this first and repeats none of
/// it, so the authorisation rule still has one implementation — and the caller
/// answers the same `NoteSetFieldError` either way, through the same mapper.
#[allow(
    clippy::too_many_arguments,
    reason = "the seam pair plus the four facts the authorisation reads"
)]
pub async fn note_set_field_check_with_dir(
    notes_dir: &Path,
    state: &VaultRuntimeState,
    note_id: &str,
    view_id: &str,
    field: &str,
    io: &dyn VaultIo,
    registry: &crate::plugins::live::LiveSessionRegistry,
) -> Result<NoteId, NoteSetFieldError> {
    let note_id =
        note_set_field_authorization_with_dir(notes_dir, state, note_id, view_id, field, io)
            .await?;
    if registry.is_note_open(&note_id.as_uuid().to_string()) {
        return Err(NoteSetFieldError::LiveSessionOpen);
    }
    Ok(note_id)
}

/// The checks shared by the disk preflight and MCP's live-aware writer. Keeping
/// liveness out of THIS half is what lets each caller apply its own write route
/// without duplicating the host's view-authority rules.
async fn note_set_field_authorization_with_dir(
    notes_dir: &Path,
    state: &VaultRuntimeState,
    note_id: &str,
    view_id: &str,
    field: &str,
    io: &dyn VaultIo,
) -> Result<NoteId, NoteSetFieldError> {
    let note_id = NoteId::parse(note_id).map_err(|_cause| {
        tracing::debug!(
            stage = "note_id_parse",
            outcome = "invalid",
            "note_set_field note_id refused"
        );
        NoteSetFieldError::InvalidNoteId
    })?;

    // Authorisation is format- and session-independent. The public disk preflight
    // adds the live-session refusal; MCP adds its live-session patch route instead.
    let slot = state.slot_read_active().await;
    // Only the slot's STATE is read here. The write path reads the keys under its
    // own lock, because this function changes nothing and must hand no key back.
    if !matches!(&*slot, Slot::Unlocked(_)) {
        tracing::debug!(
            stage = "slot_check",
            outcome = "vault_locked",
            "note_set_field rejected: slot is not Unlocked"
        );
        return Err(NoteSetFieldError::VaultLocked);
    }
    drop(slot);

    // The approval map and the definitions are one prefs read. A read that
    // FAILS is `PrefsUnreadable` rather than `NotApproved` so the UI does not ask
    // the user to approve something the app itself could not read; a read that
    // degrades to defaults (§9.5.5) is indistinguishable from "nothing approved"
    // and correctly refuses as `NotApproved`.
    let vault_root = notes_dir.parent().map(|p| p.to_path_buf());
    let prefs = match vault_root.as_deref() {
        Some(root) => {
            match crate::plugins::prefs::commands::prefs_read_with_dir(root, state, io).await {
                Ok(view) => view,
                Err(_cause) => {
                    tracing::warn!(
                        stage = "prefs_read",
                        error_kind = "PrefsUnreadable",
                        "note_set_field refused: the device-local approval map could not be read"
                    );
                    return Err(NoteSetFieldError::PrefsUnreadable);
                }
            }
        }
        None => return Err(NoteSetFieldError::PrefsUnreadable),
    };

    // Check 1: the view is approved on THIS device, at its current version.
    let Some(view) = prefs.saved_views.iter().find(|v| v.id == view_id) else {
        tracing::debug!(
            stage = "approval",
            outcome = "unknown_view",
            "note_set_field refused: no such view"
        );
        return Err(NoteSetFieldError::NotApproved);
    };
    if !protocol::is_view_approved(&prefs.view_approvals, view) {
        tracing::debug!(
            stage = "approval",
            outcome = "not_approved",
            "note_set_field refused: this device has not approved the view's current version"
        );
        return Err(NoteSetFieldError::NotApproved);
    }

    // Check 2: reserved markers, refused even when the view declares them.
    if protocol::RESERVED_WRITE_FIELDS.contains(&field) {
        tracing::debug!(
            stage = "field_declaration",
            outcome = "reserved",
            "note_set_field refused: the field is a reserved marker"
        );
        return Err(NoteSetFieldError::FieldReserved);
    }

    // Check 3: the view declares this field writable.
    if !view.write_fields.iter().any(|f| f.as_str() == field) {
        tracing::debug!(
            stage = "field_declaration",
            outcome = "not_declared",
            "note_set_field refused: the view does not declare the field as writable"
        );
        return Err(NoteSetFieldError::FieldNotDeclared);
    }

    // A field name the splice cannot write is refused BEFORE the read, so the
    // caller gets the real reason rather than "the value changed".
    if !super::frontmatter_patch::is_plain_key(field) {
        tracing::debug!(
            stage = "field_declaration",
            outcome = "invalid_field",
            "note_set_field refused: the field name is not a plain YAML key"
        );
        return Err(NoteSetFieldError::InvalidField);
    }

    Ok(note_id)
}

/// Testable core of [`note_set_field`] — the whole write, minus the host-derived
/// paths and the post-write index signals.
#[allow(
    clippy::too_many_arguments,
    reason = "seam pair plus the four field-write inputs; see note_update_with_dir"
)]
pub async fn note_set_field_with_dir(
    notes_dir: PathBuf,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    note_id: String,
    view_id: String,
    field: String,
    expected_value: Option<String>,
    new_value: String,
    io: &dyn VaultIo,
    host: &dyn HostCtx,
    registry: &crate::plugins::live::LiveSessionRegistry,
) -> Result<NoteSetFieldOutcome, NoteSetFieldError> {
    // Plaintext-IPC discipline: the new value is caller-supplied plaintext, so
    // it is bounded for the whole function and wiped on every early return.
    let new_value = Zeroizing::new(new_value);

    // **Every refusal this write can make before it reads the note, in one place**,
    // shared with the MCP door's pre-write check: a caller told `not_approved` or
    // `field_not_declared` must not have paid a restore point for it.
    let note_id =
        note_set_field_check_with_dir(&notes_dir, state, &note_id, &view_id, &field, io, registry)
            .await?;

    // The ordinary disk path remains single-writer (`SYNC-33`). MCP handles the
    // open-session case itself through `live_session_patch_frontmatter` instead.
    if registry.is_note_open(&note_id.as_uuid().to_string()) {
        return Err(NoteSetFieldError::LiveSessionOpen);
    }

    // The keys the decode needs. Re-read here rather than returned by the check,
    // which hands back no key material: a lock landing in between is the same
    // `VaultLocked` answer the check would have given, and nothing has been read.
    let slot = state.slot_read_active().await;
    let (items_key, items_key_id) = match &*slot {
        Slot::Unlocked(uv) => (uv.items_key.clone(), uv.items_key_id),
        Slot::Empty | Slot::Recovering { .. } | Slot::ImportSource { .. } => {
            return Err(NoteSetFieldError::VaultLocked);
        }
    };
    let vault_root = notes_dir.parent().map(|p| p.to_path_buf());

    // One acquisition of the notes write mutex covers read → check → patch →
    // write. Releasing it between the comparison and the write is the race the
    // value-anchored precondition exists to close.
    let notes_guard = notes_write_mutex().lock().await;

    let path = notes_dir.join(format!("{}.myn", note_id.as_uuid()));
    let note_uuid_bytes = *note_id.as_uuid().as_bytes();
    let blob = match io.read(&path).await {
        Ok(bytes) => bytes,
        Err(IoFailureKind::NotFound) => {
            tracing::error!(
                stage = "read_blob",
                error_kind = "NoteNotFound",
                "note_set_field blob read failed"
            );
            return Err(NoteSetFieldError::NoteNotFound);
        }
        Err(io_error_kind) => {
            tracing::error!(
                stage = "read_blob",
                error_kind = "Io",
                "note_set_field blob read failed"
            );
            return Err(NoteSetFieldError::Io { io_error_kind });
        }
    };

    let now_ms = host.now_unix_millis();
    let note_uuid_str = note_id.as_uuid().to_string();
    let device_actor = match vault_root.as_deref() {
        Some(root) => crate::plugins::sync::device_actor::durable_device_id(host, io, root).await,
        None => None,
    };
    let is_crdt = super::crdt::is_nc05_blob(&blob);
    let expected_value = expected_value.map(|v| super::frontmatter_patch::compare_key(&v));
    let field_owned = field.clone();
    let value_owned = (*new_value).clone();
    let blob_owned = blob.clone();

    // decode → 4th check → splice → re-encode, all on the blocking pool: this is
    // the same AEAD work `note_update` does, and it must not sit on the async
    // runtime's thread.
    let join = crate::task::run_blocking(
        move || -> Result<(Vec<u8>, Zeroizing<String>), NoteSetFieldError> {
            // `patch_one_field` runs here rather than outside, so the value
            // comparison happens under the same mutex acquisition as the write
            // and against the bytes the re-encode consumes.
            if is_crdt {
                use super::crdt::{CrdtNoteOpError, DecodeNoteBlobError};
                let text = super::crdt::decode_note_blob(
                    &blob_owned,
                    &note_uuid_bytes,
                    &items_key,
                    &items_key_id,
                )
                .map_err(|e| match e {
                    DecodeNoteBlobError::CannotDecrypt | DecodeNoteBlobError::Malformed => {
                        NoteSetFieldError::CannotDecrypt
                    }
                })?;
                let patched = patch_one_field(
                    text.as_bytes(),
                    &field_owned,
                    &value_owned,
                    expected_value.as_deref(),
                )?;
                let patched_text = into_plaintext(patched)?;
                let upd = super::crdt::encode_note_edit_at_millis(
                    &blob_owned,
                    patched_text.as_str(),
                    device_actor.as_ref(),
                    &items_key,
                    &items_key_id,
                    &note_uuid_bytes,
                    now_ms,
                )
                .map_err(|e| match e {
                    CrdtNoteOpError::TooLarge => NoteSetFieldError::ValueTooLarge,
                    CrdtNoteOpError::CannotDecrypt | CrdtNoteOpError::Malformed => {
                        NoteSetFieldError::CannotDecrypt
                    }
                    CrdtNoteOpError::Csprng | CrdtNoteOpError::RevisionNotFound => {
                        NoteSetFieldError::JoinFailure
                    }
                })?;
                Ok((upd.blob, patched_text))
            } else {
                let decrypted =
                    decode_note(&blob_owned, &note_uuid_bytes, &items_key, &items_key_id).map_err(
                        |_: DecryptError| {
                            tracing::debug!(
                                stage = "decode_note",
                                outcome = "cannot_decrypt",
                                "note_set_field decode_note returned CannotDecrypt"
                            );
                            NoteSetFieldError::CannotDecrypt
                        },
                    )?;
                let patched = patch_one_field(
                    decrypted.plaintext(),
                    &field_owned,
                    &value_owned,
                    expected_value.as_deref(),
                )?;
                let patched_text = into_plaintext(patched)?;
                // `encode_update` consumes the typestate handle, so the splice
                // reads the plaintext first and the fresh `content_nonce` is
                // drawn inside it (§6.3): bytes 0..47+N stay byte-identical.
                let new_blob = encode_update(decrypted, patched_text.as_bytes()).map_err(|e| {
                    match e {
                        ProtocolError::PlaintextTooLarge => NoteSetFieldError::ValueTooLarge,
                        // Unreachable under v0.1's fixed parameters; a violation
                        // of that invariant surfaces as a join-equivalent.
                        _ => NoteSetFieldError::JoinFailure,
                    }
                })?;
                Ok((new_blob, patched_text))
            }
        },
    )
    .await;

    let (new_blob, plaintext) = match join {
        Err(_join_err) => {
            tracing::error!(
                stage = "spawn_blocking_join",
                error_kind = "JoinFailure",
                "note_set_field read+decode+encode panicked or runtime shutdown"
            );
            return Err(NoteSetFieldError::JoinFailure);
        }
        Ok(Err(e)) => return Err(e),
        Ok(Ok(pair)) => pair,
    };

    // Pre-write snapshot of the OLD blob (MYND-96), reporting WHICH snapshot so
    // a bulk undo knows what it can restore. A CRDT note captures none: its
    // change graph is the history, so `snapshot_id` is `None` and the caller
    // reports it as not restorable from this action rather than guessing.
    let snapshot_id = if is_crdt {
        None
    } else {
        match vault_root.as_deref() {
            Some(root) => {
                match hooks.capture_snapshot_reporting(
                    root,
                    &note_uuid_str,
                    &blob,
                    now_ms,
                    /* force = */ false,
                ) {
                    crate::snapshot_store::CaptureOutcome::Captured(id) => Some(id),
                    crate::snapshot_store::CaptureOutcome::Coalesced => None,
                    crate::snapshot_store::CaptureOutcome::Failed => {
                        // Non-blocking, exactly as `note_update` treats it: the
                        // note saves and the caller learns it has no undo point.
                        hooks.emit_snapshot_write_failed(&note_uuid_str);
                        None
                    }
                }
            }
            None => None,
        }
    };

    if let Err(io_error_kind) = io.write(&path, &new_blob, WriteOpts::default()).await {
        let mapped = if !io.is_dir(&notes_dir).await.unwrap_or(true) {
            NoteSetFieldError::Io {
                io_error_kind: IoFailureKind::Other,
            }
        } else {
            NoteSetFieldError::Io { io_error_kind }
        };
        tracing::error!(
            stage = "atomic_write",
            error_kind = note_set_field_error_kind(&mapped),
            "note_set_field atomic_write failed"
        );
        return Err(mapped);
    }

    drop(notes_guard);
    drop(slot);

    tracing::debug!(stage = "success", event = "note_field_set");
    Ok(NoteSetFieldOutcome {
        snapshot_id,
        plaintext,
    })
}

/// The two field-level refusals shared by both note formats: the value on disk
/// must be the expected one, and the splice must be able to write the field.
///
/// Split out rather than inlined twice because the two format arms must make the
/// SAME decision: a note that reads as `FieldChanged` under `MY01` must not
/// silently succeed after the migration to `NC05`.
pub(crate) fn patch_one_field(
    plaintext: &[u8],
    field: &str,
    new_value: &str,
    expected_value: Option<&str>,
) -> Result<Vec<u8>, NoteSetFieldError> {
    let current = super::frontmatter_patch::read_string_field(plaintext, field);
    // An omitted expectation means the field is ABSENT, so the KEY answers it: the
    // reader's `None` also covers a block scalar, and comparing two of those would
    // let a caller overwrite a multi-line property it believed was not there.
    let matches = match expected_value {
        None => !super::frontmatter_patch::has_field(plaintext, field),
        Some(expected) => {
            current
                .as_deref()
                .map(super::frontmatter_patch::compare_key)
                .as_deref()
                == Some(expected)
        }
    };
    if !matches {
        tracing::debug!(
            stage = "value_guard",
            outcome = "mismatch",
            "note_set_field refused: the field's value on disk is not the expected one"
        );
        return Err(NoteSetFieldError::FieldChanged);
    }
    super::frontmatter_patch::set_string_field(plaintext, field, new_value).map_err(|e| match e {
        super::frontmatter_patch::FrontmatterPatchError::InvalidFieldName
        | super::frontmatter_patch::FrontmatterPatchError::UnsupportedValue => {
            NoteSetFieldError::InvalidField
        }
        super::frontmatter_patch::FrontmatterPatchError::NotUtf8 => {
            NoteSetFieldError::CannotDecrypt
        }
    })
}

/// The spliced bytes as plaintext. A note's plaintext is UTF-8 by construction
/// (the codec is content-type-agnostic, but every writer of a `.myn` hands it a
/// `String`), so invalid UTF-8 here means the bytes are not what this format
/// holds and the read is refused as undecryptable rather than lossily repaired.
fn into_plaintext(bytes: Vec<u8>) -> Result<Zeroizing<String>, NoteSetFieldError> {
    String::from_utf8(bytes)
        .map(Zeroizing::new)
        .map_err(|_| NoteSetFieldError::CannotDecrypt)
}

/// One note in a transactional batch rewrite: the canonical `note_id`
/// string + the full rewritten plaintext body that replaces it. Mirrors
/// the `note_update` IPC shape (`{ noteId, plaintext }`) per item; the
/// frontend (`src/notes/renameInbound.ts`, MYND-85 task 4) builds the
/// array from `planInboundRewrites`. `plaintext` is the *new* body
/// (title swap on the renamed note, inbound `[[…]]` rewrites on the
/// others), NOT a diff.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteBatchUpdate {
    pub note_id: String,
    pub plaintext: String,
}

/// `note_write_batch_transactional` — re-encrypt and atomically rewrite
/// **N existing notes all-or-nothing** (`wikilink.md` §8.3 / WL-7). This
/// is the host half of wikilink rename auto-update: a title rename
/// rewrites the renamed note's own body PLUS every inbound `[[…]]`-bearing
/// note, and §8.3 requires the whole set to land together — a partial
/// commit genuinely breaks links (an un-rewritten `[[Old Title]]`
/// resolves to no note). The TS orchestrator (MYND-85 task 4) pre-flushes
/// any open+dirty inbound pane (WL-8 / SYNC-15) before invoking, so this
/// command only ever disk-rewrites notes it is safe to clobber.
///
/// Each item runs the **same AEAD pipeline as `note_update`** — read the
/// existing `.myn` → `decode_note` (preserves the per-note `item_key`
/// typestate) → `encode_update` (fresh `content_nonce`, §6.3 byte-
/// identical 0..47+N). The N encoded blobs are then committed through
/// [`crate::note_txn::write_batch_transactional`]: stage every
/// `<uuid>.myn.tmp` → empty `.rename-journal` marker → commit all renames
/// → clear marker; a crash mid-commit is roll-forward-recovered on the
/// next unlock ([`crate::note_txn::recover_pending_rename`], MYND-85
/// task 3c). Any per-note failure (missing file, decrypt failure,
/// oversize body) aborts the **whole** batch with the vault untouched —
/// there is no per-item partial-success surface.
///
/// **Secret-handling** (`src-tauri/AGENTS.md`): every plaintext is
/// first-line `Zeroizing`-wrapped; `note_id`, plaintext, and full paths
/// never reach any `tracing` line; the encode runs on a `spawn_blocking`
/// thread with the slot read-guard held across it (same `vault_lock`
/// fair-queueing as `note_update`).
///
/// On success, each rewritten note is re-indexed into the live search
/// index (MYND-29 parity with `note_update`); the wikilink-graph reindex
/// is the orchestrator's job (it bumps the index nonce after this
/// resolves). Snapshots are deliberately NOT captured here — a rename is
/// a deterministic, reversible mechanical rewrite, and coupling the
/// transaction to the best-effort snapshot subsystem would add a
/// failure-ambiguity surface for no integrity gain (§8.3 is about
/// crash-atomicity, not undo history).
pub async fn note_write_batch_transactional_from_host(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    registry: &crate::plugins::live::LiveSessionRegistry,
    notes: Vec<NoteBatchUpdate>,
) -> Result<(), NoteBatchError> {
    // First-line Plaintext-IPC discipline: bound every body to a
    // `Zeroizing<String>` so each wipes on every early-return and at
    // function exit rather than lingering as plain `String` across the
    // `.await`. Keep the (id, body) pairs in this outer scope for the
    // post-commit re-index; the inner helper takes a borrowed slice and
    // re-wraps a fresh clone per body for the move into `spawn_blocking`.
    let items: Vec<(String, Zeroizing<String>)> = notes
        .into_iter()
        .map(|n| (n.note_id, Zeroizing::new(n.plaintext)))
        .collect();

    // Empty batch is a no-op success (a rename with zero inbound links and
    // — by the orchestrator's construction — at least the renamed note,
    // but defend the degenerate call anyway). Resolve `notes_dir` only
    // when there is work.
    if items.is_empty() {
        return Ok(());
    }

    // Through the IO SEAM, not `std::fs` (myne#299). `notes_dir_for_host` ends in
    // `require_vault_root`, a `Path::is_dir` stat, and on
    // wasm32-unknown-unknown that is the unsupported-platform stub — always
    // false. So this command returned `Io { NotFound }` unconditionally on every
    // web client, before a single note was read or written, and note rename and
    // folder rename/move were simply dead there while the identical code worked
    // on desktop: precisely the divergence the seam exists to prevent. The batch
    // is never empty on either path (the renamed note's own rewritten body is
    // always in it), so the early return above never covered it.
    let notes_dir = paths::notes_dir_for_host_io(host, io, state.active_vault_id().await)
        .await
        .map_err(|e| {
            map_notes_dir_error(
                e,
                "note_write_batch",
                NoteBatchError::NotesDirNotADirectory,
                |io_error_kind| NoteBatchError::Io { io_error_kind },
            )
        })?;

    note_write_batch_with_dir(
        host,
        io,
        notes_dir,
        state,
        &items,
        host.now_unix_millis(),
        registry,
    )
    .await?;

    // MYND-29 parity with `note_update`: re-index every rewritten note so
    // full-text search reflects the new bodies (esp. the renamed note's
    // new title). The graph/backlink reindex is the orchestrator's
    // follow-up (it bumps the index nonce once this resolves).
    for (note_id, plaintext) in &items {
        let title = resolve_note_title(plaintext.as_bytes()).unwrap_or_default();
        // MYND-448a: unfolded note body doc + separate attachment docs.
        // SF5 (MYND-502): a `kind: drawing` body → projected scene text, never raw
        // JSON (SYNC-4) and no attachment docs; AI re-embeds over the same.
        if is_drawing(plaintext.as_bytes()) {
            let body = project_drawing_text(plaintext.as_bytes()).unwrap_or_default();
            hooks.search_upsert(note_id, &title, &body);
        } else {
            hooks.search_upsert(note_id, &title, plaintext);
            hooks
                .index_note_attachments(state, note_id, &title, plaintext)
                .await;
        }
    }
    tracing::debug!(
        stage = "success",
        count = items.len(),
        "note_write_batch committed + re-indexed"
    );
    Ok(())
}

/// IPC wrapper. Delegates; the name and payload the frontend sends are
/// unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn note_write_batch_transactional<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    hooks: State<'_, crate::hooks::Hooks>,
    registry: State<'_, crate::plugins::live::LiveSessionRegistry>,
    notes: Vec<NoteBatchUpdate>,
) -> Result<(), NoteBatchError> {
    note_write_batch_transactional_from_host(
        &TauriHost::new(app),
        &crate::vault_io::StdVaultIo,
        state.inner(),
        hooks.inner(),
        registry.inner(),
        notes,
    )
    .await
}

/// Testable core of [`note_write_batch_transactional`]: takes a resolved
/// `notes_dir` + borrowed `(id, body)` slice so tests exercise the full
/// parse → slot-guard → AEAD → transactional-commit pipeline under a
/// `ScopedTempDir` without a Tauri runtime. Mirror of
/// [`note_update_with_dir`], generalized to N notes under one transaction.
pub async fn note_write_batch_with_dir(
    // The device-actor read needs the app's config dir for the person credential
    // (myne-md/myne#958), which is NOT derivable from the vault path, so the host is
    // threaded here rather than guessed.
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    notes_dir: PathBuf,
    state: &VaultRuntimeState,
    items: &[(String, Zeroizing<String>)],
    // The wall clock for an `NC05` re-encode, pre-read by the caller. The
    // blocking closure below is `'static` and cannot borrow `&dyn HostCtx`, so
    // the timestamp is threaded in — the same shape
    // `crdt::encode_note_edit_at_millis` exists for.
    now_millis: u64,
    registry: &crate::plugins::live::LiveSessionRegistry,
) -> Result<(), NoteBatchError> {
    if items.is_empty() {
        return Ok(());
    }
    // Single-writer refusal (`SYNC-33`, `collab-editor-bridge`): a note a live
    // session owns has that session as its only durable writer, so a rename/move
    // batch is refused rather than writing behind it (which the session's next
    // flush, or the pane's next save, would silently discard). Checked before any
    // filesystem touch, over EVERY item.
    for (note_id, _) in items {
        if registry.is_note_open(note_id) {
            return Err(NoteBatchError::LiveSessionOpen);
        }
    }
    // Kept for the commit, which happens after the blocking closure consumes
    // its own copy (task 86).
    let notes_dir_for_commit = notes_dir.clone();
    // This device's Automerge actor (`SYNC-42`) for the NC05 re-encode below,
    // resolved before the `'static` closure (which cannot borrow `io`). `None`
    // keeps the edited documents' inherited actor.
    let device_actor = match notes_dir.parent() {
        Some(root) => crate::plugins::sync::device_actor::durable_device_id(host, io, root).await,
        None => None,
    };

    // Strict-parse EVERY note_id before any filesystem touch (a malformed
    // id never reaches a path). Re-wrap each body in a fresh `Zeroizing`
    // clone to move into the blocking closure; the caller's originals stay
    // for re-indexing.
    let mut parsed: Vec<(NoteId, Zeroizing<String>)> = Vec::with_capacity(items.len());
    for (id, body) in items {
        let note_id = NoteId::parse(id).map_err(|cause| {
            tracing::debug!(stage = ?cause, "note_write_batch note_id strict-parse failed");
            NoteBatchError::InvalidNoteId
        })?;
        parsed.push((note_id, Zeroizing::new((**body).clone())));
    }

    // Slot read guard. Held across `spawn_blocking` so `vault_lock`
    // fair-queues behind the whole transaction — same uniform pattern as
    // `note_update_with_dir`.
    let slot = state.slot_read_active().await;
    let (items_key, items_key_id) = match &*slot {
        Slot::Unlocked(uv) => (uv.items_key.clone(), uv.items_key_id),
        Slot::Empty | Slot::Recovering { .. } | Slot::ImportSource { .. } => {
            tracing::debug!(
                stage = "slot_check",
                outcome = "vault_locked",
                "note_write_batch rejected: slot is not Unlocked"
            );
            return Err(NoteBatchError::VaultNotUnlocked);
        }
    };
    tracing::debug!(stage = "slot_check", outcome = "vault_unlocked");

    // Serialize this read→decode→re-encode→write pipeline against the other two
    // note-blob writers (myne#302). It is the same shape `note_update_with_dir`
    // takes the lock for, over N notes instead of one, and it shipped without
    // it: the closure below reads every blob and nothing is published until
    // `write_batch_transactional` far below, so anything that wrote a note
    // inside that window was silently overwritten by a body re-encoded from the
    // pre-write plaintext.
    //
    // Both interleavings are reachable from an ordinary wikilink rename:
    //
    //   - the sync cycle applies another device's edit of X through
    //     `apply_pulled_note_blob`, whose in-lock nonce re-check sees the
    //     pre-batch blob (the batch has published nothing yet), adopts the
    //     remote version as the new baseline, and is then overwritten. The
    //     baseline now records a version disk does not hold, so the next scan
    //     reads X as a local change and pushes the stale body to every device;
    //   - with no sync and no second device, an autosave `note_update` for X
    //     fires after the WL-8 pane flush, passes its §11.3 base guard against
    //     the still-unpublished blob, writes, and is overwritten — the editor
    //     having reported the save as successful.
    //
    // Acquired AFTER the slot guard, matching `note_update_with_dir`: those two
    // are the only sites taking both, so the slot→notes order cannot invert.
    // Held across the blocking pipeline AND the commit; dropped explicitly
    // before the slot guard. No network IO under it (the review invariant on
    // `notes_write_mutex`) — the batch is disk and CPU only.
    let notes_guard = notes_write_mutex().lock().await;

    // spawn_blocking pipeline: for each note read .myn → decode_note →
    // encode_update; build the TxnBlob set; then commit all-or-nothing.
    // Every fallible step aborts the whole closure (and thus the batch)
    // BEFORE `write_batch_transactional` stages anything, so a failure
    // leaves the vault untouched.
    let started = Instant::now();
    let join_result =
        crate::task::run_blocking(move || -> Result<Vec<crate::note_txn::TxnBlob>, NoteBatchError> {
        let mut blobs: Vec<crate::note_txn::TxnBlob> = Vec::with_capacity(parsed.len());
        for (note_id, plaintext) in &parsed {
            let uuid = note_id.as_uuid();
            let note_uuid_bytes = *uuid.as_bytes();
            let dst = notes_dir.join(format!("{uuid}.myn"));

            let old_blob = std::fs::read(&dst).map_err(|e| {
                let mapped = match e.kind() {
                    std::io::ErrorKind::NotFound => NoteBatchError::NoteNotFound,
                    other => NoteBatchError::Io {
                        io_error_kind: from_io_error_kind(other),
                    },
                };
                tracing::error!(
                    stage = "fs_read",
                    error_kind = note_batch_error_kind(&mapped),
                    "note_write_batch blob read failed"
                );
                mapped
            })?;

            // `NC05` (myne-md/myne#432): the CRDT note-type re-encodes through the
            // automerge bridge rather than `encode_update`, exactly as
            // `note_update_with_dir` does one arm over. Without this a batch write
            // — the path bulk operations and the importer take — failed on every
            // note of a migrated vault, while single-note update worked, which is
            // the shape that made it easy to miss.
            if crate::plugins::notes::crdt::is_nc05_blob(&old_blob) {
                let upd = crate::plugins::notes::crdt::encode_note_edit_at_millis(
                    &old_blob,
                    plaintext,
                    device_actor.as_ref(),
                    &items_key,
                    &items_key_id,
                    &note_uuid_bytes,
                    now_millis,
                )
                .map_err(|_| {
                    tracing::debug!(
                        stage = "decode_note",
                        outcome = "cannot_decrypt",
                        "note_write_batch NC05 re-encode failed"
                    );
                    NoteBatchError::CannotDecrypt
                })?;
                blobs.push(crate::note_txn::TxnBlob {
                    path: dst,
                    bytes: upd.blob,
                });
                continue;
            }

            let decrypted = decode_note(&old_blob, &note_uuid_bytes, &items_key, &items_key_id)
                .map_err(|_: DecryptError| {
                    tracing::debug!(
                        stage = "decode_note",
                        outcome = "cannot_decrypt",
                        "note_write_batch decode_note returned CannotDecrypt"
                    );
                    NoteBatchError::CannotDecrypt
                })?;

            let new_blob = match encode_update(decrypted, plaintext.as_bytes()) {
                Ok(b) => b,
                Err(ProtocolError::PlaintextTooLarge) => {
                    tracing::debug!(
                        stage = "encode_update",
                        error_kind = "PlaintextTooLarge",
                        "note_write_batch rejected: a rewritten body exceeds MAX_PLAINTEXT_LEN"
                    );
                    return Err(NoteBatchError::PlaintextTooLarge);
                }
                Err(_other_protocol_err) => {
                    // Unreachable under v0.1 fixed params (see note_update).
                    tracing::error!(
                        stage = "encode_update",
                        error_kind = "JoinFailure",
                        "note_write_batch encode_update returned an unreachable ProtocolError under v0.1 fixed params"
                    );
                    return Err(NoteBatchError::JoinFailure);
                }
            };

            blobs.push(crate::note_txn::TxnBlob {
                path: dst,
                bytes: new_blob,
            });
        }

        // All N encoded. The COMMIT is handed to the async caller
        // (phase3-web-client task 86): `write_batch_transactional` went onto the
        // storage seam and is async, while this closure is on the blocking pool.
        // The CPU work — N decodes and N re-encodes — is what belongs here, and
        // it all still happens before anything is staged, so the "every fallible
        // step aborts before the transaction begins" property is unchanged.
        Ok(blobs)
    })
    .await;
    let duration_ms = started.elapsed().as_millis() as u64;

    match join_result {
        Err(_join_err) => {
            tracing::error!(
                stage = "spawn_blocking_join",
                error_kind = "JoinFailure",
                "note_write_batch pipeline panicked or runtime shutdown"
            );
            return Err(NoteBatchError::JoinFailure);
        }
        Ok(Err(e)) => return Err(e),
        Ok(Ok(blobs)) => {
            // The deferred commit (task 86). All-or-nothing is unaffected by the
            // move: nothing has been staged until this line, so every failure
            // above still leaves the vault in its pre-rename state.
            crate::note_txn::write_batch_transactional(io, &notes_dir_for_commit, &blobs)
                .await
                .map_err(|failure| {
                    // The two sides of the commit point are different answers
                    // and always were; only the type distinguishes them now
                    // (myne#300). `Aborted` really is "the vault is unchanged";
                    // `CommittedPendingPublish` is "it happened, and the rest
                    // lands at the next open" — folding that into `Io` told
                    // every caller to roll back a rename that had committed.
                    let mapped = match failure {
                        crate::note_txn::TxnFailure::Aborted(io_error_kind) => {
                            NoteBatchError::Io { io_error_kind }
                        }
                        crate::note_txn::TxnFailure::CommittedPendingPublish(io_error_kind) => {
                            NoteBatchError::CommittedPendingPublish { io_error_kind }
                        }
                    };
                    tracing::error!(
                        stage = "write_batch_transactional",
                        error_kind = note_batch_error_kind(&mapped),
                        "note_write_batch transactional commit failed"
                    );
                    mapped
                })?;
        }
    }
    tracing::debug!(
        stage = "encode_commit",
        duration_ms = duration_ms,
        "note_write_batch read + AEAD + transactional commit succeeded"
    );

    // Explicit drops — make the lock-release points visible. Notes before slot,
    // the reverse of acquisition.
    drop(notes_guard);
    drop(slot);
    Ok(())
}

/// Stable `&'static str` tag for a [`NoteBatchError`] used in `tracing`
/// (the enum itself never crosses a log line). Mirror of
/// [`note_update_error_kind`].
pub fn note_batch_error_kind(e: &NoteBatchError) -> &'static str {
    match e {
        NoteBatchError::VaultNotUnlocked => "VaultNotUnlocked",
        NoteBatchError::InvalidNoteId => "InvalidNoteId",
        NoteBatchError::NoteNotFound => "NoteNotFound",
        NoteBatchError::PlaintextTooLarge => "PlaintextTooLarge",
        NoteBatchError::CannotDecrypt => "CannotDecrypt",
        NoteBatchError::NotesDirNotADirectory => "NotesDirNotADirectory",
        NoteBatchError::Io { .. } => "Io",
        NoteBatchError::CommittedPendingPublish { .. } => "CommittedPendingPublish",
        NoteBatchError::JoinFailure => "JoinFailure",
        NoteBatchError::LiveSessionOpen => "LiveSessionOpen",
    }
}

/// Hard-delete an existing `.myn` note. See module-level docs for the
/// broader pipeline narration.
///
/// **Cryptographic erase is structural in v0.1** per `decisions.md`
/// 2026-05-07 "Note delete cryptographic erase: structural property of
/// v0.1 key hierarchy". The per-note `item_key` lives wrapped *inside*
/// the `.myn` blob as `enc_item_key` (offset 48..48+N per
/// `protocol.md` §9.2); `std::fs::remove_file` removes both the
/// ciphertext and the only on-disk copy of the wrapped key in one
/// syscall. No platform-specific secure-delete is added; the guarantee
/// derives from the v0.1 key hierarchy.
///
/// **Pipeline:**
/// 1. Strict [`NoteId::parse`] — UI bug-canary; sub-cause via tracing.
/// 2. Slot read guard + `Slot::Unlocked(_)` peek (no `items_key` clone
///    — delete does no AEAD). Reject `Empty` / `Recovering` as
///    `VaultNotUnlocked`. Guard held across `spawn_blocking` for
///    fair-queue uyumu with `vault_lock` per `decisions.md` 2026-05-07
///    "Note AEAD ops".
/// 3. `spawn_blocking { is_dir(notes_dir) → remove_file → #[cfg(unix)]
///    parent_dir.sync_all() }`. Uniform `spawn_blocking` shape with
///    the other three notes-plugin commands per the same decisions
///    entry, even though delete touches no AEAD — `parent_dir.sync_all`
///    can block on ext4 journal commit / NFS / FUSE / AV-overlay
///    scanner worst cases.
/// 4. Drop guard, emit `event = "note_deleted"`.
///
/// **Durability is asymmetric vs `atomic_write`** per `decisions.md`
/// 2026-05-07 "`note_delete` durability: Unix parent-dir `sync_all`
/// only; Windows s1 best-effort": Windows arm is `#[cfg(unix)]`-explicit
/// no-op (no `FlushFileBuffers` parent-handle, no `windows-sys` direct
/// dep extension). Power-loss may leave the deleted file reappearing
/// after reboot; user re-deletes; security-neutral (AEAD-encrypted
/// bytes leak nothing in the meantime per the cryptographic-erase
/// yapısal property).
///
/// **Failure mapping** (closed-enum, drift-free MYND-26 mirror):
/// - `InvalidNoteId` — strict parse rejected.
/// - `VaultNotUnlocked` — slot is `Empty` or `Recovering`.
/// - `NoteNotFound` — `<vault>/notes/<id>.myn` already gone (strict
///   at IPC, idempotent at UI per `decisions.md` 2026-05-07 "Note
///   delete UX"; the second invoke for the same id returns this
///   variant, but the UI folds it to a "note already gone" toast).
/// - `NotesDirNotADirectory` — `<vault>/notes` is a regular file
///   (defensive bug-canary parallel to MYND-26).
/// - `Io` — residual filesystem failure on `remove_file` or parent-
///   dir `sync_all`.
/// - `JoinFailure` — `spawn_blocking` panic / runtime shutdown.
pub async fn note_delete_from_host(
    host: &dyn HostCtx,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    note_id: String,
    io: &dyn VaultIo,
) -> Result<(), NoteDeleteError> {
    let notes_dir = paths::notes_dir_for_host_io(host, io, state.active_vault_id().await)
        .await
        .map_err(|e| {
            map_notes_dir_error(
                e,
                "note_delete",
                NoteDeleteError::NotesDirNotADirectory,
                |io_error_kind| NoteDeleteError::Io { io_error_kind },
            )
        })?;
    // MYND-29 Task 4: drop the deleted note from the live index after a
    // successful delete.
    let result = note_delete_with_dir(notes_dir, state, hooks, note_id.clone(), io, host).await;
    if result.is_ok() {
        hooks.search_remove(&note_id);
        // myne#681: notify any window (the detached one holding this note) that it
        // was deleted, so a pop-out shows the terminal "deleted elsewhere" state
        // rather than autosaving its stale buffer back. Same call site as the
        // hook side-effect above; emit is desktop-only, mobile/web no-op.
        hooks.emit_notes_deleted(&note_id);
    }
    result
}

/// IPC wrapper. Delegates; the name and payload the frontend sends are
/// unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn note_delete<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    hooks: State<'_, crate::hooks::Hooks>,
    note_id: String,
) -> Result<(), NoteDeleteError> {
    note_delete_from_host(
        &TauriHost::new(app),
        state.inner(),
        hooks.inner(),
        note_id,
        &crate::vault_io::StdVaultIo,
    )
    .await
}

/// Inner — pure-and-testable helper. Mirror of
/// [`note_create_with_dir`] / [`note_read_with_dir`] /
/// [`note_update_with_dir`].
pub async fn note_delete_with_dir(
    notes_dir: PathBuf,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    note_id: String,
    io: &dyn VaultIo,
    host: &dyn HostCtx,
) -> Result<(), NoteDeleteError> {
    // Strict NoteId parse FIRST — before any path concatenation.
    let note_id = NoteId::parse(&note_id).map_err(|cause| {
        tracing::debug!(stage = ?cause, "note_delete note_id strict-parse failed");
        NoteDeleteError::InvalidNoteId
    })?;
    tracing::debug!(stage = "note_id_parse", outcome = "ok");

    // Slot read guard. Held across `spawn_blocking` so `vault_lock`
    // fair-queues per `decisions.md` 2026-05-07 "Note AEAD ops" — same
    // uniform pattern even though delete touches no AEAD. **No
    // `items_key` clone** — delete needs only the `Slot::Unlocked`
    // invariant, not the keys themselves.
    let slot = state.slot_read_active().await;
    match &*slot {
        Slot::Unlocked(_) => {}
        Slot::Empty | Slot::Recovering { .. } | Slot::ImportSource { .. } => {
            tracing::debug!(
                stage = "slot_check",
                outcome = "vault_locked",
                "note_delete rejected: slot is not Unlocked"
            );
            return Err(NoteDeleteError::VaultNotUnlocked);
        }
    }
    tracing::debug!(stage = "slot_check", outcome = "vault_unlocked");

    let path = notes_dir.join(format!("{}.myn", note_id.as_uuid()));
    // MYND-96: the note's UUID string, used to purge its snapshots (SYNC-1).
    let note_uuid_str = note_id.as_uuid().to_string();
    // The snapshot-purge side-effect rides the hooks seam (desktop wires the
    // real snapshot store; mobile is a no-op). Clone the `Arc` to move into the
    // blocking closure.
    let hooks = hooks.clone();

    let started_ms = host.monotonic_millis();
    // Defensive bug-canary, and it runs BEFORE the unlink — as it did when it
    // lived at the top of the blocking closure. Hoisting the unlink above it
    // (my first attempt) made a hostile `<vault>/notes` regular file report
    // `NoteNotFound` instead, because the unlink fails first and its error is
    // more specific-looking. A desktop test caught the reordering; the ordering
    // is the contract, not an accident of where the code sat.
    //
    // `is_dir`, not `exists`: `exists()` answers `true` for that hostile file,
    // which would disarm the canary entirely (`vault_io.rs`, `is_dir` doc).
    if !io.is_dir(&notes_dir).await.unwrap_or(false) {
        tracing::error!(
            stage = "exists_check",
            error_kind = "NotesDirNotADirectory",
            "note_delete notes_dir is not a directory"
        );
        return Err(NoteDeleteError::NotesDirNotADirectory);
    }

    // (1) PURGE FIRST — MYND-96 SYNC-1. Purge this note's snapshots BEFORE
    // removing the live `.myn`, so cryptographic erase holds. A snapshot is a
    // verbatim `.myn` copy carrying its own wrapped `enc_item_key`, so it stays
    // decryptable under `itemsKey` even after the live note is gone — the purge
    // IS the erase of the note's history. Purge-first is what makes a crash
    // mid-delete leave the live note intact (recoverable by retrying the delete)
    // rather than orphan decryptable snapshots.
    //
    // **This is the ordering the comment below the closure had claimed since
    // MYND-96 while the code did the opposite**: the unlink ran first (`:2019`)
    // and the purge second (`:2039`), so the two failure windows the comment
    // describes were both live. The retry that closes them is why the purge sits
    // above the `NoteNotFound` arm too: an unlink that already landed (a crash
    // one step later, or a second click) still finds the snapshots and erases
    // them, instead of skipping the half that never ran.
    //
    // Best-effort INSIDE the closure (a purge error is logged, not fatal to the
    // delete — the live note removal is the user-facing action), but a PANIC
    // aborts the whole delete: a join failure after the unlink is exactly the
    // orphan state this ordering exists to prevent.
    let notes_dir_for_purge = notes_dir.clone();
    let purge = crate::task::run_blocking(move || {
        if let Some(vault_root) = notes_dir_for_purge.parent() {
            match hooks.purge_note_snapshots(vault_root, &note_uuid_str) {
                Ok(n) if n > 0 => {
                    tracing::debug!(
                        stage = "snapshot_purge",
                        removed = n,
                        "purged note snapshots on delete"
                    );
                }
                Ok(_) => {}
                Err(e) => {
                    tracing::warn!(
                        stage = "snapshot_purge",
                        io_failure_kind = ?from_io_error_kind(e.kind()),
                        "snapshot purge on delete failed (best-effort)"
                    );
                }
            }
        }
    })
    .await;
    if purge.is_err() {
        tracing::error!(
            stage = "spawn_blocking_join",
            error_kind = "JoinFailure",
            "note_delete snapshot purge panicked or runtime shutdown — \
             the live note is left in place rather than orphaned"
        );
        return Err(NoteDeleteError::JoinFailure);
    }

    // (2) Unlink the live note. Moved onto the IO seam and out of
    // `run_blocking` (task 13).
    match io.remove_file(&path).await {
        Ok(()) => {}
        Err(IoFailureKind::NotFound) => {
            // The live file is already gone — a retry, or a crash that landed
            // after step (2) of an earlier attempt. The purge above has already
            // run for THIS call, so the retry erases the snapshots the crashed
            // attempt left behind instead of skipping them.
            tracing::debug!(
                stage = "remove_file",
                error_kind = "NoteNotFound",
                "note_delete file already gone"
            );
            return Err(NoteDeleteError::NoteNotFound);
        }
        Err(io_error_kind) => {
            let mapped = NoteDeleteError::Io { io_error_kind };
            tracing::error!(
                stage = "remove_file",
                error_kind = note_delete_error_kind(&mapped),
                "note_delete remove_file failed"
            );
            return Err(mapped);
        }
    }

    let notes_dir_for_sync = notes_dir.clone();
    let join_result = crate::task::run_blocking(move || -> Result<(), NoteDeleteError> {
        // (3) Unix-only durability: flush the directory entry's removal to
        // the journal. Windows arm is intentionally absent —
        // `decisions.md` 2026-05-07 "`note_delete` durability" pins the
        // asymmetry (write durability is data-integrity, delete
        // durability is redundancy-elimination; failure mode'lar farklı).
        #[cfg(unix)]
        {
            let dir = std::fs::File::open(&notes_dir_for_sync).map_err(|e| {
                let mapped = NoteDeleteError::Io {
                    io_error_kind: from_io_error_kind(e.kind()),
                };
                tracing::error!(
                    stage = "parent_dir_sync",
                    error_kind = note_delete_error_kind(&mapped),
                    "note_delete parent dir open failed"
                );
                mapped
            })?;
            dir.sync_all().map_err(|e| {
                let mapped = NoteDeleteError::Io {
                    io_error_kind: from_io_error_kind(e.kind()),
                };
                tracing::error!(
                    stage = "parent_dir_sync",
                    error_kind = note_delete_error_kind(&mapped),
                    "note_delete parent dir sync_all failed"
                );
                mapped
            })?;
        }
        #[cfg(not(unix))]
        let _ = notes_dir_for_sync;
        Ok(())
    })
    .await;
    let duration_ms = host.monotonic_millis().saturating_sub(started_ms);

    match join_result {
        Err(_join_err) => {
            tracing::error!(
                stage = "spawn_blocking_join",
                error_kind = "JoinFailure",
                "note_delete remove+sync panicked or runtime shutdown"
            );
            return Err(NoteDeleteError::JoinFailure);
        }
        Ok(Err(e)) => return Err(e),
        Ok(Ok(())) => {}
    }
    tracing::debug!(
        stage = "remove_file",
        duration_ms = duration_ms,
        "note_delete remove_file + parent_dir_sync (Unix) succeeded"
    );

    // Explicit drop — make the lock-release point visible.
    drop(slot);

    tracing::debug!(stage = "success", event = "note_deleted");
    Ok(())
}

/// Inner sync enumerator — reads `notes_dir`, filters by `.myn`
/// extension + strict [`NoteId::parse`], sorts ascending UUIDv7,
/// returns the result. Called from inside the async wrapper's
/// `spawn_blocking` closure (see [`note_list_with_dir`]). Tests
/// exercise this layer directly via `ScopedTempDir` to verify the
/// filter + sort + tracing-level behavior without taking the slot
/// guard.
///
/// Lexicographic UUIDv7 order approximates creation-time-asc per
/// `protocol.md` §9.1; the backend-side sort is the cross-platform
/// determinism guarantee (POSIX `readdir` order is unspecified —
/// ext4 / APFS / tmpfs / FAT all differ).
///
/// **Tracing level split** (per `private-companion/sessions/grill/2026-05-07-mynd-28-note-list.md` Q4b):
/// - non-`.myn` files (`.DS_Store`, `.tmp`, accidental drops) +
///   non-UTF-8 filenames → `tracing::debug!(stage = "skip_orphan")`,
///   benign noise.
/// - `.myn` files whose stem fails [`NoteId::parse`] →
///   `tracing::warn!(stage = "skip_malformed_uuid", cause = ?cause)`,
///   corruption canary. The offending stem string itself is **never**
///   logged (DENY-list compliance per `src-tauri/AGENTS.md`
///   "Secret-handling logging discipline").
pub fn enumerate_notes_dir(notes_dir: &std::path::Path) -> std::io::Result<Vec<NoteId>> {
    let entries: Vec<crate::vault_io::DirEntry> = std::fs::read_dir(notes_dir)?
        .map(|e| {
            let e = e?;
            Ok(crate::vault_io::DirEntry {
                name: e.file_name().to_string_lossy().into_owned(),
                is_dir: e.file_type()?.is_dir(),
            })
        })
        .collect::<std::io::Result<Vec<_>>>()?;
    Ok(note_ids_from_entries(&entries))
}

/// The `.myn` filter and UUID-parse half of [`enumerate_notes_dir`], over
/// entries already read.
///
/// Split out for the wasm port (phase3-web-client task 13): the directory read
/// now goes through [`crate::vault_io::VaultIo::read_dir`], which is async and
/// yields names rather than `std::fs::DirEntry`. Everything below the read is
/// pure classification and is shared verbatim by both arms — so the skip/warn
/// behaviour cannot drift between desktop and web, which it would if the web
/// port had reimplemented the loop.
///
/// Non-UTF-8 names cannot reach here (the seam's `DirEntry::name` is a `String`,
/// lossy-converted at the boundary); a lossy-mangled name simply fails the
/// `.myn`/UUID checks below and is skipped, which is what the old `to_str()`
/// arm did too.
pub fn note_ids_from_entries(entries: &[crate::vault_io::DirEntry]) -> Vec<NoteId> {
    let mut ids: Vec<NoteId> = Vec::new();
    for entry in entries {
        let name_str = entry.name.as_str();
        {
            // Non-UTF-8 filename (Linux can hold arbitrary bytes; APFS /
            // NTFS normalize but accept many invalid sequences). Benign
            // OS-level housekeeping noise — the offending bytes never
            // appear in tracing per `src-tauri/AGENTS.md` DENY list.
            // Non-UTF-8 filenames are handled at the seam boundary now; this
            // block is retained so the control flow below reads unchanged.
        }
        let Some(stem) = name_str.strip_suffix(".myn") else {
            // Non-`.myn` orphan: `.DS_Store`, `.tmp`, accidental drops.
            // Filename string is **not** logged — DENY-list compliance.
            tracing::debug!(stage = "skip_orphan");
            continue;
        };
        match NoteId::parse(stem) {
            Ok(id) => ids.push(id),
            Err(cause) => {
                // `.myn` extension but malformed UUIDv7 stem — corruption
                // canary. The closed `InvalidNoteIdCause` enum's Debug
                // impl emits a bare variant name (DENY-list-safe per the
                // pattern in `core/src/plugins/notes/note_id.rs`).
                // The offending stem string itself is **not** logged.
                tracing::warn!(stage = "skip_malformed_uuid", cause = ?cause);
            }
        }
    }
    ids.sort();
    ids
}

/// Static-string label for [`NoteDeleteError`] variants — same
/// drift-detector discipline as the other three helpers. A new variant
/// compile-fails this match.
pub fn note_delete_error_kind(e: &NoteDeleteError) -> &'static str {
    match e {
        NoteDeleteError::VaultNotUnlocked => "VaultNotUnlocked",
        NoteDeleteError::InvalidNoteId => "InvalidNoteId",
        NoteDeleteError::NoteNotFound => "NoteNotFound",
        NoteDeleteError::NotesDirNotADirectory => "NotesDirNotADirectory",
        NoteDeleteError::Io { .. } => "Io",
        NoteDeleteError::JoinFailure => "JoinFailure",
    }
}

/// `note_list` Tauri command — returns the set of [`NoteId`]s for all
/// `.myn` files in the unlocked vault, sorted ascending UUIDv7.
///
/// Single-responsibility: "which notes exist in the unlocked vault?"
/// → identifier set. No metadata (no `items_key_id`, no `blob_size`,
/// no `file_mtime`). Field-set rationale: MYND-28 grill Q1–Q3 +
/// `decisions.md` 2026-05-07 "User-meaningful timestamp storage path".
///
/// Pipeline: resolve `<vault>/notes/` via [`paths::notes_dir`] →
/// delegate to [`note_list_with_dir`] (which holds the slot guard +
/// `spawn_blocking`s the inner [`enumerate_notes_dir`] call).
///
/// Failure modes (closed-enum surface):
/// - `VaultNotUnlocked` — slot is `Empty` or `Recovering`.
/// - `NotesDirNotADirectory` — `<vault>/notes` is a regular file
///   (defensive bug-canary).
/// - `Io` — read_dir / per-entry IO failure (`PermissionDenied` /
///   `NoSpace` / other).
/// - `JoinFailure` — `spawn_blocking` panic / runtime shutdown.
pub async fn note_list_from_host(
    host: &dyn HostCtx,
    state: &VaultRuntimeState,
    io: &dyn VaultIo,
) -> Result<Vec<NoteId>, NoteListError> {
    let notes_dir = paths::notes_dir_for_host_io(host, io, state.active_vault_id().await)
        .await
        .map_err(|e| {
            map_notes_dir_error(
                e,
                "note_list",
                NoteListError::NotesDirNotADirectory,
                |io_error_kind| NoteListError::Io { io_error_kind },
            )
        })?;
    note_list_with_dir(notes_dir, state, io, host).await
}

/// IPC wrapper. Delegates; the name and payload the frontend sends are
/// unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn note_list<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
) -> Result<Vec<NoteId>, NoteListError> {
    note_list_from_host(
        &TauriHost::new(app),
        state.inner(),
        &crate::vault_io::StdVaultIo,
    )
    .await
}

/// Inner — pure-and-testable helper. Mirror of [`note_create_with_dir`]
/// / [`note_read_with_dir`] / [`note_update_with_dir`] /
/// [`note_delete_with_dir`]. Takes `notes_dir` directly so tests
/// exercise the slot guard + `spawn_blocking` + io-error mapping
/// pipeline under a `ScopedTempDir` without spinning up a Tauri runtime.
///
/// Diverges from the precedent in one way: it does **not** clone an
/// `items_key` from the slot — `note_list` is metadata-only and does
/// no AEAD. The slot guard is just a `match &*slot { Slot::Unlocked(_)
/// => {}, … }` pattern; the read guard is held across the `.await` for
/// `vault_lock` fair-queue uyumu (`decisions.md` 2026-05-07 "Note AEAD
/// ops" — the uniform pattern that Q4e of the MYND-28 grilling extends
/// to the non-AEAD `note_list` to absorb NFS / FUSE / AV-overlay
/// topology violating the laboratuvar "`read_dir` ucuz" assumption).
pub async fn note_list_with_dir(
    notes_dir: PathBuf,
    state: &VaultRuntimeState,
    io: &dyn VaultIo,
    host: &dyn HostCtx,
) -> Result<Vec<NoteId>, NoteListError> {
    let slot = state.slot_read_active().await;
    match &*slot {
        Slot::Unlocked(_) => {}
        Slot::Empty | Slot::Recovering { .. } | Slot::ImportSource { .. } => {
            tracing::debug!(
                stage = "slot_check",
                outcome = "vault_locked",
                "note_list rejected: slot is not Unlocked"
            );
            return Err(NoteListError::VaultNotUnlocked);
        }
    }
    tracing::debug!(stage = "slot_check", outcome = "vault_unlocked");

    let started_ms = host.monotonic_millis();
    // Directory read through the IO seam (task 13); the `.myn` filter + UUID
    // parse stay in the shared pure helper so the skip/warn behaviour cannot
    // drift between the two arms.
    //
    // `run_blocking` is gone from this path rather than moved: enumerating a
    // directory is IO, and the seam's native arm already dispatches its own —
    // nesting would be a blocking dispatch inside a blocking dispatch. There is
    // no CPU work left here to keep on the pool.
    let ids = match io.read_dir(&notes_dir).await {
        Ok(entries) => note_ids_from_entries(&entries),
        Err(io_kind) => {
            // `NotesDirNotADirectory` used to come from `ErrorKind::NotADirectory`
            // / `AlreadyExists`, which the seam's closed 4-variant vocabulary
            // does not carry — both now arrive as `Other`. The distinction is
            // preserved by ASKING: a notes dir that exists but is not a
            // directory is exactly the case, and `read_dir` failing while
            // `exists` is true is what identifies it. One extra call, only on an
            // already-failing path.
            let mapped = if io_kind == IoFailureKind::Other
                && !io.is_dir(&notes_dir).await.unwrap_or(true)
            {
                NoteListError::NotesDirNotADirectory
            } else {
                NoteListError::Io {
                    io_error_kind: io_kind,
                }
            };
            tracing::error!(
                stage = "enumerate",
                error_kind = note_list_error_kind(&mapped),
                "note_list enumerate failed"
            );
            return Err(mapped);
        }
    };
    let duration_ms = host.monotonic_millis().saturating_sub(started_ms);

    drop(slot);

    tracing::info!(
        stage = "success",
        event = "note_listed",
        count = ids.len(),
        duration_ms = duration_ms,
    );
    Ok(ids)
}

/// Static-string label for [`NoteListError`] variants — same
/// drift-detector discipline as the other four helpers. A new variant
/// compile-fails this match.
pub fn note_list_error_kind(e: &NoteListError) -> &'static str {
    match e {
        NoteListError::VaultNotUnlocked => "VaultNotUnlocked",
        NoteListError::NotesDirNotADirectory => "NotesDirNotADirectory",
        NoteListError::Io { .. } => "Io",
        NoteListError::JoinFailure => "JoinFailure",
    }
}

/// Static-string label for [`NoteTitleError`] variants — drift-detector
/// pattern parallel to the other five helpers. A new variant
/// compile-fails this match.
pub fn note_title_error_kind(e: &NoteTitleError) -> &'static str {
    match e {
        NoteTitleError::CannotDecrypt => "CannotDecrypt",
        NoteTitleError::NoteNotFound => "NoteNotFound",
        NoteTitleError::Io { .. } => "Io",
        NoteTitleError::JoinFailure => "JoinFailure",
    }
}

/// Static-string label for [`NoteTitleBatchError`] variants — drift-
/// detector pattern. A new variant compile-fails this match.
pub fn note_title_batch_error_kind(e: &NoteTitleBatchError) -> &'static str {
    match e {
        NoteTitleBatchError::VaultNotUnlocked => "VaultNotUnlocked",
        NoteTitleBatchError::NotesDirNotADirectory => "NotesDirNotADirectory",
        NoteTitleBatchError::BatchTooLarge { .. } => "BatchTooLarge",
        NoteTitleBatchError::Io { .. } => "Io",
        NoteTitleBatchError::JoinFailure => "JoinFailure",
    }
}

/// Per-call cap for [`note_titles_batch`] input length, pinned by the
/// 2026-05-15 MYND-82 grill Q5 decision. Larger batches are rejected
/// with [`NoteTitleBatchError::BatchTooLarge`] without touching disk.
pub const NOTE_TITLES_BATCH_CAP: usize = 100;

/// Per-item slice payload returned by [`note_titles_batch`]. Both byte-
/// range fields are UTF-8-lossy stringifications of the post-AEAD
/// plaintext slices — TS dialect side parses these as raw markdown.
///
/// Hand-mirrored on the TS side at `src/types/title-slice.ts` (Task 11
/// of the `notes-sidebar-autosave` PRD).
#[derive(Debug, serde::Serialize)]
pub struct TitleSlice {
    pub note_uuid: String,
    pub frontmatter_bytes: Option<String>,
    pub first_h1_line: Option<String>,
}

/// Hybrid byte-range batch read: per-item decrypt + slice extract, all
/// inside a single slot-read window. Per-item failures surface in the
/// inner `Result` without aborting peers; batch-level preconditions
/// (slot locked, oversize batch, structural notes_dir failure) abort
/// the whole call via the outer `Result`.
///
/// Spec touchpoints:
///
/// - `decisions.md` 2026-05-15 "Note title write target" (companion
///   entry; the precedence chain this batch read serves).
/// - `private-companion/sessions/grill/2026-05-15-mynd-82-sidebar-autosave.md`
///   Q3 (hybrid byte-range), Q4 (per-item Result), Q5 (cap 100),
///   Q6 (parallel decrypt — implemented here as concurrent spawn-then-
///   sequential-await; ordering preserved by await order).
/// - `decisions.md` 2026-05-07 "Note AEAD ops: clone-out items_key +
///   always spawn_blocking" — same pattern reused per-item.
pub async fn note_titles_batch_from_host(
    host: &dyn HostCtx,
    state: &VaultRuntimeState,
    ids: Vec<String>,
    io: &dyn VaultIo,
) -> Result<Vec<Result<TitleSlice, NoteTitleError>>, NoteTitleBatchError> {
    // Cap check BEFORE notes_dir resolution — defensive cheap precondition
    // (no I/O if caller bypasses the chunking convention).
    if ids.len() > NOTE_TITLES_BATCH_CAP {
        let err = NoteTitleBatchError::BatchTooLarge {
            cap: NOTE_TITLES_BATCH_CAP,
        };
        tracing::warn!(
            stage = "cap_check",
            error_kind = note_title_batch_error_kind(&err),
            requested = ids.len(),
            cap = NOTE_TITLES_BATCH_CAP,
            "note_titles_batch rejected: input exceeds per-call cap"
        );
        return Err(err);
    }

    let notes_dir = paths::notes_dir_for_host_io(host, io, state.active_vault_id().await)
        .await
        .map_err(|e| {
            map_notes_dir_error(
                e,
                "note_titles_batch",
                NoteTitleBatchError::NotesDirNotADirectory,
                |io_error_kind| NoteTitleBatchError::Io { io_error_kind },
            )
        })?;
    note_titles_batch_with_dir(notes_dir, state, ids, io, host).await
}

/// IPC wrapper. Delegates; the name and payload the frontend sends are
/// unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn note_titles_batch<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    ids: Vec<String>,
) -> Result<Vec<Result<TitleSlice, NoteTitleError>>, NoteTitleBatchError> {
    note_titles_batch_from_host(
        &TauriHost::new(app),
        state.inner(),
        ids,
        &crate::vault_io::StdVaultIo,
    )
    .await
}

/// Inner — pure-and-testable helper. Mirror of the other notes-command
/// `_with_dir` helpers.
pub async fn note_titles_batch_with_dir(
    notes_dir: PathBuf,
    state: &VaultRuntimeState,
    ids: Vec<String>,
    io: &dyn VaultIo,
    host: &dyn HostCtx,
) -> Result<Vec<Result<TitleSlice, NoteTitleError>>, NoteTitleBatchError> {
    // Cap re-check at the inner layer — direct test callers must
    // honor the same invariant as the IPC boundary.
    if ids.len() > NOTE_TITLES_BATCH_CAP {
        return Err(NoteTitleBatchError::BatchTooLarge {
            cap: NOTE_TITLES_BATCH_CAP,
        });
    }

    let slot = state.slot_read_active().await;
    let (items_key, items_key_id) = match &*slot {
        Slot::Unlocked(uv) => (uv.items_key.clone(), uv.items_key_id),
        Slot::Empty | Slot::Recovering { .. } | Slot::ImportSource { .. } => {
            tracing::debug!(
                stage = "slot_check",
                outcome = "vault_locked",
                "note_titles_batch rejected: slot is not Unlocked"
            );
            return Err(NoteTitleBatchError::VaultNotUnlocked);
        }
    };
    tracing::debug!(
        stage = "slot_check",
        outcome = "vault_unlocked",
        count = ids.len()
    );

    let started_ms = host.monotonic_millis();

    // Spawn all per-item tasks up front; each lands on the blocking pool
    // immediately. Awaiting sequentially below preserves input order
    // without sacrificing wall-clock parallelism — tokio executes the
    // spawned tasks concurrently regardless of await order.
    // Read through the IO seam, decode on the blocking pool, one item at a time.
    //
    // **This loop is sequential, and it already was.** The previous shape pushed
    // `crate::task::run_blocking(...)` calls into a `Vec` and awaited them
    // afterwards, under a comment claiming "each lands on the blocking pool
    // immediately … tokio executes the spawned tasks concurrently regardless of
    // await order". That was true of the ORIGINAL `tokio::task::spawn_blocking`,
    // which returns an already-scheduled `JoinHandle` — but task 80 replaced it
    // with `crate::task::run_blocking`, an `async fn`. An async fn's future does
    // nothing until polled, so collecting them and awaiting in order has been a
    // sequential loop ever since, with a comment asserting otherwise.
    //
    // Written honestly here rather than preserved as a fiction, and then FIXED
    // (myne-md/myne#81): the loop below is `batch_title_slices`, which on native
    // interleaves up to `TITLE_BATCH_CONCURRENCY` items and on wasm stays
    // sequential. `buffered(n)` needs no `spawn`, so the seam stays as it is: an
    // `async fn` future really is polled concurrently by a buffered stream, which
    // is the property the old comment wrongly claimed for a collected `Vec`.
    //
    // Sequential reads suit OPFS regardless: a sync access handle is an
    // exclusive per-file lock, so concurrent reads buy nothing there.
    let results = batch_title_slices(ids, &notes_dir, &items_key, &items_key_id, io).await;

    drop(slot);

    let duration_ms = host.monotonic_millis().saturating_sub(started_ms);
    let ok_count = results.iter().filter(|r| r.is_ok()).count();
    let err_count = results.len() - ok_count;
    tracing::info!(
        stage = "success",
        event = "note_titles_batched",
        count = results.len(),
        ok_count = ok_count,
        err_count = err_count,
        duration_ms = duration_ms,
    );
    Ok(results)
}

/// Ceiling on items in flight inside one batch (myne-md/myne#81).
///
/// Twelve, not `ids.len()`: each item does one file read and one blocking decode,
/// and the caller already fans out four chunks of this batch. Twelve keeps a
/// 100-item chunk off the blocking pool's whole budget while still turning the old
/// strictly-sequential loop into ~8x concurrency on an 8-thread machine.
#[cfg(not(target_arch = "wasm32"))]
pub const TITLE_BATCH_CONCURRENCY: usize = 12;

/// Per-item work for one batch: read through the IO seam, decode off-thread,
/// extract the title slice. Order and per-item error mapping are the contract.
async fn batch_title_slices(
    ids: Vec<String>,
    notes_dir: &std::path::Path,
    items_key: &Zeroizing<[u8; 32]>,
    items_key_id: &[u8; 16],
    io: &dyn crate::vault_io::VaultIo,
) -> Vec<Result<TitleSlice, NoteTitleError>> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        use futures_util::stream::{self, StreamExt};
        // `buffered` polls up to N futures at once and YIELDS IN INPUT ORDER,
        // which is exactly the shape this batch needs: no spawn (so the task seam
        // keeps its single wasm answer), no reordering, no unbounded burst.
        let results: Vec<Result<TitleSlice, NoteTitleError>> = stream::iter(ids)
            .map(|id_str| async move {
                read_and_decode_title(notes_dir, &id_str, items_key, items_key_id, io).await
            })
            .buffered(TITLE_BATCH_CONCURRENCY)
            .collect()
            .await;
        for per_item in &results {
            if let Err(e) = per_item {
                tracing::warn!(
                    stage = "title_extract",
                    error_kind = note_title_error_kind(e),
                    "note_titles_batch per-item failed"
                );
            }
        }
        results
    }

    #[cfg(target_arch = "wasm32")]
    {
        // One thread, one exclusive OPFS handle per file: interleaving would only
        // add scheduling overhead, so the browser keeps the sequential loop.
        let mut results: Vec<Result<TitleSlice, NoteTitleError>> = Vec::with_capacity(ids.len());
        for id_str in ids {
            let per_item =
                read_and_decode_title(notes_dir, &id_str, items_key, items_key_id, io).await;
            if let Err(ref e) = per_item {
                tracing::warn!(
                    stage = "title_extract",
                    error_kind = note_title_error_kind(e),
                    "note_titles_batch per-item failed"
                );
            }
            results.push(per_item);
        }
        results
    }
}

/// Per-item worker: parse `note_id`, read `.myn`, AEAD-decrypt, extract
/// title slices. Runs inside [`tokio::task::spawn_blocking`].
pub fn extract_one_title_slice(
    notes_dir: &std::path::Path,
    id_str: String,
    items_key: &Zeroizing<[u8; 32]>,
    items_key_id: &[u8; 16],
) -> Result<TitleSlice, NoteTitleError> {
    let (note_id, path) = parse_title_target(notes_dir, &id_str)?;
    let blob = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) => {
            let io_kind_raw = e.kind();
            return Err(match io_kind_raw {
                std::io::ErrorKind::NotFound => NoteTitleError::NoteNotFound,
                _ => NoteTitleError::Io {
                    io_error_kind: from_io_error_kind(io_kind_raw),
                },
            });
        }
    };
    decode_one_title_slice(&note_id, &blob, items_key, items_key_id)
}

/// One batch item, end to end: parse the id, read its blob through the seam,
/// decode on the blocking pool.
///
/// Exists so the batch loop reads as one statement per item; the three halves
/// are separately callable because the read between them is async.
async fn read_and_decode_title(
    notes_dir: &std::path::Path,
    id_str: &str,
    items_key: &Zeroizing<[u8; 32]>,
    items_key_id: &[u8; 16],
    io: &dyn VaultIo,
) -> Result<TitleSlice, NoteTitleError> {
    let (note_id, path) = parse_title_target(notes_dir, id_str)?;
    let blob = match io.read(&path).await {
        Ok(bytes) => bytes,
        Err(IoFailureKind::NotFound) => return Err(NoteTitleError::NoteNotFound),
        Err(io_error_kind) => return Err(NoteTitleError::Io { io_error_kind }),
    };
    let items_key = items_key.clone();
    let items_key_id = *items_key_id;
    match crate::task::run_blocking(move || {
        decode_one_title_slice(&note_id, &blob, &items_key, &items_key_id)
    })
    .await
    {
        Ok(res) => res,
        Err(_join_err) => {
            tracing::error!(
                stage = "spawn_blocking_join",
                error_kind = "JoinFailure",
                "note_titles_batch per-item task panicked or runtime shutdown"
            );
            Err(NoteTitleError::JoinFailure)
        }
    }
}

/// Strict-parse an id and resolve its blob path.
///
/// Split out of [`extract_one_title_slice`] for the wasm port (task 13): the
/// read between these two halves is now async, so the pure parse and the pure
/// decode had to become separately callable. A malformed id is `NoteNotFound`
/// because the canonical id set comes from `note_list` — anything else is a UI
/// bug or a manual invocation, the file does not exist either way, and
/// `NoteNotFound` keeps the user experience honest (the row drops out).
pub fn parse_title_target(
    notes_dir: &std::path::Path,
    id_str: &str,
) -> Result<(NoteId, PathBuf), NoteTitleError> {
    let note_id = match NoteId::parse(id_str) {
        Ok(id) => id,
        Err(cause) => {
            tracing::debug!(
                stage = "note_id_parse",
                outcome = "invalid",
                cause = ?cause,
                "note_titles_batch per-item note_id strict-parse failed; mapping to NoteNotFound"
            );
            return Err(NoteTitleError::NoteNotFound);
        }
    };
    let path = notes_dir.join(format!("{}.myn", note_id.as_uuid()));
    Ok((note_id, path))
}

/// AEAD-decrypt one already-read blob and extract its title slices.
///
/// The CPU half of [`extract_one_title_slice`], callable on its own so the
/// wasm path can read through the seam and still run the decode on the blocking
/// pool. Shared by both arms verbatim, so the title-extraction behaviour cannot
/// drift between clients.
pub fn decode_one_title_slice(
    note_id: &NoteId,
    blob: &[u8],
    items_key: &Zeroizing<[u8; 32]>,
    items_key_id: &[u8; 16],
) -> Result<TitleSlice, NoteTitleError> {
    let note_uuid_bytes = *note_id.as_uuid().as_bytes();
    let blob = blob.to_vec();
    // Either format (myne-md/myne#432). This is the sidebar's title source, so
    // an `MY01`-only decode here rendered every note on a migrated vault with no
    // title at all — the most visible symptom of the split, and the one nothing
    // reported as an error.
    let decrypted = match crate::plugins::notes::decode::decode_note_any(
        &blob,
        &note_uuid_bytes,
        items_key,
        items_key_id,
    ) {
        Ok(d) => d,
        Err(_dec_err) => {
            // The sub-cause was already emitted via `tracing::debug!` inside the
            // codec; the host adds a parallel non-distinguishing event without
            // re-introducing the distinguisher at the IPC boundary
            // (`protocol.md` §6.4 preserved).
            return Err(NoteTitleError::CannotDecrypt);
        }
    };

    let slices = extract_title_slices(&decrypted);
    // `from_utf8_lossy` allocates a new `String` even for valid UTF-8 —
    // accepted overhead because the slice sizes are small (FM block
    // ~100-500B, H1 line ~10-80B) and the alternative (strict UTF-8
    // boundary at command layer like `note_read`) would conflate a
    // genuine encoding error with the per-item error surface. The lossy
    // path renders replacement characters in the rare edge case; the
    // sidebar row shows "Untitled" if both slices end up empty.
    let frontmatter_bytes = slices
        .frontmatter_bytes
        .map(|s| String::from_utf8_lossy(s).into_owned());
    let first_h1_line = slices
        .first_h1_line
        .map(|s| String::from_utf8_lossy(s).into_owned());

    // Drop the decrypted plaintext early — `Zeroizing<Vec<u8>>` wipes
    // its bytes on drop. The extracted slice strings are no-longer-
    // sensitive byproducts at this point (they will cross IPC anyway).
    drop(decrypted);

    Ok(TitleSlice {
        // Rendered from the parsed id rather than echoing the caller's string:
        // they are equal by construction (a `NoteId` only exists if the string
        // parsed), and taking it from the parsed value means this helper needs
        // no second parameter carrying the same information.
        note_uuid: note_id.as_uuid().to_string(),
        frontmatter_bytes,
        first_h1_line,
    })
}

#[cfg(test)]
mod tests {
    // The `enumerate_notes_dir` DENY-list-compliant tracing tests live here
    // (next to the function under test) so `tracing_test`'s per-crate event
    // capture sees the events — they fire with a `myne-core` target. The note
    // CRUD / export / search integration tests run desktop-side
    // (`src-tauri/src/plugins/notes/desktop_commands.rs`) where the desktop-only
    // subsystems they touch are available.
    use super::enumerate_notes_dir;
    use crate::paths::notes_dir_under;
    use crate::test_support::ScopedTempDir;

    /// The sidebar's title source must read BOTH note formats (myne-md/myne#432).
    ///
    /// This is the surface where the version split was most visible and least
    /// diagnosable: on a migrated vault every row rendered untitled, and nothing
    /// anywhere reported an error — the per-row failure is swallowed into
    /// "Untitled" by design, because a genuinely title-less note is ordinary.
    #[test]
    fn titles_decode_on_both_note_formats() {
        use crate::host::test_host::TestHost;
        use crate::plugins::notes::note_id::NoteId;
        use zeroize::Zeroizing;

        let host = TestHost::new("/base");
        let ik = Zeroizing::new([0x11u8; 32]);
        let ikid = [0x22u8; 16];
        let id = NoteId::new_v7();
        let uuid = *id.as_uuid().as_bytes();
        let md = "---\ntitle: From Frontmatter\n---\n\n# H1 fallback\n";

        let my01 = protocol::encode_new_note(&ik, &ikid, &uuid, md.as_bytes()).expect("MY01");
        let nc05 = crate::plugins::notes::crdt::encode_note_blob(
            md,
            &ik,
            &ikid,
            &uuid,
            &[0x44u8; 16],
            &host,
        )
        .expect("NC05");

        for (label, blob) in [("MY01", &my01), ("NC05", &nc05)] {
            let slice = super::decode_one_title_slice(&id, blob, &ik, &ikid)
                .unwrap_or_else(|_| panic!("{label} title must decode"));
            let fm = slice
                .frontmatter_bytes
                .unwrap_or_else(|| panic!("{label} must yield a frontmatter slice"));
            assert!(
                fm.contains("title: From Frontmatter"),
                "{label} frontmatter slice must carry the title: {fm:?}"
            );
        }
    }

    /// The batch's contract after myne-md/myne#81 parallelised it: input ORDER is
    /// preserved and a per-item failure stays at its own index. `buffered` gives
    /// both by construction, but the batch is what four sidebar chunks and every
    /// stale-set refresh read, so the property is pinned rather than assumed.
    #[test]
    fn title_batch_preserves_order_and_maps_per_item_failures() {
        use crate::host::test_host::TestHost;
        use crate::plugins::notes::note_id::NoteId;
        use zeroize::Zeroizing;

        let tmp = ScopedTempDir::new("title-batch-order").unwrap();
        let notes_dir = notes_dir_under(tmp.path()).unwrap();
        std::fs::create_dir_all(&notes_dir).unwrap();
        let host = TestHost::new("/base");
        let ik = Zeroizing::new([0x33u8; 32]);
        let ikid = [0x44u8; 16];

        // Three real notes with distinguishable titles, in an order that is not
        // their creation order, plus an absent id wedged into the middle.
        let mut ids: Vec<String> = Vec::new();
        let mut titles: Vec<&str> = Vec::new();
        for title in ["First", "Second", "Third"] {
            let id = NoteId::new_v7();
            let uuid = *id.as_uuid().as_bytes();
            let md = format!("---\ntitle: {title}\n---\n\nbody\n");
            let blob = crate::plugins::notes::crdt::encode_note_blob(
                &md,
                &ik,
                &ikid,
                &uuid,
                &[0x55u8; 16],
                &host,
            )
            .expect("NC05");
            std::fs::write(notes_dir.join(format!("{id}.myn")), blob).unwrap();
            ids.push(id.to_string());
            titles.push(title);
        }
        let missing = NoteId::new_v7().to_string();
        ids.insert(1, missing);
        titles.insert(1, "");

        let results = rt().block_on(super::batch_title_slices(
            ids.clone(),
            &notes_dir,
            &ik,
            &ikid,
            &crate::vault_io::StdVaultIo,
        ));

        assert_eq!(results.len(), ids.len());
        // Position 1 is the absent note, and it is absent AS AN ERROR at ITS OWN
        // index rather than shifting its neighbours.
        assert!(matches!(
            results[1],
            Err(super::NoteTitleError::NoteNotFound)
        ));
        for (i, result) in results.iter().enumerate() {
            if i == 1 {
                continue;
            }
            let slice = result.as_ref().expect("present note must decode");
            assert_eq!(
                slice.note_uuid, ids[i],
                "result {i} answered for the wrong id"
            );
            let fm = slice
                .frontmatter_bytes
                .as_deref()
                .expect("frontmatter slice");
            assert!(
                fm.contains(&format!("title: {}", titles[i])),
                "result {i} carries the wrong title: {fm:?}"
            );
        }
    }

    /// The body batch's two properties: input order is preserved, and one
    /// unreadable note stays an error at its own index instead of aborting the
    /// others. The unlock path reads a whole vault through this, so a shifted
    /// result would put one note's body under another note's id.
    #[test]
    fn read_batch_preserves_order_and_maps_per_item_failures() {
        use crate::host::test_host::TestHost;
        use crate::plugins::notes::note_id::NoteId;
        use zeroize::Zeroizing;

        let tmp = ScopedTempDir::new("read-batch-order").unwrap();
        let notes_dir = notes_dir_under(tmp.path()).unwrap();
        std::fs::create_dir_all(&notes_dir).unwrap();
        let host = TestHost::new("/base");
        let ik = Zeroizing::new([0x77u8; 32]);
        let ikid = [0x88u8; 16];

        let mut ids: Vec<String> = Vec::new();
        let mut bodies: Vec<String> = Vec::new();
        for label in ["First", "Second", "Third"] {
            let id = NoteId::new_v7();
            let uuid = *id.as_uuid().as_bytes();
            let md = format!("---\ntitle: {label}\n---\n\nbody of {label}\n");
            let blob = crate::plugins::notes::crdt::encode_note_blob(
                &md,
                &ik,
                &ikid,
                &uuid,
                &[0x99u8; 16],
                &host,
            )
            .expect("NC05");
            std::fs::write(notes_dir.join(format!("{id}.myn")), blob).unwrap();
            ids.push(id.to_string());
            bodies.push(md);
        }
        let missing = NoteId::new_v7().to_string();
        ids.insert(1, missing);
        bodies.insert(1, String::new());

        let results = rt().block_on(super::batch_read_notes(
            &notes_dir,
            ids.clone(),
            &ik,
            &ikid,
            &crate::vault_io::StdVaultIo,
        ));

        assert_eq!(results.len(), ids.len());
        assert!(matches!(
            results[1],
            Err(super::NoteReadError::NoteNotFound)
        ));
        for (i, result) in results.iter().enumerate() {
            if i == 1 {
                continue;
            }
            let text = result
                .as_ref()
                .unwrap_or_else(|e| panic!("note {i} must decode: {e:?}"));
            assert_eq!(text, &bodies[i], "result {i} carries another note's body");
        }
    }

    /// The cap is checked before any path resolution or slot acquisition, so an
    /// oversized call cannot cost a directory scan or touch the vault.
    #[test]
    fn read_batch_rejects_oversized_input_before_touching_the_vault() {
        use crate::plugins::vault_unlock::state::VaultRuntimeState;

        let state = VaultRuntimeState::default();
        let ids = vec!["x".to_string(); super::NOTE_READ_BATCH_CAP + 1];
        let err = rt()
            .block_on(super::note_read_batch_from_host(
                &crate::host::NoopHost,
                &state,
                ids,
                &crate::vault_io::StdVaultIo,
            ))
            .unwrap_err();
        assert!(matches!(
            err,
            super::NoteReadBatchError::BatchTooLarge { cap }
                if cap == super::NOTE_READ_BATCH_CAP
        ));
    }

    /// A locked vault is refused before any per-item read starts.
    #[test]
    fn read_batch_rejects_locked_vault() {
        use crate::plugins::notes::note_id::NoteId;
        use crate::plugins::vault_unlock::state::VaultRuntimeState;

        let tmp = ScopedTempDir::new("read-batch-locked").unwrap();
        let notes_dir = notes_dir_under(tmp.path()).unwrap();
        std::fs::create_dir_all(&notes_dir).unwrap();
        let state = VaultRuntimeState::default();
        let err = rt()
            .block_on(super::note_read_batch_with_dir(
                notes_dir,
                &state,
                vec![NoteId::new_v7().to_string()],
                &crate::vault_io::StdVaultIo,
            ))
            .unwrap_err();
        assert!(matches!(err, super::NoteReadBatchError::VaultNotUnlocked));
    }

    // ---- expected-base guard (§11.3 ms-race closure) -----------------------
    // The base-guard unit tests live core-side (they need only the vault-unlock
    // fixture + the notes with_dir cores); the broader CRUD integration tests
    // stay desktop-side as documented above.

    use super::{
        note_create_from_host, note_create_with_dir, note_delete_with_dir, note_read_with_dir,
        note_update_from_host, note_update_with_dir, NoteDeleteError,
    };
    use crate::plugins::notes::note_id::NoteId;
    use crate::plugins::vault_unlock::state::{
        fixture_unlocked_with_keys, test_vault_id, VaultRuntimeState,
    };
    use sha2::{Digest, Sha256};

    fn noop_hooks() -> crate::hooks::Hooks {
        std::sync::Arc::new(crate::hooks::NoopHooks)
    }

    /// Current-thread runtime per test — the crate convention (no
    /// `#[tokio::test]`; cf. vault_unlock).
    fn rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    async fn unlocked() -> VaultRuntimeState {
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(test_vault_id(), fixture_unlocked_with_keys(7, 9, 1))
            .await;
        state
    }

    fn hash_of(s: &str) -> [u8; 32] {
        Sha256::digest(s.as_bytes()).into()
    }

    #[test]
    fn note_update_base_mismatch_rejects_without_write() {
        rt().block_on(async {
            let tmp = ScopedTempDir::new("base-guard-mismatch").unwrap();
            let notes_dir = notes_dir_under(tmp.path()).unwrap();
            let state = unlocked().await;
            let id = note_create_with_dir(
                notes_dir.clone(),
                &state,
                "base body".to_string(),
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            // Another writer (the sync pull-apply shape) advances the note…
            note_update_with_dir(
                notes_dir.clone(),
                &state,
                &noop_hooks(),
                id.clone(),
                "moved on".to_string(),
                None,
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            // …then the editor saves against its STALE base → rejected, no write.
            let err = note_update_with_dir(
                notes_dir.clone(),
                &state,
                &noop_hooks(),
                id.clone(),
                "my racing edit".to_string(),
                Some(hash_of("base body")),
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap_err();
            assert!(matches!(err, super::NoteUpdateError::BaseMismatch));
            let on_disk = note_read_with_dir(
                notes_dir,
                &state,
                id,
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            assert_eq!(on_disk, "moved on", "a rejected save must not touch disk");
        })
    }

    #[test]
    fn delete_purges_snapshots_before_it_unlinks_the_live_note() {
        // MYND-96 SYNC-1, and the ordering is the whole guarantee. The comment
        // beside the purge had claimed purge-first since MYND-96 while the code
        // unlinked first and purged second, so a crash between the two left
        // orphan `MY01`/`NC05` snapshots that stay decryptable under `itemsKey`
        // with the live note already gone — the cryptographic erase defeated by
        // an ordering. End-state assertions cannot see it: when nothing fails,
        // both orders delete everything.
        rt().block_on(async {
            let tmp = ScopedTempDir::new("note-delete-purge-order").unwrap();
            let notes_dir = notes_dir_under(tmp.path()).unwrap();
            let state = unlocked().await;
            let io = crate::vault_io::StdVaultIo;
            let id = note_create_with_dir(
                notes_dir.clone(),
                &state,
                "to be purged".to_string(),
                &io,
                &crate::host::NoopHost,
            )
            .await
            .expect("create");
            let live = notes_dir.join(format!("{id}.myn"));
            assert!(
                live.exists(),
                "fixture must have a live note to be meaningful"
            );

            let hooks = crate::test_support::RecordingHooks::new();
            note_delete_with_dir(
                notes_dir.clone(),
                &state,
                &(hooks.clone() as crate::hooks::Hooks),
                id.clone(),
                &io,
                &crate::host::NoopHost,
            )
            .await
            .expect("delete");

            assert_eq!(
                hooks.purge_saw_live_note(),
                vec![true],
                "the purge must run while the live note is still on disk"
            );
            assert!(!live.exists(), "and the delete must still finish");
        })
    }

    #[test]
    fn a_purge_join_failure_leaves_the_live_note_in_place() {
        // The crash half of the same ordering. With the purge first, an abort
        // inside it leaves the live note untouched — the user retries the delete
        // and the retry erases the snapshots. With the unlink first, that same
        // abort is the orphan state.
        rt().block_on(async {
            let tmp = ScopedTempDir::new("note-delete-purge-join-fail").unwrap();
            let notes_dir = notes_dir_under(tmp.path()).unwrap();
            let state = unlocked().await;
            let io = crate::vault_io::StdVaultIo;
            let id = note_create_with_dir(
                notes_dir.clone(),
                &state,
                "must survive the aborted delete".to_string(),
                &io,
                &crate::host::NoopHost,
            )
            .await
            .expect("create");
            let live = notes_dir.join(format!("{id}.myn"));

            let hooks = crate::test_support::RecordingHooks::panicking_purge();
            let result = note_delete_with_dir(
                notes_dir.clone(),
                &state,
                &(hooks.clone() as crate::hooks::Hooks),
                id.clone(),
                &io,
                &crate::host::NoopHost,
            )
            .await;

            assert!(
                matches!(result, Err(NoteDeleteError::JoinFailure)),
                "expected JoinFailure, got {result:?}"
            );
            assert!(
                live.exists(),
                "an aborted purge must not have unlinked the live note"
            );
        })
    }

    // ── automerge-sync-migration: the NC05 read/edit dispatch (myne#418/#419) ──
    //
    // A migrated CRDT note is a `.myn` with the `NC05` magic; `note_read` /
    // `note_update` must dispatch on that magic and route through the automerge
    // bridge instead of the `MY01` codec. The vault fixture's items_key is
    // `[9;32]` / id `[1;16]` (`fixture_unlocked_with_keys(7, 9, 1)`), so a blob
    // sealed under those keys decodes under the same unlocked slot.

    /// Seed an `NC05` note directly on disk under the fixture's items_key, the
    /// shape the migration (#420) produces and the sync pull-apply writes.
    fn seed_nc05_note(notes_dir: &std::path::Path, markdown: &str) -> NoteId {
        let id = NoteId::new_v7();
        let uuid = *id.as_uuid().as_bytes();
        let blob = crate::plugins::notes::crdt::encode_note_blob(
            markdown,
            &[9u8; 32],
            &[1u8; 16],
            &uuid,
            &[0xAAu8; 16],
            &crate::host::NoopHost,
        )
        .expect("seal NC05 fixture note");
        std::fs::write(notes_dir.join(format!("{}.myn", id.as_uuid())), &blob).unwrap();
        id
    }

    #[test]
    fn note_create_seals_nc05_on_a_migrated_v0_2_vault_and_my01_otherwise() {
        rt().block_on(async {
            let tmp = ScopedTempDir::new("note-create-generation").unwrap();
            let notes_dir = notes_dir_under(tmp.path()).unwrap();
            let state = unlocked().await; // items_key [9;32], id [1;16]
            let io = crate::vault_io::StdVaultIo;

            // (a) No vault.meta on disk → note_create falls back to v0.1 and seals
            //     `MY01` (the pre-migration default; this is why every existing
            //     note test that seeds no meta keeps its `MY01` blobs).
            let v0_1_id = note_create_with_dir(
                notes_dir.clone(),
                &state,
                "pre-migration note".to_string(),
                &io,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            let v0_1_blob =
                std::fs::read(notes_dir.join(format!("{v0_1_id}.myn"))).unwrap();
            assert!(
                !crate::plugins::notes::crdt::is_nc05_blob(&v0_1_blob),
                "no vault.meta → v0.1 default → MY01"
            );
            assert_eq!(&v0_1_blob[0..4], protocol::blob::MAGIC.as_slice());

            // (b) A migrated vault carries an `NTV5` vault.meta at the vault root
            //     (`notes_dir.parent()`). `note_create` reads only the generation
            //     (`meta_version_of` inspects the 4-byte magic), so the real magic
            //     constant is a faithful stand-in for a full NTV5 meta here.
            std::fs::write(
                tmp.path().join("vault.meta"),
                protocol::VAULT_META_V0_2_MAGIC, // NTV5 → MetaVersion::V0_2
            )
            .unwrap();
            let v0_2_id = note_create_with_dir(
                notes_dir.clone(),
                &state,
                "post-migration note".to_string(),
                &io,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            let v0_2_blob =
                std::fs::read(notes_dir.join(format!("{v0_2_id}.myn"))).unwrap();
            assert!(
                crate::plugins::notes::crdt::is_nc05_blob(&v0_2_blob),
                "a migrated (NTV5) vault seals new notes as NC05, not a reverted MY01 (§10.4.1 rule 2)"
            );
            // …and it round-trips through the magic-dispatching read path under the
            // same unlocked slot.
            let got = note_read_with_dir(
                notes_dir,
                &state,
                v0_2_id,
                &io,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            assert_eq!(got, "post-migration note");
        })
    }

    #[test]
    fn nc05_note_reads_edits_and_rereads_through_the_command_path() {
        rt().block_on(async {
            let tmp = ScopedTempDir::new("nc05-read-edit").unwrap();
            let notes_dir = notes_dir_under(tmp.path()).unwrap();
            let state = unlocked().await;
            let md = "---\ntitle: Café İş\n---\n\n# Body 🚀 [[link]]\n";
            let id = seed_nc05_note(&notes_dir, md);

            // Read dispatches on the NC05 magic → byte-exact markdown.
            let read = note_read_with_dir(
                notes_dir.clone(),
                &state,
                id.as_uuid().to_string(),
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            assert_eq!(read, md, "NC05 note read back byte-exact");

            // Edit against the correct base → succeeds, no snapshot for a CRDT note.
            let out = note_update_with_dir(
                notes_dir.clone(),
                &state,
                &noop_hooks(),
                id.as_uuid().to_string(),
                "second version".to_string(),
                Some(hash_of(md)),
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            assert!(!out.snapshot_warning, "a CRDT note captures no snapshot");

            // Re-read → the edit landed, and it is STILL an NC05 blob (the edit
            // path preserved the family, not silently downgraded to MY01).
            let reread = note_read_with_dir(
                notes_dir.clone(),
                &state,
                id.as_uuid().to_string(),
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            assert_eq!(reread, "second version");
            let on_disk = std::fs::read(notes_dir.join(format!("{}.myn", id.as_uuid()))).unwrap();
            assert!(
                crate::plugins::notes::crdt::is_nc05_blob(&on_disk),
                "the edit kept the note in the NC05 family"
            );
        })
    }

    #[test]
    fn nc05_note_update_honors_the_expected_base_guard() {
        rt().block_on(async {
            let tmp = ScopedTempDir::new("nc05-base-guard").unwrap();
            let notes_dir = notes_dir_under(tmp.path()).unwrap();
            let state = unlocked().await;
            let id = seed_nc05_note(&notes_dir, "base body");

            // A stale base hash is rejected without a write — same §11.3 guard as
            // the MY01 path, evaluated against the decoded CRDT markdown.
            let err = note_update_with_dir(
                notes_dir.clone(),
                &state,
                &noop_hooks(),
                id.as_uuid().to_string(),
                "racing edit".to_string(),
                Some(hash_of("a different base")),
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap_err();
            assert!(matches!(err, super::NoteUpdateError::BaseMismatch));
            // Disk untouched.
            let read = note_read_with_dir(
                notes_dir,
                &state,
                id.as_uuid().to_string(),
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            assert_eq!(
                read, "base body",
                "a rejected NC05 save must not touch disk"
            );
        })
    }

    // ── myne#302: the §8.3 batch is the third `notes_write_mutex` writer ────
    //
    // `note_write_batch_with_dir` is a read→decode→re-encode→write pipeline over
    // N notes, and it shipped taking only the slot READ guard. Its read and its
    // publish are separated by the whole encode pass, so anything that wrote a
    // note inside that window was silently overwritten by a body re-encoded from
    // the plaintext that preceded it — no conflict, no keep-both, no
    // `BaseMismatch`, and (via sync) a baseline naming a version disk does not
    // hold, which the next scan pushes to every other device.
    //
    // The property is "it does not proceed while another writer holds the lock",
    // which is what the two racing writers (`note_update_with_dir`, the sync
    // pull-apply) both rely on. Driven from the lock side rather than by racing
    // two writers: holding the mutex is exactly the state either of them is in
    // mid-pipeline, and it makes the test deterministic instead of timing-shaped.
    #[test]
    fn note_write_batch_waits_for_the_notes_write_mutex() {
        rt().block_on(async {
            let tmp = ScopedTempDir::new("batch-notes-mutex").unwrap();
            let notes_dir = notes_dir_under(tmp.path()).unwrap();
            let state = unlocked().await;
            let id = note_create_with_dir(
                notes_dir.clone(),
                &state,
                "original body".to_string(),
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            let items: Vec<(String, zeroize::Zeroizing<String>)> = vec![(
                id.clone(),
                zeroize::Zeroizing::new("batch body".to_string()),
            )];

            // Stand in for a writer mid-pipeline (either of the other two).
            let held = super::notes_write_mutex().lock().await;
            let blocked = tokio::time::timeout(
                std::time::Duration::from_millis(250),
                super::note_write_batch_with_dir(
                    &crate::host::NoopHost,
                    &crate::vault_io::StdVaultIo,
                    notes_dir.clone(),
                    &state,
                    &items,
                    0,
                    &crate::plugins::live::LiveSessionRegistry::new(),
                ),
            )
            .await;
            assert!(
                blocked.is_err(),
                "the batch must not run its pipeline while another note writer holds the lock"
            );
            assert_eq!(
                note_read_with_dir(
                    notes_dir.clone(),
                    &state,
                    id.clone(),
                    &crate::vault_io::StdVaultIo,
                    &crate::host::NoopHost,
                )
                .await
                .unwrap(),
                "original body",
                "…and must not have published anything"
            );

            // Released → it proceeds normally. The lock is a serializer, not a
            // refusal.
            drop(held);
            super::note_write_batch_with_dir(
                &crate::host::NoopHost,
                &crate::vault_io::StdVaultIo,
                notes_dir.clone(),
                &state,
                &items,
                0,
                &crate::plugins::live::LiveSessionRegistry::new(),
            )
            .await
            .unwrap();
            assert_eq!(
                note_read_with_dir(
                    notes_dir,
                    &state,
                    id,
                    &crate::vault_io::StdVaultIo,
                    &crate::host::NoopHost,
                )
                .await
                .unwrap(),
                "batch body"
            );
        })
    }

    #[test]
    fn note_update_matching_base_hash_writes() {
        rt().block_on(async {
            let tmp = ScopedTempDir::new("base-guard-match").unwrap();
            let notes_dir = notes_dir_under(tmp.path()).unwrap();
            let state = unlocked().await;
            let id = note_create_with_dir(
                notes_dir.clone(),
                &state,
                "base body".to_string(),
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            note_update_with_dir(
                notes_dir.clone(),
                &state,
                &noop_hooks(),
                id.clone(),
                "edited".to_string(),
                Some(hash_of("base body")),
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            let on_disk = note_read_with_dir(
                notes_dir,
                &state,
                id,
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            assert_eq!(on_disk, "edited");
        })
    }

    #[test]
    fn note_update_none_hash_skips_guard_legacy_pin() {
        rt().block_on(async {
            let tmp = ScopedTempDir::new("base-guard-none").unwrap();
            let notes_dir = notes_dir_under(tmp.path()).unwrap();
            let state = unlocked().await;
            let id = note_create_with_dir(
                notes_dir.clone(),
                &state,
                "base body".to_string(),
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            // Disk moves on; a guardless caller (mobile / trash / templates /
            // snapshots restore) still overwrites — the pinned legacy semantic.
            note_update_with_dir(
                notes_dir.clone(),
                &state,
                &noop_hooks(),
                id.clone(),
                "moved on".to_string(),
                None,
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            note_update_with_dir(
                notes_dir.clone(),
                &state,
                &noop_hooks(),
                id.clone(),
                "guardless overwrite".to_string(),
                None,
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            let on_disk = note_read_with_dir(
                notes_dir,
                &state,
                id,
                &crate::vault_io::StdVaultIo,
                &crate::host::NoopHost,
            )
            .await
            .unwrap();
            assert_eq!(on_disk, "guardless overwrite");
        })
    }

    /// myne-md/myne#839: an update that takes a note out of the live tree (a
    /// soft-trash, an archive, or the `deleted:` tombstone the routed permanent
    /// delete writes) must notify every window exactly as the hard-delete path
    /// does. Before this, only the hard delete emitted `notes://deleted`, so a
    /// detached (pop-out) window holding a soft-trashed note stayed open and its
    /// next autosave wrote its stale buffer back without the `trashed:` field
    /// and resurrected the note. A plain live edit must NOT emit.
    #[test]
    fn removing_a_note_from_the_live_tree_emits_notes_deleted() {
        use crate::host::test_host::TestHost;
        use crate::host::EventPayload;

        rt().block_on(async {
            let tmp = ScopedTempDir::new("removed-emit").unwrap();
            let state = unlocked().await;
            let host = TestHost::new(tmp.path());
            // `note_*_from_host` resolves `<app_data_dir>/vaults/<id>/notes` and
            // requires the vault root to exist (a `NotFound` before any write),
            // so create it, as an unlocked vault on disk always would.
            let data_dir = crate::host::HostCtx::app_data_dir(&host).unwrap();
            std::fs::create_dir_all(crate::paths::vault_root_for_id_from_base(
                &data_dir,
                test_vault_id(),
            ))
            .unwrap();

            async fn drive(
                host: &TestHost,
                state: &VaultRuntimeState,
                body: &str,
                edited: &str,
            ) -> String {
                let id = note_create_from_host(
                    host,
                    state,
                    &noop_hooks(),
                    body.to_string(),
                    &crate::vault_io::StdVaultIo,
                )
                .await
                .unwrap();
                note_update_from_host(
                    host,
                    state,
                    &noop_hooks(),
                    id.clone(),
                    edited.to_string(),
                    None,
                    &crate::vault_io::StdVaultIo,
                    &crate::plugins::live::LiveSessionRegistry::new(),
                )
                .await
                .unwrap();
                id
            }

            // The events are filtered by note id, so one host serves every case.
            let emitted = |id: &str| {
                host.events().iter().any(|(name, payload)| {
                    *name == super::NOTES_DELETED_EVENT
                        && matches!(payload, EventPayload::Text(t) if t.as_str() == id)
                })
            };

            let id = drive(
                &host,
                &state,
                "---\ntitle: Live\n---\n\nbody",
                "---\ntitle: Live\n---\n\nedited",
            )
            .await;
            assert!(!emitted(&id), "a live edit must not emit notes://deleted");

            let id = drive(
                &host,
                &state,
                "---\ntitle: T\n---\n\nbody",
                "---\ntitle: T\ntrashed: 2026-01-01T00:00:00Z\n---\n\nbody",
            )
            .await;
            assert!(emitted(&id), "soft-trash must emit notes://deleted");

            let id = drive(
                &host,
                &state,
                "---\ntitle: A\n---\n\nbody",
                "---\ntitle: A\narchived: 2026-01-01T00:00:00Z\n---\n\nbody",
            )
            .await;
            assert!(emitted(&id), "archive must emit notes://deleted");

            let id = drive(
                &host,
                &state,
                "---\ntitle: D\n---\n\nbody",
                "---\ntitle: D\ndeleted: 2026-01-01T00:00:00Z\n---\n\nbody",
            )
            .await;
            assert!(
                emitted(&id),
                "a deleted: tombstone must emit notes://deleted"
            );
        })
    }

    #[test]
    fn parse_base_hash_hex_is_strict() {
        let valid = "ab".repeat(32);
        assert!(super::parse_base_hash_hex(&valid).is_some());
        // The one spelling: uppercase was previously accepted through
        // `is_ascii_hexdigit`, which is what the test name always denied.
        assert!(super::parse_base_hash_hex(&valid.to_uppercase()).is_none());
        assert!(super::parse_base_hash_hex("").is_none());
        assert!(super::parse_base_hash_hex(&"ab".repeat(31)).is_none());
        assert!(super::parse_base_hash_hex(&"ab".repeat(33)).is_none());
        assert!(super::parse_base_hash_hex(&("zz".to_string() + &"ab".repeat(31))).is_none());
    }

    // ---- enumerate_notes_dir tracing tests --------------------------------

    #[tracing_test::traced_test]
    #[test]
    fn list_with_dir_emits_skip_orphan_debug_for_non_myn_files() {
        let tmp = ScopedTempDir::new("list-trace-orphan").unwrap();
        let notes_dir = notes_dir_under(tmp.path()).unwrap();

        let valid_stem = "01970e83-4f2f-7000-8000-000000000001";
        std::fs::write(notes_dir.join(format!("{valid_stem}.myn")), b"\0").unwrap();
        std::fs::write(notes_dir.join(".DS_Store"), b"\0").unwrap();
        std::fs::write(notes_dir.join("random.txt"), b"hello").unwrap();

        let result = enumerate_notes_dir(&notes_dir).unwrap();

        assert_eq!(result.len(), 1);
        assert!(
            logs_contain("skip_orphan"),
            "non-.myn entries must trigger skip_orphan tracing event"
        );
    }

    #[tracing_test::traced_test]
    #[test]
    fn list_with_dir_emits_skip_malformed_uuid_warn_for_bad_stems() {
        let tmp = ScopedTempDir::new("list-trace-malformed").unwrap();
        let notes_dir = notes_dir_under(tmp.path()).unwrap();

        // Uppercase canonical form → `InvalidNoteIdCause::InvalidChar`.
        std::fs::write(
            notes_dir.join("01970E83-4F2F-7000-8000-000000000002.myn"),
            b"\0",
        )
        .unwrap();

        let result = enumerate_notes_dir(&notes_dir).unwrap();

        assert!(result.is_empty());
        assert!(
            logs_contain("skip_malformed_uuid"),
            "malformed-UUID `.myn` must trigger skip_malformed_uuid tracing event"
        );
        assert!(
            logs_contain("InvalidChar"),
            "the closed `InvalidNoteIdCause` Debug variant name must appear in the captured cause field"
        );
    }

    #[tracing_test::traced_test]
    #[test]
    fn list_with_dir_mixed_directory_emits_correct_event_counts() {
        let tmp = ScopedTempDir::new("list-trace-counts").unwrap();
        let notes_dir = notes_dir_under(tmp.path()).unwrap();

        let valid_stem = "01970e83-4f2f-7000-8000-000000000001";
        std::fs::write(notes_dir.join(format!("{valid_stem}.myn")), b"\0").unwrap();
        std::fs::write(notes_dir.join(".DS_Store"), b"\0").unwrap();
        std::fs::write(notes_dir.join("random.txt"), b"hello").unwrap();
        std::fs::write(notes_dir.join("not-a-uuid-at-all-stem-here.myn"), b"\0").unwrap();

        let result = enumerate_notes_dir(&notes_dir).unwrap();

        assert_eq!(result.len(), 1);
        assert_eq!(format!("{}", result[0]), valid_stem);

        logs_assert(|lines: &[&str]| {
            let orphan_count = lines.iter().filter(|l| l.contains("skip_orphan")).count();
            let malformed_count = lines
                .iter()
                .filter(|l| l.contains("skip_malformed_uuid"))
                .count();
            if orphan_count != 2 {
                return Err(format!("expected 2 skip_orphan events, got {orphan_count}"));
            }
            if malformed_count != 1 {
                return Err(format!(
                    "expected 1 skip_malformed_uuid event, got {malformed_count}"
                ));
            }
            Ok(())
        });
    }

    #[tracing_test::traced_test]
    #[test]
    fn list_with_dir_skip_events_do_not_leak_offending_stem_string() {
        // DENY-list compliance: `note_id` strings (and the offending
        // pre-parse stem variants) must never appear in any captured
        // tracing field. Per `src-tauri/AGENTS.md` "Secret-handling
        // logging discipline".
        let tmp = ScopedTempDir::new("list-trace-deny").unwrap();
        let notes_dir = notes_dir_under(tmp.path()).unwrap();

        // Distinctive, hard-to-mistake stem strings.
        let orphan_name = "alphareconnaissancehallmark.txt";
        let malformed_stem = "betacontradictionperformative";
        std::fs::write(notes_dir.join(orphan_name), b"\0").unwrap();
        std::fs::write(notes_dir.join(format!("{malformed_stem}.myn")), b"\0").unwrap();

        let _ = enumerate_notes_dir(&notes_dir).unwrap();

        assert!(
            !logs_contain(orphan_name),
            "offending non-.myn filename must not appear in tracing fields"
        );
        assert!(
            !logs_contain(malformed_stem),
            "offending malformed-UUID stem must not appear in tracing fields"
        );
    }

    #[cfg(target_os = "linux")]
    #[tracing_test::traced_test]
    #[test]
    fn list_with_dir_emits_skip_orphan_for_non_utf8_filename() {
        // `name.to_str()` None branch is exercised here. Linux ext4
        // accepts arbitrary bytes; APFS / NTFS normalize, so this test
        // is `#[cfg(target_os = "linux")]`-gated. Production code path
        // is platform-agnostic — when an invalid-UTF-8 entry appears
        // (corrupt FS, foreign tooling), it is treated as an orphan.
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;

        let tmp = ScopedTempDir::new("list-trace-non-utf8").unwrap();
        let notes_dir = notes_dir_under(tmp.path()).unwrap();

        // Invalid UTF-8 prefix (lone continuation bytes) + `.myn` suffix
        // bytes; the entry will hit the `to_str()` None branch before
        // any extension check runs.
        let bad_bytes: &[u8] = b"\xff\xfename.myn";
        let bad_name = OsStr::from_bytes(bad_bytes);
        std::fs::write(notes_dir.join(bad_name), b"\0").unwrap();

        let result = enumerate_notes_dir(&notes_dir).unwrap();

        assert!(result.is_empty(), "non-UTF-8 entry must be skipped");
        assert!(
            logs_contain("skip_orphan"),
            "non-UTF-8 filename must hit the skip_orphan branch"
        );
    }

    // ---- note_set_field (view-manifests task 5) -----------------------------

    mod set_field {
        use super::super::*;
        use crate::host::NoopHost;
        use crate::plugins::vault_unlock::state::{fixture_unlocked_with_keys, test_vault_id};
        use crate::test_support::ScopedTempDir;
        use protocol::saved_view::{FilterNode, SavedView, ViewType};
        use protocol::{derive_subkey, SubkeyRole, AEAD_NONCE_LEN};
        use std::collections::BTreeMap;

        const VIEW_ID: &str = "0190a000-0000-7000-8000-0000000000aa";
        const NOTE_UUID: [u8; 16] = [
            0x01, 0x90, 0xa0, 0x00, 0x00, 0x00, 0x70, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x0b,
        ];
        const ROOT_BYTE: u8 = 0x42;
        const ITEMS_BYTE: u8 = 0x99;
        const ACCOUNT_BYTE: u8 = 0x33;

        fn note_id_string() -> String {
            uuid::Uuid::from_bytes(NOTE_UUID).hyphenated().to_string()
        }

        fn view(write_fields: &[&str]) -> SavedView {
            SavedView {
                id: VIEW_ID.to_string(),
                name: "Review queue".to_string(),
                view_type: ViewType::Table,
                filters: FilterNode::All,
                sort: None,
                group_by: None,
                columns: vec!["status".to_string()],
                card_size: None,
                image: None,
                image_aspect_ratio: None,
                version: Some(1),
                write_fields: write_fields.iter().map(|f| f.to_string()).collect(),
                lanes: Vec::new(),
                template: None,
            }
        }

        /// A vault on disk: `vault.meta` (for the prefs AAD), `vault.prefs`
        /// carrying the view + its approval, and one note blob.
        fn seed(
            name: &str,
            body: &str,
            v: SavedView,
            approvals: BTreeMap<String, u64>,
            crdt: bool,
        ) -> (ScopedTempDir, VaultRuntimeState) {
            let tmp = ScopedTempDir::new(name).expect("tempdir");
            let root = tmp.path();
            let notes_dir = crate::paths::notes_dir_under(root).expect("notes dir");

            let meta = protocol::VaultMeta {
                account_number_hash: [ACCOUNT_BYTE; 16],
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
                root.join("vault.meta"),
                protocol::serialize_vault_meta(&meta),
            )
            .expect("seed vault.meta");

            let prefs = protocol::PrefsView {
                saved_views: vec![v],
                opaque_saved_views: Vec::new(),
                view_order: vec![VIEW_ID.to_string()],
                view_approvals: approvals,
                ..protocol::PrefsView::default()
            };
            let prefs_key = derive_subkey(&[ROOT_BYTE; 32], SubkeyRole::PrefsKey);
            let blob = protocol::encode_prefs_blob_raw(
                &prefs_key,
                &[ACCOUNT_BYTE; 16],
                &prefs,
                &[0x77u8; AEAD_NONCE_LEN],
            )
            .expect("encode prefs");
            std::fs::write(root.join("vault.prefs"), blob).expect("seed vault.prefs");

            let items_key = [ITEMS_BYTE; 32];
            let items_key_id = [1u8; 16];
            let note_blob = if crdt {
                crate::plugins::notes::crdt::encode_note_blob_at_millis(
                    body,
                    &items_key,
                    &items_key_id,
                    &NOTE_UUID,
                    &[0x05u8; 16],
                    1_765_432_000_000,
                )
                .expect("encode nc05 note")
            } else {
                protocol::encode_new_note_blob_raw(
                    &items_key,
                    &items_key_id,
                    &NOTE_UUID,
                    &[0x55u8; 32],
                    &[8u8; 24],
                    &[9u8; 24],
                    body.as_bytes(),
                )
                .expect("encode my01 note")
            };
            std::fs::write(
                notes_dir.join(format!("{}.myn", note_id_string())),
                &note_blob,
            )
            .expect("seed note");

            let state = VaultRuntimeState::default();
            let unlocked = fixture_unlocked_with_keys(ROOT_BYTE, ITEMS_BYTE, 1);
            futures_block_on(state.set_unlocked(test_vault_id(), unlocked));
            (tmp, state)
        }

        fn futures_block_on<F: core::future::Future>(f: F) -> F::Output {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("runtime")
                .block_on(f)
        }

        fn approved() -> BTreeMap<String, u64> {
            BTreeMap::from([(VIEW_ID.to_string(), 1u64)])
        }

        fn read_note(root: &std::path::Path) -> Vec<u8> {
            std::fs::read(
                crate::paths::notes_dir_under(root)
                    .expect("notes dir")
                    .join(format!("{}.myn", note_id_string())),
            )
            .expect("read note blob")
        }

        fn decrypt_note(root: &std::path::Path) -> String {
            let blob = read_note(root);
            let decrypted = protocol::decode_note(
                &blob,
                &NOTE_UUID,
                &zeroize::Zeroizing::new([ITEMS_BYTE; 32]),
                &[1u8; 16],
            )
            .expect("decode note");
            String::from_utf8(decrypted.plaintext().to_vec()).expect("note utf8")
        }

        fn set_field(
            tmp: &ScopedTempDir,
            state: &VaultRuntimeState,
            view_id: &str,
            field: &str,
            expected: Option<&str>,
            new_value: &str,
        ) -> Result<NoteSetFieldOutcome, NoteSetFieldError> {
            set_field_with_hooks(
                tmp,
                state,
                std::sync::Arc::new(crate::hooks::NoopHooks),
                view_id,
                field,
                expected,
                new_value,
            )
        }

        fn set_field_with_hooks(
            tmp: &ScopedTempDir,
            state: &VaultRuntimeState,
            hooks: crate::hooks::Hooks,
            view_id: &str,
            field: &str,
            expected: Option<&str>,
            new_value: &str,
        ) -> Result<NoteSetFieldOutcome, NoteSetFieldError> {
            let registry = crate::plugins::live::LiveSessionRegistry::default();
            futures_block_on(note_set_field_with_dir(
                crate::paths::notes_dir_under(tmp.path()).expect("notes dir"),
                state,
                &hooks,
                note_id_string(),
                view_id.to_string(),
                field.to_string(),
                expected.map(str::to_string),
                new_value.to_string(),
                &crate::vault_io::StdVaultIo,
                &NoopHost,
                &registry,
            ))
        }

        /// The core acceptance: the precondition is VALUE-anchored, so a body
        /// that changed underneath the caller does not block a field write.
        #[test]
        fn a_body_only_change_does_not_block_the_write() {
            let (tmp, state) = seed(
                "set-field-body",
                "---\nstatus: reading\n---\n\nfirst body\n",
                view(&["status"]),
                approved(),
                false,
            );
            // Somebody edited the BODY after the caller read the field value.
            let blobs = read_note(tmp.path());
            let decrypted = protocol::decode_note(
                &blobs,
                &NOTE_UUID,
                &zeroize::Zeroizing::new([ITEMS_BYTE; 32]),
                &[1u8; 16],
            )
            .expect("decode");
            let edited = protocol::encode_update(
                decrypted,
                b"---\nstatus: reading\n---\n\na completely different body\n",
            )
            .expect("re-encode body");
            std::fs::write(
                crate::paths::notes_dir_under(tmp.path())
                    .expect("notes dir")
                    .join(format!("{}.myn", note_id_string())),
                edited,
            )
            .expect("write edited body");

            let hooks: crate::hooks::Hooks =
                crate::test_support::RecordingHooks::capturing_snapshots("snap-7f3a");
            let outcome = set_field_with_hooks(
                &tmp,
                &state,
                hooks,
                VIEW_ID,
                "status",
                Some("reading"),
                "done",
            )
            .expect("the field did not change, so the write must land");
            assert_eq!(
                outcome.snapshot_id.as_deref(),
                Some("snap-7f3a"),
                "the pre-write snapshot id must reach the caller: a grouped undo needs to know which notes it can restore",
            );
            let after = decrypt_note(tmp.path());
            assert!(after.contains("status: done"), "field written: {after}");
            assert!(
                after.contains("a completely different body"),
                "the body the caller never claimed must be preserved: {after}",
            );
        }

        /// The other direction: the same field changed underneath, so the write
        /// refuses and the note on disk is byte-identical afterwards.
        #[test]
        fn a_same_field_change_refuses_and_leaves_the_note_untouched() {
            let (tmp, state) = seed(
                "set-field-changed",
                "---\nstatus: reading\n---\n\nbody\n",
                view(&["status"]),
                approved(),
                false,
            );
            std::fs::write(
                crate::paths::notes_dir_under(tmp.path())
                    .expect("notes dir")
                    .join(format!("{}.myn", note_id_string())),
                {
                    let blob = read_note(tmp.path());
                    let decrypted = protocol::decode_note(
                        &blob,
                        &NOTE_UUID,
                        &zeroize::Zeroizing::new([ITEMS_BYTE; 32]),
                        &[1u8; 16],
                    )
                    .expect("decode");
                    protocol::encode_update(decrypted, b"---\nstatus: abandoned\n---\n\nbody\n")
                        .expect("re-encode")
                },
            )
            .expect("write concurrent field change");
            let before = read_note(tmp.path());

            let err = set_field(&tmp, &state, VIEW_ID, "status", Some("reading"), "done")
                .expect_err("the field moved, so the write must refuse");
            assert_eq!(err, NoteSetFieldError::FieldChanged);
            assert_eq!(read_note(tmp.path()), before, "nothing may be written");
        }

        #[test]
        fn an_unapproved_view_refuses_and_writes_nothing() {
            let (tmp, state) = seed(
                "set-field-unapproved",
                "---\nstatus: reading\n---\n\nbody\n",
                view(&["status"]),
                BTreeMap::new(),
                false,
            );
            let before = read_note(tmp.path());
            let err = set_field(&tmp, &state, VIEW_ID, "status", Some("reading"), "done")
                .expect_err("an unapproved view must not write");
            assert_eq!(err, NoteSetFieldError::NotApproved);
            assert_eq!(read_note(tmp.path()), before);
        }

        #[test]
        fn an_unknown_view_id_refuses_as_unapproved() {
            let (tmp, state) = seed(
                "set-field-unknown-view",
                "---\nstatus: reading\n---\n\nbody\n",
                view(&["status"]),
                approved(),
                false,
            );
            let err = set_field(
                &tmp,
                &state,
                "0190a000-0000-7000-8000-0000000000ff",
                "status",
                Some("reading"),
                "done",
            )
            .expect_err("a view nobody stored cannot be approved");
            assert_eq!(err, NoteSetFieldError::NotApproved);
        }

        /// Approval is an EQUALITY against the stored version, so a version bump
        /// revokes it with nothing to clear.
        #[test]
        fn approving_an_older_version_refuses_after_a_bump() {
            let (tmp, state) = seed(
                "set-field-old-approval",
                "---\nstatus: reading\n---\n\nbody\n",
                view(&["status"]),
                BTreeMap::from([(VIEW_ID.to_string(), 0u64)]),
                false,
            );
            let err = set_field(&tmp, &state, VIEW_ID, "status", Some("reading"), "done")
                .expect_err("the stored approval names version 0, the definition is version 1");
            assert_eq!(err, NoteSetFieldError::NotApproved);
        }

        #[test]
        fn an_undeclared_field_refuses() {
            let (tmp, state) = seed(
                "set-field-undeclared",
                "---\nstatus: reading\n---\n\nbody\n",
                view(&["rating"]),
                approved(),
                false,
            );
            let err = set_field(&tmp, &state, VIEW_ID, "status", Some("reading"), "done")
                .expect_err("the view declares rating, not status");
            assert_eq!(err, NoteSetFieldError::FieldNotDeclared);
        }

        /// A reserved marker refuses EVEN WHEN the view declares it, because a
        /// property write must never be able to take a note out of the live
        /// tree.
        #[test]
        fn a_declared_reserved_marker_still_refuses() {
            let (tmp, state) = seed(
                "set-field-reserved",
                "---\nstatus: reading\n---\n\nbody\n",
                view(&["trashed", "archived", "deleted"]),
                approved(),
                false,
            );
            for marker in ["trashed", "archived", "deleted"] {
                let err = set_field(&tmp, &state, VIEW_ID, marker, None, "2026-01-01T00:00:00Z")
                    .expect_err("a reserved marker must refuse even when declared");
                assert_eq!(err, NoteSetFieldError::FieldReserved, "marker {marker}");
            }
        }

        #[test]
        fn a_quoted_and_an_unquoted_value_of_the_same_text_compare_equal() {
            // The note holds a BARE `3`; the caller expects the string "3".
            let (tmp, state) = seed(
                "set-field-quoting",
                "---\npriority: 3\n---\n\nbody\n",
                view(&["priority"]),
                approved(),
                false,
            );
            set_field(&tmp, &state, VIEW_ID, "priority", Some("3"), "4")
                .expect("quoting is not a value change");
            let after = decrypt_note(tmp.path());
            assert!(
                after.contains("priority: \"4\""),
                "written as a string: {after}"
            );
        }

        #[test]
        fn an_absent_field_expects_none_and_is_created() {
            let (tmp, state) = seed(
                "set-field-absent",
                "---\ntitle: Notes\n---\n\nbody\n",
                view(&["status"]),
                approved(),
                false,
            );
            set_field(&tmp, &state, VIEW_ID, "status", None, "done")
                .expect("an absent field matches an absent expectation");
            let after = decrypt_note(tmp.path());
            assert!(
                after.contains("title: Notes"),
                "other keys survive: {after}"
            );
            assert!(after.contains("status: done"), "field created: {after}");
        }

        /// "Omit the expected value to mean the field is absent" is a promise about
        /// the KEY: a block-scalar property reads as no scalar, so without a
        /// presence check an omitted expectation would overwrite it.
        #[test]
        fn a_block_scalar_is_present_and_refuses_an_absent_expectation() {
            let (tmp, state) = seed(
                "set-field-block-scalar",
                "---\nstatus: |\n  one\n  two\n---\n\nbody\n",
                view(&["status"]),
                approved(),
                false,
            );
            let before = read_note(tmp.path());
            let err = set_field(&tmp, &state, VIEW_ID, "status", None, "done")
                .expect_err("a block scalar is a present field, not an absent one");
            assert_eq!(err, NoteSetFieldError::FieldChanged);
            assert_eq!(read_note(tmp.path()), before, "nothing may be written");
        }

        /// The CRDT arm: the same command, the same checks, no snapshot (its
        /// change graph is the history), and the body untouched.
        #[test]
        fn a_crdt_note_takes_the_same_field_write_and_reports_no_snapshot() {
            let (tmp, state) = seed(
                "set-field-crdt",
                "---\nstatus: reading\n---\n\nnc05 body\n",
                view(&["status"]),
                approved(),
                true,
            );
            let outcome = set_field(&tmp, &state, VIEW_ID, "status", Some("reading"), "done")
                .expect("nc05 field write");
            assert_eq!(
                outcome.snapshot_id, None,
                "a CRDT note captures no snapshot: its change graph is the history",
            );
            let text = crate::plugins::notes::crdt::decode_note_blob(
                &read_note(tmp.path()),
                &NOTE_UUID,
                &zeroize::Zeroizing::new([ITEMS_BYTE; 32]),
                &[1u8; 16],
            )
            .expect("decode nc05");
            assert!(text.contains("status: done"), "field written: {text}");
            assert!(text.contains("nc05 body"), "body preserved: {text}");
        }

        #[test]
        fn a_locked_vault_refuses_before_reading_anything() {
            let tmp = ScopedTempDir::new("set-field-locked").expect("tempdir");
            let state = VaultRuntimeState::default();
            let err = set_field(&tmp, &state, VIEW_ID, "status", None, "done")
                .expect_err("a locked vault must refuse");
            assert_eq!(err, NoteSetFieldError::VaultLocked);
        }

        /// The patcher preserves everything outside the one key, end to end
        /// through the real encrypt/decrypt path.
        #[test]
        fn the_write_preserves_the_body_other_keys_order_and_a_trailing_comment() {
            let body = "---\ntitle: Books\nstatus: reading  # started in january\nrating: 4\n---\n\nLine one\nLine two\n";
            let (tmp, state) = seed(
                "set-field-preserves",
                body,
                view(&["status"]),
                approved(),
                false,
            );
            set_field(&tmp, &state, VIEW_ID, "status", Some("reading"), "done").expect("write");
            assert_eq!(
                decrypt_note(tmp.path()),
                "---\ntitle: Books\nstatus: done  # started in january\nrating: 4\n---\n\nLine one\nLine two\n",
            );
        }
    }
}
