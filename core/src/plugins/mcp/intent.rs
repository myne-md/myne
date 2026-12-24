// SPDX-License-Identifier: AGPL-3.0-only
//! The write verbs, as host-validated intents with a restore point
//! (external-mcp-connection tasks 14 to 16; `decisions/ai/0752`).
//!
//! ## An intent, not a call
//!
//! The read tools take a scope and answer; a write verb takes a scope, a
//! [`McpNoteWriter`] and an intent, and the host decides in a fixed order. The
//! order is the whole security property, so it is stated once here and never
//! re-derived at a call site:
//!
//! 1. **A servable grant**, else [`McpToolError::NoGrant`] or
//!    [`McpToolError::ReapprovalRequired`] before any note is read.
//! 2. **The READ scope**, because a folder a connection cannot read is a folder
//!    it cannot write: a note it could put somewhere and never find again is a
//!    note it should not have written.
//! 3. **The WRITE scope**, which routes to apply, queue or refuse
//!    ([`WriteRoute`]). A folder that is readable but not named for writing is a
//!    proposal for a person, not a refusal for the client.
//! 4. **A restore point**, taken before anything is written and never coalesced
//!    away. A capture that fails refuses the write: an external agent's edit the
//!    user cannot undo is the one outcome this path may not produce. A **create**
//!    is the one verb with no step 4, because its pre-write state is the note's
//!    absence and a snapshot copies an existing blob; the note's id does not exist
//!    until the write returns either.
//! 5. **The write itself**, through the ordinary note path with its existing
//!    per-note format. There is no second write path in this module and no new
//!    on-disk shape: a note an external client created is byte-shaped like one a
//!    person typed.
//!
//! ## What no verb can do
//!
//! No delete, no rename, no attachment access, no whole-body replacement. Delete
//! and rename are absent from the catalog by decision (`mcp/src/tool_list.rs`
//! says why); whole-body replacement is absent because two devices' splices both
//! survive a merge and the note comes back containing itself twice. An append is
//! the only way to add prose at the end, and the anchored edit
//! ([`super::anchor`]) is the only way to change prose that is already there.
//!
//! ## A note the person has open is written through its session
//!
//! While a live co-editing session owns a note it is that session's single
//! durable writer (`SYNC-33`). Reads take the session's current text, and the
//! host adapter applies the guarded replacement through the session's own flush
//! and index path. A close between check and write falls back to the ordinary
//! disk guard; a base mismatch refuses rather than overwriting either copy.

use serde::{Deserialize, Serialize};

use super::error::McpToolError;
use super::scope::ConnectionScope;
use super::tools::McpNoteSource;
use super::write_scope::{WriteRoute, WriteScope};
use crate::folder_key::canonical_input_folder;

/// `note_create`'s arguments, exactly as the compiled catalog declares them.
///
/// `deny_unknown_fields` for the reason every request type here carries it: a
/// payload that tries to name a scope, a note id or a path has no field to put it
/// in, and inventing one is refused rather than ignored.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NoteCreateRequest {
    /// The folder the new note goes in. Must be inside the write grant.
    pub folder: String,
    /// The note's title, written into its frontmatter.
    pub title: String,
    /// The note's markdown body.
    pub body: String,
    /// Optional retry key: a second call with the same key for this connection
    /// returns the first call's answer instead of creating a second note.
    #[serde(default)]
    pub idempotency_key: Option<String>,
}

/// `note_append`'s arguments.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NoteAppendRequest {
    /// The note to append to.
    pub note_id: String,
    /// Markdown to add at the end.
    pub markdown: String,
    /// Optional retry key: a second call with the same key for this connection
    /// returns the first call's answer instead of appending twice.
    #[serde(default)]
    pub idempotency_key: Option<String>,
}

/// `note_set_field`'s arguments, exactly as the compiled catalog declares them.
///
/// `view_id` is what makes this verb safe to offer. A note's properties are
/// writable only through a saved view that DECLARES the field writable and is
/// approved on this device, which is the host's rule (`notes::commands::
/// note_set_field_from_host`) and not one this surface may relax: a view is data
/// that can arrive from another person's file, so the authority to write a
/// property is the host's. A wire verb with no view would have to invent that
/// authority, which is why this one carries the id a caller gets from `view_list`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NoteSetFieldRequest {
    /// The note whose field changes.
    pub note_id: String,
    /// The saved view whose approved declaration authorises this write, as
    /// `view_list` reports it.
    pub view_id: String,
    /// The frontmatter field to set. Must be a plain key.
    ///
    /// Two names are refused: the five working-set markers (`trashed`, `deleted`,
    /// `archived`, `template`, `conflict`), which have their own transition verbs;
    /// and `folder`, because that is a move and `note_move` is the verb that checks
    /// both the folder a note leaves and the one it lands in.
    pub field: String,
    /// The JSON value to give the field: string, number, boolean or a flat list of
    /// those. Absent when `clear` is true.
    #[serde(default)]
    pub value: Option<serde_json::Value>,
    /// Remove the field from the frontmatter instead of setting it.
    #[serde(default)]
    pub clear: bool,
    /// The value the caller believes is on disk. Omit it to mean "the field is
    /// absent". A mismatch is refused rather than overwritten, which is how a
    /// concurrent change to the same field is caught without new machinery.
    #[serde(default)]
    pub expected_value: Option<String>,
}

/// What a field write answered with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetFieldNote {
    /// The note that changed.
    pub note_id: String,
    /// The field that was set, echoed so a caller that sent several writes can
    /// tell the answers apart.
    pub field: String,
    /// The folder the note lives in, canonical (`projects/`, the root as `""`).
    pub folder: String,
}

/// What a create answered with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedNote {
    /// The new note's id, so the caller can read it back.
    pub note_id: String,
    /// The folder it landed in, canonical (`projects/`, the root as `""`).
    pub folder: String,
}

/// What an append answered with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppendedNote {
    /// The note that grew.
    pub note_id: String,
    /// The folder it lives in, canonical (`projects/`, the root as `""`).
    pub folder: String,
    /// The bytes added, so a caller that sent a long block learns what landed.
    pub appended_bytes: usize,
}

/// What a write verb decided when it did not fail.
///
/// Two outcomes and not one, because "applied" and "queued for a person" are
/// different answers to the caller and only one of them changed the vault. A
/// refusal is the `Err` half, so a caller cannot read a queued proposal as a
/// write that landed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WriteAnswer<T> {
    /// The write was applied; carries the verb's own answer.
    Applied(T),
    /// The folder is readable but not named for writing, so nothing was applied
    /// and the door records a proposal for the person to accept or discard.
    Queued {
        /// The folder the write named, canonical.
        folder: String,
    },
}

/// A restore point as the writer reports it.
///
/// Two outcomes rather than one, because a note that does not exist yet has
/// nothing to restore and that is not a failure. Folding them into `Err` would
/// make a create impossible; folding them into `Ok` would make "the snapshot
/// failed" indistinguishable from "there was nothing to snapshot".
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestorePoint {
    /// The note existed and its pre-write bytes are recoverable.
    Captured(String),
    /// The note did not exist, so there was no prior state to keep.
    NothingToRestore,
}

/// The host's write surface, as the verbs need it.
///
/// Three methods, each one thing the verbs cannot do themselves: the snapshot has
/// to reach `snapshots/`, the create has to go through the notes plugin's own
/// creation hook, and the overwrite has to carry the expected-base guard that
/// closes the read-then-write race. A trait rather than free functions so the
/// unit tests drive the verbs against a fake that records the ORDER (snapshot
/// before write), which is the property a green test would otherwise never hold.
#[async_trait::async_trait]
pub trait McpNoteWriter: Send + Sync {
    /// Keep the note's pre-write bytes, or report that they could not be kept.
    async fn capture_restore_point(&self, note: &str) -> Result<RestorePoint, McpToolError>;
    /// Create a note in `folder` and answer with its id.
    async fn create_note(
        &self,
        folder: &str,
        title: &str,
        body: &str,
    ) -> Result<String, McpToolError>;
    /// Overwrite a note's plaintext, refusing when its bytes are no longer
    /// `expected_base_hash_hex`.
    async fn overwrite_note(
        &self,
        note: &str,
        plaintext: &str,
        expected_base_hash_hex: &str,
    ) -> Result<(), McpToolError>;
    /// Every refusal [`set_field`](Self::set_field) can answer before it reads the
    /// note, asked separately so the caller can take the restore point LAST.
    ///
    /// **It must not write, and it must not answer anything `set_field` would not.**
    /// The host's own check is the one implementation (`notes::commands::
    /// note_set_field_check_with_dir`), which `set_field` then runs again as its
    /// first step, so a caller cannot be told `ok` here and `not_approved` there
    /// except by a change landing between the two calls. That race is why this is a
    /// pre-flight rather than a guarantee.
    async fn check_set_field(
        &self,
        note: &str,
        view: &str,
        field: &str,
    ) -> Result<(), McpToolError>;
    /// Set one frontmatter field through an approved view's declaration.
    ///
    /// The view's approval, its `write_fields` list, the reserved-marker refusal
    /// and the value precondition are the host's checks, not this surface's: the
    /// splice is quoting-sensitive and `frontmatter_patch::set_string_field` is
    /// the one implementation of it (`notes::commands::note_set_field`'s own doc
    /// says this verb is what it exists for).
    #[allow(
        clippy::too_many_arguments,
        reason = "one call, five facts, no struct: the caller has all five already"
    )]
    async fn set_field(
        &self,
        note: &str,
        view: &str,
        field: &str,
        expected_value: Option<&str>,
        value: &str,
    ) -> Result<(), McpToolError>;
    /// Restore one saved revision over the note, through the host's snapshot
    /// command. The verb has already checked the write scope and taken a restore
    /// point of the current body.
    async fn restore_snapshot(&self, _note: &str, _snapshot_id: &str) -> Result<(), McpToolError> {
        Err(McpToolError::VaultUnavailable)
    }
    /// Import one attachment from inline base64 into `folder`, through the same
    /// ingest pipeline the picker uses. The verb has already checked the write
    /// scope and the 8 MiB cap.
    async fn import_attachment(
        &self,
        _folder: &str,
        _filename: Option<&str>,
        _content_base64: &str,
    ) -> Result<super::tools::FileRow, McpToolError> {
        Err(McpToolError::VaultUnavailable)
    }
    /// Rename one attachment's display filename.
    async fn rename_attachment(
        &self,
        _attachment_id: &str,
        _filename: &str,
    ) -> Result<super::tools::FileRow, McpToolError> {
        Err(McpToolError::VaultUnavailable)
    }
    /// File one attachment into another vault folder.
    async fn move_attachment(
        &self,
        _attachment_id: &str,
        _folder: &str,
    ) -> Result<super::tools::FileRow, McpToolError> {
        Err(McpToolError::VaultUnavailable)
    }
}

/// `note_create`: a new note in a folder the connection may write to.
pub async fn note_create(
    read: &ConnectionScope,
    write: &WriteScope,
    request: NoteCreateRequest,
    writer: &dyn McpNoteWriter,
) -> Result<WriteAnswer<CreatedNote>, McpToolError> {
    read.require_granted()?;
    write.require_granted()?;
    let folder_key = canonical_input_folder(&request.folder);
    // The read half first, because it is the wider bound: a folder outside the
    // read scope is refused as a read refusal, and a folder inside it but not
    // named for writing is queued. Reporting the narrow condition first would
    // tell the caller "not writable" about a folder it also cannot read.
    if !read.covers_key(&folder_key) {
        return Err(McpToolError::OutOfScopeFolder { folder: folder_key });
    }
    match write.route(&folder_key) {
        WriteRoute::Apply => {}
        WriteRoute::Queue => return Ok(WriteAnswer::Queued { folder: folder_key }),
        WriteRoute::Refuse(error) => return Err(error),
    }
    if request.title.trim().is_empty() {
        return Err(McpToolError::EmptyTitle);
    }
    // A create has no prior state, so no restore point is taken: the note id
    // exists only after the write, and the prior state is its absence. Nothing
    // here can remove it again, because delete is not a verb this surface has.
    //
    // **The SPELLING goes into the note; the KEY only decides whether the write may
    // happen.** Canonicalising the folder this note carries would put `projects/`
    // into a vault whose notes say `Projects/`, and the sidebar shows the
    // frontmatter value: the folder guard is case-insensitive, the note's own
    // folder line is not. This is the same rule the app's own create follows.
    let folder_display = crate::folder_key::display_input_folder(&request.folder);
    let note_id = writer
        .create_note(&folder_display, request.title.trim(), &request.body)
        .await?;
    Ok(WriteAnswer::Applied(CreatedNote {
        note_id,
        folder: folder_display,
    }))
}

/// `note_append`: markdown onto the end of an existing note.
///
/// The read is the caller's own read: the note is located in the index, its
/// folder is checked against BOTH scopes, and its current bytes are hashed as the
/// expected base. A note that changed between this read and the write is refused
/// by the guard rather than overwritten with an append computed from stale text,
/// which is why this verb needs no conflict machinery of its own.
pub async fn note_append(
    read: &ConnectionScope,
    write: &WriteScope,
    request: NoteAppendRequest,
    source: &dyn McpNoteSource,
    writer: &dyn McpNoteWriter,
) -> Result<WriteAnswer<AppendedNote>, McpToolError> {
    read.require_granted()?;
    write.require_granted()?;
    if request.markdown.trim().is_empty() {
        return Err(McpToolError::EmptyAppend);
    }
    let folder_key = match check_existing(read, write, &request.note_id, source).await? {
        Gate::Queued(folder) => return Ok(WriteAnswer::Queued { folder }),
        Gate::Writable(folder) => folder,
    };
    // Read the CURRENT bytes, which is what the base hash is computed over.
    let current = source.read_body(&request.note_id).await?;
    // **The agent path's own append, not a second one.** Its doc records the two
    // frontmatter hazards a hand-written append re-opens: text pushed after an
    // unclosed `---` becomes frontmatter, and text glued onto the closer stops the
    // closer closing. Both are properties of the RESULT, so only this function
    // checks them — and because it is pure, it answers them BEFORE the restore point
    // rather than after it.
    let next = super::super::agent::edit::append(&current, &request.markdown)
        .map_err(|rejection| edit_refusal(&request.note_id, rejection))?;
    let appended = next.len().saturating_sub(current.len());
    take_restore_point(&request.note_id, writer).await?;
    writer
        .overwrite_note(&request.note_id, &next, &base_hash_hex(&current))
        .await?;
    Ok(WriteAnswer::Applied(AppendedNote {
        note_id: request.note_id,
        appended_bytes: appended,
        folder: folder_key,
    }))
}

/// `note_set_field`: one frontmatter field, through a view that declares it.
///
/// The order is [`gate_existing`]'s, then the write. Nothing is re-derived here
/// about which fields are writable: the host command owns the approval, the
/// declaration, the reserved-marker refusal and the value precondition, and a
/// second copy of any of them would be a second answer to a consent question.
/// What this function adds is the two scopes and the restore point.
pub async fn note_set_field(
    read: &ConnectionScope,
    write: &WriteScope,
    request: NoteSetFieldRequest,
    source: &dyn McpNoteSource,
    writer: &dyn McpNoteWriter,
) -> Result<WriteAnswer<SetFieldNote>, McpToolError> {
    read.require_granted()?;
    write.require_granted()?;
    // Two field names this verb may not carry, checked before the note because both
    // are request facts: a refusal costs no read and no restore point, and neither can
    // become a proposal for something the surface will not do.
    //
    // `folder` is a MOVE, and this gate reads the note's CURRENT folder only, so a
    // view declaring it writable would let a caller land the note anywhere — outside
    // the write grant included. `note_edit` refuses the same outcome as
    // [`McpToolError::EditWouldMove`], and the wording fits here too.
    //
    // The markers are the app's own working-set roster, and setting one is a delete in
    // the only sense this surface could have. The host reserves three of the five and
    // refuses them even when a view declares them; the two it does not reserve
    // (`template`, `conflict`) are refused here, so the promise holds for all five.
    let field = request.field.trim();
    if field == "folder" {
        return Err(McpToolError::EditWouldMove);
    }
    if crate::plugins::agent::hide::WORKING_SET_FIELDS.contains(&field) {
        return Err(McpToolError::FieldReserved {
            field: request.field.clone(),
        });
    }
    // Exactly one of `value` and `clear`: a call that sends both or neither has
    // not said which write it wants, and inventing one would be a guess about a
    // property write. The value is also rendered BEFORE any vault read, so an
    // unsupported JSON shape costs no restore point.
    let rendered = match (&request.value, request.clear) {
        (Some(value), false) => crate::plugins::notes::frontmatter_patch::render_typed_value(value)
            .ok_or(McpToolError::InvalidValue)?,
        (None, true) => String::new(),
        _ => return Err(McpToolError::InvalidValue),
    };
    let folder_key = match check_existing(read, write, &request.note_id, source).await? {
        Gate::Queued(folder) => return Ok(WriteAnswer::Queued { folder }),
        Gate::Writable(folder) => folder,
    };
    // **The host's authorisation first, because it is the last thing that can refuse
    // this write without changing anything.** An unapproved view, a field the view
    // does not declare, a reserved marker or a field name the splice cannot write are
    // all answered here, so none of them costs a restore point.
    writer
        .check_set_field(&request.note_id, &request.view_id, &request.field)
        .await?;
    let current = source.read_body(&request.note_id).await?;
    // The value precondition, read from the note itself: omitting it means the
    // field is ABSENT, which the key answers (`has_field`), because the reader's
    // None also covers a block scalar and comparing two of those would overwrite
    // a multi-line property the caller believed absent.
    let matches = match request.expected_value.as_deref() {
        None => !crate::plugins::notes::frontmatter_patch::has_field(current.as_bytes(), field),
        Some(expected) => {
            crate::plugins::notes::frontmatter_patch::read_string_field(current.as_bytes(), field)
                .as_deref()
                .map(crate::plugins::notes::frontmatter_patch::compare_key)
                .as_deref()
                == Some(expected)
        }
    };
    if !matches {
        return Err(McpToolError::NoteChanged {
            note_id: request.note_id,
        });
    }
    let next = if request.clear {
        crate::plugins::notes::frontmatter_patch::remove_field(current.as_bytes(), field)
    } else {
        crate::plugins::notes::frontmatter_patch::set_raw_field(
            current.as_bytes(),
            field,
            &rendered,
        )
    }
    .map_err(|error| match error {
        crate::plugins::notes::frontmatter_patch::FrontmatterPatchError::InvalidFieldName => {
            McpToolError::InvalidField {
                field: request.field.clone(),
            }
        }
        crate::plugins::notes::frontmatter_patch::FrontmatterPatchError::UnsupportedValue => {
            McpToolError::InvalidValue
        }
        crate::plugins::notes::frontmatter_patch::FrontmatterPatchError::NotUtf8 => {
            McpToolError::VaultUnavailable
        }
    })?;
    let next = String::from_utf8(next).map_err(|_| McpToolError::VaultUnavailable)?;
    take_restore_point(&request.note_id, writer).await?;
    writer
        .overwrite_note(&request.note_id, &next, &base_hash_hex(&current))
        .await?;
    Ok(WriteAnswer::Applied(SetFieldNote {
        note_id: request.note_id,
        field: request.field,
        folder: folder_key,
    }))
}

/// What the shared gate decided about a write that targets an EXISTING note.
pub(super) enum Gate {
    /// Both scopes allow it and a restore point was taken.
    Writable(String),
    /// Readable but not named for writing: the caller answers with a proposal.
    Queued(String),
}

/// The gates every write against an existing note passes, in the one order the
/// module documents: the note, the read scope and the write route.
///
/// **One function, because the order is the security property.** A verb that
/// re-derived these steps could get them right, and the second verb would be the one
/// that took the restore point at the wrong end.
///
/// **It takes no restore point, and no verb wraps it.** Every verb calls this, then
/// does its own remaining refusals, and only then calls [`take_restore_point`]: a
/// write refused before a byte changed owes the person no undo entry. That rule is
/// what `myne-md/myne#86`'s audit found broken in three verbs at once, so it is
/// stated here and every call site is listed under [`take_restore_point`].
///
/// Step 1 reads the NOTE and not the index row: [`super::tools::facts_for_write`]
/// carries the reason, and it is the difference between a grant enforced on where a
/// note is and one enforced on where the WebView last saw it.
pub(super) async fn check_existing(
    read: &ConnectionScope,
    write: &WriteScope,
    note_id: &str,
    source: &dyn McpNoteSource,
) -> Result<Gate, McpToolError> {
    let Some(facts) = super::tools::facts_for_write(source, note_id).await? else {
        return Err(McpToolError::UnknownNote {
            note_id: note_id.to_string(),
        });
    };
    // The state gate before the scope, mirroring the read verbs: a write gate
    // that confirmed a hidden note would let a client change a note it cannot
    // read. Live notes are always addressable; a non-live note is addressable
    // only when the grant's `visible_states` names its state, and a tombstoned
    // note never is.
    if !read.state_visible(facts.state) {
        return Err(McpToolError::UnknownNote {
            note_id: note_id.to_string(),
        });
    }
    let folder_key = facts.folder_key();
    if !read.covers_key(&folder_key) {
        return Err(McpToolError::OutOfScopeNote {
            note_id: note_id.to_string(),
        });
    }
    match write.route(&folder_key) {
        WriteRoute::Apply => Ok(Gate::Writable(folder_key)),
        WriteRoute::Queue => Ok(Gate::Queued(folder_key)),
        WriteRoute::Refuse(error) => Err(error),
    }
}

/// Step 4: the restore point, taken before the first byte changes and fatal if it
/// cannot be taken.
///
/// **Last, not first.** Every verb calls this after its own final refusal, so a call
/// that is refused writes no snapshot: `note_append` after `agent::edit::append`
/// returned the new text, `note_edit` after the anchor was placed and both clamps
/// passed, `note_move` after the destination is settled and the new text exists, and
/// `note_set_field` after the host's `check_set_field`. `note_create` takes none, by
/// design: its pre-write state is the note's absence.
///
/// Not a warning, and not best-effort: the interface tells the user an external
/// write is undoable, and a write with no snapshot makes that false. The one outcome
/// that is not a failure is [`RestorePoint::NothingToRestore`], which means the note
/// does not exist and is a different refusal entirely.
pub(super) async fn take_restore_point(
    note_id: &str,
    writer: &dyn McpNoteWriter,
) -> Result<(), McpToolError> {
    if matches!(
        writer.capture_restore_point(note_id).await?,
        RestorePoint::NothingToRestore
    ) {
        // The note exists (the index and the caller's own read both say so), so "no
        // prior state" means it vanished between them.
        return Err(McpToolError::UnknownNote {
            note_id: note_id.to_string(),
        });
    }
    Ok(())
}

/// Map the shared edit module's refusal onto a closed reason for a caller.
///
/// The agent path's `EditRejection` is richer than a client can act on, and two of
/// its variants are the ones this surface exists to keep true: `AnchorNotFound` and
/// `AnchorAmbiguous` are the exactly-once rule, and `UnsafeFrontmatter` is a value
/// the two frontmatter readers would resolve differently.
pub(super) fn edit_refusal(
    note_id: &str,
    rejection: crate::plugins::agent::error::EditRejection,
) -> McpToolError {
    use crate::plugins::agent::error::EditRejection as Rejection;
    match rejection {
        Rejection::AnchorNotFound => McpToolError::AnchorNotFound,
        Rejection::AnchorAmbiguous => McpToolError::AnchorNotUnique,
        Rejection::AnchorEmpty => McpToolError::EmptySource,
        Rejection::AppendEmpty => McpToolError::EmptyAppend,
        Rejection::AppendWouldWriteFrontmatter => McpToolError::AppendWouldWriteFrontmatter,
        Rejection::UnsafeFrontmatter => McpToolError::UnwritableTitle,
        Rejection::MoveToSameFolder => McpToolError::MoveToSameFolder,
        // The shared module's own scope refusal, which cannot fire here (the scope
        // was checked before this call) and is answered as the read refusal for the
        // note this call named rather than invented as an internal error.
        Rejection::OutOfScope => McpToolError::OutOfScopeNote {
            note_id: note_id.to_string(),
        },
        // Everything else is a state this surface cannot produce (a note that was
        // never proposed, a create that failed, a removal needing its own act), and
        // is answered as an internal failure rather than as a refusal a client would
        // retry. **The two client-fixable rejections are named above**, because a
        // catch-all answered them with "internal failure, do not retry" and both are
        // a different argument away from working (`myne-md/myne#86`).
        _ => McpToolError::VaultUnavailable,
    }
}

/// SHA-256 of the plaintext, lowercase hex: the `expectedBaseHashHex` the
/// `note_update` guard is written against (`baseHash.ts` computes the same value
/// on the client).
pub fn base_hash_hex(plaintext: &str) -> String {
    use sha2::Digest as _;
    use std::fmt::Write as _;
    let digest = sha2::Sha256::digest(plaintext.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        // Writing into a String cannot fail, and the alternative (a `format!`
        // per byte) allocates a String per byte for the same answer.
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}
