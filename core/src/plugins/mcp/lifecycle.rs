// SPDX-License-Identifier: AGPL-3.0-only
//! Lifecycle verbs: trash/restore, archive/unarchive, template/untemplate and
//! note history.
//!
//! Every transition is the same shape: the note is resolved through the same
//! write gate every write verb uses ([`check_existing`]), its current state is
//! read from its own bytes, a marker field is written (or removed) with the
//! frontmatter splice that already owns those fields, and the result is written
//! through the writer's guarded overwrite — so a live session, a restore point
//! before the write and the expected-base guard all apply exactly as they do to
//! `note_edit`.
//!
//! **Transitions mirror the UI's invariants.** Trashing clears `archived:`;
//! archiving clears `trashed:`; template sets the bare literal `true` and
//! untemplate removes the marker. Each transition is idempotent: asking for a
//! state the note is already in writes nothing and answers the state it is in.

use serde::{Deserialize, Serialize};

use super::error::McpToolError;
use super::intent::{
    base_hash_hex, check_existing, take_restore_point, Gate, McpNoteWriter, WriteAnswer,
};
use super::scope::ConnectionScope;
use super::tools::{facts_for, McpNoteSource, NoteFacts, NoteState};
use crate::plugins::notes::frontmatter_patch;

/// `note_trash`, `note_restore`, `note_archive`, `note_unarchive`,
/// `note_template` and `note_untemplate` all take one note id.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NoteTransitionRequest {
    pub note_id: String,
}

/// What a state transition answers: the note, its folder, and the state it is
/// in AFTER the write (or the state it was already in for a no-op).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleNote {
    pub note_id: String,
    pub folder: String,
    pub state: String,
}

/// Which lifecycle transition a verb asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transition {
    Trash,
    Restore,
    Archive,
    Unarchive,
    Template,
    Untemplate,
}

/// One RFC 3339 UTC timestamp from Unix milliseconds.
fn rfc3339_utc(now_unix_ms: u64) -> String {
    jiff::Timestamp::from_millisecond(i64::try_from(now_unix_ms).unwrap_or(i64::MAX))
        .map(|timestamp| timestamp.to_string())
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string())
}

/// Apply one transition to the note's frontmatter, returning the new body (or
/// the input unchanged for a no-op).
fn transitioned_body(
    current: &str,
    state: NoteState,
    transition: Transition,
    now_unix_ms: u64,
) -> Result<String, McpToolError> {
    let bytes = current.as_bytes();
    let patch = |field: &str, value: &str| {
        frontmatter_patch::set_raw_field(bytes, field, value)
            .map_err(|_| McpToolError::VaultUnavailable)
    };
    let remove = |field: &str| {
        frontmatter_patch::remove_field(bytes, field).map_err(|_| McpToolError::VaultUnavailable)
    };
    let next = match transition {
        Transition::Trash => {
            if state == NoteState::Trash {
                return Ok(current.to_string());
            }
            let cleared = if state == NoteState::Archive {
                remove("archived")?
            } else {
                bytes.to_vec()
            };
            frontmatter_patch::set_raw_field(&cleared, "trashed", &rfc3339_utc(now_unix_ms))
                .map_err(|_| McpToolError::VaultUnavailable)?
        }
        Transition::Restore => {
            if state != NoteState::Trash {
                return Ok(current.to_string());
            }
            remove("trashed")?
        }
        Transition::Archive => {
            if state == NoteState::Archive {
                return Ok(current.to_string());
            }
            let cleared = if state == NoteState::Trash {
                remove("trashed")?
            } else {
                bytes.to_vec()
            };
            frontmatter_patch::set_raw_field(&cleared, "archived", &rfc3339_utc(now_unix_ms))
                .map_err(|_| McpToolError::VaultUnavailable)?
        }
        Transition::Unarchive => {
            if state != NoteState::Archive {
                return Ok(current.to_string());
            }
            remove("archived")?
        }
        Transition::Template => {
            if state == NoteState::Template {
                return Ok(current.to_string());
            }
            patch("template", "true")?
        }
        Transition::Untemplate => {
            if state != NoteState::Template {
                return Ok(current.to_string());
            }
            remove("template")?
        }
    };
    String::from_utf8(next).map_err(|_| McpToolError::VaultUnavailable)
}

/// Apply one lifecycle transition as a write verb.
pub async fn note_transition(
    read: &ConnectionScope,
    write: &super::write_scope::WriteScope,
    request: NoteTransitionRequest,
    source: &dyn McpNoteSource,
    writer: &dyn McpNoteWriter,
    transition: Transition,
    now_unix_ms: u64,
) -> Result<WriteAnswer<LifecycleNote>, McpToolError> {
    read.require_granted()?;
    write.require_granted()?;
    let folder_key = match check_existing(read, write, &request.note_id, source).await? {
        Gate::Queued(folder) => return Ok(WriteAnswer::Queued { folder }),
        Gate::Writable(folder) => folder,
    };
    let current = source.read_body(&request.note_id).await?;
    let state = NoteState::from_body(&current);
    // The gate above already checked the state is visible; a state that changed
    // between the gate and the body read is refused as stale rather than acted
    // on against a belief that has moved on.
    if state == NoteState::Hidden {
        return Err(McpToolError::UnknownNote {
            note_id: request.note_id,
        });
    }
    let next = transitioned_body(&current, state, transition, now_unix_ms)?;
    if next != current {
        take_restore_point(&request.note_id, writer).await?;
        writer
            .overwrite_note(&request.note_id, &next, &base_hash_hex(&current))
            .await?;
    }
    Ok(WriteAnswer::Applied(LifecycleNote {
        note_id: request.note_id,
        folder: folder_key,
        state: NoteState::from_body(&next).token().to_string(),
    }))
}

/// `note_history`'s arguments.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NoteHistoryRequest {
    pub note_id: String,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub cursor: Option<String>,
}

/// `note_history_restore`'s arguments.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NoteHistoryRestoreRequest {
    pub note_id: String,
    pub snapshot_id: String,
}

/// What `note_history_restore` answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoredHistory {
    pub note_id: String,
    pub snapshot_id: String,
    pub folder: String,
}

/// Whether a note may be addressed by history verbs at all: it must exist, be
/// in a state the grant opens, and sit in a readable folder.
async fn readable_note(
    read: &ConnectionScope,
    source: &dyn McpNoteSource,
    note_id: &str,
) -> Result<NoteFacts, McpToolError> {
    read.require_granted()?;
    let records = source.records().await?;
    let Some(facts) = facts_for(&records, source, note_id).await? else {
        return Err(McpToolError::UnknownNote {
            note_id: note_id.to_string(),
        });
    };
    if !read.state_visible(facts.state) {
        return Err(McpToolError::UnknownNote {
            note_id: note_id.to_string(),
        });
    }
    if !read.covers_key(&facts.folder_key()) {
        return Err(McpToolError::OutOfScopeNote {
            note_id: note_id.to_string(),
        });
    }
    Ok(facts)
}

/// `note_history`: one note's saved revisions, newest first, paginated.
pub async fn note_history(
    read: &ConnectionScope,
    request: NoteHistoryRequest,
    source: &dyn McpNoteSource,
) -> Result<super::tools::Page<super::tools::SnapshotRow>, McpToolError> {
    readable_note(read, source, &request.note_id).await?;
    let fingerprint = super::cursor::request_fingerprint(&request);
    let offset = super::cursor::start_offset(request.cursor.as_deref(), &fingerprint)
        .map_err(|_| McpToolError::InvalidCursor)?;
    let limit = super::tools::clamped_history_limit(request.limit);
    let mut rows = source.history(&request.note_id).await?;
    rows.sort_by(|a, b| {
        b.captured_at_ms
            .cmp(&a.captured_at_ms)
            .then_with(|| b.snapshot_id.cmp(&a.snapshot_id))
    });
    let total_count = rows.len();
    let start = offset.min(total_count);
    let page_end = (start + limit).min(total_count);
    let items: Vec<super::tools::SnapshotRow> = rows
        .into_iter()
        .skip(start)
        .take(page_end - start)
        .collect();
    let next_cursor =
        (page_end < total_count).then(|| super::cursor::encode(&fingerprint, page_end));
    Ok(super::tools::Page {
        items,
        truncated: page_end < total_count,
        total_count,
        next_cursor,
    })
}

/// `note_history_restore`: write one saved revision back over the note.
///
/// An explicit exception to the surface's refusal of whole-body replacement:
/// the body comes from the user's OWN snapshot store, the write is gated by the
/// same write scope and takes a restore point first (so the restore itself can
/// be undone), and the snapshot id must be one of this note's own revisions.
pub async fn note_history_restore(
    read: &ConnectionScope,
    write: &super::write_scope::WriteScope,
    request: NoteHistoryRestoreRequest,
    source: &dyn McpNoteSource,
    writer: &dyn McpNoteWriter,
) -> Result<WriteAnswer<RestoredHistory>, McpToolError> {
    read.require_granted()?;
    write.require_granted()?;
    let folder_key = match check_existing(read, write, &request.note_id, source).await? {
        Gate::Queued(folder) => return Ok(WriteAnswer::Queued { folder }),
        Gate::Writable(folder) => folder,
    };
    let known = source
        .history(&request.note_id)
        .await?
        .iter()
        .any(|row| row.snapshot_id == request.snapshot_id);
    if !known {
        return Err(McpToolError::UnknownSnapshot {
            snapshot_id: request.snapshot_id,
        });
    }
    // A saved revision is not a licence to write around the edit clamps: the
    // restored body must stay in the same folder, in the same working-set
    // state and under the same title before anything is restored.
    let current = source.read_body(&request.note_id).await?;
    let snapshot = source
        .snapshot_body(&request.note_id, &request.snapshot_id)
        .await?;
    if crate::plugins::agent::frontmatter::edit_moves_note(&current, &snapshot) {
        return Err(McpToolError::EditWouldMove);
    }
    if NoteState::from_body(&snapshot) != NoteState::from_body(&current) {
        return Err(McpToolError::EditWouldHide);
    }
    if super::anchor::edit_retitles_note(&current, &snapshot) {
        return Err(McpToolError::EditWouldRetitle);
    }
    take_restore_point(&request.note_id, writer).await?;
    writer
        .restore_snapshot(&request.note_id, &request.snapshot_id)
        .await?;
    Ok(WriteAnswer::Applied(RestoredHistory {
        note_id: request.note_id,
        snapshot_id: request.snapshot_id,
        folder: folder_key,
    }))
}
