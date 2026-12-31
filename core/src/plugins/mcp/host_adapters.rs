// SPDX-License-Identifier: AGPL-3.0-only
//! The live vault behind an external MCP connection's reads, and the door's one
//! call entry point (external-mcp-connection, myne-md/myne#923).
//!
//! Two things live here, and the split is the same one
//! `plugins::agent::host_adapters` draws for the agent:
//!
//! - [`VaultNoteSource`] answers the three questions [`McpNoteSource`] asks —
//!   the index snapshot, one note's plaintext, a ranked search — over the SAME
//!   vault, so the scope check and the body read cannot disagree about which
//!   vault is open.
//! - [`door_call`] is the whole host side of one `mcp_call`: the lock check, the
//!   prefs read that holds the grant, and the folder set the grant resolves
//!   against. `src-tauri/src/cli_bridge/dispatch.rs`'s arm is a wrapper that
//!   resolves the three piece of Tauri managed state and calls this.
//!
//! ## Why this is not gated on `tauri-ipc`
//!
//! It takes `&dyn HostCtx` rather than an `AppHandle`, which is the one reason
//! its tests can drive a real vault, a real prefs blob and a real index with no
//! Tauri runtime: `AppNoteLister` builds a `TauriHost` and passes it here, and a
//! test builds a `TestHost`. A second implementation for tests would be a copy
//! that passes while the shipped path is wrong.
//!
//! Gated on `not(wasm32)` instead: the door is a desktop socket, the web client
//! has no sidecar to answer, and compiling a source that reads a `.myn` file into
//! the browser bundle would be dead code at best.
//!
//! ## The search index is the desktop's, and there is no second one
//!
//! [`VaultNoteSource::search_exact`] and [`VaultNoteSource::search_folded`] rank
//! through `note_search_pass_core`, the same core the command palette answers from,
//! one pass at a time: the door discards hits the index cannot judge (a trashed
//! note, a folder outside the grant), so it asks for the folded pass itself once the
//! exact pass leaves nothing it may return (myne-md/myne#170). No embedding index,
//! no scope-narrowed index: the index stays scope-BLIND and the clamp is applied to
//! its output by `super::tools`, which is the one place a hit becomes a row (and
//! the reason a future scope-aware index must not be introduced here without
//! deleting that clamp in the same change).
//!
//! See: src-tauri/AGENTS.md "Secret-handling logging discipline" — nothing in
//! this module logs at all. A note id, a folder path, a grant name and a body
//! are all on the DENY list, and the door's own reply is the only place any of
//! them is supposed to travel.

use std::collections::{BTreeMap, BTreeSet};

use async_trait::async_trait;

use crate::host::HostCtx;
use crate::plugins::agent::tools::SearchHit;
use crate::plugins::mcp::tools::ToolName;
use crate::plugins::notes::commands::note_read_from_host;
use crate::plugins::notes::error::NoteReadError;
use crate::plugins::notes::search_sync_core::{note_search_pass_core_uncapped, SearchPass};
use crate::plugins::prefs::commands::prefs_read_from_host;
use crate::plugins::prefs::error::PrefsReadError;
use crate::plugins::vault_indices::calendar::CalendarRow;
use crate::plugins::vault_indices::state::NoteRecord;
use crate::plugins::vault_indices::VaultIndicesState;
use crate::plugins::vault_unlock::state::{SlotKind, VaultRuntimeState};
use crate::search::SearchIndexState;
use crate::vault_io::VaultIo;

use super::error::McpToolError;
use super::tools::{
    call_tool, CallInputs, EmbedNote, FileRow, McpCallOutcome, McpNoteSource, SnapshotRow, ViewRow,
    WireCall,
};

/// The running vault, as the four read tools see it.
///
/// Every field is a borrow: one of these is built per call, it owns nothing, and
/// the state it points at is the app's own managed state rather than a copy.
/// There is deliberately no cache — the index is already in RAM and a per-call
/// snapshot is what makes "in scope right now" true rather than "in scope when
/// the door opened".
pub struct VaultNoteSource<'a> {
    pub host: &'a dyn HostCtx,
    pub state: &'a VaultRuntimeState,
    /// The sidebar's index (`MYI1`, `plugins::vault_indices`). Holds each note's
    /// title, folder and liveness — everything the clamp needs and nothing that
    /// requires decrypting a body.
    pub indices: &'a VaultIndicesState,
    /// The desktop search index (`MYS1`). Scope-blind by design; see the module
    /// docs.
    pub search: &'a SearchIndexState,
    /// Open editor sessions, when this source was composed by the real door.
    /// Tests that exercise only the index can leave it `None`.
    pub registry: Option<&'a crate::plugins::live::LiveSessionRegistry>,
    pub io: &'a dyn VaultIo,
    /// The in-RAM attachment reference graph: which notes embed which files.
    pub refs: &'a crate::plugins::attachments::reconcile::AttachmentRefsState,
}

impl VaultNoteSource<'_> {
    /// Whether the vault is unlocked right now.
    ///
    /// The three questions this source answers have three different natural
    /// failure shapes — `snapshot()` on a cleared index is an empty map, and
    /// `note_search_core` on a locked vault is an empty vector — so the check is
    /// made once, here, rather than left to each of them to remember. An empty
    /// index would otherwise read to a caller as "your vault has no notes",
    /// which is the one answer a locked vault must never give.
    async fn ensure_unlocked(&self) -> Result<(), McpToolError> {
        if matches!(self.state.slot_kind_active().await, SlotKind::Unlocked) {
            Ok(())
        } else {
            Err(McpToolError::VaultUnavailable)
        }
    }

    /// One named pass of the index, deduplicated by note and bounded by `limit`.
    ///
    /// De-duplicated by note id, highest rank kept. One note can own several
    /// index documents — its own body plus one per embedded attachment whose
    /// text has been extracted (`att:<attachment>:<note>`) — and
    /// `note_search_pass_core` decodes each of those to the SAME note id. Without
    /// this, one note whose attachment matches would occupy several of the
    /// caller's rows and `limit` would buy less than it says. The command
    /// palette's `myne search` collapses them for the same reason.
    async fn ranked_pass(
        &self,
        query: &str,
        limit: usize,
        pass: SearchPass,
    ) -> Result<Vec<SearchHit>, McpToolError> {
        self.ensure_unlocked().await?;
        let mut seen: BTreeSet<String> = BTreeSet::new();
        let mut hits = Vec::new();
        for hit in note_search_pass_core_uncapped(self.state, self.search, query, pass).await {
            if !seen.insert(hit.note_id.clone()) {
                continue;
            }
            hits.push(SearchHit {
                note_id: hit.note_id,
                score: hit.score,
                matched_terms: hit.matched_terms,
            });
            if hits.len() == limit {
                break;
            }
        }
        Ok(hits)
    }
}

/// The four reads that joined in myne-md/myne#1077, on the same vault the note
/// reads use.
///
/// **Every one of them is a call into a command core the app already has**, which
/// is the whole point: `attachment_list` reads the attachments catalog the
/// library reads, `attachment_read` reads the text cache the search index reads,
/// `calendar_read` asks the same bounded range the pane and the phone ask, and
/// `view_list` reads `vault.prefs`. A second implementation of any of them would
/// be a second answer to a question the app already answers, and the two would
/// disagree the first time one side changed.
#[async_trait]
impl McpNoteSource for VaultNoteSource<'_> {
    async fn records(&self) -> Result<BTreeMap<String, NoteRecord>, McpToolError> {
        self.ensure_unlocked().await?;
        Ok(self.indices.snapshot())
    }

    async fn read_body(&self, note_id: &str) -> Result<String, McpToolError> {
        if self
            .registry
            .is_some_and(|registry| registry.is_note_open(note_id))
        {
            match crate::plugins::live::commands::live_session_read_from_host(
                self.registry.expect("checked above"),
                note_id.to_string(),
            ) {
                Ok(body) => return Ok(body),
                // The close won the check/read race. The close flushed the
                // session, so the ordinary guarded disk read is now authoritative.
                Err(crate::plugins::live::commands::LiveSessionCommandError::NotOpen) => {}
                Err(crate::plugins::live::commands::LiveSessionCommandError::InvalidNoteId) => {
                    return Err(McpToolError::UnknownNote {
                        note_id: note_id.to_string(),
                    })
                }
                Err(_) => return Err(McpToolError::VaultUnavailable),
            }
        }
        match note_read_from_host(self.host, self.state, note_id.to_string(), self.io).await {
            Ok(body) => Ok(body),
            // The narrow race only: the door does not exist while the vault is
            // locked, so reaching this means the lock landed mid-call.
            Err(NoteReadError::VaultNotUnlocked) => Err(McpToolError::VaultUnavailable),
            // A malformed and an unknown id get the SAME answer, which is what
            // `note_read`'s contract asks for: the caller cannot tell a
            // mistyped id from a deleted note.
            Err(NoteReadError::NoteNotFound) | Err(NoteReadError::InvalidNoteId) => {
                Err(McpToolError::UnknownNote {
                    note_id: note_id.to_string(),
                })
            }
            Err(_) => Err(McpToolError::VaultUnavailable),
        }
    }

    /// The by-id verbs' facts, read from the note's own bytes: the index above is
    /// the WebView's, so this is the answer for a note it has not indexed yet. It
    /// decrypts ONE note, and only after the index has already missed it.
    async fn derived_note(
        &self,
        note_id: &str,
    ) -> Result<Option<super::tools::NoteFacts>, McpToolError> {
        match self.read_body(note_id).await {
            Ok(body) => Ok(super::tools::note_facts_from_body(&body)),
            // Only "there is no such note" reads as absence. Every other failure
            // stays a failure: a locked vault answered as `None` would tell a
            // caller its note is gone.
            Err(McpToolError::UnknownNote { .. }) => Ok(None),
            Err(other) => Err(other),
        }
    }

    async fn search_exact(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<SearchHit>, McpToolError> {
        self.ranked_pass(query, limit, SearchPass::Exact).await
    }

    async fn search_folded(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<SearchHit>, McpToolError> {
        self.ranked_pass(query, limit, SearchPass::Folded).await
    }

    async fn files(&self) -> Result<Vec<FileRow>, McpToolError> {
        self.ensure_unlocked().await?;
        let catalog = crate::plugins::attachments::commands::catalog_list_from_host(
            self.host, self.io, self.state,
        )
        .await
        .map_err(|_| McpToolError::VaultUnavailable)?;
        Ok(catalog.into_iter().map(file_row_from_entry).collect())
    }

    async fn file_text(&self, attachment_id: &str) -> Result<Option<String>, McpToolError> {
        self.ensure_unlocked().await?;
        crate::plugins::attachments::commands::extracted_text_from_host(
            self.host,
            self.io,
            self.state,
            attachment_id,
        )
        .await
        .map_err(|_| McpToolError::VaultUnavailable)
    }

    async fn history(&self, note_id: &str) -> Result<Vec<SnapshotRow>, McpToolError> {
        self.ensure_unlocked().await?;
        let list = crate::plugins::snapshots::commands::snapshot_list_from_host(
            self.host,
            self.state,
            self.io,
            note_id.to_string(),
        )
        .await
        .map_err(|_| McpToolError::VaultUnavailable)?;
        Ok(list
            .into_iter()
            .map(|meta| SnapshotRow {
                snapshot_id: meta.snapshot_uuid,
                captured_at_ms: meta.captured_at_ms,
                size_bytes: meta.size_bytes,
                author: identity_label(&meta.resolved_author),
            })
            .collect())
    }

    async fn snapshot_body(
        &self,
        note_id: &str,
        snapshot_id: &str,
    ) -> Result<String, McpToolError> {
        use crate::plugins::snapshots::error::SnapshotError;
        self.ensure_unlocked().await?;
        crate::plugins::snapshots::commands::snapshot_preview_from_host(
            self.host,
            self.state,
            note_id.to_string(),
            snapshot_id.to_string(),
        )
        .await
        .map_err(|error| match error {
            SnapshotError::InvalidSnapshotId | SnapshotError::SnapshotNotFound => {
                McpToolError::UnknownSnapshot {
                    snapshot_id: snapshot_id.to_string(),
                }
            }
            _ => McpToolError::VaultUnavailable,
        })
    }

    async fn attachment_embeds(&self, attachment_id: &str) -> Result<Vec<EmbedNote>, McpToolError> {
        self.ensure_unlocked().await?;
        let ids = self.refs.referencing_notes(attachment_id);
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let records = self.records().await?;
        Ok(ids
            .into_iter()
            .map(|note_id| {
                let record = records.get(&note_id);
                EmbedNote {
                    title: record.and_then(|record| record.title.clone()),
                    folder: record.and_then(|record| record.folder.clone()),
                    folder_key: record.map(super::scope::folder_key_of),
                    note_id,
                }
            })
            .collect())
    }

    async fn calendar(
        &self,
        from: &str,
        to: &str,
        zone: Option<&str>,
    ) -> Result<Vec<CalendarRow>, McpToolError> {
        self.ensure_unlocked().await?;
        // **A day that does not exist is named before the range is judged.** The
        // calendar's own reader is the authority here, not a second date check in
        // this door: `EventInstant::parse` is what decides a date is a date, so an
        // impossible day (`2026-02-30`, month 13, day 32) is refused as
        // `invalid_date` with the field named, and the reversed-range reason stays
        // for a range that is ordered backwards (myne-md/myne#83). Collapsed
        // together, "the start has to be on or before the end" described a window
        // whose start already was.
        for (field, value) in [("from", from), ("to", to)] {
            if crate::plugins::vault_indices::calendar::EventInstant::parse(value).is_none() {
                return Err(McpToolError::InvalidDate {
                    field: field.to_string(),
                });
            }
        }
        match crate::plugins::vault_indices::commands::vault_indices_calendar_range_from_host(
            self.state,
            self.indices,
            from.to_string(),
            to.to_string(),
            true,
            zone.map(str::to_string),
            None,
        )
        .await
        {
            Ok(range) => Ok(range.rows),
            Err(
                crate::plugins::vault_indices::error::VaultIndicesError::CalendarWindowTooWide {
                    max_days,
                },
            ) => Err(McpToolError::CalendarWindowTooWide {
                max_days: u32::try_from(max_days).unwrap_or(u32::MAX),
            }),
            // A window the calendar could not read is the caller's own malformed
            // range, and it has its own reason: folding it into "this device cannot
            // answer right now" told the caller to unlock a vault that is already
            // unlocked, which is a loop with no exit (myne-md/myne#1231).
            Err(
                crate::plugins::vault_indices::error::VaultIndicesError::CalendarWindowUnreadable,
            ) => Err(McpToolError::CalendarWindowUnreadable),
            Err(
                crate::plugins::vault_indices::error::VaultIndicesError::CalendarZoneUnreadable,
            ) => Err(McpToolError::CalendarZoneUnreadable),
            // Everything else is "this device cannot answer right now": a locked
            // vault, an unreadable meta, an index that is not there. Spelled out
            // rather than left to a wildcard, so a variant added to the calendar's
            // own error type cannot silently inherit the wrong sentence.
            Err(
                crate::plugins::vault_indices::error::VaultIndicesError::SlotNotUnlocked
                | crate::plugins::vault_indices::error::VaultIndicesError::InvalidVaultMeta
                | crate::plugins::vault_indices::error::VaultIndicesError::PersistIo,
            ) => Err(McpToolError::VaultUnavailable),
        }
    }

    async fn views(&self) -> Result<Vec<ViewRow>, McpToolError> {
        self.ensure_unlocked().await?;
        let prefs = prefs_read_from_host(self.host, self.state, self.io)
            .await
            .map_err(|_| McpToolError::VaultUnavailable)?;
        Ok(prefs
            .saved_views
            .into_iter()
            .map(|view| ViewRow {
                view_id: view.id.clone(),
                name: view.name.clone(),
                view_type: match view.view_type {
                    protocol::saved_view::ViewType::Table => "table",
                    protocol::saved_view::ViewType::Cards => "cards",
                    protocol::saved_view::ViewType::List => "list",
                    protocol::saved_view::ViewType::Board => "board",
                }
                .to_string(),
                // The same predicate the field write uses, so "approved" here and the
                // refusal there cannot disagree: one implementation, in the protocol
                // crate, reading the same stored map.
                approved: protocol::view_manifest::is_view_approved(&prefs.view_approvals, &view),
                write_fields: view.write_fields.clone(),
            })
            .collect())
    }
}

/// One `mcp_call`, from the door's managed state to the tool surface.
///
/// The order is the security-relevant part: the lock check and the prefs read
/// both happen before any note is touched, and the grant is read from `prefs`
/// on every call rather than cached, so revocation takes effect on the next call
/// without a restart (`usecase 32`).
///
/// `cli_enabled` is deliberately NOT re-read here. The socket's own existence is
/// the gate — it is created only while external access is on AND the vault is
/// unlocked, and torn down the instant either stops holding — so re-checking the
/// flag would be a second opinion about the same fact, and the one that can be
/// wrong during the one-tick window before teardown.
/// The app's own state, as one `mcp_call` needs it.
///
/// A struct rather than seven parameters: the door reads all of it and decides
/// nothing about any of it, and three of the seven were added one review at a time
/// (the registry with the write verbs, the io seam with the wasm build), which is
/// how a signature grows past what a caller can pass correctly.
pub struct DoorContext<'a> {
    pub host: &'a dyn HostCtx,
    pub state: &'a VaultRuntimeState,
    /// The sidebar's index (`MYI1`), for the note records every scope check reads.
    pub indices: &'a VaultIndicesState,
    /// The desktop search index (`MYS1`). Scope-blind by design.
    pub search: &'a SearchIndexState,
    pub hooks: &'a crate::hooks::Hooks,
    /// The live co-editing registry: open notes are read and written through it.
    pub registry: &'a crate::plugins::live::LiveSessionRegistry,
    pub io: &'a dyn VaultIo,
    /// The application's own version, passed IN rather than read here.
    ///
    /// This crate's `CARGO_PKG_VERSION` is not the app's, so a constant in `core/`
    /// would put a plausible wrong number on the one field whose purpose is catching
    /// version skew between an installed app and a running helper (myne-md/myne#83).
    /// The app supplies it; a test supplies its own.
    pub app_version: &'a str,
    /// The in-RAM attachment reference graph, for `attachment_embeds`.
    pub refs: &'a crate::plugins::attachments::reconcile::AttachmentRefsState,
}

pub async fn door_call(app: DoorContext<'_>, call: WireCall<'_>) -> McpCallOutcome {
    let DoorContext {
        host,
        state,
        indices,
        search,
        hooks,
        registry,
        io,
        app_version,
        refs,
    } = app;
    if !matches!(state.slot_kind_active().await, SlotKind::Unlocked) {
        return McpCallOutcome::VaultLocked;
    }
    let prefs = match prefs_read_from_host(host, state, io).await {
        Ok(prefs) => prefs,
        Err(PrefsReadError::SlotNotUnlocked) => return McpCallOutcome::VaultLocked,
        // Every other prefs failure is reported as `io` rather than as a scope
        // refusal: telling a caller to unlock a vault that IS unlocked, or to
        // widen a grant that may be fine, would send a human after the wrong
        // thing.
        Err(PrefsReadError::Io { .. }) | Err(PrefsReadError::InvalidVaultMeta) => {
            return McpCallOutcome::Io
        }
    };
    let granted = prefs.mcp_connections.contains_key(call.connection);
    let quiet = crate::plugins::mcp::scope::quiet_folders(&prefs);
    let source = VaultNoteSource {
        host,
        state,
        indices,
        search,
        registry: Some(registry),
        io,
        refs,
    };
    let writer = VaultNoteWriter {
        host,
        state,
        hooks,
        io,
        registry,
    };
    let call_started_ms = host.monotonic_millis();
    let outcome = call_tool(
        CallInputs {
            call,
            grants: &prefs.mcp_connections,
            deliberate_folders: &prefs.deliberate_folders,
            archived_folders: &prefs.archived_folders,
            quiet_folders: &quiet,
            writer: Some(&writer),
            // The process's one ledger: the lifetime a budget means is the app's,
            // so it survives a lock and an unlock and ends when the process does.
            budget: super::budget::process_ledger(),
            now_ms: call_started_ms,
            app_version,
            idempotency: super::idempotency::process_store(),
        },
        &source,
    )
    .await;
    // **A queued proposal is written HERE, and the caller is told which of the two
    // answers it got.** `call_tool` decided the route; this is the only place with
    // the host and the prefs writer, so it is the only place a row can be stored.
    // The order is: store the row, then answer. A row that could not be stored (the
    // queue is full of OTHER connections' rows) is answered as the plain
    // out-of-scope refusal instead, because telling a client "queued for review"
    // about a decision nobody will ever be shown is the one lie this path must not
    // tell.
    let outcome = match outcome {
        McpCallOutcome::QueueProposal {
            verb,
            folder,
            summary,
        } => {
            let stored = crate::plugins::prefs::commands::enqueue_mcp_write_request_from_host(
                host,
                state,
                hooks,
                call.connection.trim().to_string(),
                folder.clone(),
                verb.to_string(),
                summary,
                io,
            )
            .await
            .unwrap_or(false);
            McpCallOutcome::Refused(if stored {
                McpToolError::WriteQueuedForReview { folder }
            } else {
                McpToolError::OutOfScopeFolder { folder }
            })
        }
        // **A call that named a folder the user left out becomes a READ request.**
        // The mirror of the write card, and the reason it exists: a plain refusal is
        // answered by a client retrying, and a client retrying is indistinguishable
        // from one probing. Accepting removes that one folder from the exclusion set
        // (mcp external access rework, myne-md/myne#1052).
        McpCallOutcome::Refused(McpToolError::OutOfScopeFolder { folder }) => {
            // A WRITE into a folder it may not read arrives here too, and it is not a
            // read request: a card asking to read the folder would not answer the
            // question the client asked, and the write it retries is still refused.
            // So the card is queued for a read verb only.
            //
            // The reason does NOT change when a row is stored, because the client's
            // next action is the same either way (tell the person). A failed store
            // costs the card and nothing else, so it is logged where it happens rather
            // than encoded as a second wire label for one situation.
            if !ToolName::from_wire(call.tool).is_some_and(ToolName::is_write)
                && crate::plugins::prefs::commands::enqueue_mcp_read_request_from_host(
                    host,
                    state,
                    hooks,
                    call.connection.trim().to_string(),
                    folder.clone(),
                    call.tool.to_string(),
                    io,
                )
                .await
                .is_err()
            {
                tracing::warn!(
                    target: "myne::mcp",
                    "read request not queued; the refusal stands"
                );
            }
            McpCallOutcome::Refused(McpToolError::OutOfScopeFolder { folder })
        }
        other => other,
    };
    // The audit ring: one row per call that ran, with the caller's own id/folder
    // target and the outcome label — never a query, title, body or summary.
    let duration_ms = host.monotonic_millis().saturating_sub(call_started_ms);
    super::changes::record_call(
        call.connection.trim(),
        call.tool,
        call.arguments,
        &audit_outcome(&outcome),
        duration_ms,
        host.now_unix_millis(),
    );
    // **The Settings row's "last used" is written here, and nowhere else.** The
    // approval records a name and a folder set; nothing else in the tree knows a
    // connection is alive, so a row that never moved would say "not used since
    // approval" about a client that is working right now. Every outcome counts
    // (the CLI door's activity stamp makes the same call for the same reason: a
    // refusal still means the client is there), and the write itself is throttled
    // inside the prefs command, so a search loop costs no vault writes.
    //
    // Best-effort by construction: the call is already answered, so a failed
    // stamp costs one stale row and must never turn a successful read into an
    // error the agent relays to a human.
    if granted {
        let _ = crate::plugins::prefs::commands::touch_mcp_connection_last_used_from_host(
            host,
            state,
            hooks,
            call.connection.to_string(),
            io,
        )
        .await;
    }
    outcome
}

/// The live vault as a WRITE surface: the restore point, the create and the
/// guarded overwrite the write verbs need (external-mcp-connection task 14).
///
/// Every method here is a call into the notes plugin's existing path, and none of
/// them is a second write path: [`crate::plugins::notes::commands::note_create_from_host`]
/// is the door the CLI's `new` uses, and
/// [`crate::plugins::notes::commands::note_update_from_host`] is the guarded save
/// the editor uses. What this adapter adds is only the mapping from those errors to
/// the closed reasons an external caller can act on, and the snapshot taken before
/// the first byte changes.
///
/// **The registry is a field rather than a lookup.** `HostCtx` deliberately has no
/// `app()` (`core/src/host.rs`), so the live-session registry cannot be reached
/// from a `&dyn HostCtx`; the door's Tauri wrapper resolves it from managed state
/// and hands it here, which is also what lets a test drive this against a real
/// registry instead of a stub.
pub struct VaultNoteWriter<'a> {
    pub host: &'a dyn HostCtx,
    pub state: &'a VaultRuntimeState,
    pub hooks: &'a crate::hooks::Hooks,
    pub io: &'a dyn VaultIo,
    pub registry: &'a crate::plugins::live::LiveSessionRegistry,
}

impl VaultNoteWriter<'_> {
    /// Refuse a value this verb cannot write faithfully.
    ///
    /// Delegated to the agent's own frontmatter scalar writer rather than
    /// reimplemented: the app reads these fields with js-yaml, and two notions of
    /// "needs quoting" is how a title that looks fine in the file reads back as a
    /// different string in the sidebar.
    fn scalar(value: &str) -> Result<String, McpToolError> {
        crate::plugins::agent::edit::yaml_folder_scalar(value)
            .map_err(|_| McpToolError::UnwritableTitle)
    }
}

/// The host's field-write refusals, mapped onto the closed set a caller can act on.
///
/// A free function rather than a closure inside the trait impl so the mapping can
/// be tested variant by variant: a caller told `vault_unavailable` for "the view is
/// not approved" retries forever, which is the failure the calendar window had
/// (myne-md/myne#1231) and this is the same shape of hole.
///
/// The two deliberate collapses, both stated: `FieldChanged` becomes
/// [`McpToolError::NoteChanged`] because the next action is identical (read the
/// note again), and the five "this device cannot answer right now" variants become
/// [`McpToolError::VaultUnavailable`] because the caller's request is fine and no
/// differently-worded request would be served.
pub(super) fn set_field_refusal(
    error: crate::plugins::notes::error::NoteSetFieldError,
    note: &str,
    view: &str,
    field: &str,
) -> McpToolError {
    use crate::plugins::notes::error::NoteSetFieldError;
    match error {
        NoteSetFieldError::NotApproved => McpToolError::ViewNotApproved {
            view_id: view.to_string(),
        },
        NoteSetFieldError::FieldNotDeclared => McpToolError::FieldNotWritable {
            field: field.to_string(),
        },
        NoteSetFieldError::FieldReserved => McpToolError::FieldReserved {
            field: field.to_string(),
        },
        NoteSetFieldError::InvalidField => McpToolError::InvalidField {
            field: field.to_string(),
        },
        NoteSetFieldError::ValueTooLarge => McpToolError::ValueTooLarge,
        NoteSetFieldError::FieldChanged => McpToolError::NoteChanged {
            note_id: note.to_string(),
        },
        NoteSetFieldError::LiveSessionOpen => McpToolError::NoteOpenInEditor {
            note_id: note.to_string(),
        },
        NoteSetFieldError::InvalidNoteId | NoteSetFieldError::NoteNotFound => {
            McpToolError::UnknownNote {
                note_id: note.to_string(),
            }
        }
        NoteSetFieldError::VaultLocked
        | NoteSetFieldError::CannotDecrypt
        | NoteSetFieldError::PrefsUnreadable
        | NoteSetFieldError::Io { .. }
        | NoteSetFieldError::JoinFailure => McpToolError::VaultUnavailable,
    }
}

/// One catalog row as the MCP file verbs hand it over.
///
/// Empty filename/folder become `None`: the vault root is a folder key `""`, and
/// putting an empty string in front of a caller as if it were a name would make
/// `folder: null` and `folder: ""` mean two things on the wire.
fn file_row_from_entry(row: crate::plugins::attachments::commands::CatalogEntry) -> FileRow {
    FileRow {
        attachment_id: row.id,
        filename: (!row.filename.is_empty()).then_some(row.filename),
        folder: (!row.folder.is_empty()).then_some(row.folder),
        content_type: row.content_type,
        size: row.size,
        created_at: row.created_at,
    }
}

/// The human label a saved revision's resolved actor carries, if it has one.
fn identity_label(
    identity: &crate::plugins::sync::identity_resolver::ResolvedIdentity,
) -> Option<String> {
    use crate::plugins::sync::identity_resolver::ResolvedIdentity;
    match identity {
        ResolvedIdentity::Device {
            name: Some(name), ..
        } => Some(name.clone()),
        ResolvedIdentity::Device { name: None, code } => Some(format!("Device {code}")),
        ResolvedIdentity::Person { name } => Some(name.clone()),
        ResolvedIdentity::Unknown => None,
    }
}

/// The outcome label an audit row records.
fn audit_outcome(outcome: &McpCallOutcome) -> String {
    match outcome {
        McpCallOutcome::Result(_) => "ok".to_string(),
        McpCallOutcome::Refused(error) => error.reason().to_string(),
        McpCallOutcome::UnknownTool => "unknown_tool".to_string(),
        McpCallOutcome::QueueProposal { .. } => "queued".to_string(),
        McpCallOutcome::Malformed => "malformed".to_string(),
        McpCallOutcome::VaultLocked => "vault_locked".to_string(),
        McpCallOutcome::Io => "io".to_string(),
    }
}

#[async_trait]
impl super::intent::McpNoteWriter for VaultNoteWriter<'_> {
    async fn capture_restore_point(
        &self,
        note: &str,
    ) -> Result<super::intent::RestorePoint, McpToolError> {
        use crate::snapshot_store::{capture_snapshot_reporting_uuid, CaptureOutcome};
        let active = self.state.active_vault_id().await;
        let vault_root = crate::paths::active_vault_root_from_host(self.host, active)
            .map_err(|_| McpToolError::VaultUnavailable)?;
        let now_ms = self.host.now_unix_millis();
        let note_id = note.to_string();
        // A live session can be ahead of disk. Seal its current document for the
        // snapshot WITHOUT marking it flushed and WITHOUT running the index flush:
        // the write that follows still owns exactly one of those. `None` means no
        // unflushed edit, or that the session closed, so disk is authoritative.
        let session_blob = if self.registry.is_note_open(&note_id) {
            let slot = self.state.slot_read_active().await;
            let (items_key, items_key_id) = match &*slot {
                crate::plugins::vault_unlock::state::Slot::Unlocked(uv) => {
                    (uv.items_key.clone(), uv.items_key_id)
                }
                _ => return Err(McpToolError::VaultUnavailable),
            };
            match self.registry.with_note_mut(&note_id, |session| {
                session.seal_for_flush(&items_key, &items_key_id)
            }) {
                Some(Ok(sealed)) => sealed.map(|(blob, _, _)| blob),
                Some(Err(_)) => return Err(McpToolError::RestorePointFailed),
                None => None,
            }
        } else {
            None
        };
        // One `spawn_blocking` for the read, the directory list, the blob write and
        // the prune scan, exactly as the agent adapter does it: this is file IO on
        // an executor thread otherwise.
        crate::task::run_blocking(move || {
            let path = vault_root.join("notes").join(format!("{note_id}.myn"));
            let blob = match session_blob {
                Some(blob) => Ok(blob),
                None => std::fs::read(&path),
            };
            let blob = match blob {
                Ok(blob) => blob,
                // The note is gone. Reported as a distinct outcome rather than as a
                // failure, because a create has nothing to restore and a missing
                // note is not an IO error; the verbs decide what it means for them.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(super::intent::RestorePoint::NothingToRestore)
                }
                Err(_) => return Err(McpToolError::RestorePointFailed),
            };
            // `force = true`: an external agent's write may not be coalesced away by
            // the snapshot window. The interface tells the user an external write is
            // undoable, and a skipped capture would make that false.
            match capture_snapshot_reporting_uuid(&vault_root, &note_id, &blob, now_ms, true) {
                CaptureOutcome::Captured(uuid) => Ok(super::intent::RestorePoint::Captured(uuid)),
                // `Coalesced` cannot happen under `force`, so both arms are the same
                // refusal, and it is the refusal the whole contract exists for.
                CaptureOutcome::Coalesced | CaptureOutcome::Failed => {
                    Err(McpToolError::RestorePointFailed)
                }
            }
        })
        .await
        .map_err(|_| McpToolError::RestorePointFailed)?
    }

    async fn create_note(
        &self,
        folder: &str,
        title: &str,
        body: &str,
    ) -> Result<String, McpToolError> {
        let folder_scalar = Self::scalar(folder)?;
        let title_scalar = Self::scalar(title)?;
        // The ordinary frontmatter a hand-typed note carries, in the app's own
        // key order — plus any fields a body opening with its own block carries,
        // merged rather than left to render as text (`compose_new_note`).
        let plaintext = crate::plugins::notes::new_note_frontmatter::compose_new_note(
            &title_scalar,
            Some(&folder_scalar),
            body,
        );
        crate::plugins::vault_indices::calendar::validate_event_note(&plaintext).map_err(
            |refusal| McpToolError::EventWriteRefused {
                reason: refusal.label().to_string(),
            },
        )?;
        crate::plugins::notes::commands::note_create_from_host(
            self.host, self.state, self.hooks, plaintext, self.io,
        )
        .await
        .map_err(|error| {
            tracing::warn!(
                target: "myne_core::mcp",
                event = "mcp_create_refused",
                error_kind = crate::plugins::notes::commands::note_create_error_kind(&error)
            );
            McpToolError::VaultUnavailable
        })
    }

    /// The host's own field write, with its refusals mapped onto the closed set an
    /// external caller can act on.
    ///
    /// **Every refusal keeps its own name**, which is the whole reason this maps
    /// rather than folds: "the view is not approved" and "the field is a marker"
    /// and "the value changed" have three different next actions, and a caller
    /// told `vault_unavailable` for all three would retry forever. The one
    /// deliberate collapse is `FieldChanged` onto [`McpToolError::NoteChanged`]:
    /// same next action (read the note again), and the surface already has that
    /// word for it.
    async fn check_set_field(
        &self,
        note: &str,
        view: &str,
        field: &str,
    ) -> Result<(), McpToolError> {
        // The same note command's own authorisation, not a copy of it: the door asks
        // before it takes the restore point, and `set_field` below asks again inside
        // the write. A refusal is mapped by the same function, so the caller cannot
        // tell which of the two answered.
        match crate::plugins::notes::commands::note_set_field_authorization_from_host(
            self.host,
            self.state,
            note.to_string(),
            view.to_string(),
            field.to_string(),
            self.io,
        )
        .await
        {
            Ok(()) => Ok(()),
            Err(error) => {
                tracing::info!(
                    target: "myne_core::mcp",
                    event = "mcp_set_field_precheck_refused",
                    error_kind = crate::plugins::notes::error::note_set_field_error_kind(&error)
                );
                Err(set_field_refusal(error, note, view, field))
            }
        }
    }

    async fn set_field(
        &self,
        note: &str,
        view: &str,
        field: &str,
        expected_value: Option<&str>,
        value: &str,
    ) -> Result<(), McpToolError> {
        if self.registry.is_note_open(note) {
            let attempted = async {
                // Repeat the disk command's authority checks, then apply its one
                // field splice to the SESSION text. No disk decode or second index
                // hook is involved; the live flush below owns both side effects.
                crate::plugins::notes::commands::note_set_field_authorization_from_host(
                    self.host,
                    self.state,
                    note.to_string(),
                    view.to_string(),
                    field.to_string(),
                    self.io,
                )
                .await
                .map_err(|error| set_field_refusal(error, note, view, field))?;
                let current = crate::plugins::live::commands::live_session_read_from_host(
                    self.registry,
                    note.to_string(),
                )
                .map_err(|error| match error {
                    crate::plugins::live::commands::LiveSessionCommandError::NotOpen => {
                        McpToolError::NoteOpenInEditor {
                            note_id: note.to_string(),
                        }
                    }
                    crate::plugins::live::commands::LiveSessionCommandError::InvalidNoteId
                    | crate::plugins::live::commands::LiveSessionCommandError::NoteNotFound => {
                        McpToolError::UnknownNote {
                            note_id: note.to_string(),
                        }
                    }
                    _ => McpToolError::VaultUnavailable,
                })?;
                let expected =
                    expected_value.map(crate::plugins::notes::frontmatter_patch::compare_key);
                let patched = crate::plugins::notes::commands::patch_one_field(
                    current.as_bytes(),
                    field,
                    value,
                    expected.as_deref(),
                )
                .map_err(|error| set_field_refusal(error, note, view, field))?;
                let plaintext =
                    String::from_utf8(patched).map_err(|_| McpToolError::VaultUnavailable)?;
                crate::plugins::live::commands::live_session_patch_frontmatter_from_host(
                    self.host,
                    self.state,
                    self.registry,
                    self.hooks,
                    self.io,
                    note.to_string(),
                    plaintext,
                    Some(super::intent::base_hash_hex(&current)),
                    None,
                )
                .await
                .map_err(|error| match error {
                    crate::plugins::live::commands::LiveSessionCommandError::BaseMismatch => {
                        McpToolError::NoteChanged {
                            note_id: note.to_string(),
                        }
                    }
                    crate::plugins::live::commands::LiveSessionCommandError::NotOpen => {
                        McpToolError::NoteOpenInEditor {
                            note_id: note.to_string(),
                        }
                    }
                    crate::plugins::live::commands::LiveSessionCommandError::InvalidNoteId
                    | crate::plugins::live::commands::LiveSessionCommandError::NoteNotFound => {
                        McpToolError::UnknownNote {
                            note_id: note.to_string(),
                        }
                    }
                    _ => McpToolError::VaultUnavailable,
                })?;
                self.host.emit(
                    "sync://live-remote-merged",
                    crate::host::EventPayload::Text(note.to_string()),
                );
                Ok(())
            }
            .await;
            match attempted {
                Err(McpToolError::NoteOpenInEditor { .. }) if !self.registry.is_note_open(note) => {
                    // Closed between the precheck/read and the patch: its close
                    // flushed, so the normal disk command is the right fallback.
                }
                other => return other,
            }
        }
        match crate::plugins::notes::commands::note_set_field_from_host(
            self.host,
            self.state,
            self.hooks,
            note.to_string(),
            view.to_string(),
            field.to_string(),
            expected_value.map(str::to_string),
            value.to_string(),
            self.io,
            self.registry,
        )
        .await
        {
            Ok(_) => Ok(()),
            Err(error) => {
                tracing::warn!(
                    target: "myne_core::mcp",
                    event = "mcp_set_field_refused",
                    error_kind = crate::plugins::notes::error::note_set_field_error_kind(&error)
                );
                Err(set_field_refusal(error, note, view, field))
            }
        }
    }

    async fn overwrite_note(
        &self,
        note: &str,
        plaintext: &str,
        expected_base_hash_hex: &str,
    ) -> Result<(), McpToolError> {
        use crate::plugins::notes::error::NoteUpdateError;
        // The door's writer contract, checked BEFORE the restore point is spent:
        // a malformed event is refused by name rather than stored and discovered by
        // a later read. The user's own editor is deliberately not gated here.
        crate::plugins::vault_indices::calendar::validate_event_note(plaintext).map_err(
            |refusal| McpToolError::EventWriteRefused {
                reason: refusal.label().to_string(),
            },
        )?;
        if self.registry.is_note_open(note) {
            match crate::plugins::live::commands::live_session_patch_frontmatter_from_host(
                self.host,
                self.state,
                self.registry,
                self.hooks,
                self.io,
                note.to_string(),
                plaintext.to_string(),
                Some(expected_base_hash_hex.to_string()),
                None,
            )
            .await
            {
                Ok(_) => {
                    // The session flush already wrote and indexed exactly once.
                    // Tell PaneView's remote-merge drain to adopt that same text.
                    self.host.emit(
                        "sync://live-remote-merged",
                        crate::host::EventPayload::Text(note.to_string()),
                    );
                    return Ok(());
                }
                Err(crate::plugins::live::commands::LiveSessionCommandError::BaseMismatch) => {
                    return Err(McpToolError::NoteChanged {
                        note_id: note.to_string(),
                    })
                }
                Err(crate::plugins::live::commands::LiveSessionCommandError::NotOpen) => {
                    // The close flushed before removing the session. Fall through
                    // to the ordinary disk guard against that same base.
                }
                Err(crate::plugins::live::commands::LiveSessionCommandError::InvalidNoteId)
                | Err(crate::plugins::live::commands::LiveSessionCommandError::NoteNotFound) => {
                    return Err(McpToolError::UnknownNote {
                        note_id: note.to_string(),
                    })
                }
                Err(_) => return Err(McpToolError::VaultUnavailable),
            }
        }
        match crate::plugins::notes::commands::note_update_from_host(
            self.host,
            self.state,
            self.hooks,
            note.to_string(),
            plaintext.to_string(),
            Some(expected_base_hash_hex.to_string()),
            self.io,
            self.registry,
        )
        .await
        {
            Ok(()) => Ok(()),
            Err(error) => {
                tracing::warn!(
                    target: "myne_core::mcp",
                    event = "mcp_write_refused",
                    error_kind = crate::plugins::notes::commands::note_update_error_kind(&error)
                );
                Err(match error {
                    // The read-then-write race, answered without new machinery: the
                    // anchor is the note's own bytes, so a note that moved on cannot
                    // be appended to from stale text.
                    NoteUpdateError::BaseMismatch => McpToolError::NoteChanged {
                        note_id: note.to_string(),
                    },
                    NoteUpdateError::LiveSessionOpen => McpToolError::NoteOpenInEditor {
                        note_id: note.to_string(),
                    },
                    NoteUpdateError::NoteNotFound | NoteUpdateError::InvalidNoteId => {
                        McpToolError::UnknownNote {
                            note_id: note.to_string(),
                        }
                    }
                    _ => McpToolError::VaultUnavailable,
                })
            }
        }
    }

    async fn restore_snapshot(&self, note: &str, snapshot_id: &str) -> Result<(), McpToolError> {
        use crate::plugins::snapshots::error::SnapshotError;
        match crate::plugins::snapshots::commands::snapshot_restore_from_host(
            self.host,
            self.state,
            self.hooks,
            note.to_string(),
            snapshot_id.to_string(),
            self.io,
            Some(self.registry),
        )
        .await
        {
            Ok(()) => Ok(()),
            Err(SnapshotError::InvalidSnapshotId) | Err(SnapshotError::SnapshotNotFound) => {
                Err(McpToolError::UnknownSnapshot {
                    snapshot_id: snapshot_id.to_string(),
                })
            }
            Err(SnapshotError::LiveSessionOpen) => Err(McpToolError::NoteOpenInEditor {
                note_id: note.to_string(),
            }),
            Err(_) => Err(McpToolError::VaultUnavailable),
        }
    }

    async fn import_attachment(
        &self,
        folder: &str,
        filename: Option<&str>,
        content_base64: &str,
    ) -> Result<FileRow, McpToolError> {
        use crate::plugins::attachments::commands::{attachment_import_from_host, ImportSource};
        use crate::plugins::attachments::error::AttachmentImportError;
        use protocol::attachments_catalog::AttachmentScope;
        let imported = attachment_import_from_host(
            self.host,
            self.io,
            self.state,
            self.hooks,
            ImportSource::BytesB64 {
                bytes_b64: content_base64.to_string(),
                filename: filename.map(str::to_string),
            },
            AttachmentScope::Library,
        )
        .await
        .map_err(|error| match error {
            AttachmentImportError::Oversize { cap_bytes } => McpToolError::AttachmentTooLarge {
                max_bytes: cap_bytes as u64,
            },
            AttachmentImportError::UnsupportedType => McpToolError::InvalidEncoding,
            _ => McpToolError::VaultUnavailable,
        })?;
        // A fresh import may be filed into the granted folder; a dedup hit keeps
        // the placement it already had (moving an existing file because a later
        // import named a folder would be a write the grant never covered).
        let filed_folder = if !folder.is_empty() && !imported.deduplicated {
            use crate::plugins::attachments::commands::{
                attachment_set_folders_from_host, AttachmentFolderAssignment,
            };
            attachment_set_folders_from_host(
                self.host,
                self.io,
                self.state,
                self.hooks,
                vec![AttachmentFolderAssignment {
                    id: imported.id.clone(),
                    folder: folder.to_string(),
                }],
            )
            .await
            .map_err(|_| McpToolError::VaultUnavailable)?;
            Some(folder.to_string())
        } else if imported.deduplicated {
            // A dedup hit kept whatever placement it already had: report that.
            self.catalog_row(&imported.id)
                .await?
                .and_then(|row| row.folder)
        } else {
            None
        };
        Ok(FileRow {
            attachment_id: imported.id,
            filename: (!imported.filename.is_empty()).then_some(imported.filename),
            folder: filed_folder,
            content_type: imported.content_type,
            size: imported.size,
            created_at: imported.created_at,
        })
    }

    async fn rename_attachment(
        &self,
        attachment_id: &str,
        filename: &str,
    ) -> Result<FileRow, McpToolError> {
        use crate::plugins::attachments::error::AttachmentRenameError;
        crate::plugins::attachments::commands::attachment_rename_from_host(
            self.host,
            self.io,
            self.state,
            self.hooks,
            attachment_id.to_string(),
            filename.to_string(),
        )
        .await
        .map_err(|error| match error {
            AttachmentRenameError::EmptyFilename => McpToolError::InvalidName,
            AttachmentRenameError::InvalidId | AttachmentRenameError::AttachmentNotFound => {
                McpToolError::UnknownFile {
                    attachment_id: attachment_id.to_string(),
                }
            }
            _ => McpToolError::VaultUnavailable,
        })?;
        self.catalog_row(attachment_id)
            .await?
            .ok_or_else(|| McpToolError::UnknownFile {
                attachment_id: attachment_id.to_string(),
            })
    }

    async fn move_attachment(
        &self,
        attachment_id: &str,
        folder: &str,
    ) -> Result<FileRow, McpToolError> {
        use crate::plugins::attachments::commands::{
            attachment_set_folders_from_host, AttachmentFolderAssignment,
        };
        use crate::plugins::attachments::error::AttachmentPlacementError;
        attachment_set_folders_from_host(
            self.host,
            self.io,
            self.state,
            self.hooks,
            vec![AttachmentFolderAssignment {
                id: attachment_id.to_string(),
                folder: folder.to_string(),
            }],
        )
        .await
        .map_err(|error| match error {
            AttachmentPlacementError::InvalidId | AttachmentPlacementError::AttachmentNotFound => {
                McpToolError::UnknownFile {
                    attachment_id: attachment_id.to_string(),
                }
            }
            AttachmentPlacementError::InvalidFolder => McpToolError::OutOfScopeFolder {
                folder: folder.to_string(),
            },
            _ => McpToolError::VaultUnavailable,
        })?;
        self.catalog_row(attachment_id)
            .await?
            .ok_or_else(|| McpToolError::UnknownFile {
                attachment_id: attachment_id.to_string(),
            })
    }
}

impl VaultNoteWriter<'_> {
    async fn catalog_row(&self, attachment_id: &str) -> Result<Option<FileRow>, McpToolError> {
        let catalog = crate::plugins::attachments::commands::catalog_list_from_host(
            self.host, self.io, self.state,
        )
        .await
        .map_err(|_| McpToolError::VaultUnavailable)?;
        Ok(catalog
            .into_iter()
            .find(|row| row.id == attachment_id)
            .map(file_row_from_entry))
    }
}
