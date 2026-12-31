// SPDX-License-Identifier: AGPL-3.0-only
//! The anchored edit and the move: the two write verbs that change text that is
//! already there (external-mcp-connection task 15).
//!
//! ## Nothing here is a second implementation
//!
//! [`place`], [`move_note`], [`edit_moves_note`] and [`edit_hides_note`] are the
//! agent's own, already reviewed against the failures they close
//! (`myne-md/myne#622`, `#848`). This module adds the three things an external
//! caller needs and the agent path does not: a scope check against the write grant,
//! a restore point, and a set of closed reasons a client can branch on. Writing a
//! second anchored-edit implementation would be the drift the repository warns
//! about twice already, and here it would be worse than duplication: the near-miss
//! rule and the frontmatter clamps are the whole safety argument, and a copy is the
//! place they quietly diverge.
//!
//! ## The exactly-once rule is the sync answer
//!
//! An edit names an exact passage and requires it to occur exactly once. Zero and
//! several are refusals with distinct causes, and a near-miss is simply zero: there
//! is no fuzzy matching to place approximately. Because the anchor is content
//! rather than an offset, a note that changed between the caller's read and this
//! write fails to match and is refused. That is the whole of the conflict answer,
//! and the expected-base guard
//! ([`McpNoteWriter::overwrite_note`](super::intent::McpNoteWriter::overwrite_note))
//! closes the narrower race where the note changes between THIS read and THIS write.
//!
//! ## An edit cannot move a note, hide a note, or rewrite its frontmatter
//!
//! [`edit_moves_note`] compares the note's folder before and after, and
//! [`edit_hides_note`] compares its archive, trash, delete, template and conflict
//! markers. Both are checked here rather than trusted to the replacement text,
//! because the text is the caller's: an anchored edit whose replacement rewrote
//! `folder:` would be a move out of a granted folder with nothing reading where it
//! landed, and one that added `deleted:` would be a delete wearing an edit's name.
//! A move has its own verb, where the destination is a field the grant can be
//! checked against.

use serde::{Deserialize, Serialize};

use super::error::McpToolError;
use super::intent::{
    base_hash_hex, check_existing, edit_refusal, take_restore_point, Gate, McpNoteWriter,
    WriteAnswer,
};
use super::scope::ConnectionScope;
use super::tools::McpNoteSource;
use super::write_scope::{WriteRoute, WriteScope};
use crate::folder_key::canonical_input_folder;

/// `note_edit`'s arguments.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NoteEditRequest {
    /// The note to change.
    pub note_id: String,
    /// The exact text to find. Must occur exactly once.
    pub source: String,
    /// What replaces it.
    pub replacement: String,
}

/// `note_move`'s arguments.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NoteMoveRequest {
    /// The note to move.
    pub note_id: String,
    /// The destination folder. Must be inside the write grant.
    pub folder: String,
}

/// What an edit answered with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditedNote {
    /// The note that changed.
    pub note_id: String,
    /// The folder it lives in, canonical (`projects/`, the root as `""`).
    pub folder: String,
    /// The bytes the replacement added, so a caller that sent a large passage
    /// learns what it did rather than assuming.
    pub added_bytes: usize,
}

/// What a move answered with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MovedNote {
    /// The note that moved.
    pub note_id: String,
    /// The folder it came from, canonical.
    pub from: String,
    /// The folder it went to, canonical.
    pub to: String,
}

/// `note_edit`: replace one passage, located by its exact text.
pub async fn note_edit(
    read: &ConnectionScope,
    write: &WriteScope,
    request: NoteEditRequest,
    source: &dyn McpNoteSource,
    writer: &dyn McpNoteWriter,
) -> Result<WriteAnswer<EditedNote>, McpToolError> {
    read.require_granted()?;
    write.require_granted()?;
    let folder_key = match check_existing(read, write, &request.note_id, source).await? {
        Gate::Queued(folder) => return Ok(WriteAnswer::Queued { folder }),
        Gate::Writable(folder) => folder,
    };
    let current = source.read_body(&request.note_id).await?;
    let next = crate::plugins::agent::edit::place(&current, &request.source, &request.replacement)
        .map_err(|rejection| edit_refusal(&request.note_id, rejection))?;
    // The two clamps the agent path applies to every anchored edit, applied here for
    // the same reason: an edit that moves or hides a note is not an edit.
    if crate::plugins::agent::frontmatter::edit_moves_note(&current, &next) {
        return Err(McpToolError::EditWouldMove);
    }
    if crate::plugins::agent::hide::edit_hides_note(&current, &next) {
        return Err(McpToolError::EditWouldHide);
    }
    // A title change is a rename: links in OTHER notes are keyed by this note's
    // title, and rewriting them is outside any folder grant. Retitling stays a UI
    // action; checked after the hide guard so a replacement that both retitles and
    // adds a marker still answers the hide refusal.
    if edit_retitles_note(&current, &next) {
        return Err(McpToolError::EditWouldRetitle);
    }
    // **The restore point is taken HERE, after the result is known to be a real
    // edit, and immediately before the write.** It used to come first, which meant
    // every refusal that happens after the gate — a missing anchor, an ambiguous
    // one, an edit that would move or hide the note — still left a snapshot of a
    // note nobody changed. That spends the restore-point budget and puts an undo
    // entry in the history for a write that never happened. The window this opens
    // is closed by the expected-base-hash guard on `overwrite_note`: the snapshot
    // and the write are both computed from `current`, so if the note changed in
    // between, the write is refused as `note_changed`.
    take_restore_point(&request.note_id, writer).await?;
    let added = next.len().saturating_sub(current.len());
    writer
        .overwrite_note(&request.note_id, &next, &base_hash_hex(&current))
        .await?;
    Ok(WriteAnswer::Applied(EditedNote {
        note_id: request.note_id,
        added_bytes: added,
        folder: folder_key,
    }))
}

/// Whether an edit changes the title the sidebar and wikilinks resolve.
///
/// Uses `resolve_note_title` (frontmatter `title:`, else the first H1) rather
/// than only the `title:` line, so adding or rewriting the H1 of an untitled
/// note is caught too. Both sides are compared as resolved strings.
pub fn edit_retitles_note(before: &str, after: &str) -> bool {
    use crate::plugins::notes::title_extract::resolve_note_title;
    resolve_note_title(before.as_bytes()) != resolve_note_title(after.as_bytes())
}

/// `note_move`: a note and a destination folder, both inside the write grant.
///
/// **Both halves, not just the destination.** A move takes the note OUT of the
/// folder it was in, so a grant that named only the destination would let a client
/// empty a folder the user never gave it. The source folder is the note's own, read
/// from the index rather than from the caller.
pub async fn note_move(
    read: &ConnectionScope,
    write: &WriteScope,
    request: NoteMoveRequest,
    source: &dyn McpNoteSource,
    writer: &dyn McpNoteWriter,
) -> Result<WriteAnswer<MovedNote>, McpToolError> {
    read.require_granted()?;
    write.require_granted()?;
    let from = match check_existing(read, write, &request.note_id, source).await? {
        Gate::Queued(folder) => return Ok(WriteAnswer::Queued { folder }),
        Gate::Writable(folder) => folder,
    };
    // The destination is a separate decision from the source, so it is checked
    // separately: readable first (a note put where the connection cannot read is a
    // note it loses), then writable. A destination that is readable but not writable
    // is a proposal, exactly like a create into the same folder.
    let to = canonical_input_folder(&request.folder);
    if !read.covers_key(&to) {
        return Err(McpToolError::OutOfScopeFolder { folder: to });
    }
    match write.route(&to) {
        WriteRoute::Apply => {}
        WriteRoute::Queue => return Ok(WriteAnswer::Queued { folder: to }),
        WriteRoute::Refuse(error) => return Err(error),
    }
    // The restore point is taken AFTER the destination is settled AND after the new
    // text exists, and the order is the whole difference: a move into a folder the
    // grant does not cover, a move to the folder the note is already in and a
    // destination the frontmatter cannot carry are all answered before it, so none
    // of them costs a snapshot.
    let current = source.read_body(&request.note_id).await?;
    let folder_display = crate::folder_key::display_input_folder(&request.folder);
    let next = crate::plugins::agent::edit::move_note_display(&current, &folder_display)
        .map_err(|rejection| edit_refusal(&request.note_id, rejection))?;
    take_restore_point(&request.note_id, writer).await?;
    writer
        .overwrite_note(&request.note_id, &next, &base_hash_hex(&current))
        .await?;
    Ok(WriteAnswer::Applied(MovedNote {
        note_id: request.note_id,
        from,
        to,
    }))
}
