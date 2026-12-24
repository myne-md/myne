// SPDX-License-Identifier: AGPL-3.0-only
//! Attachment write verbs and the embedding lookup, as host-validated intents.
//!
//! Import, rename and move follow the write verbs' order: the read scope bounds
//! what the connection can see, the write scope routes the write to apply, queue
//! or refuse, and the host's attachment library command performs the write. The
//! payload arrives inline as standard base64 — the compiled surface has no path
//! or URL argument by rule — and is capped at [`MAX_IMPORT_BYTES`] so a request
//! stays well under the helper's 16 MiB frame.
//!
//! Delete and trash are deliberately absent: the surface has no delete anywhere,
//! and an attachment is not an exception.

use serde::{Deserialize, Serialize};

use super::error::McpToolError;
use super::intent::{McpNoteWriter, WriteAnswer};
use super::scope::ConnectionScope;
use super::tools::{FileRow, McpNoteSource};
use super::write_scope::{WriteRoute, WriteScope};
use crate::folder_key::{canonical_folder, canonical_input_folder, display_input_folder};

/// The MCP import cap in RAW bytes. Base64 of 8 MiB is ~10.7 MiB, leaving room
/// under the door's 16 MiB frame for the JSON envelope.
pub const MAX_IMPORT_BYTES: usize = 8 * 1024 * 1024;

/// `attachment_import`'s arguments.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AttachmentImportRequest {
    /// The destination folder; must be inside the write grant.
    pub folder: String,
    /// Optional display filename. The content type is sniffed host-side.
    #[serde(default)]
    pub filename: Option<String>,
    /// Standard base64 of the file bytes.
    pub content_base64: String,
}

/// `attachment_rename`'s arguments.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AttachmentRenameRequest {
    pub attachment_id: String,
    pub filename: String,
}

/// `attachment_move`'s arguments.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AttachmentMoveRequest {
    pub attachment_id: String,
    pub folder: String,
}

/// What a rename or move answers with: the row after the write.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentWritten {
    pub attachment_id: String,
    pub filename: Option<String>,
    pub folder: Option<String>,
    pub content_type: String,
    pub size: u64,
    pub created_at: u64,
}

impl From<FileRow> for AttachmentWritten {
    fn from(row: FileRow) -> Self {
        Self {
            attachment_id: row.attachment_id,
            filename: row.filename,
            folder: row.folder,
            content_type: row.content_type,
            size: row.size,
            created_at: row.created_at,
        }
    }
}

fn file_row(files: &[FileRow], attachment_id: &str) -> Result<FileRow, McpToolError> {
    files
        .iter()
        .find(|file| file.attachment_id == attachment_id)
        .cloned()
        .ok_or_else(|| McpToolError::UnknownFile {
            attachment_id: attachment_id.to_string(),
        })
}

fn row_key(row: &FileRow) -> String {
    canonical_folder(row.folder.as_deref().unwrap_or(""))
}

/// `attachment_import`: inline base64 bytes into a folder the connection may write.
///
/// The size bound is checked on the base64 length before any decode, so an
/// oversized payload is refused without allocating its decoded form. A fresh
/// import is placed in `folder`; a content-addressed dedup hit keeps its existing
/// placement (moving an existing file because a later import named a folder would
/// be a write the grant never covered).
pub async fn attachment_import(
    read: &ConnectionScope,
    write: &WriteScope,
    request: AttachmentImportRequest,
    writer: &dyn McpNoteWriter,
) -> Result<WriteAnswer<AttachmentWritten>, McpToolError> {
    read.require_granted()?;
    write.require_granted()?;
    let folder_key = canonical_input_folder(&request.folder);
    if !read.covers_key(&folder_key) {
        return Err(McpToolError::OutOfScopeFolder { folder: folder_key });
    }
    match write.route(&folder_key) {
        WriteRoute::Apply => {}
        WriteRoute::Queue => return Ok(WriteAnswer::Queued { folder: folder_key }),
        WriteRoute::Refuse(error) => return Err(error),
    }
    if let Some(name) = request.filename.as_deref() {
        if name.trim().is_empty() {
            return Err(McpToolError::InvalidName);
        }
    }
    // Upper bound from the base64 length before any decode: 3 decoded bytes per
    // 4 encoded characters, minus the trailing padding bytes. Exact for valid
    // base64, so an 8 MiB payload passes and an 8 MiB + 1 byte one is refused
    // without allocating its decoded form.
    let len = request.content_base64.len();
    let padding = request
        .content_base64
        .as_bytes()
        .iter()
        .rev()
        .take(2)
        .take_while(|byte| **byte == b'=')
        .count();
    let upper = (len / 4 * 3 + (len % 4).saturating_sub(1)).saturating_sub(padding);
    if upper > MAX_IMPORT_BYTES {
        return Err(McpToolError::AttachmentTooLarge {
            max_bytes: MAX_IMPORT_BYTES as u64,
        });
    }
    let folder_display = display_input_folder(&request.folder);
    let row = writer
        .import_attachment(
            &folder_display,
            request.filename.as_deref().map(str::trim),
            &request.content_base64,
        )
        .await?;
    // A dedup hit reports the row at its existing placement; if that folder is
    // outside this connection's read scope the answer would hand back metadata
    // the grant never covered, so the call is refused after the no-op write.
    if !read.covers_key(&row_key(&row)) {
        return Err(McpToolError::OutOfScopeFile {
            attachment_id: row.attachment_id,
        });
    }
    Ok(WriteAnswer::Applied(row.into()))
}

/// `attachment_rename`: change one attachment's display filename.
pub async fn attachment_rename(
    read: &ConnectionScope,
    write: &WriteScope,
    request: AttachmentRenameRequest,
    source: &dyn McpNoteSource,
    writer: &dyn McpNoteWriter,
) -> Result<WriteAnswer<AttachmentWritten>, McpToolError> {
    read.require_granted()?;
    write.require_granted()?;
    let files = source.files().await?;
    let row = file_row(&files, &request.attachment_id)?;
    let key = row_key(&row);
    if !read.covers_key(&key) {
        return Err(McpToolError::OutOfScopeFile {
            attachment_id: request.attachment_id,
        });
    }
    match write.route(&key) {
        WriteRoute::Apply => {}
        WriteRoute::Queue => return Ok(WriteAnswer::Queued { folder: key }),
        WriteRoute::Refuse(error) => return Err(error),
    }
    let filename = request.filename.trim();
    if filename.is_empty() {
        return Err(McpToolError::InvalidName);
    }
    let row = writer
        .rename_attachment(&request.attachment_id, filename)
        .await?;
    Ok(WriteAnswer::Applied(row.into()))
}

/// `attachment_move`: file one attachment into another readable, writable folder.
///
/// Both halves of a move are checked: the source folder must be writable or the
/// move is queued, and the destination must be readable and writable. Moving a
/// file to the folder it is already in is a no-op success.
pub async fn attachment_move(
    read: &ConnectionScope,
    write: &WriteScope,
    request: AttachmentMoveRequest,
    source: &dyn McpNoteSource,
    writer: &dyn McpNoteWriter,
) -> Result<WriteAnswer<AttachmentWritten>, McpToolError> {
    read.require_granted()?;
    write.require_granted()?;
    let files = source.files().await?;
    let row = file_row(&files, &request.attachment_id)?;
    let from = row_key(&row);
    if !read.covers_key(&from) {
        return Err(McpToolError::OutOfScopeFile {
            attachment_id: request.attachment_id,
        });
    }
    match write.route(&from) {
        WriteRoute::Apply => {}
        WriteRoute::Queue => return Ok(WriteAnswer::Queued { folder: from }),
        WriteRoute::Refuse(error) => return Err(error),
    }
    let to = canonical_input_folder(&request.folder);
    if !read.covers_key(&to) {
        return Err(McpToolError::OutOfScopeFolder { folder: to });
    }
    match write.route(&to) {
        WriteRoute::Apply => {}
        WriteRoute::Queue => return Ok(WriteAnswer::Queued { folder: to }),
        WriteRoute::Refuse(error) => return Err(error),
    }
    if from == to {
        return Ok(WriteAnswer::Applied(row.into()));
    }
    let display = display_input_folder(&request.folder);
    let row = writer
        .move_attachment(&request.attachment_id, &display)
        .await?;
    Ok(WriteAnswer::Applied(row.into()))
}
