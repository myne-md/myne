// SPDX-License-Identifier: AGPL-3.0-only
//! The MCP door's in-memory change journal, its audit ring, and `vault_changes`.
//!
//! Both structures are process state, not vault files: the decision on #56 put
//! them in memory, cleared on lock and restart, so neither adds an on-disk format
//! or a key to the protocol registry. A `vault_changes` cursor names the session
//! epoch it was minted in; a cursor from an earlier session answers
//! `resyncRequired` and the caller re-reads with `note_list`, which is the
//! honest answer for a journal that restarted at revision one.
//!
//! **Nothing here holds note text.** A journal entry is a note id, a monotonic
//! revision, the coarse kind (`created` or `updated`) and a timestamp; an audit
//! entry adds the connection name, the verb, the caller's own target id/folder,
//! the outcome label and a duration. Queries, titles, bodies and review-card
//! summaries never enter either ring.
//!
//! Recorded writes: every note write that passes through the notes plugin's own
//! update and create commands (the editor, the live session flush, the CLI and
//! the MCP write verbs all reach those) appends here, so a change the user made
//! in the UI is a change an agent sees next call.

use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::error::McpToolError;
use super::scope::{folder_key_of, ConnectionScope};
use super::tools::{facts_for, McpNoteSource, NoteState};

/// How many recent changes the journal keeps before the oldest fall off.
pub const JOURNAL_CAP: usize = 1000;
/// How many recent calls the audit ring keeps.
pub const AUDIT_CAP: usize = 500;

/// One note change in journal order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeRow {
    pub revision: u64,
    pub note_id: String,
    pub kind: String,
    pub at_ms: u64,
}

/// One MCP call as Settings' audit list shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditRow {
    pub at_ms: u64,
    pub connection: String,
    pub verb: String,
    /// The id or folder the caller named, never a title, body or query.
    pub target: Option<String>,
    /// `ok`, a refusal reason, or `queued`.
    pub outcome: String,
    pub duration_ms: u64,
}

#[derive(Default)]
struct Journal {
    next_revision: u64,
    epoch: String,
    entries: VecDeque<ChangeRow>,
}

fn journal() -> &'static Mutex<Journal> {
    static JOURNAL: OnceLock<Mutex<Journal>> = OnceLock::new();
    JOURNAL.get_or_init(|| Mutex::new(Journal::default()))
}

fn audit() -> &'static Mutex<VecDeque<AuditRow>> {
    static AUDIT: OnceLock<Mutex<VecDeque<AuditRow>>> = OnceLock::new();
    AUDIT.get_or_init(|| Mutex::new(VecDeque::new()))
}

/// Drop the journal and the audit ring when the vault locks: both are unlock-
/// session state, and a locked vault must not leave note ids in memory.
pub fn clear_on_lock() {
    if let Ok(mut journal) = journal().lock() {
        *journal = Journal::default();
    }
    if let Ok(mut audit) = audit().lock() {
        audit.clear();
    }
    if let Ok(mut idempotency) = super::idempotency::process_store().lock() {
        idempotency.clear();
    }
}

/// Append one note change. `kind` is the coarse `created`/`updated` pair.
pub fn record_change(note_id: &str, kind: &str, now_ms: u64) {
    let Ok(mut journal) = journal().lock() else {
        return;
    };
    if journal.epoch.is_empty() {
        journal.epoch = format!("e{now_ms:x}");
    }
    journal.next_revision += 1;
    let revision = journal.next_revision;
    journal.entries.push_back(ChangeRow {
        revision,
        note_id: note_id.to_string(),
        kind: kind.to_string(),
        at_ms: now_ms,
    });
    while journal.entries.len() > JOURNAL_CAP {
        journal.entries.pop_front();
    }
}

/// Append one audit entry, keeping the ring at [`AUDIT_CAP`].
pub fn record_call(
    connection: &str,
    verb: &str,
    arguments: &Value,
    outcome: &str,
    duration_ms: u64,
    now_ms: u64,
) {
    let Ok(mut audit) = audit().lock() else {
        return;
    };
    while audit.len() >= AUDIT_CAP {
        audit.pop_front();
    }
    audit.push_back(AuditRow {
        at_ms: now_ms,
        connection: connection.to_string(),
        verb: verb.to_string(),
        target: audit_target(arguments),
        outcome: outcome.to_string(),
        duration_ms,
    });
}

/// The one caller-named id or folder an audit row may carry.
///
/// Reads only the argument names that are identifiers or vault folder nouns; a
/// query, title, body or filename is user text and stays out of the ring.
fn audit_target(arguments: &Value) -> Option<String> {
    let object = arguments.as_object()?;
    for key in ["note_id", "attachment_id", "folder", "note_ids"] {
        match object.get(key) {
            Some(Value::String(value)) if !value.trim().is_empty() => {
                return Some(one_line(value));
            }
            Some(Value::Array(items)) => {
                if let Some(first) = items.iter().find_map(Value::as_str) {
                    return Some(one_line(first));
                }
            }
            _ => {}
        }
    }
    None
}

fn one_line(text: &str) -> String {
    let flat: String = text
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    flat.trim().chars().take(120).collect()
}

/// Settings' recent-call list, newest first.
pub fn audit_rows() -> Vec<AuditRow> {
    audit()
        .lock()
        .map(|ring| ring.iter().rev().cloned().collect())
        .unwrap_or_default()
}

/// `vault_changes`'s arguments.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct VaultChangesRequest {
    /// A revision from an earlier answer; omit to read from the journal's start.
    #[serde(default)]
    pub since: Option<u64>,
    /// The session epoch from that earlier answer.
    #[serde(default)]
    pub epoch: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub cursor: Option<String>,
}

/// `vault_changes`'s answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultChangesPage {
    /// The current unlock session's epoch; pass it back with `since`.
    pub epoch: String,
    /// The journal's newest revision right now.
    pub revision: u64,
    /// True when `since`/`epoch` named a session or revision the journal no
    /// longer holds: re-read with `note_list` and start again without `since`.
    pub resync_required: bool,
    pub items: Vec<ChangeRow>,
    pub total_count: usize,
    pub next_cursor: Option<String>,
}

/// Whether a request names a session or revision the journal can no longer
/// answer from. A caller-supplied epoch that differs from the current one is a
/// stale session on its own, whether or not `since` or a cursor came with it;
/// the cursor fingerprint is bound to the current epoch separately below.
fn requires_resync(
    request: &VaultChangesRequest,
    epoch: &str,
    next_revision: u64,
    oldest: u64,
    has_entries: bool,
) -> bool {
    if let Some(want_epoch) = request.epoch.as_deref() {
        if want_epoch != epoch {
            return true;
        }
    }
    match (request.since, request.epoch.as_deref()) {
        (Some(since), Some(_)) => since > next_revision || (since + 1 < oldest && has_entries),
        (Some(_), None) => true,
        _ => false,
    }
}

/// Whether a token has the cursor's own `v1.<offset>.<fingerprint>` shape, used
/// to tell a cursor from a stale session (resync) from malformed input.
fn well_formed_cursor(token: &str) -> bool {
    let mut parts = token.split('.');
    matches!(parts.next(), Some("v1"))
        && parts
            .next()
            .and_then(|part| part.parse::<usize>().ok())
            .is_some()
        && parts.next().is_some_and(|part| !part.is_empty())
        && parts.next().is_none()
}

/// `vault_changes`: journal entries after `since`, scope-clamped and paged.
pub async fn vault_changes(
    scope: &ConnectionScope,
    request: VaultChangesRequest,
    source: &dyn McpNoteSource,
) -> Result<VaultChangesPage, McpToolError> {
    scope.require_granted()?;
    let (epoch, next_revision, entries) = match journal().lock() {
        Ok(journal) => (
            journal.epoch.clone(),
            journal.next_revision,
            journal.entries.iter().cloned().collect::<Vec<_>>(),
        ),
        Err(_) => return Err(McpToolError::VaultUnavailable),
    };
    let epoch = if epoch.is_empty() {
        // No write has happened yet in this session: a deterministic placeholder
        // derived from the first call's own view is not needed; an empty journal
        // answers with an explicit empty epoch token that no cursor can name.
        "e0".to_string()
    } else {
        epoch
    };
    // A cursor from an earlier session, or a `since` older than the retained
    // window, cannot be served from this journal. The cursor does not exempt a
    // request from the epoch/window check: it only names an offset in the page
    // the same request would have produced.
    let oldest = entries.first().map(|entry| entry.revision).unwrap_or(1);
    let resync = requires_resync(&request, &epoch, next_revision, oldest, !entries.is_empty());
    let resync_page = |epoch: String, revision: u64| VaultChangesPage {
        epoch,
        revision,
        resync_required: true,
        items: Vec::new(),
        total_count: 0,
        next_cursor: None,
    };
    if resync {
        return Ok(resync_page(epoch, next_revision));
    }
    // Bind the cursor's fingerprint to the session epoch even when the caller
    // omitted `epoch`: a cursor minted in an earlier session then fails to match
    // and is answered as resyncRequired instead of resuming another session's
    // page.
    let mut seed = request.clone();
    seed.epoch = Some(epoch.clone());
    let fingerprint = super::cursor::request_fingerprint(&seed);
    let offset = match super::cursor::start_offset(request.cursor.as_deref(), &fingerprint) {
        Ok(offset) => offset,
        Err(()) => {
            let well_formed = request
                .cursor
                .as_deref()
                .map(well_formed_cursor)
                .unwrap_or(false);
            if well_formed {
                return Ok(resync_page(epoch, next_revision));
            }
            return Err(McpToolError::InvalidCursor);
        }
    };
    let limit = super::tools::clamped_history_limit(request.limit);
    let since = request.since.unwrap_or(0);
    let records = source.records().await?;
    let mut rows = Vec::new();
    for entry in entries.into_iter().filter(|entry| entry.revision > since) {
        // The journal remembers note ids; the CURRENT index decides whether the
        // note is inside this connection's read scope and visible state. A note
        // trashed out of a closed state, or moved out of scope, is omitted from
        // the feed exactly as it is omitted from a listing.
        let Some(facts) = facts_for(&records, source, &entry.note_id)
            .await
            .unwrap_or(None)
        else {
            continue;
        };
        if !scope.state_visible(facts.state) || !scope.covers_key(&facts.folder_key()) {
            continue;
        }
        if facts.state == NoteState::Hidden {
            continue;
        }
        rows.push(entry);
    }
    let total_count = rows.len();
    let start = offset.min(total_count);
    let page_end = (start + limit).min(total_count);
    let items: Vec<ChangeRow> = rows
        .into_iter()
        .skip(start)
        .take(page_end - start)
        .collect();
    let next_cursor =
        (page_end < total_count).then(|| super::cursor::encode(&fingerprint, page_end));
    let _ = folder_key_of; // the scope clamp reads folder keys through facts above
    Ok(VaultChangesPage {
        epoch,
        revision: next_revision,
        resync_required: false,
        items,
        total_count,
        next_cursor,
    })
}
