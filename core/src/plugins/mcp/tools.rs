// SPDX-License-Identifier: AGPL-3.0-only
//! The four read tools, each clamped to a connection's resolved scope.
//!
//! ## The clamp is inseparable from the operation
//!
//! None of these functions is a check a caller performs before doing the real
//! thing; each one *is* the real thing, and takes the resolved
//! [`ConnectionScope`] plus a [`McpNoteSource`] seam. The same reasoning as
//! `super::super::agent::tools`: a shape where the clamp is its own
//! `check_scope(..)` function is a shape where one call site forgets it, and no
//! compiler says so.
//!
//! **No tool takes a scope from the request.** Every request type is
//! `deny_unknown_fields`, so a payload that tries to carry a folder list or a
//! note list is refused as malformed rather than parsed and ignored: there is no
//! field for it, and inventing one is not silently tolerated. The scope comes
//! from the stored grant, resolved by [`super::scope::resolve_scope`].
//!
//! ## Refuse versus exclude, per tool
//!
//! A NOTE-addressed tool refuses with a named cause (`out_of_scope`), because
//! the caller asked for one specific note and "here is nothing" would be a lie.
//! A SET-addressed tool excludes: `note_search` and `vault_list` omit what is
//! outside the scope rather than refusing the whole call, because one
//! out-of-scope note in the vault would otherwise make search and listing
//! unusable, and a refusal that names the note would leak its existence to a
//! caller that could not read it. `vault_state` reports the COUNT of folders
//! outside the scope, which is the only fact about them the caller is given.
//!
//! ## Search is the one tool a caller can loop
//!
//! A loop of searches is how a caller approximates reading the whole vault, so
//! search is the tool with a byte bound as well as a result bound: the excerpt
//! is capped at [`MAX_EXCERPT_BYTES`], flattened to one line, and never the
//! note. A note shorter than the cap comes back whole, which is a fact about the
//! note rather than a clamp failure; what the cap guarantees is that a vault of
//! long notes costs the caller a bounded number of bytes per call.

use super::error::McpToolError;
use super::scope::{
    existing_folders, folder_key_of, resolve_scope_with_quiet, ConnectionScope, FolderCount,
};
use crate::folder_key::canonical_folder;
use crate::plugins::agent::frontmatter::folder_of;
use crate::plugins::agent::tools::SearchHit;
use crate::plugins::vault_indices::calendar::CalendarRow;
use crate::plugins::vault_indices::state::{NoteRecord, PropertyEntry};
use protocol::McpConnectionGrant;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

/// Search results per call when the caller does not ask for a number.
pub const DEFAULT_SEARCH_LIMIT: usize = 20;

/// The most results one search may ask for.
///
/// A ceiling rather than a default: `limit` is clamped INTO this range, so a
/// caller that asks for 10 000 gets 50 rather than a refusal, and the loop cost
/// of a search stays bounded by something the host chose.
pub const MAX_SEARCH_LIMIT: usize = 50;

/// The most rows one LIST verb returns when the caller does not ask for a number.
pub const DEFAULT_LIST_LIMIT: usize = 100;

/// The most rows one list verb returns however large a `limit` it is asked for.
///
/// Sized from the calendar's own window rather than from taste: a daily series over
/// the 366 days a calendar call may span is 366 rows, and a cap below that would cut
/// a legitimate answer. Rounded up so a mixed set of series inside that window still
/// arrives in one call. Above it, the answer is truncated and says so
/// (myne-md/myne#83).
///
/// **A cap, not a page.** There is no cursor: MCP pagination covers the protocol's
/// own list methods, not tool results, and a cursor over a vault that changes
/// between calls would need its own rules for duplicates and skips. Adding cursors
/// later stays additive; removing them would not, so this keeps that door open.
pub const MAX_LIST_LIMIT: usize = 500;

/// Byte cap on one search excerpt.
///
/// Counted in BYTES, not characters, so the bound holds for a note written in a
/// four-byte script as well as for ASCII. 320 bytes is roughly two short
/// sentences: enough to recognise a hit, not enough to be a free read.
pub const MAX_EXCERPT_BYTES: usize = 320;

/// Aggregate response cap for one `note_read_many` batch, in compact JSON bytes.
///
/// The door's frame cap is 16 MiB (`src-tauri/src/cli_bridge/framing.rs`), and
/// `call_tool_result` serializes every answer TWICE: once as `structuredContent`
/// and once as the pretty-printed `content[0].text`, whose text is then escaped
/// again inside the outer reply. 1 MiB of compact item JSON leaves ample room for
/// pretty-printing, escaping and both copies, so a batch of large notes cannot
/// produce a reply the frame refuses.
pub const MAX_READ_MANY_RESPONSE_BYTES: usize = 1024 * 1024;

/// How much of the matching line to keep before the match itself, so the excerpt
/// reads as context rather than starting mid-word.
const EXCERPT_LEAD_BYTES: usize = 80;

/// The marker put where the excerpt was cut, so a truncated one never reads as a
/// note that simply ends.
const ELLIPSIS: &str = "\u{2026}";

/// Reading the vault for one tool call. The host supplies it.
///
/// Three questions in one seam because they must be answered about the SAME
/// vault: an index snapshot, a note body, a ranked search. A host that could
/// answer them from unrelated sources would be a host whose scope check and body
/// read disagree about which vault is open.
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
pub trait McpNoteSource: Send + Sync {
    /// The vault index as it is now: note id to the record the sidebar sees.
    async fn records(&self) -> Result<BTreeMap<String, NoteRecord>, McpToolError>;
    /// One note's plaintext (frontmatter and body), or
    /// [`McpToolError::UnknownNote`] when it is gone.
    async fn read_body(&self, note_id: &str) -> Result<String, McpToolError>;
    /// Rank the vault against a query, scope-blind: the EXACT pass alone.
    ///
    /// Scope filtering is this module's job, not the index's: the index does not
    /// know about connections, and teaching it would be a second place for the
    /// clamp to be wrong.
    ///
    /// The passes are separate because the door DISCARDS hits the index cannot judge
    /// — a trashed note, a folder outside the grant — and a discarded exact hit must
    /// not suppress the folded one (myne-md/myne#170).
    async fn search_exact(&self, query: &str, limit: usize)
        -> Result<Vec<SearchHit>, McpToolError>;
    /// The diacritic-FOLDED pass alone: what reaches a note that spells the query
    /// with different accents (`sirket` for `şirket`, myne-md/myne#84), scope-blind
    /// like [`Self::search_exact`].
    async fn search_folded(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<SearchHit>, McpToolError>;
    /// Every file in the vault's catalog, with the folder it is filed in.
    /// Scope-blind for the same reason [`Self::search_exact`] is.
    async fn files(&self) -> Result<Vec<FileRow>, McpToolError>;
    /// One file's extracted text. `None` when nothing was ever extracted from it,
    /// which the caller must be able to tell apart from an empty file.
    async fn file_text(&self, attachment_id: &str) -> Result<Option<String>, McpToolError>;
    /// The calendar between two days, bounded by the same rule the pane and the
    /// phone use. Unfiltered: the caller clamps it to the scope. `zone` is the
    /// window zone; `None` asks the host for UTC.
    async fn calendar(
        &self,
        from: &str,
        to: &str,
        zone: Option<&str>,
    ) -> Result<Vec<CalendarRow>, McpToolError>;
    /// One note's saved-revision history, newest entry first. A source that cannot
    /// answer history returns an empty list, which the verb reports as no saved
    /// revisions rather than as a failure.
    async fn history(&self, _note_id: &str) -> Result<Vec<SnapshotRow>, McpToolError> {
        Ok(Vec::new())
    }
    /// One saved revision's plaintext, decrypted for the restore clamps before
    /// anything is written. A source without a snapshot store answers
    /// [`McpToolError::UnknownSnapshot`].
    async fn snapshot_body(
        &self,
        _note_id: &str,
        snapshot_id: &str,
    ) -> Result<String, McpToolError> {
        Err(McpToolError::UnknownSnapshot {
            snapshot_id: snapshot_id.to_string(),
        })
    }
    /// The live notes that embed one attachment, from the host's attachment
    /// reference graph. A source without the graph answers an empty list.
    async fn attachment_embeds(
        &self,
        _attachment_id: &str,
    ) -> Result<Vec<EmbedNote>, McpToolError> {
        Ok(Vec::new())
    }
    /// The vault's saved views, as stored.
    async fn views(&self) -> Result<Vec<ViewRow>, McpToolError>;
    /// The facts about ONE note read from the note itself, for the window in which
    /// the index does not carry it.
    ///
    /// [`Self::records`] is the sidebar's index (`MYI1`) and the WebView is its
    /// only writer, so a note created outside the editor — by this door, by `myne
    /// new`, by a sync pull — is on disk while the record map has never heard of
    /// it. Every by-id verb answered [`McpToolError::UnknownNote`] about a note the
    /// agent had just written, and only a lock-and-unlock reindex repaired it
    /// (myne-md/myne#1230).
    ///
    /// Three facts and not a [`NoteRecord`]: a record carries folded title keys,
    /// edges, tags and typed properties, all computed TypeScript-side, so building
    /// one here would be a second indexer that disagrees with the real one.
    ///
    /// `None` when there is no such note, which is also what the default answers —
    /// the honest one for a source that cannot look at a note.
    async fn derived_note(&self, _note_id: &str) -> Result<Option<NoteFacts>, McpToolError> {
        Ok(None)
    }
}

/// Which part of the vault a note lives in, as the MCP door classifies it.
///
/// `Live` is the sidebar's working set. The four non-live states are the ones a
/// grant can name in `visible_states`; `Hidden` is a tombstoned (`deleted:`) note,
/// which no grant opens because the surface has no delete and the sync tombstone is
/// not a product surface. Order matters: the first marker carried wins, mirroring
/// the working-set predicate's "any marker means not live".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoteState {
    Live,
    Trash,
    Archive,
    Template,
    Conflict,
    Hidden,
}

impl NoteState {
    /// The wire token a read request names (`live` is the default).
    pub fn token(self) -> &'static str {
        match self {
            NoteState::Live => "live",
            NoteState::Trash => "trash",
            NoteState::Archive => "archive",
            NoteState::Template => "template",
            NoteState::Conflict => "conflict",
            NoteState::Hidden => "hidden",
        }
    }

    /// Classify an index record, failing closed when the producer's `live` flag
    /// disagrees with the marker fields this door can read.
    pub fn from_record(record: &NoteRecord) -> Self {
        let state = if record.deleted.is_some() {
            NoteState::Hidden
        } else if record.trashed.is_some() {
            NoteState::Trash
        } else if record.archived.is_some() {
            NoteState::Archive
        } else if record.template {
            NoteState::Template
        } else if record.conflict {
            NoteState::Conflict
        } else {
            NoteState::Live
        };
        // The TS producer's `live` is the authority the sidebar follows. A record
        // marked not-live without a marker this build knows is answered as Hidden
        // rather than as Live: the fail-closed direction for a permission field.
        if !record.live && state == NoteState::Live {
            NoteState::Hidden
        } else {
            state
        }
    }

    /// Classify a note body with the same strict marker readers the hidden-note
    /// guard uses, so a user's non-canonical `trashed: true` is not a state.
    pub fn from_body(body: &str) -> Self {
        use crate::plugins::notes::daily_match::{
            fm_archived_value_strict, fm_conflict_value_strict, fm_deleted_value_strict,
            fm_template_value_strict, fm_trashed_value_strict,
        };
        let Some(frontmatter) =
            crate::plugins::notes::title_extract::extract_title_slices(body.as_bytes())
                .frontmatter_bytes
        else {
            return NoteState::Live;
        };
        if fm_deleted_value_strict(frontmatter).is_some() {
            NoteState::Hidden
        } else if fm_trashed_value_strict(frontmatter).is_some() {
            NoteState::Trash
        } else if fm_archived_value_strict(frontmatter).is_some() {
            NoteState::Archive
        } else if fm_template_value_strict(frontmatter) {
            NoteState::Template
        } else if fm_conflict_value_strict(frontmatter) {
            NoteState::Conflict
        } else {
            NoteState::Live
        }
    }
}

/// One note's scope-relevant facts: existence is the `Option`, and these three are
/// the only things a clamp reads. Deliberately not a [`NoteRecord`] — see
/// [`McpNoteSource::derived_note`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteFacts {
    /// The note's title (frontmatter `title:`, else first H1), or `None`.
    pub title: Option<String>,
    /// The folder the note resolves to, in the same shape a
    /// [`NoteRecord`] carries it: raw as written, `None` for the vault root.
    /// [`Self::folder_key`] is the canonical form the clamps read.
    pub folder: Option<String>,
    /// Which working-set state the note is in.
    pub state: NoteState,
}

impl NoteFacts {
    /// The canonical folder key, `""` for the vault root: what every clamp
    /// compares, and the same value [`folder_key_of`] answers for a record.
    pub fn folder_key(&self) -> String {
        canonical_folder(self.folder.as_deref().unwrap_or(""))
    }

    /// Whether the note is in the person's working set.
    pub fn is_live(&self) -> bool {
        self.state == NoteState::Live
    }
}

/// The facts a note's own bytes carry: one function rather than one per call site,
/// so the adapter and the test doubles cannot pick different helpers and stop
/// testing the same thing.
///
/// `host_adapters`, its only non-test caller, is `not(wasm32)`: the door is a
/// desktop socket. Compiling this there is dead code, which `-D warnings` refuses.
#[cfg(any(not(target_arch = "wasm32"), test))]
pub(super) fn note_facts_from_body(body: &str) -> Option<NoteFacts> {
    use crate::plugins::notes::frontmatter_patch::read_string_field;
    use crate::plugins::notes::title_extract::{extract_title_slices, fm_folder};
    // The RAW value, not `folder_of`'s canonical one: a row's `folder` is what the
    // person sees, and a derived row that spelled it differently from an indexed
    // one would be two shapes for one field.
    let folder = extract_title_slices(body.as_bytes())
        .frontmatter_bytes
        .and_then(fm_folder);
    // The folder decides the grant, so a second reader checks it: the parser the
    // field write uses. Where they disagree — a trailing `# comment` is the live
    // shape, `Private` against `Private #x` — this surface declines rather than
    // placing a note the app hides outside the exclusion. `None` answers
    // `unknown_note` on every verb.
    if folder != read_string_field(body.as_bytes(), "folder") {
        return None;
    }
    // Both readers declining is not agreement: a `folder:` written as a block
    // scalar reads as `None` to each of them while the app's YAML reader resolves it
    // to a real folder, and a `None` folder is the vault ROOT — the most permissive
    // answer this surface has. A key that is there and unresolvable derives nothing.
    if folder.is_none()
        && crate::plugins::notes::frontmatter_patch::has_field(body.as_bytes(), "folder")
    {
        return None;
    }
    Some(NoteFacts {
        title: crate::plugins::notes::title_extract::resolve_note_title(body.as_bytes()),
        folder,
        state: NoteState::from_body(body),
    })
}

/// From the index when it carries the note, from the note itself when it does not,
/// and `None` when neither knows it. The single seam for "does this note exist and
/// where is it", so the read verbs and the write gate cannot drift apart on the
/// fallback.
pub(super) async fn facts_for(
    records: &BTreeMap<String, NoteRecord>,
    source: &dyn McpNoteSource,
    note_id: &str,
) -> Result<Option<NoteFacts>, McpToolError> {
    if let Some(record) = records.get(note_id) {
        return Ok(Some(NoteFacts {
            title: record.title.clone(),
            folder: record.folder.clone(),
            state: NoteState::from_record(record),
        }));
    }
    source.derived_note(note_id).await
}

/// [`facts_for`] for a WRITE: the note's own bytes, and nothing else.
///
/// **The order is inverted here on purpose.** The index is the WebView's cache of
/// each note's folder and liveness, written by `vault_indices_apply` and refreshed
/// when that WebView notices a file changed. For a READ, a stale row costs a caller
/// one note it should not have seen, and it is fixed the moment the sidebar
/// reindexes. For a WRITE it decides where a note may be changed, and a stale row is
/// wrong in both directions:
///
/// - a row naming a GRANTED folder while the note has moved to one no grant covers
///   authorises a write the grant forbids, and the reply names the folder the note is
///   not in;
/// - a row naming an EXCLUDED folder while the note has moved into the grant refuses
///   a write the grant allows.
///
/// Both are reachable through the door alone: a `note_move` this app applied leaves
/// the index naming the OLD folder until the WebView reindexes, so a second call in
/// the same session gates on where the note used to be. The note's frontmatter is
/// where the folder actually lives, so it decides.
///
/// **There is no fallback to the row**, and `None` keeps the meaning it has on every
/// other verb: the note does not exist, or its `folder:` is one the two frontmatter
/// readers resolve differently ([`note_facts_from_body`]). A write against either
/// answers `unknown_note`; the restore point every verb takes would answer the same
/// for a note that is not on disk, so the fallback would only serve a note the index
/// remembers and the vault no longer holds.
///
/// The cost is one decryption of one note per write verb, and `note_set_field` is the
/// only verb that did not already read the note.
pub(super) async fn facts_for_write(
    source: &dyn McpNoteSource,
    note_id: &str,
) -> Result<Option<NoteFacts>, McpToolError> {
    source.derived_note(note_id).await
}

/// One saved revision of a note as `note_history` reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotRow {
    /// The snapshot's UUIDv7, the handle `note_history_restore` takes.
    pub snapshot_id: String,
    /// When the snapshot was captured, Unix milliseconds.
    pub captured_at_ms: u64,
    /// The snapshot's sealed blob size in bytes.
    pub size_bytes: u64,
    /// The resolved actor or device label the history UI shows, if any.
    pub author: Option<String>,
}

/// One live note that embeds an attachment, as `attachment_embeds` reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbedNote {
    pub note_id: String,
    pub title: Option<String>,
    pub folder: Option<String>,
    pub folder_key: Option<String>,
}

/// One file as `attachment_list` hands it over.
///
/// The id is the only handle: there is deliberately no path, because a path is
/// the one argument shape that can name something outside the vault, and this
/// surface has no verb that accepts one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRow {
    /// The attachment-id, lowercase hex, as `attachment://` spells it.
    pub attachment_id: String,
    /// The display filename, or `None` when the catalog has none.
    pub filename: Option<String>,
    /// The folder it is filed in, raw (what the user sees), or `None` for the
    /// vault root.
    pub folder: Option<String>,
    /// The catalog's import-time MIME hint.
    pub content_type: String,
    /// The file size in bytes.
    pub size: u64,
    /// The catalog's creation stamp, Unix seconds.
    pub created_at: u64,
}

/// One saved view as `view_list` hands it over.
///
/// The last two fields exist because `note_set_field`'s refusals send the caller
/// here: a client told "not approved" or "field not declared" has to be able to
/// answer those two questions from this list, or it retries the same ids.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewRow {
    /// The view's id, opaque.
    pub view_id: String,
    /// Its display name.
    pub name: String,
    /// `table` / `cards` / `list`.
    pub view_type: String,
    /// Whether this device has approved the view's CURRENT definition, which is the
    /// precondition a field write needs.
    pub approved: bool,
    /// The frontmatter fields the view declares writable, in the order it declares
    /// them. Empty means the view writes nothing.
    pub write_fields: Vec<String>,
}

/// The state a read verb asks for. `Live` is the default, and a state the grant
/// does not name in `visible_states` is refused rather than answered empty.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ReadState {
    Live,
    Trash,
    Archive,
    Template,
    Conflict,
}

impl From<ReadState> for NoteState {
    fn from(state: ReadState) -> Self {
        match state {
            ReadState::Live => NoteState::Live,
            ReadState::Trash => NoteState::Trash,
            ReadState::Archive => NoteState::Archive,
            ReadState::Template => NoteState::Template,
            ReadState::Conflict => NoteState::Conflict,
        }
    }
}

/// The comparison a property filter applies to a note's typed property.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PropertyOp {
    #[default]
    Eq,
    Ne,
    Contains,
    Gt,
    Lt,
    Gte,
    Lte,
    Exists,
}

/// One typed-property filter: `note_list`/`note_search` include a note only when
/// its property `key` matches `op` against `value`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PropertyFilter {
    pub key: String,
    #[serde(default)]
    pub op: PropertyOp,
    #[serde(default)]
    pub value: Option<String>,
}

/// Which tasks make a note match the `task` filter.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskFilter {
    Any,
    Open,
    Done,
}

/// The sort key of `note_list`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NoteListSort {
    #[default]
    NoteId,
    Title,
    Updated,
    Folder,
}

/// The sort direction of `note_list`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SortDirection {
    #[default]
    Asc,
    Desc,
}

/// `attachment_list`'s arguments.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AttachmentListRequest {
    /// Narrow the listing to one folder. Must be inside the resolved scope.
    #[serde(default)]
    pub folder: Option<String>,
    /// Include subfolders of `folder` as well as the folder itself.
    #[serde(default)]
    pub recursive: bool,
    /// Narrow the listing to files whose name contains this text, case-insensitive.
    #[serde(default)]
    pub name_contains: Option<String>,
    /// Maximum rows to return, clamped to `1..=`[`MAX_LIST_LIMIT`].
    #[serde(default)]
    pub limit: Option<usize>,
    /// Opaque nextCursor from the previous call for the same arguments.
    #[serde(default)]
    pub cursor: Option<String>,
}

/// `attachment_embeds`'s arguments.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AttachmentEmbedsRequest {
    /// The attachment whose embedding notes are wanted.
    pub attachment_id: String,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub cursor: Option<String>,
}

/// `attachment_read`'s arguments.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AttachmentReadRequest {
    /// The id `attachment_list` returned.
    pub attachment_id: String,
}

/// `calendar_read`'s arguments.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CalendarReadRequest {
    /// First day of the window, `YYYY-MM-DD`.
    pub from: String,
    /// Last day of the window, inclusive.
    pub to: String,
    /// Maximum rows to return, clamped to `1..=`[`MAX_LIST_LIMIT`].
    ///
    /// A recurring series turns one note into one row per occurrence, so a window
    /// can hold far more rows than it holds notes. The `limit` is what keeps that
    /// from becoming a response the helper's frame refuses (myne-md/myne#83).
    #[serde(default)]
    pub limit: Option<usize>,
    /// The IANA zone the window is read in. Absent means UTC. A present name this
    /// host cannot resolve is refused rather than silently defaulted.
    #[serde(default)]
    pub zone: Option<String>,
    /// Opaque nextCursor from the previous call for the same arguments.
    #[serde(default)]
    pub cursor: Option<String>,
}

/// `note_search`'s arguments.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NoteSearchRequest {
    /// Text to look for.
    pub query: String,
    /// Narrow the search to one folder. Must be inside the resolved scope.
    #[serde(default)]
    pub folder: Option<String>,
    /// Include subfolders of `folder` in the search.
    #[serde(default)]
    pub recursive: bool,
    /// Maximum matches to return, clamped to `1..=`[`MAX_SEARCH_LIMIT`].
    #[serde(default)]
    pub limit: Option<usize>,
    /// Opaque nextCursor from the previous call for the same arguments.
    #[serde(default)]
    pub cursor: Option<String>,
    /// Which note state to search. Default live; non-live states need a grant.
    #[serde(default)]
    pub state: Option<ReadState>,
    /// Only notes carrying this tag (folded match).
    #[serde(default)]
    pub tag: Option<String>,
    /// Only notes whose typed property matches this filter.
    #[serde(default)]
    pub property: Option<PropertyFilter>,
    /// Only notes with a task in the requested completion state.
    #[serde(default)]
    pub task: Option<TaskFilter>,
    /// Only notes linking to this note id.
    #[serde(default)]
    pub backlink_of: Option<String>,
    /// Only notes with a heading whose text contains this value.
    #[serde(default)]
    pub heading: Option<String>,
}

/// `note_read`'s arguments.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NoteReadRequest {
    /// The id of the note to read.
    pub note_id: String,
    /// Which note state to read from. Default live.
    #[serde(default)]
    pub state: Option<ReadState>,
}

/// `note_list`'s arguments: one folder, one page, optional filters and sort.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NoteListRequest {
    /// Narrow to one folder, with no subtree expansion unless `recursive`.
    #[serde(default)]
    pub folder: Option<String>,
    /// Include subfolders of `folder`.
    #[serde(default)]
    pub recursive: bool,
    /// Maximum rows, clamped to `1..=500`.
    #[serde(default)]
    pub limit: Option<usize>,
    /// Opaque nextCursor from the previous call for the same arguments.
    #[serde(default)]
    pub cursor: Option<String>,
    /// Which note state to list. Default live.
    #[serde(default)]
    pub state: Option<ReadState>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub property: Option<PropertyFilter>,
    #[serde(default)]
    pub task: Option<TaskFilter>,
    #[serde(default)]
    pub backlink_of: Option<String>,
    #[serde(default)]
    pub heading: Option<String>,
    /// Sort key; default note id ascending.
    #[serde(default)]
    pub sort: Option<NoteListSort>,
    #[serde(default)]
    pub order: Option<SortDirection>,
}

/// `note_read_many`'s arguments. The door rejects an empty or over-50 batch as
/// malformed before reading the vault.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NoteReadManyRequest {
    /// Ids in the order the answer should follow. Any letter case is accepted.
    pub note_ids: Vec<String>,
    /// Which note state to read from. Default live.
    #[serde(default)]
    pub state: Option<ReadState>,
}

/// One search hit as the caller sees it: where to look, and a bounded taste.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRow {
    /// The note's id, to hand to `note_read`.
    pub note_id: String,
    /// The note's title, or `None` when it has none.
    pub title: Option<String>,
    /// The note's `folder:` as the note itself carries it, or `None` for a root
    /// note. The RAW value rather than a canonical key, because it is what the
    /// user sees and what a later `folder` argument would be written as.
    pub folder: Option<String>,
    /// The same folder as the key `vault_list` reports: lowercase, canonical, or
    /// `None` for the vault root.
    ///
    /// Both spellings are served because they answer different questions. `folder`
    /// is what to write back, and `folderKey` is what to COMPARE: a client that
    /// matched the raw value against a `vault_list` key saw one folder as two,
    /// because the two tools spelled the same folder differently (myne-md/myne#83).
    pub folder_key: Option<String>,
    /// A bounded, single-line window of the note's text. Never the whole note
    /// when the note is longer than [`MAX_EXCERPT_BYTES`].
    pub excerpt: String,
}

/// One note, in full.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadNote {
    /// The note's id.
    pub note_id: String,
    /// The note's plaintext: frontmatter and markdown body, exactly as stored
    /// (decrypted).
    pub body: String,
}

/// One note's metadata in `note_list` order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedNote {
    pub note_id: String,
    pub title: Option<String>,
    /// The raw folder spelling the index record carries.
    pub folder: Option<String>,
    /// Canonical lowercase folder key, or `None` at the vault root.
    pub folder_key: Option<String>,
    /// The `updated:` frontmatter stamp as Unix milliseconds, when the note
    /// carries one.
    pub updated: Option<i64>,
    /// The note's tag display forms.
    pub tags: Vec<String>,
    /// The note's typed frontmatter properties.
    pub properties: Vec<PropertyEntry>,
}

/// One page of `note_list`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteListPage {
    pub items: Vec<ListedNote>,
    /// All live matches before the cursor and page limit were applied.
    pub total_count: usize,
    /// The last returned id when another page exists, otherwise `None`.
    pub next_cursor: Option<String>,
}

/// One id a batch could not read, with the same stable reason a single read uses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadManyError {
    pub note_id: String,
    pub reason: String,
}

/// The successful and refused halves of `note_read_many`, each in request order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadMany {
    pub items: Vec<ReadNote>,
    pub errors: Vec<ReadManyError>,
    pub truncated: bool,
    /// The ids left unanswered when the batch was cut by the response-size cap or
    /// the read budget, in request order, so the caller can ask for them next.
    pub next_ids: Vec<String>,
}

/// What `vault_state` answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultState {
    /// True by construction: this call reached the host, and the host answers
    /// only while the vault is unlocked. Reported because a caller that asks
    /// "what state is the vault in" needs an answer rather than an inference.
    pub unlocked: bool,
    /// True by construction too: the local door exists only while external
    /// access is enabled, so a call that arrives proves the switch is on.
    pub external_access: bool,
    /// How many folders of the vault this connection may read right now.
    pub folder_count: usize,
    /// How many live notes those folders hold right now.
    pub note_count: usize,
    /// How many of the connection's stored exclusions name a folder that exists
    /// right now. The count only: the names are the user's own text and not the
    /// caller's business.
    pub excluded_folder_count: usize,
    /// How many stored exclusions name nothing any more (a renamed or deleted
    /// folder). They exclude nothing and are reported so a caller can tell a
    /// vault that grew from a grant that went stale.
    pub stale_exclusion_count: usize,
    /// Whether this connection may write nowhere.
    ///
    /// The question a client used to be unable to answer without attempting a
    /// write and being refused. True when an exact write list is empty, when
    /// every currently writable folder has since been excluded, or when the
    /// grant needs re-approval, because all three mean the same thing to a
    /// caller: do not try. Follows-read is not read-only even when the current
    /// folder snapshot is empty: it also covers root and future folders.
    pub read_only: bool,
    /// How many folders it may write in right now.
    pub write_folder_count: usize,
    /// Whether writes follow the read scope rather than an exact allow list.
    pub write_follows_read: bool,
    /// Canonical folder keys this connection may write in right now, sorted.
    /// For follows-read this is every currently existing readable folder,
    /// including `""` when the root exists. Folders created later are covered
    /// by the grant even though they cannot appear in this snapshot yet.
    pub write_folders: Vec<String>,
    /// The verbs the user switched off for this connection.
    ///
    /// Verb names rather than folder paths, and already public: the switch bank is
    /// the user's own setting, and a caller that knows its verbs can avoid a
    /// refusal it would otherwise provoke one call at a time. A verb the user
    /// cannot switch off is not reported (`UNSWITCHABLE_VERBS`): it is served, so
    /// naming it would point the caller away from a call that works.
    pub disabled_verbs: Vec<String>,
    /// The version of the application answering this call.
    ///
    /// Reported so a helper older than the app is visible rather than silent: the
    /// tool list and the descriptions are compiled into the helper, while the
    /// authority lives in the app, so a stale helper describes a surface the app may
    /// no longer have (`mcp/src/server.rs` reports the helper's own version in
    /// `serverInfo`). Compare the two; a mismatch means the client should restart the
    /// helper (myne-md/myne#83, myne-md/myne#85).
    pub app_version: String,
}

/// One bounded answer from a list verb.
///
/// The same fields for every list verb, because a caller that learns "this was
/// cut, there were N, and here is how to continue" once should not learn it per
/// verb. `totalCount` is exact for every verb. Search counts all qualifying ranked
/// hits before applying its result limit (myne-md/myne#83).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page<T> {
    /// The rows this answer carries.
    pub items: Vec<T>,
    /// Whether rows were left out by the cap, the read budget or the page limit.
    pub truncated: bool,
    /// How many rows were available to this call before it was cut.
    pub total_count: usize,
    /// The opaque cursor of the next page, when another page exists.
    pub next_cursor: Option<String>,
}

/// A page reads as its rows.
///
/// The two flags QUALIFY the items rather than standing beside them, so `page.len()`
/// and `page[0]` mean what a caller expects and the flags are reached for only when
/// they matter. `items` stays public for construction.
impl<T> std::ops::Deref for Page<T> {
    type Target = [T];

    fn deref(&self) -> &Self::Target {
        &self.items
    }
}

impl<T> Page<T> {
    /// The same page narrowed to the read budget that is left.
    ///
    /// The budget is spent AFTER a call has run, so the pre-call check could only
    /// ask "is anything left" and a single call could overshoot whatever remained.
    /// Narrowing the answer instead makes the stated cap true: a call never takes
    /// more than what was left, and it says it was cut for that reason through the
    /// same flag the cap uses (myne-md/myne#83, myne-md/myne#1052).
    fn within_budget(mut self, allowed: u32) -> Self {
        let allowed = allowed as usize;
        if self.items.len() > allowed {
            self.items.truncate(allowed);
            self.truncated = true;
        }
        self
    }
}

/// Apply what is left of the read budget to a page.
///
/// A free function rather than a method because the caller is the one that knows
/// the remaining budget: the verbs are pure over their source, and teaching each of
/// them about a ledger would give the ledger three call sites instead of one.
fn narrow<T>(page: Page<T>, left: Option<u32>) -> Page<T> {
    match left {
        Some(left) => page.within_budget(left),
        None => page,
    }
}

/// One clamp for every list verb.
///
/// `limit` is clamped INTO the verb's range rather than refused, so a caller that
/// asks for 10 000 gets the verb's maximum and a `truncated` flag instead of an
/// error it cannot act on. One helper rather than one per verb: the range is the
/// only thing that differs, and a second clamp is a second chance to be wrong.
fn clamped_limit(requested: Option<usize>, default: usize, maximum: usize) -> usize {
    requested.unwrap_or(default).clamp(1, maximum)
}

/// The page bound `note_history` uses: the list default with the list ceiling.
pub fn clamped_history_limit(requested: Option<usize>) -> usize {
    clamped_limit(requested, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT)
}

/// The state a read request asked for, refused when the grant does not open it.
///
/// Live is always allowed (it is what every grant meant before `visible_states`
/// existed); any other state must be named in the stored grant. Refused rather
/// than answered empty because the caller named the state explicitly.
fn requested_state(
    scope: &ConnectionScope,
    requested: Option<ReadState>,
) -> Result<NoteState, McpToolError> {
    let state: NoteState = requested.map(NoteState::from).unwrap_or(NoteState::Live);
    if !scope.allows_state(state) {
        return Err(McpToolError::StateNotGranted {
            state: state.token().to_string(),
        });
    }
    Ok(state)
}

/// Whether a canonical folder key is inside a folder argument, with subtree
/// expansion when `recursive` is set. The root key `""` is equality-only, as it
/// is everywhere else in the folder-key module.
fn folder_matches(folder_key: &str, narrow: Option<&str>, recursive: bool) -> bool {
    match narrow {
        None => true,
        Some(want) => {
            if folder_key == want {
                true
            } else if recursive {
                if want.is_empty() {
                    true
                } else {
                    folder_key.starts_with(want)
                }
            } else {
                false
            }
        }
    }
}

/// Fold a filter string the way tags, headings and property keys compare: NFD,
/// combining marks dropped, lower-cased, Turkish dotless/dotted i folded to `i`.
/// One helper for the three text filters so they cannot disagree.
fn fold_filter_text(value: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    let mut out = String::with_capacity(value.len());
    for ch in value
        .nfd()
        .filter(|ch| !unicode_normalization::char::is_combining_mark(*ch))
    {
        match ch {
            'ı' | 'İ' | 'I' => out.push('i'),
            other => out.extend(other.to_lowercase()),
        }
    }
    out
}

/// The structured filters shared by `note_list` and `note_search`.
#[derive(Default, Clone, Copy)]
struct NoteFilters<'a> {
    tag: Option<&'a str>,
    property: Option<&'a PropertyFilter>,
    task: Option<TaskFilter>,
    backlink_of: Option<&'a str>,
    heading: Option<&'a str>,
}

impl<'a> NoteFilters<'a> {
    fn is_empty(&self) -> bool {
        self.tag.is_none()
            && self.property.is_none()
            && self.task.is_none()
            && self.backlink_of.is_none()
            && self.heading.is_none()
    }

    /// Whether a record passes every requested filter.
    fn matches(&self, records: &BTreeMap<String, NoteRecord>, record: &NoteRecord) -> bool {
        if let Some(tag) = self.tag {
            let needle = fold_filter_text(tag.trim().trim_start_matches('#'));
            if needle.is_empty()
                || !record.tags.iter().any(|entry| {
                    entry.folded == needle
                        || fold_filter_text(&entry.folded) == needle
                        || fold_filter_text(&entry.display) == needle
                })
            {
                return false;
            }
        }
        if let Some(filter) = self.property {
            if !property_matches(record, filter) {
                return false;
            }
        }
        if let Some(task) = self.task {
            let matched = match task {
                TaskFilter::Any => !record.tasks.is_empty(),
                TaskFilter::Open => record.tasks.iter().any(|task| !task.completed),
                TaskFilter::Done => record.tasks.iter().any(|task| task.completed),
            };
            if !matched {
                return false;
            }
        }
        if let Some(target_id) = self.backlink_of {
            let target_key = records
                .get(target_id)
                .and_then(|target| target.title_key.as_deref());
            let Some(target_key) = target_key else {
                return false;
            };
            if !record.edges.iter().any(|edge| edge.title_key == target_key) {
                return false;
            }
        }
        if let Some(heading) = self.heading {
            let needle = fold_filter_text(heading);
            if needle.is_empty()
                || !record
                    .headings
                    .iter()
                    .any(|entry| fold_filter_text(&entry.text).contains(&needle))
            {
                return false;
            }
        }
        true
    }
}

fn property_matches(record: &NoteRecord, filter: &PropertyFilter) -> bool {
    let key = fold_filter_text(filter.key.trim());
    let Some(property) = record
        .properties
        .iter()
        .find(|entry| fold_filter_text(entry.key.trim()) == key)
    else {
        return false;
    };
    if filter.op == PropertyOp::Exists {
        return true;
    }
    let Some(want) = filter.value.as_deref() else {
        return false;
    };
    let candidates: Vec<&str> = if let Some(value) = property.value.as_deref() {
        vec![value]
    } else if let Some(elements) = property.elements.as_deref() {
        elements
            .iter()
            .map(|element| element.value.as_str())
            .collect()
    } else {
        Vec::new()
    };
    match filter.op {
        PropertyOp::Exists => true,
        PropertyOp::Eq => candidates
            .iter()
            .any(|candidate| fold_filter_text(candidate) == fold_filter_text(want)),
        PropertyOp::Ne => candidates
            .iter()
            .all(|candidate| fold_filter_text(candidate) != fold_filter_text(want)),
        PropertyOp::Contains => candidates
            .iter()
            .any(|candidate| fold_filter_text(candidate).contains(&fold_filter_text(want))),
        PropertyOp::Gt | PropertyOp::Lt | PropertyOp::Gte | PropertyOp::Lte => candidates
            .iter()
            .any(|candidate| compare_property(candidate, want, filter.op)),
    }
}

fn compare_property(left: &str, right: &str, op: PropertyOp) -> bool {
    use std::cmp::Ordering;
    let ordering = match (left.trim().parse::<f64>(), right.trim().parse::<f64>()) {
        (Ok(a), Ok(b)) => a.partial_cmp(&b).unwrap_or(Ordering::Equal),
        _ => left.cmp(right),
    };
    match op {
        PropertyOp::Gt => ordering == Ordering::Greater,
        PropertyOp::Lt => ordering == Ordering::Less,
        PropertyOp::Gte => ordering != Ordering::Less,
        PropertyOp::Lte => ordering != Ordering::Greater,
        _ => false,
    }
}

/// Tool 1: search inside the scope.
///
/// Filtering happens AFTER ranking, so the index stays scope-blind and there is
/// exactly one place the clamp lives. The state, folder, filter and cursor rules
/// are applied to the ranked list before any body is read; only the returned page
/// pays for a decryption and an excerpt.
pub async fn note_search(
    scope: &ConnectionScope,
    request: NoteSearchRequest,
    source: &dyn McpNoteSource,
) -> Result<Page<SearchRow>, McpToolError> {
    scope.require_granted()?;
    let query = request.query.trim();
    if query.is_empty() {
        return Err(McpToolError::EmptyQuery);
    }
    // A folder argument NARROWS the scope and can never widen it: asking for a
    // folder outside the grant is refused rather than silently answered as an
    // empty result, because "no matches" and "you may not look there" are
    // different answers.
    if let Some(folder) = request.folder.as_ref() {
        if !scope.covers_folder(folder) {
            return Err(McpToolError::OutOfScopeFolder {
                folder: folder.clone(),
            });
        }
    }
    let state = requested_state(scope, request.state)?;
    let fingerprint = super::cursor::request_fingerprint(&request);
    let offset = super::cursor::start_offset(request.cursor.as_deref(), &fingerprint)
        .map_err(|_| McpToolError::InvalidCursor)?;
    let narrow = request.folder.as_deref().map(canonical_folder);
    let recursive = request.recursive;
    let limit = clamped_limit(request.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
    let filters = NoteFilters {
        tag: request.tag.as_deref(),
        property: request.property.as_ref(),
        task: request.task,
        backlink_of: request.backlink_of.as_deref(),
        heading: request.heading.as_deref(),
    };

    let records = source.records().await?;
    // Ask for the whole ranked pass. Folder, scope, state and filters are
    // properties only this door can judge, so a global cap applied before
    // `qualifying_hits` would both hide eligible rows and make totalCount depend
    // on unrelated folders.
    let ranked_limit = usize::MAX;
    let mut qualifying = qualifying_hits(
        source.search_exact(query, ranked_limit).await?,
        &records,
        source,
        scope,
        narrow.as_deref(),
        recursive,
        state,
        &filters,
    )
    .await;
    if qualifying.is_empty() {
        qualifying = qualifying_hits(
            source.search_folded(query, ranked_limit).await?,
            &records,
            source,
            scope,
            narrow.as_deref(),
            recursive,
            state,
            &filters,
        )
        .await;
    }

    let total_count = qualifying.len();
    let start = offset.min(total_count);
    let window_end = (start + limit).min(total_count);
    let mut rows = Vec::with_capacity(window_end - start);
    let attempted = window_end - start;
    for (hit, facts) in &qualifying[start..window_end] {
        let body = match source.read_body(&hit.note_id).await {
            Ok(body) => body,
            // Deleted between the snapshot and the read: drop the hit rather
            // than fail the whole search.
            Err(McpToolError::UnknownNote { .. }) => continue,
            Err(other) => return Err(other),
        };
        rows.push(SearchRow {
            note_id: hit.note_id.clone(),
            title: facts.title.clone(),
            folder: facts.folder.clone(),
            folder_key: Some(facts.folder_key()).filter(|key| !key.is_empty()),
            excerpt: excerpt(&body, &hit.matched_terms),
        });
    }
    // A hit whose body vanished mid-search is in neither count: it is not a row
    // and it is not available, so the total stays a statement about this answer.
    let total_count = rows.len() + total_count.saturating_sub(start + attempted);
    let truncated = window_end < qualifying.len();
    let next_cursor =
        (window_end < qualifying.len()).then(|| super::cursor::encode(&fingerprint, window_end));
    Ok(Page {
        items: rows,
        truncated,
        total_count,
        next_cursor,
    })
}

/// The ranked hits the caller may be given a row for.
///
/// One function because both passes of [`note_search`] apply the SAME rule: a hit
/// qualifies when its facts can be placed, it is in the requested state, the grant
/// covers its folder, it is inside the folder argument, and it passes the filters.
#[allow(
    clippy::too_many_arguments,
    reason = "one call, the request's own fields"
)]
async fn qualifying_hits(
    ranked: Vec<SearchHit>,
    records: &BTreeMap<String, NoteRecord>,
    source: &dyn McpNoteSource,
    scope: &ConnectionScope,
    narrow: Option<&str>,
    recursive: bool,
    state: NoteState,
    filters: &NoteFilters<'_>,
) -> Vec<(SearchHit, NoteFacts)> {
    let mut qualifying = Vec::new();
    for hit in ranked {
        let Some(facts) = facts_for(records, source, &hit.note_id)
            .await
            .unwrap_or(None)
        else {
            continue;
        };
        if facts.state != state {
            continue;
        }
        let key = facts.folder_key();
        if !scope.covers_key(&key) {
            continue;
        }
        if !folder_matches(&key, narrow, recursive) {
            continue;
        }
        // The structured filters read fields only the index carries, so a note
        // the index has not caught up with cannot be proven to pass them.
        if !filters.is_empty() {
            let Some(record) = records.get(&hit.note_id) else {
                continue;
            };
            if !filters.matches(records, record) {
                continue;
            }
        }
        qualifying.push((hit, facts));
    }
    qualifying
}

/// List note metadata in the requested order, without reading a body.
///
/// The full matching count is computed before the cursor and page bound. One
/// opaque cursor rule serves every sort: the token encodes the offset it stands
/// for and is bound to the request's filters and sort key, so changing any of
/// them refuses the cursor instead of resuming a different list.
pub async fn note_list(
    scope: &ConnectionScope,
    request: NoteListRequest,
    source: &dyn McpNoteSource,
) -> Result<NoteListPage, McpToolError> {
    scope.require_granted()?;
    let narrow = match request.folder.as_deref() {
        None => None,
        Some(folder) => {
            let key = canonical_folder(folder);
            if !scope.covers_key(&key) {
                return Err(McpToolError::OutOfScopeFolder {
                    folder: folder.to_string(),
                });
            }
            Some(key)
        }
    };
    let state = requested_state(scope, request.state)?;
    let fingerprint = super::cursor::request_fingerprint(&request);
    let offset = super::cursor::start_offset(request.cursor.as_deref(), &fingerprint)
        .map_err(|_| McpToolError::InvalidCursor)?;
    let limit = clamped_limit(request.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    let filters = NoteFilters {
        tag: request.tag.as_deref(),
        property: request.property.as_ref(),
        task: request.task,
        backlink_of: request.backlink_of.as_deref(),
        heading: request.heading.as_deref(),
    };
    let records = source.records().await?;
    let mut matching: Vec<(&String, &NoteRecord)> = records
        .iter()
        .filter(|(_, record)| NoteState::from_record(record) == state)
        .filter(|(_, record)| scope.covers_key(&folder_key_of(record)))
        .filter(|(_, record)| {
            folder_matches(&folder_key_of(record), narrow.as_deref(), request.recursive)
        })
        .filter(|(_, record)| filters.is_empty() || filters.matches(&records, record))
        .collect();
    let sort = request.sort.unwrap_or_default();
    let descending = request.order.unwrap_or_default() == SortDirection::Desc;
    matching.sort_by(|(id_a, a), (id_b, b)| {
        let primary = match sort {
            NoteListSort::NoteId => id_a.cmp(id_b),
            NoteListSort::Title => a
                .title
                .as_deref()
                .unwrap_or("")
                .to_lowercase()
                .cmp(&b.title.as_deref().unwrap_or("").to_lowercase()),
            NoteListSort::Updated => a
                .updated
                .unwrap_or(i64::MIN)
                .cmp(&b.updated.unwrap_or(i64::MIN)),
            NoteListSort::Folder => folder_key_of(a).cmp(&folder_key_of(b)),
        };
        let ordered = if descending {
            primary.reverse()
        } else {
            primary
        };
        ordered.then_with(|| id_a.cmp(id_b))
    });
    let total_count = matching.len();
    let start = offset.min(total_count);
    let page_end = (start + limit).min(total_count);
    let items: Vec<ListedNote> = matching[start..page_end]
        .iter()
        .map(|(note_id, record)| ListedNote {
            note_id: (*note_id).clone(),
            title: record.title.clone(),
            folder: record.folder.clone(),
            folder_key: Some(folder_key_of(record)).filter(|key| !key.is_empty()),
            updated: record.updated,
            tags: record.tags.iter().map(|tag| tag.display.clone()).collect(),
            properties: record.properties.clone(),
        })
        .collect();
    let next_cursor =
        (page_end < total_count).then(|| super::cursor::encode(&fingerprint, page_end));
    Ok(NoteListPage {
        items,
        total_count,
        next_cursor,
    })
}

/// Tool 2: read one note in full, if it is in scope.
///
/// The folder is checked TWICE, and the second check is the one that matters:
/// once against the index snapshot (which refuses an out-of-scope id without
/// touching a byte), and once against the body's own frontmatter after the read.
/// The second catches a note MOVED into an out-of-scope folder since the
/// snapshot, which the index cannot see yet, and this is the one tool that hands
/// a caller a whole note, so it is worth the extra parse.
pub async fn note_read(
    scope: &ConnectionScope,
    request: NoteReadRequest,
    source: &dyn McpNoteSource,
) -> Result<ReadNote, McpToolError> {
    scope.require_granted()?;
    let wanted_state = requested_state(scope, request.state)?;
    // Already canonical: `call_tool` normalised and validated every by-id argument
    // before the vault was touched, so an id that is not a note id never reaches
    // this function and no empty string is answered as a missing note.
    let note_id = request.note_id.as_str();
    let records = source.records().await?;
    let Some(facts) = facts_for(&records, source, note_id).await? else {
        return Err(McpToolError::UnknownNote {
            note_id: note_id.to_string(),
        });
    };
    // The state before the scope: a note in a state the request did not name (or
    // the grant does not open) is indistinguishable from one that does not exist,
    // the same rule every read surface applies to a hidden note.
    if facts.state != wanted_state {
        return Err(McpToolError::UnknownNote {
            note_id: note_id.to_string(),
        });
    }
    if !scope.covers_key(&facts.folder_key()) {
        return Err(McpToolError::OutOfScopeNote {
            note_id: note_id.to_string(),
        });
    }
    let body = source.read_body(note_id).await?;
    if !scope.covers_key(&folder_of(&body)) {
        return Err(McpToolError::OutOfScopeNote {
            note_id: note_id.to_string(),
        });
    }
    // The index can lag a state change; the body is the authority for the state
    // the caller asked to read, as it is for the folder.
    if NoteState::from_body(&body) != wanted_state {
        return Err(McpToolError::UnknownNote {
            note_id: note_id.to_string(),
        });
    }
    Ok(ReadNote {
        note_id: note_id.to_string(),
        body,
    })
}

/// Read a bounded batch without letting one bad id discard its neighbours.
///
/// Each canonical id is evaluated and returned once, at its first occurrence, so
/// repeating an id cannot multiply a note body through the answer. Invalid ids
/// stay per-item errors instead of becoming a whole-call refusal, unlike the
/// single-read dispatch's early canonicalization.
pub async fn note_read_many(
    scope: &ConnectionScope,
    request: NoteReadManyRequest,
    source: &dyn McpNoteSource,
) -> Result<ReadMany, McpToolError> {
    scope.require_granted()?;
    let state = requested_state(scope, request.state)?;
    let mut seen = BTreeSet::new();
    let mut items = Vec::new();
    let mut errors = Vec::new();
    let mut next_ids = Vec::new();
    let mut bytes = 0usize;
    let mut truncated = false;
    // Canonicalised up front so the unread tail after a size cut is still a list
    // of usable ids rather than raw spellings.
    let raw_ids = request.note_ids;
    for (index, raw) in raw_ids.iter().enumerate() {
        let lowered = raw.trim().to_ascii_lowercase();
        let canonical = match canonical_note_id(raw) {
            Ok(id) => id,
            Err(error) => {
                errors.push(ReadManyError {
                    note_id: lowered,
                    reason: error.reason().to_string(),
                });
                continue;
            }
        };
        if !seen.insert(canonical.clone()) {
            continue;
        }
        match note_read(
            scope,
            NoteReadRequest {
                note_id: canonical.clone(),
                state: Some(match state {
                    NoteState::Live => ReadState::Live,
                    NoteState::Trash => ReadState::Trash,
                    NoteState::Archive => ReadState::Archive,
                    NoteState::Template => ReadState::Template,
                    NoteState::Conflict => ReadState::Conflict,
                    NoteState::Hidden => ReadState::Live,
                }),
            },
            source,
        )
        .await
        {
            Ok(note) => {
                let item_bytes = serde_json::to_string(&note)
                    .map(|serialized| serialized.len())
                    .unwrap_or(usize::MAX);
                if item_bytes > MAX_READ_MANY_RESPONSE_BYTES.saturating_sub(bytes) {
                    truncated = true;
                    next_ids.push(canonical);
                    for tail in &raw_ids[index + 1..] {
                        next_ids.push(tail.trim().to_ascii_lowercase());
                    }
                    break;
                }
                bytes += item_bytes;
                items.push(note);
            }
            Err(error) => errors.push(ReadManyError {
                note_id: canonical,
                reason: error.reason().to_string(),
            }),
        }
    }
    Ok(ReadMany {
        items,
        errors,
        truncated,
        next_ids,
    })
}

/// Narrow a batch to the slots left in the read budget, charging each retained
/// item against it.
fn narrow_read_many(mut answer: ReadMany, allowed: Option<u32>) -> ReadMany {
    let Some(allowed) = allowed else {
        return answer;
    };
    let allowed = allowed as usize;
    if answer.items.len() > allowed {
        let cut: Vec<ReadNote> = answer.items.drain(allowed..).collect();
        for note in cut.into_iter().rev() {
            answer.next_ids.insert(0, note.note_id);
        }
        answer.truncated = true;
    }
    answer
}

/// Tool 3: the scope by folder, with counts.
///
/// Folders and numbers only. No note id and no title: a listing that answered
/// with either would hand the caller a handle on notes it cannot open, or their
/// content (a title is note text). The shape of the vault is what the caller
/// needs to choose a query, and that is what this answers.
/// `attachment_list`: the files whose folder this connection may read.
///
/// **The clamp is the same one `note_search` applies, one population over.** A
/// file's scope is the folder it is FILED IN, not the folders of the notes that
/// embed it: the library files a file once, and a note that links it from
/// somewhere else is a reference rather than a second home. That is why the clamp
/// needs no note bodies and costs one catalog read.
pub async fn attachment_list(
    scope: &ConnectionScope,
    request: AttachmentListRequest,
    source: &dyn McpNoteSource,
) -> Result<Page<FileRow>, McpToolError> {
    scope.require_granted()?;
    let narrow = match request.folder.as_deref() {
        None => None,
        Some(folder) => {
            let key = canonical_folder(folder);
            if !scope.covers_key(&key) {
                return Err(McpToolError::OutOfScopeFolder {
                    folder: folder.to_string(),
                });
            }
            Some(key)
        }
    };
    let fingerprint = super::cursor::request_fingerprint(&request);
    let offset = super::cursor::start_offset(request.cursor.as_deref(), &fingerprint)
        .map_err(|_| McpToolError::InvalidCursor)?;
    // Case-insensitive so a caller does not have to guess how a file was named, and
    // an empty or whitespace-only filter narrows nothing rather than matching only
    // unnamed files.
    let wanted = request
        .name_contains
        .as_deref()
        .map(|needle| needle.trim().to_lowercase())
        .filter(|needle| !needle.is_empty());
    let limit = clamped_limit(request.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    let mut rows: Vec<FileRow> = source
        .files()
        .await?
        .into_iter()
        .filter(|file| {
            let key = canonical_folder(file.folder.as_deref().unwrap_or(""));
            scope.covers_key(&key) && folder_matches(&key, narrow.as_deref(), request.recursive)
        })
        .filter(|file| {
            wanted.as_ref().is_none_or(|needle| {
                file.filename
                    .as_deref()
                    .is_some_and(|name| name.to_lowercase().contains(needle))
            })
        })
        .collect();
    rows.sort_by(|a, b| a.attachment_id.cmp(&b.attachment_id));
    let total_count = rows.len();
    let start = offset.min(total_count);
    let page_end = (start + limit).min(total_count);
    let items = rows.drain(start..page_end).collect();
    let next_cursor =
        (page_end < total_count).then(|| super::cursor::encode(&fingerprint, page_end));
    Ok(Page {
        items,
        truncated: page_end < total_count,
        total_count,
        next_cursor,
    })
}

/// `attachment_embeds`: the live, in-scope notes that embed one attachment.
///
/// The attachment is resolved through the catalog first, so an unknown or
/// out-of-scope id is refused the same way `attachment_read` refuses it rather
/// than answered with no embeddings. A note outside the read scope or outside the
/// live working set is dropped from the answer — the set-addressed rule the list
/// verbs apply.
pub async fn attachment_embeds(
    scope: &ConnectionScope,
    request: AttachmentEmbedsRequest,
    source: &dyn McpNoteSource,
) -> Result<Page<EmbedNote>, McpToolError> {
    scope.require_granted()?;
    let entry = source
        .files()
        .await?
        .into_iter()
        .find(|file| file.attachment_id == request.attachment_id)
        .ok_or_else(|| McpToolError::UnknownFile {
            attachment_id: request.attachment_id.clone(),
        })?;
    let key = canonical_folder(entry.folder.as_deref().unwrap_or(""));
    if !scope.covers_key(&key) {
        return Err(McpToolError::OutOfScopeFile {
            attachment_id: request.attachment_id,
        });
    }
    let fingerprint = super::cursor::request_fingerprint(&request);
    let offset = super::cursor::start_offset(request.cursor.as_deref(), &fingerprint)
        .map_err(|_| McpToolError::InvalidCursor)?;
    let limit = clamped_limit(request.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    let records = source.records().await?;
    let mut notes: Vec<EmbedNote> = source
        .attachment_embeds(&request.attachment_id)
        .await?
        .into_iter()
        .filter(|note| {
            note.folder_key.is_none()
                || note
                    .folder_key
                    .as_deref()
                    .is_some_and(|k| scope.covers_key(k))
        })
        .filter(|note| note.folder_key.is_some() || scope.covers_key(""))
        .filter(|note| {
            records
                .get(&note.note_id)
                .is_some_and(|record| record.live && scope.covers_key(&folder_key_of(record)))
        })
        .collect();
    notes.sort_by(|a, b| a.note_id.cmp(&b.note_id));
    notes.dedup_by(|a, b| a.note_id == b.note_id);
    let total_count = notes.len();
    let start = offset.min(total_count);
    let page_end = (start + limit).min(total_count);
    let items = notes.drain(start..page_end).collect();
    let next_cursor =
        (page_end < total_count).then(|| super::cursor::encode(&fingerprint, page_end));
    Ok(Page {
        items,
        truncated: page_end < total_count,
        total_count,
        next_cursor,
    })
}

/// `attachment_read`: one file's extracted text, clamped before the read.
///
/// The clamp runs BEFORE `file_text`, not after: an excluded file must not be
/// decrypted at all, and its text must not exist in this process even briefly.
pub async fn attachment_read(
    scope: &ConnectionScope,
    request: AttachmentReadRequest,
    source: &dyn McpNoteSource,
) -> Result<Option<String>, McpToolError> {
    scope.require_granted()?;
    let entry = source
        .files()
        .await?
        .into_iter()
        .find(|file| file.attachment_id == request.attachment_id)
        .ok_or_else(|| McpToolError::UnknownFile {
            attachment_id: request.attachment_id.clone(),
        })?;
    let key = canonical_folder(entry.folder.as_deref().unwrap_or(""));
    if !scope.covers_key(&key) {
        return Err(McpToolError::OutOfScopeFile {
            attachment_id: request.attachment_id,
        });
    }
    source.file_text(&request.attachment_id).await
}

/// `calendar_read`: the rows inside the window, clamped to readable folders.
///
/// The window bound is the calendar's own (`MAX_WINDOW_DAYS`), not a second
/// number here: the pane, the phone and this door all refuse the same width, and
/// a private bound would be the second opinion that drifts.
pub async fn calendar_read(
    scope: &ConnectionScope,
    request: CalendarReadRequest,
    source: &dyn McpNoteSource,
) -> Result<Page<CalendarRow>, McpToolError> {
    scope.require_granted()?;
    // The caller's own two bounds are answered BEFORE the window is read, so an
    // impossible day is named as a date rather than reported as a wide window. The
    // calendar's reader is the authority on what a date is, so it is asked, not
    // re-implemented here.
    for (field, value) in [("from", &request.from), ("to", &request.to)] {
        if crate::plugins::vault_indices::calendar::EventInstant::parse(value).is_none() {
            return Err(McpToolError::InvalidDate {
                field: field.to_string(),
            });
        }
    }
    let fingerprint = super::cursor::request_fingerprint(&request);
    let offset = super::cursor::start_offset(request.cursor.as_deref(), &fingerprint)
        .map_err(|_| McpToolError::InvalidCursor)?;
    let limit = clamped_limit(request.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    let rows = source
        .calendar(&request.from, &request.to, request.zone.as_deref())
        .await?;
    let records = source.records().await?;
    let rows: Vec<CalendarRow> = rows
        .into_iter()
        .filter(|row| {
            records
                .get(&row.note_id)
                .is_some_and(|record| scope.covers_key(&folder_key_of(record)))
        })
        .collect();
    let total_count = rows.len();
    let start = offset.min(total_count);
    let page_end = (start + limit).min(total_count);
    let items: Vec<CalendarRow> = rows
        .into_iter()
        .skip(start)
        .take(page_end - start)
        .collect();
    let next_cursor =
        (page_end < total_count).then(|| super::cursor::encode(&fingerprint, page_end));
    Ok(Page {
        items,
        truncated: page_end < total_count,
        total_count,
        next_cursor,
    })
}

/// `view_list`: the vault's saved views, as stored.
///
/// **No filter runs here, and that is the point.** Evaluating a view is the front
/// end's job, and a second evaluator in Rust would be a second answer to "which
/// notes does this view match". So this verb lists, and `view_read` is refused by
/// name rather than approximated (`decisions/mcp/0802`).
pub async fn view_list(
    scope: &ConnectionScope,
    source: &dyn McpNoteSource,
) -> Result<Vec<ViewRow>, McpToolError> {
    scope.require_granted()?;
    source.views().await
}

pub async fn vault_list(
    scope: &ConnectionScope,
    existing: &BTreeSet<String>,
    source: &dyn McpNoteSource,
) -> Result<Vec<FolderCount>, McpToolError> {
    scope.require_granted()?;
    let records = source.records().await?;
    Ok(scope.folder_counts(&records, existing))
}

/// Tool 4: what the scope covers, and the state the call itself proves.
///
/// Safe to call before anything else: it reads the index and the snapshot of the
/// grant, never a note body, so it costs one pass and no decryption of content.
pub async fn vault_state(
    scope: &ConnectionScope,
    existing: &BTreeSet<String>,
    write: Option<&super::write_scope::WriteScope>,
    app_version: &str,
    source: &dyn McpNoteSource,
) -> Result<VaultState, McpToolError> {
    scope.require_granted()?;
    let records = source.records().await?;
    let live_exclusions = scope.live_exclusion_count(existing);
    // The same effective set backs both the count and the keys: an explicit
    // grant names exact folders, while follows-read takes the folder snapshot.
    // Both are narrowed by the read scope, including quiet folders.
    let write_folders: Vec<String> = write
        .map(|write| {
            if write.follows_read() {
                existing
                    .iter()
                    .filter(|key| write.covers_key(key) && scope.covers_key(key))
                    .cloned()
                    .collect()
            } else {
                write
                    .writable()
                    .iter()
                    .filter(|key| write.covers_key(key) && scope.covers_key(key))
                    .cloned()
                    .collect()
            }
        })
        .unwrap_or_default();
    let write_folder_count = write_folders.len();
    let write_follows_read = write.is_some_and(|write| write.follows_read());
    Ok(VaultState {
        unlocked: true,
        external_access: true,
        folder_count: scope.readable_folder_count(existing),
        note_count: scope.note_count(&records),
        excluded_folder_count: live_exclusions,
        stale_exclusion_count: scope.excluded().len().saturating_sub(live_exclusions),
        read_only: !write_follows_read && write_folder_count == 0,
        write_folder_count,
        write_follows_read,
        write_folders,
        disabled_verbs: scope
            .disabled_verbs()
            .iter()
            .filter(|verb| is_switchable(verb))
            .cloned()
            .collect(),
        app_version: app_version.to_string(),
    })
}

/// The verbs this build implements, as a closed set.
///
/// Declared here rather than imported from the shim's compiled catalog, because
/// the two crates share no type by design (`mcp/` depends on neither
/// `myne-core` nor `myne-desktop`), so a tool name is a wire contract with
/// THREE holders: this enum, `mcp/src/tool_list.rs`, and the callers that read
/// one and call the other. A verb the catalog offers and this build does not
/// implement answers [`McpCallOutcome::UnknownTool`], which the door reports as
/// version skew rather than silently accepting or inventing a scope.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolName {
    NoteSearch,
    NoteRead,
    NoteReadMany,
    NoteList,
    VaultList,
    VaultState,
    NoteCreate,
    NoteAppend,
    NoteSetField,
    NoteEdit,
    NoteMove,
    /// The four reads that joined in myne-md/myne#1077. Every one of them is a
    /// read: the surface still has no delete, no path argument and no fetch.
    AttachmentList,
    AttachmentEmbeds,
    AttachmentRead,
    CalendarRead,
    ViewList,
    NoteTrash,
    NoteRestore,
    NoteArchive,
    NoteUnarchive,
    NoteTemplate,
    NoteUntemplate,
    NoteHistory,
    NoteHistoryRestore,
    AttachmentImport,
    AttachmentRename,
    AttachmentMove,
    VaultChanges,
}

impl ToolName {
    /// The verb a caller named, or `None` if this build does not implement it.
    ///
    /// `None` is the honest answer for a name the compiled catalog does not
    /// carry: a shim newer than its host is version skew, not a scope decision,
    /// and `invalid_request` is the kind this door already uses for version skew.
    /// A verb the catalog DOES carry and this match does not is not version skew
    /// but a broken surface, and `mcp/src/surface_test.rs` fails on it from inside
    /// the build — before that check existed, `note_set_field` sat in the catalog
    /// and every call to it answered as skew.
    pub fn from_wire(name: &str) -> Option<Self> {
        match name {
            "note_search" => Some(Self::NoteSearch),
            "note_read" => Some(Self::NoteRead),
            "note_read_many" => Some(Self::NoteReadMany),
            "note_list" => Some(Self::NoteList),
            "vault_list" => Some(Self::VaultList),
            "vault_state" => Some(Self::VaultState),
            "note_create" => Some(Self::NoteCreate),
            "note_append" => Some(Self::NoteAppend),
            "note_set_field" => Some(Self::NoteSetField),
            "note_edit" => Some(Self::NoteEdit),
            "note_move" => Some(Self::NoteMove),
            "attachment_list" => Some(Self::AttachmentList),
            "attachment_embeds" => Some(Self::AttachmentEmbeds),
            "attachment_read" => Some(Self::AttachmentRead),
            "calendar_read" => Some(Self::CalendarRead),
            "view_list" => Some(Self::ViewList),
            "note_trash" => Some(Self::NoteTrash),
            "note_restore" => Some(Self::NoteRestore),
            "note_archive" => Some(Self::NoteArchive),
            "note_unarchive" => Some(Self::NoteUnarchive),
            "note_template" => Some(Self::NoteTemplate),
            "note_untemplate" => Some(Self::NoteUntemplate),
            "note_history" => Some(Self::NoteHistory),
            "note_history_restore" => Some(Self::NoteHistoryRestore),
            "attachment_import" => Some(Self::AttachmentImport),
            "attachment_rename" => Some(Self::AttachmentRename),
            "attachment_move" => Some(Self::AttachmentMove),
            "vault_changes" => Some(Self::VaultChanges),
            _ => None,
        }
    }

    /// Whether this verb changes the vault.
    ///
    /// Read rather than inferred from a match arm at each of the three places
    /// that care (the grant check, the write scope, the outcome), because the
    /// failure of getting it wrong is a write served under a read-only path.
    pub fn is_write(self) -> bool {
        matches!(
            self,
            Self::NoteCreate
                | Self::NoteAppend
                | Self::NoteSetField
                | Self::NoteEdit
                | Self::NoteMove
                | Self::NoteTrash
                | Self::NoteRestore
                | Self::NoteArchive
                | Self::NoteUnarchive
                | Self::NoteTemplate
                | Self::NoteUntemplate
                | Self::NoteHistoryRestore
                | Self::AttachmentImport
                | Self::AttachmentRename
                | Self::AttachmentMove
        )
    }

    /// Whether this verb's answer carries note text or identities, which is what
    /// the read budget counts.
    ///
    /// Search, body reads and `note_list`, whose id/title/folder rows let a caller
    /// enumerate the vault, so it spends the same budget as a read. `vault_list`,
    /// `vault_state`, `attachment_list` and `view_list` return no note id or note
    /// text, so they stay outside it: charging them would make the budget a count
    /// of calls wearing a count of notes as a name.
    pub fn produces_notes(self) -> bool {
        matches!(
            self,
            Self::NoteSearch
                | Self::NoteRead
                | Self::NoteReadMany
                | Self::NoteList
                | Self::AttachmentRead
                | Self::AttachmentEmbeds
                | Self::CalendarRead
                | Self::VaultChanges
        )
    }

    /// The wire spelling of this verb.
    pub fn wire(self) -> &'static str {
        match self {
            Self::NoteSearch => "note_search",
            Self::NoteRead => "note_read",
            Self::NoteReadMany => "note_read_many",
            Self::NoteList => "note_list",
            Self::VaultList => "vault_list",
            Self::VaultState => "vault_state",
            Self::NoteCreate => "note_create",
            Self::NoteAppend => "note_append",
            Self::NoteSetField => "note_set_field",
            Self::NoteEdit => "note_edit",
            Self::NoteMove => "note_move",
            Self::AttachmentList => "attachment_list",
            Self::AttachmentEmbeds => "attachment_embeds",
            Self::AttachmentRead => "attachment_read",
            Self::CalendarRead => "calendar_read",
            Self::ViewList => "view_list",
            Self::NoteTrash => "note_trash",
            Self::NoteRestore => "note_restore",
            Self::NoteArchive => "note_archive",
            Self::NoteUnarchive => "note_unarchive",
            Self::NoteTemplate => "note_template",
            Self::NoteUntemplate => "note_untemplate",
            Self::NoteHistory => "note_history",
            Self::NoteHistoryRestore => "note_history_restore",
            Self::AttachmentImport => "attachment_import",
            Self::AttachmentRename => "attachment_rename",
            Self::AttachmentMove => "attachment_move",
            Self::VaultChanges => "vault_changes",
        }
    }
}

/// What one `tools/call` decided, before the door puts it on the wire.
///
/// The door's reply envelope is a separate thing on purpose (`{"ok":true,
/// "result":<CallToolResult>}` / `{"ok":false,"error":{kind,message}}`): this
/// enum is what the HOST decided, and the two producers are [`call_tool`] (the
/// tool surface) and `host_adapters::door_call` (the vault and prefs plumbing
/// around it), which is why `VaultLocked` and `Io` exist here at all.
#[derive(Debug, Clone, PartialEq)]
pub enum McpCallOutcome {
    /// A complete MCP `CallToolResult`, ready to relay verbatim.
    Result(Value),
    /// A host decision with a closed reason and one actionable sentence. The
    /// door relays `reason` as the wire `kind`, so the shim's
    /// `structuredContent.reason` and the door's error envelope cannot disagree
    /// about what happened.
    Refused(McpToolError),
    /// This build does not implement that verb (version skew).
    UnknownTool,
    /// A write landed in a folder the connection may READ but not write, so
    /// nothing was applied and the door must record it as a proposal.
    ///
    /// Carried out of [`call_tool`] rather than written there because the queue
    /// is a `vault.prefs` field and this function holds no host: the door owns the
    /// write, and answering the caller
    /// [`McpToolError::WriteQueuedForReview`] is the door's job so that a row is
    /// never reported as queued and then lost.
    QueueProposal {
        /// The verb that was attempted, as the card names it.
        verb: &'static str,
        /// The folder it named, canonical.
        folder: String,
        /// One line of what it wanted to write. USER TEXT: never logged.
        summary: String,
    },
    /// The arguments do not decode against the verb's schema.
    Malformed,
    /// The vault locked between the request arriving and the call running. The
    /// narrow race only: while the vault is locked the socket does not exist, so
    /// a client cannot ordinarily produce this.
    VaultLocked,
    /// The host could not read its own state (prefs, index) for this call.
    Io,
}

/// The three fields a `tools/call` carries over the wire.
///
/// The connection name comes from the shim (`MYNE_MCP_CONNECTION`, else the
/// handshake's `clientInfo.name`, else the shim's own `unnamed-client`), never
/// from the arguments: a caller that could name its grant inside the payload
/// would be resolving its own scope.
#[derive(Debug, Clone, Copy)]
pub struct WireCall<'a> {
    /// The declared connection name. Trimmed by the caller; NOT normalized,
    /// because normalization happens when a grant is WRITTEN (`scope.rs`).
    pub connection: &'a str,
    /// The verb, as the shim spelled it.
    pub tool: &'a str,
    /// The caller's arguments, verbatim.
    pub arguments: &'a Value,
}

/// Everything [`call_tool`] resolves against: the call, plus the stored grants
/// and the folder set it is clamped to.
#[derive(Clone, Copy)]
pub struct CallInputs<'a> {
    /// The call itself.
    pub call: WireCall<'a>,
    /// The stored grants by name, read from `vault.prefs`. Never from the call.
    pub grants: &'a BTreeMap<String, McpConnectionGrant>,
    /// `deliberate_folders`, for "which folders exist now".
    pub deliberate_folders: &'a [String],
    /// `archived_folders`, subtracted by prefix like the sidebar does.
    pub archived_folders: &'a [String],
    /// `ai_excluded_folders` plus `cli_excluded_folders`: the folders the user has
    /// already excluded from every OTHER AI surface in this vault, subtracted from
    /// this connection's reach as well (`decisions/security/0753`). Never from the
    /// call, and only ever narrowing.
    pub quiet_folders: &'a [String],
    /// The host's write surface, or `None` on a caller that can only read.
    ///
    /// `None` refuses a WRITE verb as [`McpCallOutcome::Io`] and leaves every read
    /// verb untouched: the one live caller always supplies it, so absent means a
    /// host composed without a writer, which is a wiring bug rather than something
    /// a client can act on.
    pub writer: Option<&'a dyn super::intent::McpNoteWriter>,
    /// The process-wide read budget (mcp external access rework, myne-md/myne#1052).
    ///
    /// Supplied rather than reached for inside, so a test can drive its own ledger
    /// instead of sharing the process's spending with every other test in this file.
    /// Production passes [`super::budget::process_ledger`].
    pub budget: &'a std::sync::Mutex<super::budget::BudgetLedger>,
    /// The public clock the host read once for this call, in milliseconds.
    pub now_ms: u64,
    /// The application's own version, supplied by the app rather than read here.
    ///
    /// `core/` has no version of its own that means anything to a user: this crate
    /// says `0.1.0` however old the app that links it is, so a constant here would
    /// be a plausible lie on the one surface whose purpose is catching version skew.
    pub app_version: &'a str,
    /// Per-connection idempotency answers for `note_create` / `note_append`, kept
    /// in process memory. Supplied rather than reached for so a test owns its own.
    pub idempotency: &'a std::sync::Mutex<super::idempotency::IdempotencyStore>,
}

/// One decoded call, kept typed so the dispatch below cannot re-parse.
enum Parsed {
    Search(NoteSearchRequest),
    Read(NoteReadRequest),
    ReadMany(NoteReadManyRequest),
    NoteList(NoteListRequest),
    List,
    State,
    Create(super::intent::NoteCreateRequest),
    Append(super::intent::NoteAppendRequest),
    SetField(super::intent::NoteSetFieldRequest),
    Edit(super::anchor::NoteEditRequest),
    Move(super::anchor::NoteMoveRequest),
    Files(AttachmentListRequest),
    Embeds(AttachmentEmbedsRequest),
    FileText(AttachmentReadRequest),
    Calendar(CalendarReadRequest),
    Views,
    Transition(
        super::lifecycle::Transition,
        super::lifecycle::NoteTransitionRequest,
    ),
    History(super::lifecycle::NoteHistoryRequest),
    HistoryRestore(super::lifecycle::NoteHistoryRestoreRequest),
    FileImport(super::attachments_ops::AttachmentImportRequest),
    FileRename(super::attachments_ops::AttachmentRenameRequest),
    FileMove(super::attachments_ops::AttachmentMoveRequest),
    Changes(super::changes::VaultChangesRequest),
}

/// `vault_list` and `vault_state` take no arguments; an object with anything in
/// it is malformed rather than silently ignored, which is the same
/// `deny_unknown_fields` rule the two argument-taking tools already carry.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct NoArguments {}

fn parse_arguments(tool: ToolName, arguments: &Value) -> Option<Parsed> {
    match tool {
        ToolName::NoteSearch => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::Search),
        ToolName::NoteRead => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::Read),
        ToolName::NoteReadMany => serde_json::from_value::<NoteReadManyRequest>(arguments.clone())
            .ok()
            .filter(|request| (1..=50).contains(&request.note_ids.len()))
            .map(Parsed::ReadMany),
        ToolName::NoteList => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::NoteList),
        ToolName::VaultList => serde_json::from_value::<NoArguments>(arguments.clone())
            .ok()
            .map(|_| Parsed::List),
        ToolName::VaultState => serde_json::from_value::<NoArguments>(arguments.clone())
            .ok()
            .map(|_| Parsed::State),
        ToolName::NoteCreate => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::Create),
        ToolName::NoteAppend => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::Append),
        ToolName::NoteSetField => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::SetField),
        ToolName::NoteEdit => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::Edit),
        ToolName::NoteMove => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::Move),
        ToolName::AttachmentList => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::Files),
        ToolName::AttachmentEmbeds => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::Embeds),
        ToolName::AttachmentRead => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::FileText),
        ToolName::CalendarRead => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::Calendar),
        ToolName::ViewList => serde_json::from_value::<NoArguments>(arguments.clone())
            .ok()
            .map(|_| Parsed::Views),
        ToolName::NoteTrash => parse_transition(arguments, super::lifecycle::Transition::Trash),
        ToolName::NoteRestore => parse_transition(arguments, super::lifecycle::Transition::Restore),
        ToolName::NoteArchive => parse_transition(arguments, super::lifecycle::Transition::Archive),
        ToolName::NoteUnarchive => {
            parse_transition(arguments, super::lifecycle::Transition::Unarchive)
        }
        ToolName::NoteTemplate => {
            parse_transition(arguments, super::lifecycle::Transition::Template)
        }
        ToolName::NoteUntemplate => {
            parse_transition(arguments, super::lifecycle::Transition::Untemplate)
        }
        ToolName::NoteHistory => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::History),
        ToolName::NoteHistoryRestore => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::HistoryRestore),
        ToolName::AttachmentImport => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::FileImport),
        ToolName::AttachmentRename => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::FileRename),
        ToolName::AttachmentMove => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::FileMove),
        ToolName::VaultChanges => serde_json::from_value(arguments.clone())
            .ok()
            .map(Parsed::Changes),
    }
}

fn parse_transition(arguments: &Value, transition: super::lifecycle::Transition) -> Option<Parsed> {
    serde_json::from_value(arguments.clone())
        .ok()
        .map(|request| Parsed::Transition(transition, request))
}

/// The one place a caller's note id becomes canonical.
///
/// **The parse stays strict and this does not relax it.** `NoteId::parse` is the
/// path gate: an id becomes a filename, APFS is case-insensitive by default and
/// ext4 is not, so a non-canonical spelling must never reach a path join. What
/// the door does instead is normalise the letter case BEFORE the parse, because a
/// UUID is case-insensitive by its own format (RFC 4122) and an external caller
/// cannot be expected to know which spelling this build's filenames use. The parse
/// then sees the canonical form and applies all five of its invariants unchanged
/// (myne-md/myne#83).
fn canonical_note_id(raw: &str) -> Result<String, McpToolError> {
    let lowered = raw.trim().to_ascii_lowercase();
    match myne_format::notes::note_id::NoteId::parse(&lowered) {
        Ok(_) => Ok(lowered),
        Err(cause) => Err(McpToolError::InvalidNoteId {
            cause: cause.label().to_string(),
        }),
    }
}

/// Rewrite every note id a decoded call carries into its canonical form, or refuse
/// the call before the vault is touched.
///
/// One function for the five verbs that take an id, rather than a call per verb:
/// a sixth by-id verb gets the rule by existing, and the refusal cannot be
/// forgotten in one arm while it is spelled out in the others. `note_create` takes
/// no id because it mints one, so it has nothing here to normalise.
fn canonicalise_note_ids(parsed: Parsed) -> Result<Parsed, McpToolError> {
    Ok(match parsed {
        Parsed::Read(mut request) => {
            request.note_id = canonical_note_id(&request.note_id)?;
            Parsed::Read(request)
        }
        // A batch keeps its ids for its own per-item canonicalization: one bad
        // value must become one error row, not discard the other 49 reads.
        Parsed::ReadMany(request) => Parsed::ReadMany(request),
        Parsed::Search(mut request) => {
            if let Some(backlink) = request.backlink_of.take() {
                request.backlink_of = Some(canonical_note_id(&backlink)?);
            }
            Parsed::Search(request)
        }
        Parsed::NoteList(mut request) => {
            if let Some(backlink) = request.backlink_of.take() {
                request.backlink_of = Some(canonical_note_id(&backlink)?);
            }
            Parsed::NoteList(request)
        }
        Parsed::Append(mut request) => {
            request.note_id = canonical_note_id(&request.note_id)?;
            Parsed::Append(request)
        }
        Parsed::SetField(mut request) => {
            request.note_id = canonical_note_id(&request.note_id)?;
            Parsed::SetField(request)
        }
        Parsed::Edit(mut request) => {
            request.note_id = canonical_note_id(&request.note_id)?;
            Parsed::Edit(request)
        }
        Parsed::Move(mut request) => {
            request.note_id = canonical_note_id(&request.note_id)?;
            Parsed::Move(request)
        }
        Parsed::Transition(transition, mut request) => {
            request.note_id = canonical_note_id(&request.note_id)?;
            Parsed::Transition(transition, request)
        }
        Parsed::History(mut request) => {
            request.note_id = canonical_note_id(&request.note_id)?;
            Parsed::History(request)
        }
        Parsed::HistoryRestore(mut request) => {
            request.note_id = canonical_note_id(&request.note_id)?;
            Parsed::HistoryRestore(request)
        }
        other => other,
    })
}

/// Answer one `tools/call`: the whole host-side decision, in one function.
///
/// The order of the four steps is load-bearing and each was chosen against a
/// specific failure.
///
/// 1. **No grant, no vault work.** A name with no grant learns nothing at all:
///    not whether its arguments would have parsed, not how big the vault is, not
///    that the index was touched. This is also what makes `no_grant` cheap to
///    produce for a client nobody approved, which is the common case for a
///    hand-configured connection (it arrives as the shim's `unnamed-client`).
/// 2. **An unimplemented verb is version skew**, refused before the argument
///    decode because there is no schema to decode against.
/// 3. **Arguments decode before the vault is read.** A malformed call is a
///    caller bug, and answering it from the schema is both cheaper and narrower
///    than doing so after a snapshot.
/// 4. **Scope resolves from the stored grant and the folders that exist NOW**,
///    then the tool clamps to it. The folder set comes from the same source the
///    tool reads, which is why this takes a source rather than a pre-resolved
///    scope: the caller cannot hand one in, and there is no parameter through
///    which it could name a folder it wants.
pub async fn call_tool(inputs: CallInputs<'_>, source: &dyn McpNoteSource) -> McpCallOutcome {
    let call = inputs.call;
    let connection = call.connection.trim();
    if !inputs.grants.contains_key(connection) {
        return McpCallOutcome::Refused(McpToolError::NoGrant);
    }
    let Some(tool) = ToolName::from_wire(call.tool) else {
        return McpCallOutcome::UnknownTool;
    };
    let Some(parsed) = parse_arguments(tool, call.arguments) else {
        return McpCallOutcome::Malformed;
    };
    // Step 3.5: a caller's note id is normalised and validated HERE, before any
    // vault read, so a value that is not a note id at all is answered from the
    // schema rather than after a snapshot, and so the answer names the fault
    // instead of claiming the note does not exist.
    let parsed = match canonicalise_note_ids(parsed) {
        Ok(parsed) => parsed,
        Err(error) => return McpCallOutcome::Refused(error),
    };

    // Snapshot #1: the folder set the grant is resolved against. The tool takes
    // its own snapshot below through the same source; both are reads of one
    // in-RAM index, and the tool's is the one every clamp is applied to.
    let records = match source.records().await {
        Ok(records) => records,
        Err(error) => return McpCallOutcome::Refused(error),
    };
    let existing = existing_folders(&records, inputs.deliberate_folders, inputs.archived_folders);
    drop(records);
    let scope = resolve_scope_with_quiet(connection, inputs.grants, inputs.quiet_folders);
    // `resolve_scope` answered `granted` from the map checked above, so this
    // cannot fail here; the tools call it again per verb, which is the one home
    // of the rule and the reason it is not re-derived.
    if let Err(error) = scope.require_granted() {
        return McpCallOutcome::Refused(error);
    }

    // **A verb the user switched off is refused here, before any argument is
    // acted on.** It is checked after the grant and before the snapshots below, so
    // a disabled verb costs no vault read, and it is checked against the WIRE name
    // because that is what the stored set holds. Disabling a write verb is not a
    // substitute for the write scope: it is refused rather than queued, since a
    // queued proposal asks the person to grant something they just refused
    // (myne-md/myne#1052).
    if scope.is_verb_disabled(tool.wire()) {
        return McpCallOutcome::Refused(McpToolError::VerbDisabled {
            verb: tool.wire().to_string(),
        });
    }

    // **The read budget is checked before anything is served, narrowed into the
    // answer, and charged after** (mcp external access rework, myne-md/myne#1052).
    // The cost of a call is only known once it has run, so this reads what is LEFT
    // and the answer is then cut to fit it, which is what makes the stated cap true:
    // a call cannot overshoot a window by one call's worth any more, and the page
    // says it was cut through the same `truncated` flag the cap uses
    // (myne-md/myne#83). A caller with nothing left is refused rather than served an
    // empty page, because an empty page reads as "your vault is empty".
    let now_ms = inputs.now_ms;
    // What is left of the window, kept so a served call can be narrowed to it
    // rather than overshooting it: the charge happens after the call, so only the
    // answer's SIZE can make the stated cap true (`Page::within_budget`).
    let mut budget_left: Option<u32> = None;
    if tool.produces_notes() {
        let left = inputs
            .budget
            .lock()
            .map(|mut ledger| ledger.remaining(connection, now_ms))
            // A poisoned lock answers "nothing left", the direction the door's own
            // rate limiter chooses: a refusal is recoverable, a drain is not.
            .unwrap_or(0);
        if left == 0 {
            return McpCallOutcome::Refused(McpToolError::BudgetExhausted {
                retry_after_seconds: super::budget::WINDOW_MS / 1000,
            });
        }
        budget_left = Some(left);
    }

    // **A write verb resolves a SECOND scope before it touches anything.** The
    // read scope above bounds what a connection can see; the write grant beside it
    // bounds what it can change, and the two are resolved from the same stored
    // record through opposite models. Resolving it here rather than inside the verb
    // keeps `resolve_write_scope` off the read path entirely: a read call never
    // constructs the object that decides where a write may land.
    let write = if tool.is_write() {
        Some(super::write_scope::resolve_write_scope(
            connection,
            inputs.grants,
        ))
    } else {
        None
    };
    let writer: Option<&dyn super::intent::McpNoteWriter> = if tool.is_write() {
        match inputs.writer {
            Some(writer) => Some(writer),
            // A host composed without a write surface. `Io` rather than a refusal:
            // nothing about the caller's request is wrong, and no verb it could
            // have called differently would be served either.
            None => return McpCallOutcome::Io,
        }
    } else {
        None
    };

    // How many notes this call actually handed over, charged to the budget once
    // the call has answered (see the check above for why the charge is late).
    let mut notes_taken: u32 = 0;
    let result = match parsed {
        Parsed::Search(request) => {
            let fp = super::cursor::request_fingerprint(&request);
            let base = super::cursor::start_offset(request.cursor.as_deref(), &fp).unwrap_or(0);
            note_search(&scope, request, source).await.map(|page| {
                let mut page = page;
                if let Some(left) = budget_left {
                    let before = page.items.len();
                    page = narrow(page, Some(left));
                    if page.items.len() < before {
                        page.truncated = true;
                        page.next_cursor =
                            Some(super::cursor::encode(&fp, base + page.items.len()));
                    }
                }
                // One row is one note here (the search de-duplicates by id), so the
                // count is the same number either way.
                notes_taken = page.items.len() as u32;
                to_value(&page)
            })
        }
        Parsed::Read(request) => note_read(&scope, request, source).await.map(|note| {
            notes_taken = 1;
            to_value(&note)
        }),
        Parsed::ReadMany(request) => note_read_many(&scope, request, source).await.map(|answer| {
            let answer = narrow_read_many(answer, budget_left);
            notes_taken = answer
                .items
                .iter()
                .map(|note| note.note_id.as_str())
                .collect::<BTreeSet<&str>>()
                .len() as u32;
            to_value(&answer)
        }),
        Parsed::NoteList(request) => {
            let fp = super::cursor::request_fingerprint(&request);
            let base = super::cursor::start_offset(request.cursor.as_deref(), &fp).unwrap_or(0);
            note_list(&scope, request, source).await.map(|mut page| {
                if let Some(left) = budget_left {
                    let allowed = left as usize;
                    if page.items.len() > allowed {
                        page.items.truncate(allowed);
                        // Resume after what was actually served, not after the page's
                        // original last row.
                        page.next_cursor =
                            Some(super::cursor::encode(&fp, base + page.items.len()));
                    }
                }
                notes_taken = page.items.len() as u32;
                to_value(&page)
            })
        }
        Parsed::List => vault_list(&scope, &existing, source)
            .await
            .map(|folders| to_value(&folders)),
        Parsed::State => {
            // The write scope is resolved for THIS verb on purpose: reporting the
            // grant's shape is the whole point of `vault_state`, and it is a read of
            // the stored grant rather than of any note. No other read verb resolves
            // it.
            let write = super::write_scope::resolve_write_scope(connection, inputs.grants);
            vault_state(&scope, &existing, Some(&write), inputs.app_version, source)
                .await
                .map(|state| to_value(&state))
        }
        Parsed::Create(request) => {
            let summary = one_line_summary(&request.title);
            let retry_key = idempotency_key(request.idempotency_key.as_deref());
            let Some(retry_key) = retry_key else {
                return McpCallOutcome::Malformed;
            };
            if let Some(key) = retry_key.as_deref() {
                let replay = inputs
                    .idempotency
                    .lock()
                    .ok()
                    .and_then(|mut store| store.get(connection, tool.wire(), key, now_ms));
                if let Some(hit) = replay {
                    // A replay is still an answer about a vault folder: re-check
                    // the current grant before handing the earlier result back.
                    let folder_key = crate::folder_key::canonical_input_folder(&request.folder);
                    if !scope.covers_key(&folder_key) {
                        return McpCallOutcome::Refused(McpToolError::OutOfScopeFolder {
                            folder: folder_key,
                        });
                    }
                    match write
                        .as_ref()
                        .expect("resolved for a write verb")
                        .route(&folder_key)
                    {
                        super::write_scope::WriteRoute::Apply => {
                            return McpCallOutcome::Result(call_tool_result(tool, hit));
                        }
                        super::write_scope::WriteRoute::Refuse(error) => {
                            return McpCallOutcome::Refused(error);
                        }
                        super::write_scope::WriteRoute::Queue => {
                            return McpCallOutcome::Refused(McpToolError::OutOfScopeFolder {
                                folder: folder_key,
                            });
                        }
                    }
                }
            }
            match super::intent::note_create(
                &scope,
                write.as_ref().expect("resolved for a write verb"),
                request,
                writer.expect("checked above for a write verb"),
            )
            .await
            {
                Ok(super::intent::WriteAnswer::Applied(created)) => {
                    let structured = to_value(&created);
                    if let (Ok(value), Some(key)) = (&structured, retry_key.as_deref()) {
                        if let Ok(mut store) = inputs.idempotency.lock() {
                            store.put(connection, tool.wire(), key, value.clone(), now_ms);
                        }
                    }
                    Ok(structured)
                }
                Ok(super::intent::WriteAnswer::Queued { folder }) => {
                    return McpCallOutcome::QueueProposal {
                        verb: tool.wire(),
                        folder,
                        summary,
                    }
                }
                Err(error) => Err(error),
            }
        }
        Parsed::Append(request) => {
            let summary = one_line_summary(&request.markdown);
            let retry_key = idempotency_key(request.idempotency_key.as_deref());
            let Some(retry_key) = retry_key else {
                return McpCallOutcome::Malformed;
            };
            if let Some(key) = retry_key.as_deref() {
                let replay = inputs
                    .idempotency
                    .lock()
                    .ok()
                    .and_then(|mut store| store.get(connection, tool.wire(), key, now_ms));
                if let Some(hit) = replay {
                    // Re-check that the note is still visible and writable under
                    // the current grant before replaying the earlier result.
                    match super::intent::check_existing(
                        &scope,
                        write.as_ref().expect("resolved for a write verb"),
                        &request.note_id,
                        source,
                    )
                    .await
                    {
                        Ok(super::intent::Gate::Writable(_)) => {
                            return McpCallOutcome::Result(call_tool_result(tool, hit));
                        }
                        Ok(super::intent::Gate::Queued(folder)) => {
                            return McpCallOutcome::Refused(McpToolError::OutOfScopeFolder {
                                folder,
                            });
                        }
                        Err(error) => return McpCallOutcome::Refused(error),
                    }
                }
            }
            match super::intent::note_append(
                &scope,
                write.as_ref().expect("resolved for a write verb"),
                request,
                source,
                writer.expect("checked above for a write verb"),
            )
            .await
            {
                Ok(super::intent::WriteAnswer::Applied(appended)) => {
                    let structured = to_value(&appended);
                    if let (Ok(value), Some(key)) = (&structured, retry_key.as_deref()) {
                        if let Ok(mut store) = inputs.idempotency.lock() {
                            store.put(connection, tool.wire(), key, value.clone(), now_ms);
                        }
                    }
                    Ok(structured)
                }
                Ok(super::intent::WriteAnswer::Queued { folder }) => {
                    return McpCallOutcome::QueueProposal {
                        verb: tool.wire(),
                        folder,
                        summary,
                    }
                }
                Err(error) => Err(error),
            }
        }
        Parsed::SetField(request) => {
            // The review card's one line: the field and the value, because a
            // proposal a person reads has to say what would be set.
            let shown = if request.clear {
                format!("{}: (clear)", request.field)
            } else {
                format!(
                    "{}: {}",
                    request.field,
                    request.value.as_ref().cloned().unwrap_or(Value::Null)
                )
            };
            let summary = one_line_summary(&shown);
            match super::intent::note_set_field(
                &scope,
                write.as_ref().expect("resolved for a write verb"),
                request,
                source,
                writer.expect("checked above for a write verb"),
            )
            .await
            {
                Ok(super::intent::WriteAnswer::Applied(set)) => Ok(to_value(&set)),
                Ok(super::intent::WriteAnswer::Queued { folder }) => {
                    return McpCallOutcome::QueueProposal {
                        verb: tool.wire(),
                        folder,
                        summary,
                    }
                }
                Err(error) => Err(error),
            }
        }
        Parsed::Edit(request) => {
            let summary = one_line_summary(&request.replacement);
            match super::anchor::note_edit(
                &scope,
                write.as_ref().expect("resolved for a write verb"),
                request,
                source,
                writer.expect("checked above for a write verb"),
            )
            .await
            {
                Ok(super::intent::WriteAnswer::Applied(edited)) => Ok(to_value(&edited)),
                Ok(super::intent::WriteAnswer::Queued { folder }) => {
                    return McpCallOutcome::QueueProposal {
                        verb: tool.wire(),
                        folder,
                        summary,
                    }
                }
                Err(error) => Err(error),
            }
        }
        Parsed::Move(request) => {
            let folder_named = request.folder.clone();
            let summary = one_line_summary(&format!("move to {folder_named}"));
            match super::anchor::note_move(
                &scope,
                write.as_ref().expect("resolved for a write verb"),
                request,
                source,
                writer.expect("checked above for a write verb"),
            )
            .await
            {
                Ok(super::intent::WriteAnswer::Applied(moved)) => Ok(to_value(&moved)),
                // A move's proposal names the DESTINATION, which is the folder the
                // client asked for: the source is already inside the grant, so the
                // decision a person makes is about where the note is going.
                Ok(super::intent::WriteAnswer::Queued { folder }) => {
                    return McpCallOutcome::QueueProposal {
                        verb: tool.wire(),
                        folder,
                        summary,
                    }
                }
                Err(error) => Err(error),
            }
        }
        // The four reads that joined in myne-md/myne#1077. Each charges the budget
        // for what it actually hands over: a file's text is one note's worth, and a
        // calendar or a view list is one row per note named, because a row names a
        // note and a caller can walk the ids from there.
        Parsed::Files(request) => attachment_list(&scope, request, source).await.map(|page| {
            // A filename and a folder are structure rather than note text, so the
            // listing charges nothing: this verb does not produce notes.
            to_value(&page)
        }),
        Parsed::FileText(request) => attachment_read(&scope, request, source).await.map(|text| {
            notes_taken = 1;
            to_value(&text)
        }),
        Parsed::Calendar(request) => {
            let fp = super::cursor::request_fingerprint(&request);
            let base = super::cursor::start_offset(request.cursor.as_deref(), &fp).unwrap_or(0);
            calendar_read(&scope, request, source).await.map(|page| {
                let mut page = page;
                if let Some(left) = budget_left {
                    let before = page.items.len();
                    page = narrow(page, Some(left));
                    if page.items.len() < before {
                        page.truncated = true;
                        page.next_cursor =
                            Some(super::cursor::encode(&fp, base + page.items.len()));
                    }
                }
                // DISTINCT notes, not rows: a daily series is one note that the caller
                // can walk from one id, and charging its 366 occurrences would spend a
                // window's budget on one lookup (myne-md/myne#83).
                notes_taken = page
                    .items
                    .iter()
                    .map(|row| row.note_id.as_str())
                    .collect::<BTreeSet<&str>>()
                    .len() as u32;
                to_value(&page)
            })
        }
        Parsed::Views => view_list(&scope, source).await.map(|rows| to_value(&rows)),
        Parsed::Transition(transition, request) => {
            let summary = one_line_summary(match transition {
                super::lifecycle::Transition::Trash => "trash note",
                super::lifecycle::Transition::Restore => "restore note",
                super::lifecycle::Transition::Archive => "archive note",
                super::lifecycle::Transition::Unarchive => "unarchive note",
                super::lifecycle::Transition::Template => "mark as template",
                super::lifecycle::Transition::Untemplate => "remove template mark",
            });
            match super::lifecycle::note_transition(
                &scope,
                write.as_ref().expect("resolved for a write verb"),
                request,
                source,
                writer.expect("checked above for a write verb"),
                transition,
                now_ms,
            )
            .await
            {
                Ok(super::intent::WriteAnswer::Applied(done)) => Ok(to_value(&done)),
                Ok(super::intent::WriteAnswer::Queued { folder }) => {
                    return McpCallOutcome::QueueProposal {
                        verb: tool.wire(),
                        folder,
                        summary,
                    }
                }
                Err(error) => Err(error),
            }
        }
        Parsed::History(request) => super::lifecycle::note_history(&scope, request, source)
            .await
            .map(|page| to_value(&page)),
        Parsed::HistoryRestore(request) => {
            let summary = one_line_summary("restore a saved revision");
            match super::lifecycle::note_history_restore(
                &scope,
                write.as_ref().expect("resolved for a write verb"),
                request,
                source,
                writer.expect("checked above for a write verb"),
            )
            .await
            {
                Ok(super::intent::WriteAnswer::Applied(done)) => Ok(to_value(&done)),
                Ok(super::intent::WriteAnswer::Queued { folder }) => {
                    return McpCallOutcome::QueueProposal {
                        verb: tool.wire(),
                        folder,
                        summary,
                    }
                }
                Err(error) => Err(error),
            }
        }
        Parsed::Embeds(request) => {
            let fp = super::cursor::request_fingerprint(&request);
            let base = super::cursor::start_offset(request.cursor.as_deref(), &fp).unwrap_or(0);
            attachment_embeds(&scope, request, source)
                .await
                .map(|page| {
                    let mut page = page;
                    if let Some(left) = budget_left {
                        let before = page.items.len();
                        page = narrow(page, Some(left));
                        if page.items.len() < before {
                            page.truncated = true;
                            page.next_cursor =
                                Some(super::cursor::encode(&fp, base + page.items.len()));
                        }
                    }
                    notes_taken = page
                        .items
                        .iter()
                        .map(|row| row.note_id.as_str())
                        .collect::<BTreeSet<&str>>()
                        .len() as u32;
                    to_value(&page)
                })
        }
        Parsed::FileImport(request) => {
            let summary = one_line_summary(&format!(
                "import {}",
                request.filename.as_deref().unwrap_or("attachment")
            ));
            match super::attachments_ops::attachment_import(
                &scope,
                write.as_ref().expect("resolved for a write verb"),
                request,
                writer.expect("checked above for a write verb"),
            )
            .await
            {
                Ok(super::intent::WriteAnswer::Applied(done)) => Ok(to_value(&done)),
                Ok(super::intent::WriteAnswer::Queued { folder }) => {
                    return McpCallOutcome::QueueProposal {
                        verb: tool.wire(),
                        folder,
                        summary,
                    }
                }
                Err(error) => Err(error),
            }
        }
        Parsed::FileRename(request) => {
            let summary = one_line_summary(&format!("rename attachment to {}", request.filename));
            match super::attachments_ops::attachment_rename(
                &scope,
                write.as_ref().expect("resolved for a write verb"),
                request,
                source,
                writer.expect("checked above for a write verb"),
            )
            .await
            {
                Ok(super::intent::WriteAnswer::Applied(done)) => Ok(to_value(&done)),
                Ok(super::intent::WriteAnswer::Queued { folder }) => {
                    return McpCallOutcome::QueueProposal {
                        verb: tool.wire(),
                        folder,
                        summary,
                    }
                }
                Err(error) => Err(error),
            }
        }
        Parsed::FileMove(request) => {
            let summary = one_line_summary(&format!("move attachment to {}", request.folder));
            match super::attachments_ops::attachment_move(
                &scope,
                write.as_ref().expect("resolved for a write verb"),
                request,
                source,
                writer.expect("checked above for a write verb"),
            )
            .await
            {
                Ok(super::intent::WriteAnswer::Applied(done)) => Ok(to_value(&done)),
                Ok(super::intent::WriteAnswer::Queued { folder }) => {
                    return McpCallOutcome::QueueProposal {
                        verb: tool.wire(),
                        folder,
                        summary,
                    }
                }
                Err(error) => Err(error),
            }
        }
        Parsed::Changes(request) => {
            let fp = super::cursor::request_fingerprint(&request);
            let base = super::cursor::start_offset(request.cursor.as_deref(), &fp).unwrap_or(0);
            super::changes::vault_changes(&scope, request, source)
                .await
                .map(|mut page| {
                    if let (Some(left), false) = (budget_left, page.resync_required) {
                        let allowed = left as usize;
                        if page.items.len() > allowed {
                            page.items.truncate(allowed);
                            page.next_cursor =
                                Some(super::cursor::encode(&fp, base + page.items.len()));
                        }
                    }
                    notes_taken = page
                        .items
                        .iter()
                        .map(|row| row.note_id.as_str())
                        .collect::<BTreeSet<&str>>()
                        .len() as u32;
                    to_value(&page)
                })
        }
    };
    // The budget is charged only for an answer that carried note text. A refusal
    // costs nothing, which is what keeps a client retrying a refused call from
    // spending the budget of the connection that shares its window.
    if notes_taken > 0 {
        match inputs.budget.lock() {
            Ok(mut ledger) => ledger.charge(connection, now_ms, notes_taken),
            // A poisoned lock is a previous panic, not a licence to serve the rest
            // of the window uncharged: the charge is skipped AND the skip is said
            // out loud, so a poisoned ledger is visible rather than silent.
            Err(_) => tracing::warn!(
                target: "myne::mcp",
                "budget ledger poisoned; charge skipped"
            ),
        }
    }
    match result {
        Ok(Ok(structured)) => McpCallOutcome::Result(call_tool_result(tool, structured)),
        // Unreachable for these types (no map with non-string keys, no NaN), and
        // answered rather than panicked because a serializer change must not
        // become a crash in the process that holds the vault keys.
        Ok(Err(())) => McpCallOutcome::Io,
        Err(error) => McpCallOutcome::Refused(error),
    }
}

/// The longest idempotency key a call may carry.
const MAX_IDEMPOTENCY_KEY: usize = 200;

/// Normalise a caller's optional idempotency key.
///
/// `None` means no key was sent and the call runs unremembered; an empty or
/// whitespace-only key is treated the same way. `Some(None)` is the `Err` case:
/// a key longer than the schema allows makes the call malformed rather than
/// silently unremembered.
fn idempotency_key(raw: Option<&str>) -> Option<Option<String>> {
    match raw {
        None => Some(None),
        Some(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Some(None)
            } else if trimmed.len() > MAX_IDEMPOTENCY_KEY {
                None
            } else {
                Some(Some(trimmed.to_string()))
            }
        }
    }
}

/// The longest one-line summary a queued proposal carries into the review card.
///
/// Bounded because the card is a row in a `vault.prefs` blob with its own
/// plaintext budget, and a client can send a 16 MiB body: the summary is what the
/// person reads to decide, and 240 bytes is the whole of a title plus the first
/// clause of a sentence.
pub const MAX_SUMMARY_BYTES: usize = 240;

/// One line of a caller's own text, for the review card.
///
/// **USER TEXT, never logged** (`src-tauri/AGENTS.md`, the DENY list). Newlines
/// and tabs become spaces because this string is rendered into a card that has one
/// line per request, and a newline in it would forge a second row. Truncation is on
/// a character boundary so a multi-byte character cannot be cut in half and
/// produce an invalid string.
pub fn one_line_summary(text: &str) -> String {
    let flattened: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = flattened.trim();
    if trimmed.len() <= MAX_SUMMARY_BYTES {
        return trimmed.to_string();
    }
    let mut cut = MAX_SUMMARY_BYTES;
    while cut > 0 && !trimmed.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}…", trimmed[..cut].trim_end())
}

/// Serialize one tool's answer. Split out so the match above stays readable and
/// the failure is stated once.
fn to_value<T: Serialize>(value: &T) -> Result<Value, ()> {
    serde_json::to_value(value).map_err(|_| ())
}

/// The MCP `CallToolResult` for one successful call.
///
/// `content[0].text` is the human-readable half and `structuredContent` is the
/// machine half, both carrying the same answer: a text-only client reads the
/// block, a structured client reads the object, and neither has to parse the
/// other's rendering. `isError` is stated rather than omitted so a client that
/// only looks for it cannot read a success as a refusal.
///
/// Both halves are present for every read tool, including `note_read`, where
/// that doubles the note. Uniformity wins here because a client that branches on
/// `structuredContent` would otherwise have to special-case one verb; the cost
/// is bounded by the shim's own 16 MiB frame cap, which already sizes what a
/// single note can be.
fn call_tool_result(tool: ToolName, structured: Value) -> Value {
    let text = match tool {
        // A note is markdown, and the text block is the one place it can be
        // handed over as markdown rather than as JSON-escaped markdown.
        ToolName::NoteRead => structured
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        // A file's extracted text: the answer IS the text.
        ToolName::AttachmentRead => structured.as_str().unwrap_or_default().to_string(),
        _ => serde_json::to_string_pretty(&structured).unwrap_or_default(),
    };
    // `structuredContent` is a JSON OBJECT on the MCP wire, and the client SDKs
    // enforce it by refusing the call before reading it (myne-md/myne#1106). Two
    // verbs answer with a list and one with a bare string, so both shapes are given
    // a home HERE, in the one place a tool result is assembled.
    let structured = match structured {
        Value::Object(_) => structured,
        Value::Array(_) => json!({ "items": structured }),
        scalar => json!({ "text": scalar }),
    };
    json!({
        "content": [{ "type": "text", "text": text }],
        "structuredContent": structured,
        "isError": false,
    })
}

/// A bounded, single-line window of `body` around the term the RANKER matched.
///
/// **The anchor is a fact, not a re-search.** This used to look for the raw query as
/// one adjacent phrase and fall back to the top of the note, so a multi-term query
/// whose terms sit on different lines returned an excerpt that began at the
/// frontmatter and showed neither term (myne-md/myne#83). It now takes the index
/// terms the ranker matched ([`SearchHit::matched_terms`]), which may be stems or
/// diacritic-folded forms, so they are matched as PREFIXES of the body's own words:
/// `şirket` for a body saying `şirketin`.
///
/// Three outcomes, in order. A body word matches: the window is
/// [`EXCERPT_LEAD_BYTES`] of context before it. Nothing in the body matches but a
/// property does: the property LINE (`title: Example`), never the raw block, since
/// `---` explains nothing. Nothing matches: the body's first line, never the
/// frontmatter.
///
/// Control characters become spaces, because this string is rendered into a client's
/// transcript and a newline in it forges a line of output. The result never exceeds
/// [`MAX_EXCERPT_BYTES`], including both markers.
pub fn excerpt(body: &str, matched_terms: &[String]) -> String {
    let body_start = body_start_after_frontmatter(body);
    if let Some(at) = earliest_matched_word(body, body_start, matched_terms) {
        // The context in front of the match is bounded by the BODY, not by the note:
        // a short note's first body line is fewer than `EXCERPT_LEAD_BYTES` from the
        // fence, so leading back from the match would pull the frontmatter in and
        // deliver the very thing this rule exists to remove.
        let floor = at.saturating_sub(EXCERPT_LEAD_BYTES).max(body_start);
        let start = crate::text::floor_char_boundary(body, floor);
        let lead = if start > 0 { ELLIPSIS } else { "" };
        return bounded_flat(&body[start..], lead);
    }
    // A term the tokenizer cannot find at a word START but that is present inside a
    // word still counts: a synthetic corpus (and a pasted blob) can carry one long
    // run of letters, and an excerpt that shows no matched term because of a word
    // boundary would be the defect this function exists to remove. The word-start
    // pass above is preferred because it anchors on a whole word; this one is the
    // fallback that keeps "the excerpt shows the match" true.
    if let Some(at) = earliest_substring(body, body_start, matched_terms) {
        let floor = at.saturating_sub(EXCERPT_LEAD_BYTES).max(body_start);
        let start = crate::text::floor_char_boundary(body, floor);
        let lead = if start > 0 { ELLIPSIS } else { "" };
        return bounded_flat(&body[start..], lead);
    }
    if let Some(line) = frontmatter_line_matching(&body[..body_start], matched_terms) {
        return bounded_flat(line, "");
    }
    bounded_flat(&body[body_start..], "")
}

/// The earliest byte offset in `body[from..]` carrying a term as a SUBSTRING.
///
/// A lower-cased copy is searched, so a script whose lower-case form changes byte
/// length can land a few bytes early: the imprecision the previous implementation
/// carried, and it costs the window a character rather than the bound.
fn earliest_substring(body: &str, from: usize, matched_terms: &[String]) -> Option<usize> {
    if matched_terms.is_empty() || from >= body.len() {
        return None;
    }
    let tail = &body[from..];
    let mut offset = 0usize;
    for line in tail.split_inclusive('\n') {
        let lowered = line.to_lowercase();
        let found = matched_terms
            .iter()
            .filter(|term| !term.is_empty())
            .filter_map(|term| lowered.find(term.as_str()))
            .min();
        if let Some(found) = found {
            return Some(from + offset + found);
        }
        offset += line.len();
    }
    None
}

/// Where the note's own text begins: past the closing `---` of a leading
/// frontmatter block, or 0 when the note has none.
///
/// Deliberately narrow: a block counts only when the note OPENS with a fence line,
/// because a `---` further down is a horizontal rule or a setext heading, and
/// treating one as a fence would drop a note's first paragraph out of every
/// excerpt.
fn body_start_after_frontmatter(body: &str) -> usize {
    let Some(rest) = body.strip_prefix("---") else {
        return 0;
    };
    let after_open = if let Some(after) = rest.strip_prefix('\n') {
        after
    } else if let Some(after) = rest.strip_prefix("\r\n") {
        after
    } else {
        return 0;
    };
    let opened_at = body.len() - after_open.len();
    let mut consumed = 0usize;
    for line in after_open.split_inclusive('\n') {
        if line.trim_end_matches(['\r', '\n']) == "---" {
            return opened_at + consumed + line.len();
        }
        consumed += line.len();
    }
    0
}

/// The earliest byte offset in `body[from..]` whose WORD carries one of
/// `matched_terms`, as a prefix either as written or diacritic-folded.
///
/// Word boundaries come from the tokenizer's own rule (`crate::text::word_spans`),
/// so this cannot disagree with what the index called a word.
fn earliest_matched_word(body: &str, from: usize, matched_terms: &[String]) -> Option<usize> {
    if matched_terms.is_empty() || from >= body.len() {
        return None;
    }
    let tail = &body[from..];
    for (start, end) in crate::text::word_spans(tail) {
        let word = &tail[start..end];
        let lower = crate::text::default_lower(word);
        let folded = crate::text::fold_diacritics(word);
        if matched_terms
            .iter()
            .any(|term| term_matches_word(term, &lower, &folded))
        {
            return Some(from + start);
        }
    }
    None
}

/// Whether an index term names this word: equality or prefix, as written or folded.
///
/// Prefix rather than equality because a posting key is a STEM, and because a
/// folded form is what an OCR-derived document carries. Equality alone would miss
/// both, which is the defect this anchor exists to remove.
fn term_matches_word(term: &str, lower: &str, folded: &str) -> bool {
    if term.is_empty() {
        return false;
    }
    lower == term || lower.starts_with(term) || folded == term || folded.starts_with(term)
}

/// The first frontmatter line carrying a matched word, trimmed, or `None`.
///
/// A property match is answered with the line that matched rather than with the
/// block: `title: Example` is a reason a note ranked, and `---` is not.
fn frontmatter_line_matching<'a>(front: &'a str, matched_terms: &[String]) -> Option<&'a str> {
    if matched_terms.is_empty() {
        return None;
    }
    for line in front.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.trim() == "---" {
            continue;
        }
        if earliest_matched_word(trimmed, 0, matched_terms).is_some() {
            return Some(trimmed.trim());
        }
    }
    None
}

/// `text` flattened to one line and cut to fit, with `lead` kept in front.
///
/// The budget subtracts BOTH markers, so the result is at or under
/// [`MAX_EXCERPT_BYTES`]: a bound the markers could exceed is not a bound.
fn bounded_flat(text: &str, lead: &str) -> String {
    let budget = MAX_EXCERPT_BYTES.saturating_sub(lead.len() + ELLIPSIS.len());
    let mut body = String::new();
    let mut cut = false;
    for character in text.chars() {
        let character = if character.is_control() {
            ' '
        } else {
            character
        };
        // No leading space and no doubled space: the window can begin on one (the
        // body opens with a blank line above its first paragraph) and a transcript
        // line that starts with a space reads as indentation the note never had.
        if character == ' ' && (body.is_empty() || body.ends_with(' ')) {
            continue;
        }
        if body.len() + character.len_utf8() > budget {
            cut = true;
            break;
        }
        body.push(character);
    }
    let mut out = String::from(lead);
    out.push_str(body.trim_end());
    if cut {
        out.push_str(ELLIPSIS);
    }
    out
}

/// The twenty-eight verbs the compiled catalog advertises, in catalog order
/// (`mcp/src/tool_list.rs`), so Settings can render one switch per verb.
///
/// Duplicated here rather than imported because the catalog lives in the shim crate,
/// a separate binary by design: this process must not link it. Three holders of one
/// contract is why the copies are checked twice: `scripts/check-mcp-tool-surface.mjs`
/// holds this roster against the catalog and the capability rules, and
/// `mcp/src/surface_test.rs` holds all THREE (the catalog, this roster and the
/// dispatch table) against each other from inside the build, so a verb only one of
/// them names fails `cargo test -p myne-mcp`.
pub const CATALOG_VERBS: [&str; 28] = [
    "note_search",
    "note_read",
    "note_read_many",
    "note_list",
    "vault_list",
    "vault_state",
    "note_create",
    "note_append",
    "note_set_field",
    "note_move",
    "note_edit",
    "attachment_list",
    "attachment_embeds",
    "attachment_read",
    "calendar_read",
    "view_list",
    "note_trash",
    "note_restore",
    "note_archive",
    "note_unarchive",
    "note_template",
    "note_untemplate",
    "note_history",
    "note_history_restore",
    "attachment_import",
    "attachment_rename",
    "attachment_move",
    "vault_changes",
];

/// The catalog verbs a person CANNOT switch off, and the one reason a verb earns a
/// place here.
///
/// `vault_state` is the MCP helper's version probe: the shim calls it before every
/// other verb to learn which app is behind the door, and it is the one verb answered
/// while the two releases disagree (`mcp/src/server.rs`, myne-md/myne#85). A verb the
/// helper must be able to call in order to serve the other twelve cannot also be a
/// verb the user may take away, because switching this one off would refuse EVERY
/// enabled verb on the connection, which is the failure the switch bank exists not to
/// be (myne-md/myne#1052).
///
/// So the bank Settings renders is `CATALOG_VERBS` minus this list, and the rule is
/// enforced where a switch is READ rather than only where it is drawn
/// ([`super::scope::ConnectionScope::is_verb_disabled`]), so a grant written before a
/// verb became unswitchable cannot take that verb away either.
pub const UNSWITCHABLE_VERBS: [&str; 1] = ["vault_state"];

/// Whether Settings offers a switch for `verb` at all.
///
/// The one predicate the view and the call path share, so "switchable" cannot mean
/// two things: the bank is filtered by it when it is drawn, and the stored set is
/// checked against it when a call is refused.
pub fn is_switchable(verb: &str) -> bool {
    !UNSWITCHABLE_VERBS.contains(&verb)
}

#[cfg(test)]
#[test]
fn catalog_verbs_agree_with_the_dispatch_table() {
    // Every name on screen is a name this build serves. The earlier version of this
    // test asserted the opposite — that exactly one catalog verb had no arm, and that
    // the UI rendered it as a switch that says why — so the suite stayed green while a
    // client was handed a tool that could only answer version skew. Neither a grep nor
    // a review could catch that drift, because the drift WAS the assertion.
    let unimplemented: Vec<&str> = CATALOG_VERBS
        .iter()
        .copied()
        .filter(|name| ToolName::from_wire(name).is_none())
        .collect();
    assert_eq!(
        unimplemented,
        Vec::<&str>::new(),
        "the catalog and the dispatch table disagree: {unimplemented:?} is advertised and \
         cannot be called, so every call to it answers as version skew"
    );
    for name in CATALOG_VERBS {
        if let Some(tool) = ToolName::from_wire(name) {
            assert_eq!(tool.wire(), name, "a verb answers a different wire name");
        }
    }
}
