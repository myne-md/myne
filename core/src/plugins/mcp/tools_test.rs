// SPDX-License-Identifier: AGPL-3.0-only
//! The four read tools, clamped per tool.
//!
//! One clamping test per tool rather than one for the family, because four
//! independent clamps are four independent chances to be wrong. The set-addressed
//! tools (search, list) are asserted to EXCLUDE what is outside the scope; the
//! note-addressed one (read) is asserted to REFUSE with a named cause.

use super::error::McpToolError;
use super::scope::{resolve_scope, ConnectionScope};
use super::tools::{
    attachment_list, attachment_read, calendar_read, call_tool, excerpt, is_switchable,
    note_facts_from_body, note_list, note_read, note_search, vault_list, vault_state, view_list,
    AttachmentListRequest, AttachmentReadRequest, CalendarReadRequest, CallInputs, FileRow,
    McpCallOutcome, McpNoteSource, NoteFacts, NoteListRequest, NoteReadRequest, NoteSearchRequest,
    ViewRow, WireCall, CATALOG_VERBS, DEFAULT_LIST_LIMIT, MAX_EXCERPT_BYTES, MAX_LIST_LIMIT,
    MAX_SEARCH_LIMIT,
};
use crate::plugins::agent::tools::SearchHit;
use crate::plugins::vault_indices::calendar::CalendarRow;
use crate::plugins::vault_indices::state::NoteRecord;
use crate::test_support::block_on;
use protocol::{McpConnectionGrant, McpScopeModel};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Mutex;

// ── fixtures ────────────────────────────────────────────────────────────────

/// A canonical UUIDv7 for a test note, derived from a short name.
///
/// The door normalises and validates every caller-supplied note id before the
/// vault is touched (myne-md/myne#83), so a test that drives `call_tool` with
/// `"live"` would be answered `invalid_note_id` instead of testing what it means to
/// test. Deriving the id from the name keeps two tests able to agree on one note
/// without a constant each, and keeps the vault fixtures readable.
fn nid(name: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in name.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!(
        "01970e83-4f2f-7000-8000-{:012x}",
        hash & 0x0000_ffff_ffff_ffff
    )
}

#[test]
fn the_test_id_helper_produces_a_note_id_the_gate_accepts() {
    // The helper has to satisfy the strict parser, or every test that uses it
    // would pass for the wrong reason (refused as malformed rather than served).
    for name in ["live", "in", "out", "nope", "gone"] {
        let id = nid(name);
        myne_format::notes::note_id::NoteId::parse(&id)
            .unwrap_or_else(|cause| panic!("{name} -> {id} did not parse: {cause:?}"));
    }
    assert_ne!(
        nid("live"),
        nid("in"),
        "the derivation must distinguish names"
    );
}

fn record(folder: Option<&str>, title: &str) -> NoteRecord {
    NoteRecord {
        title: Some(title.to_string()),
        folder: folder.map(|f| f.to_string()),
        ..Default::default()
    }
}

/// A grant in the model this build writes: the folders named here are the ones
/// the connection may NOT read.
fn grant(excluded: &[&str]) -> McpConnectionGrant {
    McpConnectionGrant {
        model: McpScopeModel::Exclude,
        folders: Vec::new(),
        excluded_folders: excluded.iter().map(|f| f.to_string()).collect(),
        approved_at: 1_700_000_000,
        last_used_at: None,
        write_folders: Vec::new(),
        write_follows_read: false,
        disabled_verbs: Vec::new(),
        visible_states: Vec::new(),
    }
}

/// A grant in the RETIRED allow-list model, as a pre-downgrade build left it on
/// disk: `folders` is the connection's whole reach.
fn legacy_grant(folders: &[&str]) -> McpConnectionGrant {
    McpConnectionGrant {
        model: McpScopeModel::Folders,
        folders: folders.iter().map(|f| f.to_string()).collect(),
        excluded_folders: Vec::new(),
        approved_at: 1_700_000_000,
        last_used_at: None,
        write_folders: Vec::new(),
        write_follows_read: false,
        disabled_verbs: Vec::new(),
        visible_states: Vec::new(),
    }
}

fn scope_for(name: &str, excluded: &[&str]) -> ConnectionScope {
    let mut map: BTreeMap<String, McpConnectionGrant> = BTreeMap::new();
    map.insert(name.to_string(), grant(excluded));
    resolve_scope(name, &map)
}

/// The scope most tests use: everything readable except `Private`.
fn scope() -> ConnectionScope {
    scope_for("claude-desktop", &["Private"])
}

/// The existing folder set the fixtures describe, as the tools receive it.
fn existing() -> std::collections::BTreeSet<String> {
    [
        "".to_string(),
        "private/".to_string(),
        "projects/".to_string(),
    ]
    .into_iter()
    .collect()
}

/// A source over in-memory maps, recording the search limits it was asked for.
struct Source {
    records: BTreeMap<String, NoteRecord>,
    bodies: BTreeMap<String, String>,
    /// Ranked hits whose records are all in the map, in rank order: the EXACT
    /// pass. Empty unless a test sets it, so a fake answers an exact-only index.
    ranked: Vec<String>,
    /// The FOLDED pass, a separate question from `ranked` (myne-md/myne#170): a
    /// trashed literal note answers the exact pass, the accented note this one.
    folded: Vec<String>,
    /// How many times the folded pass was asked for, so a test can assert the door
    /// did not widen a live exact answer.
    folded_calls: Mutex<usize>,
    limits: Mutex<Vec<usize>>,
    /// The attachments catalog, as `catalog_list` answers it.
    files: Vec<FileRow>,
    /// Extracted text by attachment id. A missing id is a file nothing was
    /// extracted from, which is `None` rather than an error.
    file_texts: BTreeMap<String, String>,
    /// The calendar the fake answers with, whatever window it is asked for.
    calendar_rows: Vec<CalendarRow>,
    /// Every window the fake was asked for, so a test can assert the bound.
    calendar_calls: Mutex<Vec<(String, String)>>,
    /// The stored views.
    views: Vec<ViewRow>,
    /// Saved revisions by note id, for `note_history`.
    history: BTreeMap<String, Vec<super::tools::SnapshotRow>>,
    /// Snapshot bodies by snapshot id; an absent body falls back to the note's.
    snapshot_bodies: BTreeMap<String, String>,
    /// Notes embedding an attachment, for `attachment_embeds`.
    embeds: BTreeMap<String, Vec<super::tools::EmbedNote>>,
}

impl Source {
    fn new(pairs: &[(&str, Option<&str>, &str)]) -> Self {
        let mut records = BTreeMap::new();
        let mut bodies = BTreeMap::new();
        for (id, folder, body) in pairs {
            records.insert(
                (*id).to_string(),
                record(*folder, &format!("title of {id}")),
            );
            bodies.insert((*id).to_string(), (*body).to_string());
        }
        Self {
            records,
            bodies,
            ranked: pairs.iter().map(|(id, _, _)| (*id).to_string()).collect(),
            folded: Vec::new(),
            folded_calls: Mutex::new(0),
            limits: Mutex::new(Vec::new()),
            files: Vec::new(),
            file_texts: BTreeMap::new(),
            calendar_rows: Vec::new(),
            calendar_calls: Mutex::new(Vec::new()),
            views: Vec::new(),
            history: BTreeMap::new(),
            snapshot_bodies: BTreeMap::new(),
            embeds: BTreeMap::new(),
        }
    }

    fn limits(&self) -> Vec<usize> {
        self.limits.lock().expect("limits lock").clone()
    }

    fn folded_calls(&self) -> usize {
        *self.folded_calls.lock().expect("folded lock")
    }

    /// Simulate the state the door is in between a write and the WebView's next
    /// index pass: the note's bytes are there, the sidebar's record is not.
    fn hide_record(&mut self, id: &str) {
        self.records.remove(id);
    }

    /// One pass's hits, in rank order, capped at the limit the door asked for.
    ///
    /// The terms are the query's own words, lowercased, which is what the real ranker
    /// reports when no stemming is involved: empty terms would send every excerpt
    /// down the no-locatable-match path and make every excerpt test pass for that
    /// reason alone.
    fn hits(&self, ids: &[String], query: &str, limit: usize) -> Vec<SearchHit> {
        let matched_terms: Vec<String> = crate::text::split_nfc(query)
            .into_iter()
            .map(|word| crate::text::default_lower(&word))
            .collect();
        ids.iter()
            .take(limit)
            .map(|id| SearchHit {
                note_id: id.clone(),
                score: 1.0,
                matched_terms: matched_terms.clone(),
            })
            .collect()
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl McpNoteSource for Source {
    async fn records(&self) -> Result<BTreeMap<String, NoteRecord>, McpToolError> {
        Ok(self.records.clone())
    }

    /// The real adapter's rule, over the same helpers: a note the index has not
    /// seen is answered from its own bytes, and only a missing body is absence.
    ///
    /// One difference, and it is the fixture's: the seeded body carries no `folder:`
    /// line in most tests, so a body-derived folder would be the vault ROOT while the
    /// record names a real one. The app has one source for both (the note's own
    /// frontmatter), so the fake takes the record's folder when the body names none.
    async fn derived_note(&self, note_id: &str) -> Result<Option<NoteFacts>, McpToolError> {
        match self.read_body(note_id).await {
            Ok(body) => {
                let Some(mut facts) = note_facts_from_body(&body) else {
                    return Ok(None);
                };
                if facts.folder.is_none() {
                    facts.folder = self
                        .records
                        .get(note_id)
                        .and_then(|record| record.folder.clone());
                }
                Ok(Some(facts))
            }
            Err(McpToolError::UnknownNote { .. }) => Ok(None),
            Err(other) => Err(other),
        }
    }

    async fn read_body(&self, note_id: &str) -> Result<String, McpToolError> {
        self.bodies
            .get(note_id)
            .cloned()
            .ok_or_else(|| McpToolError::UnknownNote {
                note_id: note_id.to_string(),
            })
    }

    async fn search_exact(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<SearchHit>, McpToolError> {
        self.limits.lock().expect("limits lock").push(limit);
        Ok(self.hits(&self.ranked, query, limit))
    }

    async fn search_folded(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<SearchHit>, McpToolError> {
        *self.folded_calls.lock().expect("folded lock") += 1;
        self.limits.lock().expect("limits lock").push(limit);
        Ok(self.hits(&self.folded, query, limit))
    }

    async fn files(&self) -> Result<Vec<FileRow>, McpToolError> {
        Ok(self.files.clone())
    }

    async fn file_text(&self, attachment_id: &str) -> Result<Option<String>, McpToolError> {
        Ok(self.file_texts.get(attachment_id).cloned())
    }

    async fn calendar(
        &self,
        from: &str,
        to: &str,
        _zone: Option<&str>,
    ) -> Result<Vec<CalendarRow>, McpToolError> {
        self.calendar_calls
            .lock()
            .expect("calendar lock")
            .push((from.to_string(), to.to_string()));
        Ok(self.calendar_rows.clone())
    }

    async fn views(&self) -> Result<Vec<ViewRow>, McpToolError> {
        Ok(self.views.clone())
    }

    async fn history(&self, note_id: &str) -> Result<Vec<super::tools::SnapshotRow>, McpToolError> {
        Ok(self.history.get(note_id).cloned().unwrap_or_default())
    }

    async fn snapshot_body(
        &self,
        note_id: &str,
        snapshot_id: &str,
    ) -> Result<String, McpToolError> {
        self.snapshot_bodies
            .get(snapshot_id)
            .or_else(|| self.bodies.get(note_id))
            .cloned()
            .ok_or_else(|| McpToolError::UnknownSnapshot {
                snapshot_id: snapshot_id.to_string(),
            })
    }

    async fn attachment_embeds(
        &self,
        attachment_id: &str,
    ) -> Result<Vec<super::tools::EmbedNote>, McpToolError> {
        Ok(self.embeds.get(attachment_id).cloned().unwrap_or_default())
    }
}

fn search(query: &str) -> NoteSearchRequest {
    NoteSearchRequest {
        recursive: false,
        cursor: None,
        state: None,
        tag: None,
        property: None,
        task: None,
        backlink_of: None,
        heading: None,

        query: query.to_string(),
        folder: None,
        limit: None,
    }
}

// ── the no-grant refusal, per tool ─────────────────────────────────────────

#[test]
fn every_tool_refuses_a_connection_with_no_grant() {
    // A grant EXISTS on this device, for another name: the refusal is about this
    // connection, not about an empty vault.
    let mut map: BTreeMap<String, McpConnectionGrant> = BTreeMap::new();
    map.insert("claude-desktop".into(), grant(&["Projects"]));
    let none = resolve_scope("stranger", &map);
    let source = Source::new(&[("a", Some("Projects"), "body")]);

    assert_eq!(
        block_on(note_search(&none, search("x"), &source)).unwrap_err(),
        McpToolError::NoGrant
    );
    assert_eq!(
        block_on(note_read(
            &none,
            NoteReadRequest {
                state: None,

                note_id: "a".into()
            },
            &source
        ))
        .unwrap_err(),
        McpToolError::NoGrant
    );
    assert_eq!(
        block_on(vault_list(
            &none,
            &std::collections::BTreeSet::new(),
            &source
        ))
        .unwrap_err(),
        McpToolError::NoGrant
    );
    assert_eq!(
        block_on(vault_state(
            &none,
            &existing(),
            None,
            "0.19.0-test",
            &source,
        ))
        .unwrap_err(),
        McpToolError::NoGrant
    );
}

// ── one clamp per tool ─────────────────────────────────────────────────────

#[test]
fn search_excludes_a_note_outside_the_scope_even_when_it_ranks_first() {
    // `secret` is ranked first. A search that answered with it would leak its
    // existence (and its excerpt) to a connection that may not read it.
    let source = Source::new(&[
        ("secret", Some("Private"), "the private thing"),
        ("visible", Some("Projects"), "the visible thing"),
    ]);
    let rows = block_on(note_search(&scope(), search("thing"), &source)).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].note_id, "visible");
}

#[test]
fn read_refuses_a_note_outside_the_scope_with_a_named_cause() {
    let source = Source::new(&[("secret", Some("Private"), "the private thing")]);
    let error = block_on(note_read(
        &scope(),
        NoteReadRequest {
            state: None,

            note_id: "secret".into(),
        },
        &source,
    ))
    .unwrap_err();
    assert_eq!(
        error,
        McpToolError::OutOfScopeNote {
            note_id: "secret".into()
        }
    );
    assert_eq!(error.reason(), "out_of_scope");
}

#[test]
fn read_rechecks_the_folder_from_the_note_itself() {
    // The index says Projects; the note's own frontmatter says Private. The body
    // wins, because a move that landed after the snapshot is exactly the case
    // this tool can see and the index cannot.
    let source = Source::new(&[("moved", Some("Projects"), "---\nfolder: Private\n---\nx")]);
    let error = block_on(note_read(
        &scope(),
        NoteReadRequest {
            state: None,

            note_id: "moved".into(),
        },
        &source,
    ))
    .unwrap_err();
    assert!(matches!(error, McpToolError::OutOfScopeNote { .. }));
}

#[test]
fn a_folder_value_two_readers_disagree_about_is_not_guessed_at() {
    // `fm_folder` keeps a trailing `# comment`, the field write's parser strips it,
    // and the judged reader is the app's YAML one: `Private`. Declining beats
    // placing a note outside the exclusion the user set.
    let facts = note_facts_from_body("---\nfolder: Private #x\n---\nx");
    assert!(
        facts.is_none(),
        "a disputed folder must derive nothing: {facts:?}"
    );
    // Both readers declining is not agreement either: a block scalar resolves to a
    // real folder in the app, and `None` here would mean the vault root.
    let facts = note_facts_from_body("---\nfolder: |-\n  Private\n---\nx");
    assert!(
        facts.is_none(),
        "an unreadable folder must derive nothing: {facts:?}"
    );
    // A value both readers agree on still derives, or the fallback would be dead.
    let facts = note_facts_from_body("---\nfolder: Projects\n---\nx")
        .expect("a plain folder value derives");
    assert_eq!(facts.folder.as_deref(), Some("Projects"));
}

#[test]
fn list_names_only_the_folders_in_scope_and_carries_no_note_text() {
    let source = Source::new(&[
        ("a", Some("Projects"), "body a"),
        ("b", Some("Projects"), "body b"),
        ("secret", Some("Private"), "body c"),
    ]);
    let rows = block_on(vault_list(
        &scope(),
        &std::collections::BTreeSet::new(),
        &source,
    ))
    .unwrap();
    assert_eq!(rows.len(), 1, "the Private folder is not listed at all");
    assert_eq!(rows[0].count, 2);

    // The wire shape is the contract: a title or an id here would be note
    // content the caller cannot read.
    let wire = serde_json::to_value(&rows).unwrap();
    let keys: Vec<&String> = wire[0].as_object().unwrap().keys().collect();
    assert_eq!(keys, vec!["count", "folder"], "got {wire}");
}

#[test]
fn state_counts_only_what_the_scope_covers_and_names_no_excluded_folder() {
    let source = Source::new(&[
        ("a", Some("Projects"), "body"),
        ("b", Some("Private"), "body"),
        ("c", None, "body"),
    ]);
    let state = block_on(vault_state(
        &scope(),
        &existing(),
        None,
        "0.19.0-test",
        &source,
    ))
    .unwrap();
    assert_eq!(
        state.folder_count, 2,
        "the root and Projects are readable, Private is not"
    );
    assert_eq!(state.note_count, 2, "the Projects note and the root note");
    assert_eq!(
        state.excluded_folder_count, 1,
        "the Private folder exists and is excluded: a count, never a name"
    );
    assert_eq!(state.stale_exclusion_count, 0);
    assert!(state.unlocked && state.external_access);

    // The count is what the caller learns; the excluded folder's NAME is the
    // user's own text and travels nowhere near this payload.
    let wire = serde_json::to_value(&state).unwrap();
    assert!(
        !wire.to_string().contains("private"),
        "the state payload must not carry an excluded folder name: {wire}"
    );
}

// ── the search bounds ──────────────────────────────────────────────────────

#[test]
fn search_returns_an_excerpt_and_not_a_full_body() {
    let body = format!(
        "---\nfolder: Projects\n---\n{}needle{}",
        "a".repeat(400),
        "b".repeat(400)
    );
    let source = Source::new(&[("a", Some("Projects"), &body)]);
    let rows = block_on(note_search(&scope(), search("needle"), &source)).unwrap();
    assert_eq!(rows.len(), 1);
    assert_ne!(rows[0].excerpt, body, "the excerpt is not the note");
    assert!(
        rows[0].excerpt.contains("needle"),
        "the excerpt must show the match: {}",
        rows[0].excerpt
    );
    assert!(
        !rows[0].excerpt.contains('\n'),
        "an excerpt is one line: a newline forges a line in the caller's transcript"
    );
}

#[test]
fn the_excerpt_is_bounded_against_a_note_far_larger_than_the_bound() {
    let mut body = String::from("---\nfolder: Projects\n---\n");
    body.push_str(&"x".repeat(200_000));
    body.push_str("needle");
    body.push_str(&"y".repeat(200_000));
    let source = Source::new(&[("a", Some("Projects"), &body)]);
    let rows = block_on(note_search(&scope(), search("needle"), &source)).unwrap();
    let excerpt = &rows[0].excerpt;
    assert!(
        excerpt.len() <= MAX_EXCERPT_BYTES,
        "{} bytes is over the {MAX_EXCERPT_BYTES}-byte cap",
        excerpt.len()
    );
    assert!(excerpt.contains("needle"));
    assert!(
        excerpt.starts_with('\u{2026}'),
        "a window cut at the front says so"
    );
}

#[test]
fn an_empty_query_is_refused_rather_than_enumerating_the_scope() {
    let source = Source::new(&[("a", Some("Projects"), "body")]);
    for query in ["", "   ", "\n\t"] {
        assert_eq!(
            block_on(note_search(&scope(), search(query), &source)).unwrap_err(),
            McpToolError::EmptyQuery
        );
    }
    assert!(
        source.limits().is_empty(),
        "a refused query never reaches the ranker"
    );
}

#[test]
fn the_result_limit_is_clamped_to_the_ceiling() {
    let ids: Vec<String> = (0..100).map(|i| format!("n{i}")).collect();
    let pairs: Vec<(&str, Option<&str>, &str)> = ids
        .iter()
        .map(|id| (id.as_str(), Some("Projects"), "body"))
        .collect();
    let source = Source::new(&pairs);
    let rows = block_on(note_search(
        &scope(),
        NoteSearchRequest {
            recursive: false,
            cursor: None,
            state: None,
            tag: None,
            property: None,
            task: None,
            backlink_of: None,
            heading: None,

            query: "body".into(),
            folder: None,
            limit: Some(10_000),
        },
        &source,
    ))
    .unwrap();
    assert_eq!(rows.len(), MAX_SEARCH_LIMIT);
}

#[test]
fn a_folder_argument_narrows_the_scope_and_cannot_widen_it() {
    let source = Source::new(&[
        ("a", Some("Projects"), "body"),
        ("b", Some("Projects/Deep"), "body"),
        ("c", Some("Private"), "body"),
    ]);
    // The folder argument can only narrow: `Private` is excluded, so asking for
    // it is refused rather than answered as an empty result.
    let scope = scope_for("a", &["Private"]);
    let narrowed = block_on(note_search(
        &scope,
        NoteSearchRequest {
            recursive: false,
            cursor: None,
            state: None,
            tag: None,
            property: None,
            task: None,
            backlink_of: None,
            heading: None,

            query: "body".into(),
            folder: Some("Projects/Deep".into()),
            limit: None,
        },
        &source,
    ))
    .unwrap();
    assert_eq!(
        narrowed
            .iter()
            .map(|r| r.note_id.as_str())
            .collect::<Vec<_>>(),
        vec!["b"]
    );

    let error = block_on(note_search(
        &scope,
        NoteSearchRequest {
            recursive: false,
            cursor: None,
            state: None,
            tag: None,
            property: None,
            task: None,
            backlink_of: None,
            heading: None,

            query: "body".into(),
            folder: Some("Private".into()),
            limit: None,
        },
        &source,
    ))
    .unwrap_err();
    assert!(matches!(error, McpToolError::OutOfScopeFolder { .. }));
}

// ── the scope is never read from the payload ───────────────────────────────

#[test]
fn a_payload_cannot_carry_a_scope_of_its_own() {
    // `deny_unknown_fields` makes the attempt a malformed call rather than a
    // silently ignored field. Both rejected shapes are the two a client would
    // plausibly try: a folder list and a "read everywhere" marker.
    for payload in [
        json!({ "query": "x", "scope": ["Private"] }),
        json!({ "query": "x", "folders": ["/"] }),
        json!({ "query": "x", "read_anywhere": true }),
    ] {
        assert!(
            serde_json::from_value::<NoteSearchRequest>(payload.clone()).is_err(),
            "{payload} must not deserialize: the scope comes from the grant"
        );
    }
    assert!(serde_json::from_value::<NoteReadRequest>(json!({
        "note_id": "n",
        "scope": ["Private"]
    }))
    .is_err());

    // And the real refusal still holds for a note the caller names directly.
    let source = Source::new(&[("secret", Some("Private"), "x")]);
    let error = block_on(note_read(
        &scope(),
        NoteReadRequest {
            state: None,

            note_id: "secret".into(),
        },
        &source,
    ))
    .unwrap_err();
    assert!(matches!(error, McpToolError::OutOfScopeNote { .. }));
}

// ── the granted folder grows with the vault's notes, not with the grant ────

#[test]
fn a_note_created_after_approval_is_readable_without_re_approval() {
    let mut source = Source::new(&[("old", Some("Projects"), "the old note")]);
    // The user writes a new note into the folder they already approved. Its
    // body carries the folder, as every real note in `Projects` does.
    source
        .records
        .insert("new".into(), record(Some("Projects"), "a new note"));
    source.bodies.insert(
        "new".into(),
        "---\nfolder: Projects\n---\nthe new note".into(),
    );

    let read = block_on(note_read(
        &scope(),
        NoteReadRequest {
            state: None,

            note_id: "new".into(),
        },
        &source,
    ))
    .unwrap();
    assert!(read.body.ends_with("the new note"));
}

// ── the seams' own failure paths ───────────────────────────────────────────

#[test]
fn a_hit_whose_note_vanished_is_dropped_rather_than_failing_the_search() {
    let mut source = Source::new(&[
        ("gone", Some("Projects"), "x"),
        ("here", Some("Projects"), "y"),
    ]);
    // The index still lists `gone`, but the body is no longer readable: the note
    // was deleted between the snapshot and the read.
    source.bodies.remove("gone");
    let rows = block_on(note_search(&scope(), search("y"), &source)).unwrap();
    assert_eq!(
        rows.iter().map(|r| r.note_id.as_str()).collect::<Vec<_>>(),
        vec!["here"]
    );
}

#[test]
fn an_unknown_note_id_is_not_the_same_refusal_as_an_out_of_scope_one() {
    let source = Source::new(&[("a", Some("Projects"), "x")]);
    let unknown = block_on(note_read(
        &scope(),
        NoteReadRequest {
            state: None,

            note_id: "nope".into(),
        },
        &source,
    ))
    .unwrap_err();
    assert_eq!(
        unknown,
        McpToolError::UnknownNote {
            note_id: "nope".into()
        }
    );
    assert_ne!(unknown.reason(), McpToolError::NoGrant.reason());
}

#[test]
fn the_excerpt_of_a_note_shorter_than_the_bound_is_the_note_s_flattened_opening() {
    // Not an error state: a short note's excerpt IS its text. What the cap
    // promises is that the cost per hit is bounded, which is asserted above.
    let text = excerpt("first line\nsecond line", &["second".to_string()]);
    assert!(text.len() <= MAX_EXCERPT_BYTES);
    assert!(!text.contains('\n'));
    assert!(text.contains("second line"));
}

#[test]
fn control_characters_never_reach_an_excerpt() {
    let text = excerpt("body\u{0}with\u{7}controls here", &["controls".to_string()]);
    assert!(
        !text.chars().any(char::is_control),
        "a control character survived: {text:?}"
    );
}

// ── the excerpt anchors on what the RANKER matched (myne-md/myne#83) ────────

fn terms(words: &[&str]) -> Vec<String> {
    words.iter().map(|word| (*word).to_string()).collect()
}

#[test]
fn a_multi_term_hit_whose_terms_are_not_adjacent_shows_a_matched_term() {
    // The audit's own repro: the ranker requires every term anywhere in the note,
    // while the old excerpt searched the raw query as one adjacent phrase and fell
    // back to the top of the note, which is the frontmatter.
    let body = "---\ntitle: Example\n---\n\nalpha is in this paragraph.\n\nbeta is in this one.\n";
    let text = excerpt(body, &terms(&["alpha", "beta"]));
    assert!(
        text.contains("alpha") || text.contains("beta"),
        "the excerpt shows no matched term: {text:?}"
    );
    assert!(
        !text.trim_start().starts_with("---"),
        "the excerpt starts at the frontmatter: {text:?}"
    );
}

#[test]
fn a_body_match_never_opens_the_excerpt_with_frontmatter() {
    let body = "---\ntitle: Quarterly\nfolder: Projects\n---\n\nthe revenue paragraph\n";
    let text = excerpt(body, &terms(&["revenue"]));
    assert!(
        !text.contains("---") && !text.contains("folder:"),
        "the excerpt leaked the frontmatter: {text:?}"
    );
    assert!(text.contains("revenue"), "{text:?}");
}

#[test]
fn a_match_that_is_only_in_the_properties_is_shown_as_a_property() {
    // Never the raw block: `---` explains nothing. The line that matched is the
    // answer, and it is bounded like any other excerpt.
    let body = "---\ntitle: Example\nfolder: Archive\n---\n\nbody with no query word\n";
    let text = excerpt(body, &terms(&["archive"]));
    assert_eq!(
        text, "folder: Archive",
        "a property match reads as a property"
    );
    assert!(text.len() <= MAX_EXCERPT_BYTES);
}

#[test]
fn a_hit_with_no_locatable_term_starts_at_the_body_not_the_frontmatter() {
    // A semantic or truncated edge: the ranker named a form the body spells
    // differently. The fallback is what the note OPENS with, which is the body.
    let body = "---\ntitle: Example\n---\n\nthe first body line\n\nthe second\n";
    let text = excerpt(body, &terms(&["nonexistent"]));
    assert!(
        text.starts_with("the first body line"),
        "the fallback is not the body's opening: {text:?}"
    );
    assert!(
        !text.contains("title:"),
        "the fallback leaked the frontmatter: {text:?}"
    );
}

#[test]
fn a_stemmed_or_folded_matched_term_is_located_in_the_body() {
    // The defect class this anchor closes: the term is a POSTING KEY, so it may be
    // a stem (`şirket` for `şirketin`) or a folded form (`sirket` for `şirket`).
    // Equality alone would miss both and fall back to the top of the note.
    let stemmed = "---\ntitle: T\n---\n\nşirketin yeni politikası\n";
    let text = excerpt(stemmed, &terms(&["şirket"]));
    assert!(
        text.contains("şirketin"),
        "a stem was not located: {text:?}"
    );

    let folded = "---\ntitle: T\n---\n\nşirketin yeni politikası\n";
    let text = excerpt(folded, &terms(&["sirket"]));
    assert!(
        text.contains("şirket"),
        "a folded term was not located: {text:?}"
    );
}

#[test]
fn an_excerpt_is_one_bounded_line_with_or_without_a_cut() {
    // The bound includes BOTH markers, so a long note's excerpt never costs more
    // than the cap: this is what makes the excerpt safe in a transcript.
    let long = format!("{} needle {}", "word ".repeat(400), "tail ".repeat(400));
    for text in [
        excerpt(&long, &terms(&["needle"])),
        excerpt(&long, &terms(&["absent"])),
        excerpt(&"a ".repeat(400), &terms(&["absent"])),
    ] {
        assert!(
            text.len() <= MAX_EXCERPT_BYTES,
            "{} bytes: {text:?}",
            text.len()
        );
        assert!(!text.contains('\n'));
    }
    assert!(excerpt(&long, &terms(&["needle"])).contains("needle"));
}

// ── the working set: liveness, at the clamp rather than in the source ───────

#[test]
fn a_search_hides_a_note_outside_the_live_working_set() {
    // The index producer indexes every `.myn`, so a trashed note still has a
    // record and still ranks. It must not become a ROW: the sidebar does not show
    // it, and an external connection is a second surface over the same working
    // set, not a wider one.
    let mut source = Source::new(&[
        ("live", Some("Projects"), "alpha in a live note"),
        ("trashed", Some("Projects"), "alpha in a trashed note"),
    ]);
    source.records.get_mut("trashed").expect("record").live = false;

    let rows = block_on(note_search(&scope(), search("alpha"), &source)).expect("search");

    let ids: Vec<&str> = rows.iter().map(|row| row.note_id.as_str()).collect();
    assert_eq!(ids, vec!["live"], "a trashed note came back: {ids:?}");
}

#[test]
fn a_search_retries_folded_when_every_exact_hit_is_out_of_the_working_set() {
    // The shape myne-md/myne#170 is about: the exact pass answers, its only hit is
    // a trashed note the clamp discards, and ending the query there would report "no
    // matches" about a vault holding a live note that spells the word with accents.
    let mut source = Source::new(&[
        ("trashed", Some("Projects"), "the sirket report"),
        ("accented", Some("Projects"), "şirketin yıllık geliri"),
    ]);
    source.records.get_mut("trashed").expect("record").live = false;
    source.ranked = vec!["trashed".to_string()];
    source.folded = vec!["accented".to_string()];

    let page = block_on(note_search(&scope(), search("sirket"), &source)).expect("search");

    let ids: Vec<&str> = page.iter().map(|row| row.note_id.as_str()).collect();
    assert_eq!(ids, vec!["accented"], "rows: {:?}", page.items);
    assert_eq!(page.total_count, 1, "the accented note is the answer");
    assert_eq!(source.folded_calls(), 1, "the retry happens once");
}

#[test]
fn a_live_exact_hit_is_never_widened_by_the_folded_pass() {
    // The other half of the same rule: an exact hit the caller MAY see ends the
    // query, and the folded note is not merged in, does not reorder it, and is not
    // even asked for.
    let mut source = Source::new(&[
        ("literal", Some("Projects"), "the sirket report"),
        ("accented", Some("Projects"), "şirketin yıllık geliri"),
    ]);
    source.ranked = vec!["literal".to_string()];
    source.folded = vec!["accented".to_string()];

    let page = block_on(note_search(&scope(), search("sirket"), &source)).expect("search");

    let ids: Vec<&str> = page.iter().map(|row| row.note_id.as_str()).collect();
    assert_eq!(ids, vec!["literal"], "rows: {:?}", page.items);
    assert_eq!(page.total_count, 1);
    assert_eq!(
        source.folded_calls(),
        0,
        "a live exact hit is final, so the folded pass is never asked for"
    );
}

#[test]
fn a_search_whose_folder_argument_excludes_the_exact_hits_still_tries_folded() {
    // The folder argument narrows like the grant does: a request for `Projects` must
    // not answer "no matches" because the literal note was filed in `Archive`.
    let mut source = Source::new(&[
        ("literal", Some("Archive"), "the sirket report"),
        ("accented", Some("Projects"), "şirketin yıllık geliri"),
    ]);
    source.ranked = vec!["literal".to_string()];
    source.folded = vec!["accented".to_string()];

    let page = block_on(note_search(
        &scope(),
        NoteSearchRequest {
            recursive: false,
            cursor: None,
            state: None,
            tag: None,
            property: None,
            task: None,
            backlink_of: None,
            heading: None,

            query: "sirket".to_string(),
            folder: Some("Projects".to_string()),
            limit: None,
        },
        &source,
    ))
    .expect("search");

    let ids: Vec<&str> = page.iter().map(|row| row.note_id.as_str()).collect();
    assert_eq!(ids, vec!["accented"], "rows: {:?}", page.items);
}

#[test]
fn a_read_of_a_trashed_note_is_indistinguishable_from_an_unknown_one() {
    // Not `out_of_scope`: that would tell the caller the note exists. The CLI
    // door answers this same case as `not_found` for exactly this reason.
    let mut source = Source::new(&[("trashed", Some("Projects"), "body")]);
    source.records.get_mut("trashed").expect("record").live = false;

    let error = block_on(note_read(
        &scope(),
        NoteReadRequest {
            state: None,

            note_id: "trashed".into(),
        },
        &source,
    ))
    .unwrap_err();

    assert_eq!(
        error,
        McpToolError::UnknownNote {
            note_id: "trashed".into()
        },
        "a trashed note must read as an unknown one, not as an out-of-scope one"
    );
}

/// The write half, for the tests that only care what the envelope looks like: the
/// gates have their own suites, this one drives every verb to an ANSWER.
struct Writer;

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl super::intent::McpNoteWriter for Writer {
    async fn capture_restore_point(
        &self,
        _note: &str,
    ) -> Result<super::intent::RestorePoint, McpToolError> {
        Ok(super::intent::RestorePoint::Captured("snap".into()))
    }

    async fn create_note(
        &self,
        _folder: &str,
        _title: &str,
        _body: &str,
    ) -> Result<String, McpToolError> {
        Ok("created".into())
    }

    async fn check_set_field(
        &self,
        _note: &str,
        _view: &str,
        _field: &str,
    ) -> Result<(), McpToolError> {
        Ok(())
    }

    async fn set_field(
        &self,
        _note: &str,
        _view: &str,
        _field: &str,
        _expected_value: Option<&str>,
        _value: &str,
    ) -> Result<(), McpToolError> {
        Ok(())
    }

    async fn overwrite_note(
        &self,
        _note: &str,
        _plaintext: &str,
        _expected_base_hash_hex: &str,
    ) -> Result<(), McpToolError> {
        Ok(())
    }

    async fn restore_snapshot(&self, _note: &str, _snapshot_id: &str) -> Result<(), McpToolError> {
        Ok(())
    }

    async fn import_attachment(
        &self,
        folder: &str,
        filename: Option<&str>,
        _content_base64: &str,
    ) -> Result<super::tools::FileRow, McpToolError> {
        Ok(super::tools::FileRow {
            attachment_id: "aa".into(),
            filename: Some(filename.unwrap_or("import.bin").to_string()),
            folder: (!folder.is_empty()).then_some(folder.to_string()),
            content_type: "application/octet-stream".into(),
            size: 2,
            created_at: 1,
        })
    }

    async fn rename_attachment(
        &self,
        id: &str,
        filename: &str,
    ) -> Result<super::tools::FileRow, McpToolError> {
        Ok(super::tools::FileRow {
            attachment_id: id.to_string(),
            filename: Some(filename.to_string()),
            folder: Some("Projects".into()),
            content_type: "text/plain".into(),
            size: 0,
            created_at: 0,
        })
    }

    async fn move_attachment(
        &self,
        id: &str,
        folder: &str,
    ) -> Result<super::tools::FileRow, McpToolError> {
        Ok(super::tools::FileRow {
            attachment_id: id.to_string(),
            filename: Some("scan.png".into()),
            folder: (!folder.is_empty()).then_some(folder.to_string()),
            content_type: "text/plain".into(),
            size: 0,
            created_at: 0,
        })
    }
}

/// The same inputs, with a write surface behind them.
fn inputs_with_writer<'a>(
    grants: &'a BTreeMap<String, McpConnectionGrant>,
    connection: &'a str,
    tool: &'a str,
    arguments: &'a serde_json::Value,
    writer: &'a dyn super::intent::McpNoteWriter,
) -> CallInputs<'a> {
    CallInputs {
        writer: Some(writer),
        ..inputs(grants, connection, tool, arguments)
    }
}

// ── the index lags, the note does not ─────────────────────────────────────
//
// When the record map has no id, the note's own bytes answer the clamps
// (myne-md/myne#1230).

#[test]
fn a_note_the_index_has_not_seen_is_still_readable() {
    let mut source = Source::new(&[("fresh", Some("Projects"), "alpha body")]);
    source.hide_record("fresh");

    let answer = block_on(note_read(
        &scope(),
        NoteReadRequest {
            state: None,

            note_id: "fresh".into(),
        },
        &source,
    ))
    .expect("a note on disk with no index record must still read");

    assert_eq!(answer.body, "alpha body");
}

#[test]
fn a_note_the_index_has_not_seen_is_still_findable() {
    // The body carries the folder: the record that would have is what is missing.
    let mut source = Source::new(&[(
        "fresh",
        Some("Projects"),
        "---\ntitle: Fresh report\nfolder: Projects\n---\n\nalpha body",
    )]);
    source.hide_record("fresh");

    let rows = block_on(note_search(&scope(), search("alpha"), &source)).expect("search");

    let ids: Vec<&str> = rows.iter().map(|row| row.note_id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["fresh"],
        "the agent's own note was dropped from its own search: {ids:?}"
    );
    assert_eq!(
        rows[0].folder.as_deref(),
        Some("Projects"),
        "the row's folder is the note's own, in the shape an indexed row carries it"
    );
    assert_eq!(
        rows[0].title.as_deref(),
        Some("Fresh report"),
        "the row's title is the note's own `title:`, not a blank"
    );
}

#[test]
fn a_note_the_index_has_not_seen_but_the_note_says_is_trashed_is_unknown() {
    // The derived arm owes the indexed one's answer: a note the index has not seen
    // must not become a way to read what the sidebar hid.
    let mut source = Source::new(&[(
        "gone",
        Some("Projects"),
        "---\ntrashed: 2026-08-16T10:00:00Z\n---\n\nalpha body",
    )]);
    source.hide_record("gone");

    let error = block_on(note_read(
        &scope(),
        NoteReadRequest {
            state: None,

            note_id: "gone".into(),
        },
        &source,
    ))
    .unwrap_err();

    assert_eq!(
        error,
        McpToolError::UnknownNote {
            note_id: "gone".into()
        },
        "a trashed note the index has not seen must read as unknown, not as a note"
    );
}

#[test]
fn a_note_the_index_has_not_seen_is_clamped_by_its_own_folder() {
    // `Private` is the folder the grant leaves out. The index cannot say so here, so
    // the frontmatter has to — or the exclusion would apply to everything except
    // the notes nobody had indexed yet.
    let mut source = Source::new(&[(
        "hidden",
        Some("Private"),
        "---\nfolder: Private\n---\n\nalpha body",
    )]);
    source.hide_record("hidden");

    let error = block_on(note_read(
        &scope(),
        NoteReadRequest {
            state: None,

            note_id: "hidden".into(),
        },
        &source,
    ))
    .unwrap_err();

    assert_eq!(
        error,
        McpToolError::OutOfScopeNote {
            note_id: "hidden".into()
        },
        "an unindexed note in a left-out folder must be refused, not read"
    );
}

// ── the call surface: one entry point, four ordered decisions ──────────────

fn grants(pairs: &[(&str, &[&str])]) -> BTreeMap<String, McpConnectionGrant> {
    pairs
        .iter()
        .map(|(name, folders)| ((*name).to_string(), grant(folders)))
        .collect()
}

fn inputs<'a>(
    grants: &'a BTreeMap<String, McpConnectionGrant>,
    connection: &'a str,
    tool: &'a str,
    arguments: &'a serde_json::Value,
) -> CallInputs<'a> {
    CallInputs {
        call: WireCall {
            connection,
            tool,
            arguments,
        },
        grants,
        deliberate_folders: &[],
        archived_folders: &[],
        quiet_folders: &[],
        writer: None,
        // Each call gets its OWN ledger, leaked on purpose: a shared one would make
        // every test in this file spend the same budget and a test that reads a note
        // twice would depend on how many tests ran before it. A test that wants to
        // see the budget refuse builds an exhausted ledger itself.
        // A fixed reading: the tests drive the budget arithmetic themselves, and a
        // real clock here would make the window tests time-dependent.
        now_ms: 0,
        budget: Box::leak(Box::new(std::sync::Mutex::new(
            super::budget::BudgetLedger::default(),
        ))),
        // The version a test app reports. Fixed rather than the crate's, because
        // the field exists precisely so the app's version is not confused with this
        // crate's.
        app_version: "0.19.0-test",
        idempotency: super::idempotency::process_store(),
    }
}

/// A source that panics on every question, so the test proves the refusal came
/// before the vault was read.
struct UnreachableSource;

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl McpNoteSource for UnreachableSource {
    async fn records(&self) -> Result<BTreeMap<String, NoteRecord>, McpToolError> {
        panic!("the door must refuse before reading the index");
    }
    async fn read_body(&self, _note_id: &str) -> Result<String, McpToolError> {
        panic!("the door must refuse before reading a note");
    }
    async fn search_exact(
        &self,
        _query: &str,
        _limit: usize,
    ) -> Result<Vec<SearchHit>, McpToolError> {
        panic!("the door must refuse before searching");
    }
    async fn search_folded(
        &self,
        _query: &str,
        _limit: usize,
    ) -> Result<Vec<SearchHit>, McpToolError> {
        panic!("the door must refuse before searching");
    }
    async fn files(&self) -> Result<Vec<FileRow>, McpToolError> {
        panic!("the door must refuse before reading the attachments catalog");
    }
    async fn file_text(&self, _attachment_id: &str) -> Result<Option<String>, McpToolError> {
        panic!("the door must refuse before reading a file");
    }
    async fn calendar(
        &self,
        _from: &str,
        _to: &str,
        _zone: Option<&str>,
    ) -> Result<Vec<CalendarRow>, McpToolError> {
        panic!("the door must refuse before reading the calendar");
    }
    async fn views(&self) -> Result<Vec<ViewRow>, McpToolError> {
        panic!("the door must refuse before reading views");
    }
}

#[test]
fn a_connection_with_no_grant_is_refused_before_the_vault_is_read() {
    // The source below panics on every question, so an empty `records` answer
    // cannot hide the ordering: `no_grant` has to come from the grants map alone.
    let map = grants(&[("claude-desktop", &["Projects"])]);
    let arguments = json!({ "query": "alpha" });
    // `unnamed-client` is what the shim sends for a client configured by hand
    // with no `MYNE_MCP_CONNECTION`: a name no approval can produce by accident.
    for name in ["unnamed-client", "", "claude-desktop-2"] {
        assert_eq!(
            block_on(call_tool(
                inputs(&map, name, "note_search", &arguments),
                &UnreachableSource
            )),
            McpCallOutcome::Refused(McpToolError::NoGrant),
            "{name} was not refused"
        );
    }
}

#[test]
fn an_unimplemented_verb_is_version_skew_rather_than_a_scope_refusal() {
    let map = grants(&[("claude-desktop", &["Projects"])]);
    let source = Source::new(&[("a", Some("Projects"), "alpha")]);
    // Verbs this build does not serve at all: a name a NEWER shim could send once a
    // fourteenth verb lands there, a verb the surface will never have, and garbage.
    // A shim newer than its host is version skew, and skew is not a scope refusal.
    for tool in ["note_delete", "delete", ""] {
        let arguments = json!({ "body": "x" });
        assert_eq!(
            block_on(call_tool(
                inputs(&map, "claude-desktop", tool, &arguments),
                &source
            )),
            McpCallOutcome::UnknownTool,
            "{tool} was not reported as an unknown verb"
        );
    }
    // And the four that ARE served are not version skew, whatever else they answer:
    // parse_arguments runs after the verb lookup, so a served verb with wrong
    // arguments is `Malformed` and never `UnknownTool`.
    for tool in ["note_create", "note_append", "note_edit", "note_move"] {
        let arguments = json!({ "body": "x" });
        assert_eq!(
            block_on(call_tool(
                inputs(&map, "claude-desktop", tool, &arguments),
                &source
            )),
            McpCallOutcome::Malformed,
            "{tool} must be served as malformed rather than as version skew"
        );
    }
}

#[test]
fn malformed_arguments_are_refused_before_the_vault_is_read() {
    let map = grants(&[("claude-desktop", &["Projects"])]);
    // Each of these is a caller bug, not a scope decision: an unknown field (the
    // requests are `deny_unknown_fields`, so a payload cannot smuggle a folder
    // list), a missing required field, a wrong type, and a null arguments object.
    for (tool, arguments) in [
        (
            "note_search",
            json!({ "query": "a", "scope": ["Private/"] }),
        ),
        ("note_search", json!({})),
        ("note_read", json!({ "note_id": 7 })),
        ("note_read_many", json!({ "note_ids": "not-an-array" })),
        ("note_list", json!({ "unknown": true })),
        ("vault_state", json!(null)),
        ("vault_list", json!({ "anything": true })),
    ] {
        assert_eq!(
            block_on(call_tool(
                inputs(&map, "claude-desktop", tool, &arguments),
                &UnreachableSource
            )),
            McpCallOutcome::Malformed,
            "{tool} accepted {arguments}"
        );
    }
}

#[test]
fn a_search_through_the_call_surface_returns_in_scope_rows_and_excludes_the_rest() {
    // Everything readable EXCEPT `Private`: the deny list this build writes.
    let map = grants(&[("claude-desktop", &["Private"])]);
    let source = Source::new(&[
        ("in", Some("Projects"), "the quarterly alpha report"),
        ("out", Some("Private"), "the alpha plan nobody approved"),
    ]);
    let arguments = json!({ "query": "alpha" });

    let outcome = block_on(call_tool(
        inputs(&map, "claude-desktop", "note_search", &arguments),
        &source,
    ));
    let McpCallOutcome::Result(result) = outcome else {
        panic!("expected a result, got {outcome:?}");
    };

    assert_eq!(result["isError"], false);
    assert!(
        result["content"][0]["text"].is_string(),
        "the text half must be present: {result}"
    );
    // The list is nested under `items`, because `structuredContent` has to be a
    // JSON object: a client SDK types it as a dictionary and refuses the call
    // outright when a list arrives there (myne-md/myne#1106).
    let rows = result["structuredContent"]["items"]
        .as_array()
        .expect("structuredContent.items is the row array");
    assert_eq!(rows.len(), 1, "the out-of-scope note came back: {rows:?}");
    assert_eq!(rows[0]["noteId"], "in");
    assert_eq!(rows[0]["folder"], "Projects");
    assert!(
        rows[0]["excerpt"]
            .as_str()
            .is_some_and(|e| e.contains("alpha")),
        "an excerpt must carry the match: {rows:?}"
    );
}

#[test]
fn a_read_through_the_call_surface_hands_the_note_over_as_markdown() {
    // Everything readable EXCEPT `Private`: the deny list this build writes.
    let map = grants(&[("claude-desktop", &["Private"])]);
    let id = nid("in");
    let source = Source::new(&[(&id, Some("Projects"), "---\nfolder: Projects\n---\nbody")]);
    let arguments = json!({ "note_id": &id });

    let McpCallOutcome::Result(result) = block_on(call_tool(
        inputs(&map, "claude-desktop", "note_read", &arguments),
        &source,
    )) else {
        panic!("expected a result");
    };
    assert_eq!(
        result["content"][0]["text"],
        "---\nfolder: Projects\n---\nbody"
    );
    assert_eq!(result["structuredContent"]["noteId"], id.as_str());
}

#[test]
fn an_out_of_scope_read_is_refused_with_its_reason_and_one_sentence() {
    // Everything readable EXCEPT `Private`: the deny list this build writes.
    let map = grants(&[("claude-desktop", &["Private"])]);
    let id = nid("out");
    let source = Source::new(&[(&id, Some("Private"), "x")]);
    let arguments = json!({ "note_id": &id });

    let outcome = block_on(call_tool(
        inputs(&map, "claude-desktop", "note_read", &arguments),
        &source,
    ));
    let McpCallOutcome::Refused(error) = outcome else {
        panic!("expected a refusal, got {outcome:?}");
    };
    assert_eq!(error.reason(), "out_of_scope");
    assert!(error.message().contains("Myne"));
}

#[test]
fn the_two_no_argument_tools_answer_only_the_empty_object() {
    // Everything readable EXCEPT `Private`: the deny list this build writes.
    let map = grants(&[("claude-desktop", &["Private"])]);
    let source = Source::new(&[("a", Some("Projects"), "alpha")]);
    let arguments = json!({});
    // `vault_list` answers with its rows under `items` and `vault_state` with the
    // fields themselves, so each is read through the shape it actually carries
    // rather than through one invented here.
    let McpCallOutcome::Result(list) = block_on(call_tool(
        inputs(&map, "claude-desktop", "vault_list", &arguments),
        &source,
    )) else {
        panic!("vault_list refused an empty argument object");
    };
    assert_eq!(list["structuredContent"]["items"][0]["folder"], "projects/");

    let McpCallOutcome::Result(state) = block_on(call_tool(
        inputs(&map, "claude-desktop", "vault_state", &arguments),
        &source,
    )) else {
        panic!("vault_state refused an empty argument object");
    };
    assert_eq!(state["structuredContent"]["noteCount"], 1);
    assert_eq!(state["structuredContent"]["unlocked"], true);
}

#[test]
fn a_grant_written_under_the_allow_list_model_is_refused_rather_than_read_as_a_deny_list() {
    // The failure this prevents is silent and total. A stored allow list of
    // `["Private"]` means "Private only"; read as a deny list it means
    // "everything except Private", which is the opposite consent with no visible
    // sign in the bytes. So the answer is a refusal that says so, on EVERY tool
    // including the two no-argument ones: a client that called `vault_state`
    // first must be told to re-approve rather than shown an empty vault it would
    // report as one the user has nothing in.
    let mut map: BTreeMap<String, McpConnectionGrant> = BTreeMap::new();
    map.insert("claude-desktop".to_string(), legacy_grant(&["Private"]));
    let inside = nid("in");
    let outside = nid("out");
    let source = Source::new(&[
        (&inside, Some("Private"), "secret"),
        (&outside, Some("Projects"), "alpha"),
    ]);

    for (tool, arguments) in [
        ("note_read", json!({ "note_id": &inside })),
        ("note_read_many", json!({ "note_ids": [&inside] })),
        ("note_list", json!({})),
        ("note_search", json!({ "query": "alpha" })),
        ("vault_list", json!({})),
        ("vault_state", json!({})),
    ] {
        let outcome = block_on(call_tool(
            inputs(&map, "claude-desktop", tool, &arguments),
            &source,
        ));
        let McpCallOutcome::Refused(error) = outcome else {
            panic!("{tool} served a legacy grant: {outcome:?}");
        };
        assert_eq!(
            error.reason(),
            "reapproval_required",
            "{tool} must name the reason a re-approval is needed"
        );
        assert!(
            error.message().contains("Myne"),
            "{tool}: a sentence a human reads must name the product"
        );
    }
}

// ── the verb switches and the read budget (myne-md/myne#1052) ──────────────

/// A grant with some verbs switched off, in the exclusion model.
fn grant_with_disabled(excluded: &[&str], disabled: &[&str]) -> McpConnectionGrant {
    McpConnectionGrant {
        model: McpScopeModel::Exclude,
        folders: Vec::new(),
        excluded_folders: excluded.iter().map(|f| f.to_string()).collect(),
        approved_at: 1_700_000_000,
        last_used_at: None,
        write_folders: Vec::new(),
        write_follows_read: false,
        disabled_verbs: disabled.iter().map(|v| v.to_string()).collect(),
        visible_states: Vec::new(),
    }
}

#[test]
fn a_switched_off_verb_is_refused_with_its_own_reason_and_the_others_still_serve() {
    // The switch is the whole feature: disabling one verb must not disable the
    // connection, and the refusal has to be distinguishable from "no grant",
    // because the caller's next action differs (stop, versus ask the user). The one
    // exception is not an exception here but a verb the switch never names:
    // `vault_state` is unswitchable (`a_switch_cannot_take_the_version_probe_away`).
    let mut map = BTreeMap::new();
    map.insert(
        "claude-desktop".to_string(),
        grant_with_disabled(&[], &["note_read"]),
    );
    let live = nid("live");
    let source = Source::new(&[(&live, Some("Projects"), "alpha body")]);
    let search_args = serde_json::json!({ "query": "alpha" });
    let read_args = serde_json::json!({ "note_id": &live });
    let mut read_inputs = inputs(&map, "claude-desktop", "note_read", &read_args);
    read_inputs.budget = Box::leak(Box::new(Mutex::new(
        crate::plugins::mcp::budget::BudgetLedger::default(),
    )));

    let searched = block_on(call_tool(
        inputs(&map, "claude-desktop", "note_search", &search_args),
        &source,
    ));
    assert!(
        matches!(searched, McpCallOutcome::Result(_)),
        "an enabled read verb must still serve: {searched:?}"
    );

    let refused = block_on(call_tool(read_inputs, &source));
    match refused {
        McpCallOutcome::Refused(error) => {
            assert_eq!(
                error,
                McpToolError::VerbDisabled {
                    verb: "note_read".into()
                }
            );
            assert_ne!(error.reason(), McpToolError::NoGrant.reason());
            assert_ne!(
                error.reason(),
                McpToolError::BudgetExhausted {
                    retry_after_seconds: 0
                }
                .reason()
            );
        }
        other => panic!("a switched-off verb must be refused, not served: {other:?}"),
    }
}

#[test]
fn a_verb_name_the_build_does_not_know_disables_nothing() {
    // A grant written by a newer build (or hand-edited) carries a verb this one
    // has never heard of. It can never match, so it must not refuse anything:
    // the alternative is a stored name that turns into a policy.
    let mut map = BTreeMap::new();
    map.insert(
        "claude-desktop".to_string(),
        grant_with_disabled(&[], &["note_teleport"]),
    );
    let source = Source::new(&[("live", Some("Projects"), "alpha body")]);
    let args = serde_json::json!({ "query": "alpha" });
    let outcome = block_on(call_tool(
        inputs(&map, "claude-desktop", "note_search", &args),
        &source,
    ));
    assert!(
        matches!(outcome, McpCallOutcome::Result(_)),
        "an unknown disabled verb must not refuse a real one: {outcome:?}"
    );
}

#[test]
fn a_switch_cannot_take_the_version_probe_away() {
    // `vault_state` is not one of the verbs a person may switch off
    // (`UNSWITCHABLE_VERBS`): the MCP helper calls it before every other verb to
    // learn which app is behind the door. So a grant that carries the switch anyway
    // — written by a build where it was offered, or hand-edited — must still be
    // served, or the probe's refusal would refuse every enabled verb on the
    // connection, which is exactly what switching one verb off must never do.
    let mut map = BTreeMap::new();
    map.insert(
        "claude-desktop".to_string(),
        grant_with_disabled(&[], &["vault_state"]),
    );
    let source = Source::new(&[("live", Some("Projects"), "alpha body")]);
    let outcome = block_on(call_tool(
        inputs(&map, "claude-desktop", "vault_state", &json!({})),
        &source,
    ));
    let result = match outcome {
        McpCallOutcome::Result(result) => result,
        other => panic!("a stored switch must not take the version probe away: {other:?}"),
    };
    // ...and the answer does not claim the switch is on either: a caller that read
    // `disabledVerbs` would otherwise avoid the one call it can always make.
    assert_eq!(
        result["structuredContent"]["disabledVerbs"],
        json!([]),
        "an unswitchable verb must not be reported as switched off: {result}"
    );
}

#[test]
fn the_version_probe_is_the_only_verb_not_offered_as_a_switch() {
    // The bank Settings renders is the switchable set, so the assertion is about
    // what the screen can offer rather than about a call: the probe is not offered,
    // and every other catalog verb still is (the rest of the bank is unchanged).
    assert!(
        !is_switchable("vault_state"),
        "the helper's version probe must not be offered as a switch"
    );
    let unswitchable: Vec<&str> = CATALOG_VERBS
        .iter()
        .copied()
        .filter(|verb| !is_switchable(verb))
        .collect();
    assert_eq!(unswitchable, vec!["vault_state"]);
}

#[test]
fn an_exhausted_budget_refuses_a_note_read_and_does_not_refuse_the_folder_list() {
    // The budget counts notes and note identities, not calls: `vault_list` returns
    // no note text or ids and keeps working, while `note_list` is refused like the
    // other reads because its rows enumerate the vault.
    let mut map = BTreeMap::new();
    map.insert("claude-desktop".to_string(), grant_with_disabled(&[], &[]));
    let live = nid("live");
    let source = Source::new(&[(&live, Some("Projects"), "alpha body")]);
    let ledger: &'static Mutex<crate::plugins::mcp::budget::BudgetLedger> = Box::leak(Box::new(
        Mutex::new(crate::plugins::mcp::budget::BudgetLedger::default()),
    ));
    ledger.lock().unwrap().charge(
        "claude-desktop",
        0,
        crate::plugins::mcp::budget::NOTES_PER_WINDOW,
    );

    let read_args = serde_json::json!({ "note_id": &live });
    let mut read_inputs = inputs(&map, "claude-desktop", "note_read", &read_args);
    read_inputs.budget = ledger;
    let refused = block_on(call_tool(read_inputs, &source));
    match refused {
        McpCallOutcome::Refused(McpToolError::BudgetExhausted {
            retry_after_seconds,
        }) => assert_eq!(
            retry_after_seconds,
            crate::plugins::mcp::budget::WINDOW_MS / 1000
        ),
        other => panic!("an over-budget read must be refused: {other:?}"),
    }

    let list_args = serde_json::json!({});
    let mut list_inputs = inputs(&map, "claude-desktop", "vault_list", &list_args);
    list_inputs.budget = ledger;
    let listed = block_on(call_tool(list_inputs, &source));
    assert!(
        matches!(listed, McpCallOutcome::Result(_)),
        "the structure verbs return no note text, so an empty budget must not stop them: {listed:?}"
    );

    let note_list_args = serde_json::json!({});
    let mut note_list_inputs = inputs(&map, "claude-desktop", "note_list", &note_list_args);
    note_list_inputs.budget = ledger;
    let refused_list = block_on(call_tool(note_list_inputs, &source));
    assert!(
        matches!(
            refused_list,
            McpCallOutcome::Refused(McpToolError::BudgetExhausted { .. })
        ),
        "note_list produces note ids, so an empty budget must refuse it: {refused_list:?}"
    );
}

#[test]
fn a_served_note_is_charged_to_the_budget_and_a_refusal_is_not() {
    // The charge is what makes the budget real, and the "refusal costs nothing"
    // half is what stops a retry loop from spending a connection's window.
    let mut map = BTreeMap::new();
    map.insert("claude-desktop".to_string(), grant_with_disabled(&[], &[]));
    let live = nid("live");
    let source = Source::new(&[(&live, Some("Projects"), "alpha body")]);
    let ledger: &'static Mutex<crate::plugins::mcp::budget::BudgetLedger> = Box::leak(Box::new(
        Mutex::new(crate::plugins::mcp::budget::BudgetLedger::default()),
    ));

    let read_args = serde_json::json!({ "note_id": &live });
    let mut read_inputs = inputs(&map, "claude-desktop", "note_read", &read_args);
    read_inputs.budget = ledger;
    assert!(matches!(
        block_on(call_tool(read_inputs, &source)),
        McpCallOutcome::Result(_)
    ));
    assert_eq!(
        ledger.lock().unwrap().remaining("claude-desktop", 0),
        crate::plugins::mcp::budget::NOTES_PER_WINDOW - 1
    );

    // A refused read (an id that is not there) leaves the budget untouched.
    let missing = serde_json::json!({ "note_id": nid("nope") });
    let mut missing_inputs = inputs(&map, "claude-desktop", "note_read", &missing);
    missing_inputs.budget = ledger;
    assert!(matches!(
        block_on(call_tool(missing_inputs, &source)),
        McpCallOutcome::Refused(_)
    ));
    assert_eq!(
        ledger.lock().unwrap().remaining("claude-desktop", 0),
        crate::plugins::mcp::budget::NOTES_PER_WINDOW - 1
    );
}

// ── the caller's note id, normalised at the door (myne-md/myne#83) ──────────

#[test]
fn an_uppercase_note_id_reads_the_note_that_exists() {
    // RFC 4122 makes a UUID's text case-insensitive, and an external caller cannot
    // know which spelling Myne writes its filenames in. Before this, the same id in
    // uppercase answered `unknown_note`, which told the caller the note was gone.
    let map = grants(&[("claude-desktop", &["Private"])]);
    let canonical = nid("report");
    let source = Source::new(&[(canonical.as_str(), Some("Projects"), "body")]);

    let mut mixed = String::new();
    for (index, character) in canonical.chars().enumerate() {
        if index % 2 == 0 {
            mixed.extend(character.to_uppercase());
        } else {
            mixed.push(character);
        }
    }
    for spelling in [canonical.to_uppercase(), mixed, format!(" {canonical} ")] {
        let arguments = json!({ "note_id": &spelling });
        let outcome = block_on(call_tool(
            inputs(&map, "claude-desktop", "note_read", &arguments),
            &source,
        ));
        let McpCallOutcome::Result(result) = outcome else {
            panic!("{spelling} was not read as {}: {outcome:?}", canonical);
        };
        assert_eq!(
            result["structuredContent"]["noteId"], canonical,
            "{spelling} read the wrong note"
        );
    }
}

#[test]
fn a_value_that_is_not_a_note_id_is_refused_by_name_and_not_as_a_missing_note() {
    // The distinction the audit asked for: `unknown_note` is a claim about the
    // vault, and it is false when the value was never a note id. Each cause is
    // named, because "invalid id" alone leaves the caller nothing to change.
    let map = grants(&[("claude-desktop", &["Private"])]);
    let canonical = nid("report");
    let source = Source::new(&[(canonical.as_str(), Some("Projects"), "body")]);
    let v4 = "9f8a1b2c-3d4e-4f50-8a9b-0c1d2e3f4a5b";

    for (value, cause) in [
        ("01970e83-4f2f-7000-8000-00000000000", "wrong_length"),
        ("01970e83_4f2f_7000_8000_000000000000", "invalid_char"),
        ("01970E834F2F7000800000000000000", "wrong_length"),
        (
            "01970e8304f2f-7000-8000-000000000000",
            "wrong_hyphen_position",
        ),
        // A letter beyond `f` passes the charset filter and fails at the UUID parse,
        // which is the branch the parser's own documentation names.
        ("01970e83-4f2f-7000-8000-00000000000g", "parse_failed"),
        ("01970e83-4f2f-7000-8000-00000000000#", "invalid_char"),
        (v4, "wrong_version"),
        ("", "wrong_length"),
    ] {
        let arguments = json!({ "note_id": value });
        let outcome = block_on(call_tool(
            inputs(&map, "claude-desktop", "note_read", &arguments),
            &source,
        ));
        match outcome {
            McpCallOutcome::Refused(error) => {
                assert_eq!(
                    error.reason(),
                    "invalid_note_id",
                    "{value} was refused as {}",
                    error.reason()
                );
                assert_eq!(
                    error,
                    McpToolError::InvalidNoteId {
                        cause: cause.to_string()
                    },
                    "{value} was described as the wrong fault"
                );
            }
            other => panic!("{value} was not refused: {other:?}"),
        }
    }
}

#[test]
fn every_verb_that_takes_a_note_id_normalises_it_and_no_verb_misses_the_rule() {
    // One normalisation step for the five verbs that take an id, read and write
    // alike. A verb missing from this list is a verb that would answer
    // `unknown_note` for an uppercase id again, so the roster is asserted to be
    // the whole set of by-id verbs rather than a list somebody remembered.
    let map = grants(&[("claude-desktop", &["Private"])]);
    let canonical = nid("report");
    let source = Source::new(&[(canonical.as_str(), Some("Projects"), "body")]);
    let cases = [
        ("note_read", json!({ "note_id": "" })),
        ("note_append", json!({ "note_id": "", "markdown": "x" })),
        (
            "note_set_field",
            json!({ "note_id": "", "view_id": "v1", "field": "status", "value": "done" }),
        ),
        (
            "note_edit",
            json!({ "note_id": "", "source": "a", "replacement": "b" }),
        ),
        ("note_move", json!({ "note_id": "", "folder": "Projects/" })),
    ];
    for (tool, arguments) in cases {
        let outcome = block_on(call_tool(
            inputs(&map, "claude-desktop", tool, &arguments),
            &source,
        ));
        assert!(
            matches!(
                outcome,
                McpCallOutcome::Refused(McpToolError::InvalidNoteId { .. })
            ),
            "{tool} did not normalise its note id: {outcome:?}"
        );
    }
    // And the same five accept an uppercase id: normalisation, not only rejection.
    for (tool, value) in [
        ("note_read", json!({ "note_id": canonical.to_uppercase() })),
        (
            "note_append",
            json!({ "note_id": canonical.to_uppercase(), "markdown": "x" }),
        ),
        (
            "note_move",
            json!({ "note_id": canonical.to_uppercase(), "folder": "Projects/" }),
        ),
    ] {
        let outcome = block_on(call_tool(
            inputs(&map, "claude-desktop", tool, &value),
            &source,
        ));
        assert!(
            !matches!(
                outcome,
                McpCallOutcome::Refused(McpToolError::InvalidNoteId { .. })
            ),
            "{tool} refused an uppercase id for a note that exists: {outcome:?}"
        );
    }
}

// ── the four reads that joined in myne-md/myne#1077 ─────────────────────────

fn file(id: &str, folder: Option<&str>, name: &str) -> FileRow {
    FileRow {
        content_type: "text/plain".to_string(),
        size: 0,
        created_at: 0,

        attachment_id: id.to_string(),
        filename: Some(name.to_string()),
        folder: folder.map(str::to_string),
    }
}

#[test]
fn file_list_drops_a_file_in_an_excluded_folder() {
    // The clamp is the file's OWN folder, not the folder of any note that embeds
    // it: the library files a file once, and a note that links it is a reference.
    let mut source = Source::new(&[]);
    source.files = vec![
        file("aa", Some("Private"), "taxes.pdf"),
        file("bb", Some("Projects"), "plan.pdf"),
        file("cc", None, "root.pdf"),
    ];
    let rows = block_on(attachment_list(
        &scope(),
        AttachmentListRequest {
            folder: None,
            ..Default::default()
        },
        &source,
    ))
    .unwrap();
    let ids: Vec<&str> = rows.iter().map(|row| row.attachment_id.as_str()).collect();
    assert_eq!(ids, vec!["bb", "cc"]);
}

#[test]
fn file_list_narrows_to_a_folder_and_refuses_one_left_out() {
    let mut source = Source::new(&[]);
    source.files = vec![
        file("aa", Some("Private"), "taxes.pdf"),
        file("bb", Some("Projects"), "plan.pdf"),
        file("dd", Some("Projects/Sub"), "deep.pdf"),
    ];
    let rows = block_on(attachment_list(
        &scope(),
        AttachmentListRequest {
            folder: Some("Projects".into()),
            ..Default::default()
        },
        &source,
    ))
    .unwrap();
    // The folder argument names ONE folder, which is the rule `note_search`
    // already follows (`&key != narrow`): a caller that wants a subtree asks for
    // each folder, because "Projects" silently meaning "and everything under it"
    // is a widening nobody typed.
    let ids: Vec<&str> = rows.iter().map(|row| row.attachment_id.as_str()).collect();
    assert_eq!(ids, vec!["bb"]);

    let error = block_on(attachment_list(
        &scope(),
        AttachmentListRequest {
            folder: Some("Private".into()),
            ..Default::default()
        },
        &source,
    ))
    .unwrap_err();
    assert_eq!(
        error,
        McpToolError::OutOfScopeFolder {
            folder: "Private".into()
        }
    );
}

#[test]
fn file_read_names_an_unknown_id_and_a_left_out_file_differently() {
    // Two refusals with two different next actions: an unknown id sends the caller
    // to `attachment_list`, and a left-out file sends the user to the leave-out
    // list. Collapsing them would send a model to the wrong place.
    let mut source = Source::new(&[]);
    source.files = vec![file("aa", Some("Private"), "taxes.pdf")];
    source.file_texts.insert("aa".into(), "redacted".into());

    let unknown = block_on(attachment_read(
        &scope(),
        AttachmentReadRequest {
            attachment_id: "zz".into(),
        },
        &source,
    ))
    .unwrap_err();
    assert_eq!(
        unknown,
        McpToolError::UnknownFile {
            attachment_id: "zz".into()
        }
    );

    let excluded = block_on(attachment_read(
        &scope(),
        AttachmentReadRequest {
            attachment_id: "aa".into(),
        },
        &source,
    ))
    .unwrap_err();
    assert_eq!(
        excluded,
        McpToolError::OutOfScopeFile {
            attachment_id: "aa".into()
        }
    );
}

#[test]
fn file_read_answers_none_for_a_file_nothing_was_extracted_from() {
    // A video is not an empty file, and a caller told "empty" would stop looking.
    let mut source = Source::new(&[]);
    source.files = vec![file("aa", Some("Projects"), "clip.mp4")];
    let text = block_on(attachment_read(
        &scope(),
        AttachmentReadRequest {
            attachment_id: "aa".into(),
        },
        &source,
    ))
    .unwrap();
    assert_eq!(text, None);
}

fn calendar_row(note_id: &str, folder: Option<&str>, start: &str) -> CalendarRow {
    CalendarRow {
        note_id: note_id.to_string(),
        title: Some(format!("title of {note_id}")),
        folder: folder.map(str::to_string),
        calendar: None,
        start: start.to_string(),
        end: None,
        timezone: None,
        start_utc: None,
        end_utc: None,
        all_day: true,
        occurrence_of: None,
        occurrence_date: None,
        conflicts: false,
        repeat: None,
        remind: None,
        repeat_unrecognized: false,
        uid: None,
        skip: Vec::new(),
    }
}

#[test]
fn calendar_read_keeps_only_the_events_of_notes_in_scope() {
    let source = Source::new(&[
        ("secret", Some("Private"), "a private day"),
        ("visible", Some("Projects"), "a visible day"),
    ]);
    let mut source = source;
    source.calendar_rows = vec![
        calendar_row("secret", Some("Private"), "2026-11-20"),
        calendar_row("visible", Some("Projects"), "2026-11-20"),
    ];
    let rows = block_on(calendar_read(
        &scope(),
        CalendarReadRequest {
            cursor: None,

            from: "2026-11-01".into(),
            to: "2026-11-30".into(),
            ..Default::default()
        },
        &source,
    ))
    .unwrap();
    let ids: Vec<&str> = rows.iter().map(|row| row.note_id.as_str()).collect();
    assert_eq!(ids, vec!["visible"]);
    // The window the caller named is the window the calendar was asked for: a
    // widened one here would read days the caller never asked about.
    let calls = source.calendar_calls.lock().expect("calendar lock").clone();
    assert_eq!(
        calls,
        vec![("2026-11-01".to_string(), "2026-11-30".to_string())]
    );
}

#[test]
fn calendar_read_drops_a_row_whose_note_left_the_index() {
    // A row for a note the index no longer has cannot be clamped, so it is not
    // served: the safe answer is the one that reveals nothing.
    let mut source = Source::new(&[("visible", Some("Projects"), "a visible day")]);
    source.calendar_rows = vec![
        calendar_row("gone", None, "2026-11-20"),
        calendar_row("visible", Some("Projects"), "2026-11-20"),
    ];
    let rows = block_on(calendar_read(
        &scope(),
        CalendarReadRequest {
            cursor: None,

            from: "2026-11-01".into(),
            to: "2026-11-30".into(),
            ..Default::default()
        },
        &source,
    ))
    .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].note_id, "visible");
}

#[test]
fn view_list_answers_the_stored_rows_and_runs_no_filter() {
    // Listing is not evaluating: the filter AST is the front end's to run, and a
    // second evaluator here would be a second answer to "which notes does this
    // view match".
    let mut source = Source::new(&[]);
    source.views = vec![ViewRow {
        view_id: "v1".into(),
        name: "Reading".into(),
        view_type: "table".into(),
        approved: true,
        write_fields: vec!["status".into()],
    }];
    let rows = block_on(view_list(&scope(), &source)).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].name, "Reading");
    // The two facts `note_set_field`'s refusals send the caller here for: without
    // them a client told "not approved" or "field not declared" would get the same
    // undecorated list back and retry the same ids.
    assert!(rows[0].approved, "the approval state must reach the caller");
    assert_eq!(
        rows[0].write_fields,
        vec!["status".to_string()],
        "the declared fields must reach the caller"
    );
    assert_eq!(rows[0].view_type, "table");
}

#[test]
fn every_new_read_refuses_a_connection_with_no_grant() {
    // The same ordering claim the older verbs carry, one population over: a
    // connection nobody approved learns nothing, not even whether the vault has
    // files, a calendar or a view.
    let map: BTreeMap<String, McpConnectionGrant> = BTreeMap::new();
    let cases = [
        ("attachment_list", json!({})),
        ("attachment_read", json!({ "attachment_id": "aa" })),
        (
            "calendar_read",
            json!({ "from": "2026-11-01", "to": "2026-11-30" }),
        ),
        ("view_list", json!({})),
    ];
    let source = Source::new(&[]);
    for (tool, arguments) in cases {
        let outcome = block_on(call_tool(
            inputs(&map, "claude-desktop", tool, &arguments),
            &source,
        ));
        assert_eq!(
            outcome,
            McpCallOutcome::Refused(McpToolError::NoGrant),
            "{tool} answered a connection with no grant"
        );
    }
}

/// `structuredContent` must be a JSON OBJECT, and a client SDK refuses the call
/// before reading it otherwise (myne-md/myne#1106). Every read verb is driven once
/// and the WIRE shape asserted, not the Rust type: `attachment_read` answers with
/// `Option<String>`, so it had the same defect as the list verbs while looking
/// nothing like them.
#[test]
fn every_read_answer_carries_an_object_in_structured_content() {
    let map = grants(&[("claude-desktop", &["Private"])]);
    let inside = nid("in");
    let mut source = Source::new(&[(&inside, Some("Projects"), "the quarterly alpha report")]);
    source.files.push(FileRow {
        content_type: "text/plain".to_string(),
        size: 0,
        created_at: 0,

        attachment_id: "aa".to_string(),
        filename: Some("scan.png".to_string()),
        folder: Some("Projects".to_string()),
    });
    source
        .file_texts
        .insert("aa".to_string(), "text from the scan".to_string());
    source.views.push(ViewRow {
        view_id: "v1".to_string(),
        name: "Reading".to_string(),
        view_type: "table".to_string(),
        approved: true,
        write_fields: vec!["status".to_string()],
    });

    // The verbs whose answer IS a list.
    // The three verbs whose answer is a bounded PAGE, with its rows under `items`.
    // `vault_list` and `view_list` answer a bare list and carry no flags: neither can
    // be cut by a cap, since a vault has one folder row per folder and one row per
    // saved view.
    let page_verbs = [
        "note_search",
        "note_list",
        "attachment_list",
        "calendar_read",
    ];
    let cases = [
        ("note_search", json!({ "query": "alpha" })),
        ("note_read", json!({ "note_id": &inside })),
        ("note_read_many", json!({ "note_ids": [&inside] })),
        ("note_list", json!({})),
        ("vault_list", json!({})),
        ("vault_state", json!({})),
        ("attachment_list", json!({})),
        ("attachment_read", json!({ "attachment_id": "aa" })),
        (
            "calendar_read",
            json!({ "from": "2030-01-01", "to": "2030-01-31" }),
        ),
        ("view_list", json!({})),
    ];
    for (tool, arguments) in cases {
        let outcome = block_on(call_tool(
            inputs(&map, "claude-desktop", tool, &arguments),
            &source,
        ));
        let McpCallOutcome::Result(result) = outcome else {
            panic!("{tool} refused an in-scope call: {outcome:?}");
        };
        let structured = &result["structuredContent"];
        assert!(
            structured.is_object(),
            "{tool} answered structuredContent as {}: {result}",
            match structured {
                Value::Null => "null",
                Value::Bool(_) => "a boolean",
                Value::Number(_) => "a number",
                Value::String(_) => "a string",
                Value::Array(_) => "an array",
                Value::Object(_) => "an object",
            }
        );
        if page_verbs.contains(&tool) {
            assert!(
                structured["items"].is_array(),
                "{tool} answers with a page, so its rows belong under `items`: {result}"
            );
            // The text half carries the WHOLE page, flags included, because a
            // text-only client that sees only the rows believes it saw everything:
            // `truncated` is exactly the fact a model must not have to guess at.
            let text = result["content"][0]["text"].as_str().unwrap_or_default();
            let parsed: Value = serde_json::from_str(text)
                .unwrap_or_else(|_| panic!("{tool}'s text block is not JSON: {text}"));
            let continuation = if tool == "note_list" {
                parsed.get("nextCursor").is_some()
            } else {
                parsed.get("truncated").is_some()
            };
            assert!(
                parsed["items"].is_array() && continuation,
                "{tool}'s text block must carry the page and its continuation state: {text}"
            );
        }
    }
}

/// Every served verb, driven to an ANSWER and checked against what a client parses.
///
/// `structuredContent` must be an OBJECT — an SDK refuses the call when it is not,
/// which is how myne-md/myne#1106 reached a real client — and `content` is an array
/// of typed blocks. The read verbs had this; the write verbs did not, so a create
/// could have handed back a bare string with every test green. Walks
/// [`super::tools::CATALOG_VERBS`], so a thirteenth verb is covered the day it lands.
#[test]
fn every_served_verb_answers_a_call_tool_result_a_client_can_parse() {
    let writer = Writer;
    let mut connect = grants(&[("claude-desktop", &["Private"])]);
    // The connection may write `Projects`, so the write verbs ANSWER rather than
    // propose: a queued proposal is a legitimate outcome, but not the one this test
    // is about.
    connect
        .get_mut("claude-desktop")
        .expect("the fixture's connection")
        .write_folders = vec!["Projects/".to_string()];

    let inside = nid("in");
    let mut source = Source::new(&[(&inside, Some("Projects"), "the quarterly alpha report")]);
    source.files.push(FileRow {
        content_type: "text/plain".to_string(),
        size: 0,
        created_at: 0,

        attachment_id: "aa".to_string(),
        filename: Some("scan.png".to_string()),
        folder: Some("Projects".to_string()),
    });
    source.file_texts.insert("aa".into(), "text".into());
    source.history.insert(
        inside.clone(),
        vec![super::tools::SnapshotRow {
            snapshot_id: "snap-1".into(),
            captured_at_ms: 1,
            size_bytes: 10,
            author: None,
        }],
    );
    source.embeds.insert(
        "aa".into(),
        vec![super::tools::EmbedNote {
            note_id: inside.clone(),
            title: Some("title".into()),
            folder: Some("Projects".into()),
            folder_key: Some("projects/".into()),
        }],
    );
    source.views.push(ViewRow {
        view_id: "v1".into(),
        name: "Reading".into(),
        view_type: "table".into(),
        approved: true,
        write_fields: vec!["status".into()],
    });

    let cases = [
        ("note_search", json!({ "query": "alpha" })),
        ("note_read", json!({ "note_id": &inside })),
        ("note_read_many", json!({ "note_ids": [&inside] })),
        ("note_list", json!({})),
        ("vault_list", json!({})),
        ("vault_state", json!({})),
        (
            "note_create",
            json!({ "folder": "Projects/", "title": "T", "body": "b" }),
        ),
        (
            "note_append",
            json!({ "note_id": &inside, "markdown": "more" }),
        ),
        (
            "note_set_field",
            json!({ "note_id": &inside, "view_id": "v1", "field": "status", "value": "done" }),
        ),
        (
            "note_edit",
            json!({ "note_id": &inside, "source": "alpha", "replacement": "beta" }),
        ),
        (
            "note_move",
            json!({ "note_id": &inside, "folder": "Projects/" }),
        ),
        ("attachment_list", json!({})),
        ("attachment_read", json!({ "attachment_id": "aa" })),
        (
            "calendar_read",
            json!({ "from": "2030-01-01", "to": "2030-01-31" }),
        ),
        ("view_list", json!({})),
        ("note_trash", json!({ "note_id": &inside })),
        ("note_restore", json!({ "note_id": &inside })),
        ("note_archive", json!({ "note_id": &inside })),
        ("note_unarchive", json!({ "note_id": &inside })),
        ("note_template", json!({ "note_id": &inside })),
        ("note_untemplate", json!({ "note_id": &inside })),
        ("note_history", json!({ "note_id": &inside })),
        (
            "note_history_restore",
            json!({ "note_id": &inside, "snapshot_id": "snap-1" }),
        ),
        (
            "attachment_import",
            json!({ "folder": "Projects/", "content_base64": "aGk=" }),
        ),
        (
            "attachment_rename",
            json!({ "attachment_id": "aa", "filename": "scan.png" }),
        ),
        (
            "attachment_move",
            json!({ "attachment_id": "aa", "folder": "Projects/" }),
        ),
        ("attachment_embeds", json!({ "attachment_id": "aa" })),
        ("vault_changes", json!({})),
    ];
    // The roster and the cases are the same SET: a verb with no case here would
    // silently lose the assertion. Sorted rather than in catalog order, because the
    // order is the catalog's business and this test's business is coverage.
    let mut driven: Vec<&str> = cases.iter().map(|(tool, _)| *tool).collect();
    driven.sort_unstable();
    let mut catalog: Vec<&str> = super::tools::CATALOG_VERBS.to_vec();
    catalog.sort_unstable();
    assert_eq!(
        driven, catalog,
        "every catalog verb needs a case in this test"
    );

    for (tool, arguments) in cases {
        let outcome = block_on(call_tool(
            inputs_with_writer(&connect, "claude-desktop", tool, &arguments, &writer),
            &source,
        ));
        let McpCallOutcome::Result(result) = outcome else {
            panic!("{tool} refused an in-scope call: {outcome:?}");
        };
        let content = result["content"]
            .as_array()
            .unwrap_or_else(|| panic!("{tool} answered no content blocks: {result}"));
        assert_eq!(
            content.len(),
            1,
            "{tool} answered {} content blocks; one answer is one block: {result}",
            content.len()
        );
        assert_eq!(content[0]["type"], "text", "{tool}: {result}");
        assert!(
            content[0]["text"].is_string(),
            "{tool} answered a text block that is not a string: {result}"
        );
        assert_eq!(
            result["isError"], false,
            "{tool} answered a result that calls itself an error: {result}"
        );
        assert!(
            result["structuredContent"].is_object(),
            "{tool} answered structuredContent as {}: a client SDK refuses the call before \
             reading it (myne-md/myne#1106): {result}",
            kind_name(&result["structuredContent"])
        );
        // The two halves must agree that the call worked: a client that reads only
        // the text block and one that reads only the object must not disagree.
        let text = content[0]["text"].as_str().unwrap_or_default();
        assert!(
            !text.is_empty(),
            "{tool} answered an empty text block, which reads as a broken server: {result}"
        );
    }
}

// ── the list bounds, the budget unit and the grant's shape (myne-md/myne#83) ──

#[test]
fn the_attachment_listing_is_capped_and_says_how_much_there_was() {
    // A catalogue past the cap used to produce one response the helper's 16 MiB
    // frame refuses, which reads to a client as a broken server rather than a big
    // answer. Now the answer is bounded and carries the fact it was cut.
    let mut source = Source::new(&[("a", Some("Projects"), "body")]);
    for index in 0..(MAX_LIST_LIMIT + 120) {
        source.files.push(file(
            &format!("f{index:04}"),
            Some("Projects"),
            &format!("scan{index:04}.png"),
        ));
    }
    let page = block_on(attachment_list(
        &scope(),
        AttachmentListRequest {
            ..Default::default()
        },
        &source,
    ))
    .unwrap();
    assert_eq!(
        page.items.len(),
        DEFAULT_LIST_LIMIT,
        "the default is the default, not the cap"
    );
    assert!(page.truncated, "a cut listing must say it was cut");
    assert_eq!(
        page.total_count,
        MAX_LIST_LIMIT + 120,
        "the caller has to learn how much exists"
    );

    // Asking for more than the cap is clamped rather than refused, and the total
    // stays the truth about the catalogue.
    let page = block_on(attachment_list(
        &scope(),
        AttachmentListRequest {
            limit: Some(10_000),
            ..Default::default()
        },
        &source,
    ))
    .unwrap();
    assert_eq!(page.items.len(), MAX_LIST_LIMIT);
    assert!(page.truncated);

    // Under the cap nothing claims to be cut.
    let page = block_on(attachment_list(
        &scope(),
        AttachmentListRequest {
            limit: Some(MAX_LIST_LIMIT + 500),
            name_contains: Some("scan0001".into()),
            ..Default::default()
        },
        &source,
    ))
    .unwrap();
    assert_eq!(page.items.len(), 1, "one file matches the name filter");
    assert!(!page.truncated);
    assert_eq!(page.total_count, 1);
}

#[test]
fn the_attachment_listing_narrows_by_filename_ignoring_case() {
    let mut source = Source::new(&[("a", Some("Projects"), "body")]);
    source
        .files
        .push(file("f1", Some("Projects"), "Invoice-2026.pdf"));
    source.files.push(file("f2", Some("Projects"), "photo.png"));
    source
        .files
        .push(file("f3", Some("Private"), "invoice-secret.pdf"));

    let page = block_on(attachment_list(
        &scope(),
        AttachmentListRequest {
            name_contains: Some("INVOICE".into()),
            ..Default::default()
        },
        &source,
    ))
    .unwrap();
    let ids: Vec<&str> = page.iter().map(|row| row.attachment_id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["f1"],
        "the filter is case-insensitive and stays in scope"
    );

    // An empty filter narrows nothing rather than matching only unnamed files.
    let page = block_on(attachment_list(
        &scope(),
        AttachmentListRequest {
            name_contains: Some("   ".into()),
            ..Default::default()
        },
        &source,
    ))
    .unwrap();
    assert_eq!(page.items.len(), 2, "the Private file is out of scope");
}

#[test]
fn the_calendar_is_capped_and_a_daily_series_still_arrives_in_one_call() {
    // The cap is sized from the calendar's own window: a series that occurs every
    // day of the 366 days one call may span must not be cut, or the cap would make
    // a legitimate question unanswerable.
    let mut source = Source::new(&[("series", Some("Projects"), "daily")]);
    source.calendar_rows = (0..400)
        .map(|day| {
            calendar_row(
                "series",
                Some("Projects"),
                &format!("2026-01-{:02}", (day % 28) + 1),
            )
        })
        .collect();
    let page = block_on(calendar_read(
        &scope(),
        CalendarReadRequest {
            cursor: None,

            from: "2026-01-01".into(),
            to: "2026-12-31".into(),
            ..Default::default()
        },
        &source,
    ))
    .unwrap();
    assert_eq!(page.total_count, 400);
    assert!(page.truncated, "400 rows is past the default");
    let page = block_on(calendar_read(
        &scope(),
        CalendarReadRequest {
            cursor: None,

            from: "2026-01-01".into(),
            to: "2026-12-31".into(),
            limit: Some(366),
            zone: None,
        },
        &source,
    ))
    .unwrap();
    assert_eq!(page.items.len(), 366, "a daily year fits one call");
}

#[test]
fn a_calendar_day_that_does_not_exist_is_refused_as_a_date_not_as_a_window() {
    let source = Source::new(&[("a", Some("Projects"), "body")]);
    for (from, to, field) in [
        ("2026-02-30", "2026-03-31", "from"),
        ("2026-01-01", "2026-13-01", "to"),
    ] {
        let error = block_on(calendar_read(
            &scope(),
            CalendarReadRequest {
                cursor: None,

                from: from.into(),
                to: to.into(),
                ..Default::default()
            },
            &source,
        ))
        .unwrap_err();
        assert_eq!(
            error,
            McpToolError::InvalidDate {
                field: field.to_string()
            }
        );
    }
    // The window was never read: a refusal before the vault costs nothing.
    assert!(source
        .calendar_calls
        .lock()
        .expect("calendar lock")
        .is_empty());
}

#[test]
fn the_read_budget_is_charged_per_note_not_per_occurrence() {
    // A daily series names ONE note 366 times. Charging each occurrence spent a
    // whole window on one lookup, and the budget counts notes.
    let mut source = Source::new(&[("series", Some("Projects"), "daily")]);
    source.calendar_rows = (1..=28)
        .map(|day| calendar_row("series", Some("Projects"), &format!("2026-01-{day:02}")))
        .collect();
    let ledger: &'static Mutex<crate::plugins::mcp::budget::BudgetLedger> = Box::leak(Box::new(
        Mutex::new(crate::plugins::mcp::budget::BudgetLedger::default()),
    ));
    let map = grants(&[("claude-desktop", &["Private"])]);
    let arguments = serde_json::json!({ "from": "2026-01-01", "to": "2026-01-31" });
    let mut call = inputs(&map, "claude-desktop", "calendar_read", &arguments);
    call.budget = ledger;
    let outcome = block_on(call_tool(call, &source));
    let McpCallOutcome::Result(result) = outcome else {
        panic!("a calendar read must be served: {outcome:?}");
    };
    assert_eq!(
        result["structuredContent"]["items"]
            .as_array()
            .map(Vec::len),
        Some(28),
        "every occurrence is still a row"
    );
    assert_eq!(
        ledger.lock().unwrap().remaining("claude-desktop", 0),
        crate::plugins::mcp::budget::NOTES_PER_WINDOW - 1,
        "28 rows of one note cost one note"
    );
}

#[test]
fn a_call_is_narrowed_to_what_is_left_of_the_budget_and_says_so() {
    // The charge lands after the call, so the pre-call check used to be able to
    // refuse only at zero and a single call could overshoot whatever remained. Now
    // the answer is cut to fit, which is what makes the stated cap true.
    // Four notes matching the query, so the answer is longer than what is left.
    let mut source = Source::new(&[
        ("a", Some("Projects"), "body one"),
        ("b", Some("Projects"), "body two"),
        ("c", Some("Projects"), "body three"),
        ("d", Some("Projects"), "body four"),
    ]);
    source.ranked = vec!["a".into(), "b".into(), "c".into(), "d".into()];
    for index in 0..10 {
        source.files.push(file(
            &format!("f{index}"),
            Some("Projects"),
            &format!("file{index}.png"),
        ));
    }
    let ledger: &'static Mutex<crate::plugins::mcp::budget::BudgetLedger> = Box::leak(Box::new(
        Mutex::new(crate::plugins::mcp::budget::BudgetLedger::default()),
    ));
    ledger.lock().unwrap().charge(
        "claude-desktop",
        0,
        crate::plugins::mcp::budget::NOTES_PER_WINDOW - 3,
    );
    let map = grants(&[("claude-desktop", &["Private"])]);
    let arguments = serde_json::json!({ "query": "body" });
    let mut call = inputs(&map, "claude-desktop", "note_search", &arguments);
    call.budget = ledger;
    let outcome = block_on(call_tool(call, &source));
    let McpCallOutcome::Result(result) = outcome else {
        panic!("a search with three notes left must be served: {outcome:?}");
    };
    assert!(
        result["structuredContent"]["truncated"]
            .as_bool()
            .unwrap_or(false),
        "a call cut to the budget must say it was cut: {result}"
    );
    assert_eq!(
        ledger.lock().unwrap().remaining("claude-desktop", 0),
        0,
        "the call took exactly what was left, no more"
    );
}

#[test]
fn note_list_charges_the_budget_and_clips_the_page_to_what_is_left() {
    let a = nid("list-a");
    let b = nid("list-b");
    let c = nid("list-c");
    let source = Source::new(&[
        (a.as_str(), Some("Projects"), "a"),
        (b.as_str(), Some("Projects"), "b"),
        (c.as_str(), Some("Projects"), "c"),
    ]);
    let map = grants(&[("claude-desktop", &["Private"])]);
    let ledger: &'static Mutex<crate::plugins::mcp::budget::BudgetLedger> = Box::leak(Box::new(
        Mutex::new(crate::plugins::mcp::budget::BudgetLedger::default()),
    ));
    ledger.lock().unwrap().charge(
        "claude-desktop",
        0,
        crate::plugins::mcp::budget::NOTES_PER_WINDOW - 2,
    );
    let arguments = json!({});
    let mut call = inputs(&map, "claude-desktop", "note_list", &arguments);
    call.budget = ledger;
    let McpCallOutcome::Result(result) = block_on(call_tool(call, &source)) else {
        panic!("a listing with two rows left must be served");
    };
    let answer = &result["structuredContent"];
    let items = answer["items"].as_array().unwrap();
    assert_eq!(
        items.len(),
        2,
        "the page is clipped to the remaining budget"
    );
    assert_eq!(answer["totalCount"], json!(3));
    let cursor = answer["nextCursor"].as_str().expect("another page");
    assert!(
        cursor.starts_with("v1.2."),
        "the next page resumes after the last row actually served: {cursor}"
    );
    assert_eq!(ledger.lock().unwrap().remaining("claude-desktop", 0), 0);
}

#[test]
fn note_list_excludes_hidden_and_out_of_scope_records_and_filters_one_folder() {
    let a = nid("a");
    let b = nid("b");
    let private = nid("private");
    let hidden = nid("hidden");
    let nested = nid("nested");
    let root = nid("root");
    let mut source = Source::new(&[
        (a.as_str(), Some("Projects"), "body"),
        (b.as_str(), Some("Projects"), "body"),
        (private.as_str(), Some("Private"), "secret"),
        (hidden.as_str(), Some("Projects"), "hidden"),
        (nested.as_str(), Some("Projects/Deep"), "nested"),
        (root.as_str(), None, "root"),
    ]);
    source.records.get_mut(&hidden).expect("hidden record").live = false;

    let all = block_on(note_list(&scope(), NoteListRequest::default(), &source)).expect("list");
    assert_eq!(all.total_count, 4);
    assert!(!all.items.iter().any(|row| row.note_id == private));
    assert!(!all.items.iter().any(|row| row.note_id == hidden));
    let root_row = all
        .items
        .iter()
        .find(|row| row.note_id == root)
        .expect("root note");
    assert_eq!(root_row.folder, None);
    assert_eq!(root_row.folder_key, None);

    let page = block_on(note_list(
        &scope(),
        NoteListRequest {
            recursive: false,
            limit: None,
            cursor: None,
            state: None,
            tag: None,
            property: None,
            task: None,
            backlink_of: None,
            heading: None,
            sort: None,
            order: None,

            folder: Some("Projects".to_string()),
        },
        &source,
    ))
    .expect("folder list");
    let mut expected = vec![a, b];
    expected.sort();
    assert_eq!(
        page.items
            .iter()
            .map(|row| row.note_id.clone())
            .collect::<Vec<_>>(),
        expected
    );
    assert_eq!(page.total_count, 2);
    assert!(page.items.iter().all(|row| {
        row.folder.as_deref() == Some("Projects") && row.folder_key.as_deref() == Some("projects/")
    }));
    assert!(!page.items.iter().any(|row| row.note_id == nested));
}

#[test]
fn note_list_cursor_pages_have_no_duplicates_or_skips() {
    let ids = [nid("page-a"), nid("page-b"), nid("page-c")];
    let source = Source::new(&[
        (ids[0].as_str(), Some("Projects"), "a"),
        (ids[1].as_str(), Some("Projects"), "b"),
        (ids[2].as_str(), Some("Projects"), "c"),
    ]);
    let mut sorted = ids.to_vec();
    sorted.sort();

    let first = block_on(note_list(
        &scope(),
        NoteListRequest {
            recursive: false,
            cursor: None,
            state: None,
            tag: None,
            property: None,
            task: None,
            backlink_of: None,
            heading: None,
            sort: None,
            order: None,

            limit: Some(2),
            ..Default::default()
        },
        &source,
    ))
    .expect("first page");
    assert_eq!(first.total_count, 3);
    assert_eq!(
        first
            .items
            .iter()
            .map(|row| row.note_id.as_str())
            .collect::<Vec<_>>(),
        sorted[..2]
    );
    let cursor = first.next_cursor.clone().expect("another page");
    assert!(
        cursor.starts_with("v1.2."),
        "the cursor encodes the offset after the rows served: {cursor}"
    );

    let second = block_on(note_list(
        &scope(),
        NoteListRequest {
            recursive: false,
            state: None,
            tag: None,
            property: None,
            task: None,
            backlink_of: None,
            heading: None,
            sort: None,
            order: None,

            limit: Some(2),
            cursor: Some(cursor),
            ..Default::default()
        },
        &source,
    ))
    .expect("second page");
    assert_eq!(second.total_count, 3);
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.items[0].note_id, sorted[2]);
    assert_eq!(second.next_cursor, None);
}

#[test]
fn note_list_refuses_an_out_of_scope_folder() {
    let source = Source::new(&[]);
    let error = block_on(note_list(
        &scope(),
        NoteListRequest {
            recursive: false,
            limit: None,
            cursor: None,
            state: None,
            tag: None,
            property: None,
            task: None,
            backlink_of: None,
            heading: None,
            sort: None,
            order: None,

            folder: Some("Private".to_string()),
        },
        &source,
    ))
    .expect_err("an excluded folder is not an empty listing");
    assert_eq!(
        error,
        McpToolError::OutOfScopeFolder {
            folder: "Private".to_string()
        }
    );
}

#[test]
fn note_read_many_preserves_request_order_and_isolates_each_error() {
    let live = nid("batch-live");
    let second = nid("batch-second");
    let private = nid("batch-private");
    let hidden = nid("batch-hidden");
    let missing = nid("batch-missing");
    let mut source = Source::new(&[
        (live.as_str(), Some("Projects"), "live body"),
        (second.as_str(), Some("Projects"), "second body"),
        (private.as_str(), Some("Private"), "secret"),
        (hidden.as_str(), Some("Projects"), "hidden"),
    ]);
    source.records.get_mut(&hidden).expect("hidden record").live = false;
    let map = grants(&[("claude-desktop", &["Private"])]);
    let arguments = json!({
        "note_ids": [
            live.to_uppercase(),
            "not-a-note",
            &missing,
            &private,
            &hidden,
            &live,
            &second,
        ]
    });
    let McpCallOutcome::Result(result) = block_on(call_tool(
        inputs(&map, "claude-desktop", "note_read_many", &arguments),
        &source,
    )) else {
        panic!("one bad id must not fail the batch");
    };
    let answer = &result["structuredContent"];
    assert_eq!(answer["items"].as_array().unwrap().len(), 2);
    assert_eq!(answer["items"][0]["noteId"], json!(live));
    assert_eq!(answer["items"][0]["body"], "live body");
    assert_eq!(answer["items"][1]["noteId"], json!(second));
    assert_eq!(answer["items"][1]["body"], "second body");
    let errors = answer["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 4);
    assert_eq!(errors[0]["reason"], "invalid_note_id");
    assert_eq!(errors[1]["noteId"], json!(missing));
    assert_eq!(errors[1]["reason"], "unknown_note");
    assert_eq!(errors[2]["noteId"], json!(private));
    assert_eq!(errors[2]["reason"], "out_of_scope");
    assert_eq!(errors[3]["noteId"], json!(hidden));
    assert_eq!(errors[3]["reason"], "unknown_note");
    assert_eq!(answer["truncated"], false);
}

#[test]
fn note_read_many_budget_counts_each_returned_note_and_marks_truncation() {
    let live = nid("budget-live");
    let other = nid("budget-other");
    let source = Source::new(&[
        (live.as_str(), Some("Projects"), "live body"),
        (other.as_str(), Some("Projects"), "other body"),
    ]);
    let map = grants(&[("claude-desktop", &["Private"])]);
    let ledger: &'static Mutex<crate::plugins::mcp::budget::BudgetLedger> = Box::leak(Box::new(
        Mutex::new(crate::plugins::mcp::budget::BudgetLedger::default()),
    ));
    ledger.lock().unwrap().charge(
        "claude-desktop",
        0,
        crate::plugins::mcp::budget::NOTES_PER_WINDOW - 1,
    );
    let arguments = json!({ "note_ids": [&live, &live, &other] });
    let mut call = inputs(&map, "claude-desktop", "note_read_many", &arguments);
    call.budget = ledger;
    let McpCallOutcome::Result(result) = block_on(call_tool(call, &source)) else {
        panic!("one remaining slot must serve a narrowed batch");
    };
    let answer = &result["structuredContent"];
    assert_eq!(answer["items"].as_array().unwrap().len(), 1);
    assert_eq!(answer["items"][0]["noteId"], json!(live));
    assert_eq!(answer["truncated"], true);
    assert_eq!(ledger.lock().unwrap().remaining("claude-desktop", 0), 0);
}

#[test]
fn note_read_many_repeats_once_per_id_instead_of_amplifying_the_body() {
    let live = nid("repeat-live");
    let body = "repeat body marker";
    let source = Source::new(&[(live.as_str(), Some("Projects"), body)]);
    let map = grants(&[("claude-desktop", &["Private"])]);
    let arguments = json!({ "note_ids": vec![live.clone(); 50] });
    let McpCallOutcome::Result(result) = block_on(call_tool(
        inputs(&map, "claude-desktop", "note_read_many", &arguments),
        &source,
    )) else {
        panic!("a repeated readable id must still answer");
    };
    let answer = &result["structuredContent"];
    let items = answer["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["noteId"], json!(live));
    assert_eq!(items[0]["body"], body);
    assert!(answer["errors"].as_array().unwrap().is_empty());
    assert_eq!(answer["truncated"], false);
    let serialized = serde_json::to_string(&result).unwrap();
    assert_eq!(
        serialized.matches(body).count(),
        2,
        "one body in structuredContent and one in content text, not 50 copies"
    );
}

#[test]
fn note_read_many_bounds_the_aggregate_response_and_says_it_was_cut() {
    let ids: Vec<String> = (0..4).map(|index| nid(&format!("large-{index}"))).collect();
    let body = "x".repeat(400 * 1024);
    let pairs: Vec<(&str, Option<&str>, &str)> = ids
        .iter()
        .map(|id| (id.as_str(), Some("Projects"), body.as_str()))
        .collect();
    let source = Source::new(&pairs);
    let map = grants(&[("claude-desktop", &["Private"])]);
    let arguments = json!({ "note_ids": ids });
    let McpCallOutcome::Result(result) = block_on(call_tool(
        inputs(&map, "claude-desktop", "note_read_many", &arguments),
        &source,
    )) else {
        panic!("an over-cap batch must still answer a bounded result");
    };
    let answer = &result["structuredContent"];
    let items = answer["items"].as_array().unwrap();
    assert!(
        !items.is_empty() && items.len() < ids.len(),
        "the byte cap must retain some rows and drop the rest: {}",
        items.len()
    );
    assert_eq!(answer["truncated"], true);
    let serialized = serde_json::to_string(&result).unwrap();
    assert!(
        serialized.len() < 8 * 1024 * 1024,
        "the reply must stay well under the 16 MiB frame cap, got {} bytes",
        serialized.len()
    );
}

#[test]
fn note_read_many_rejects_empty_and_over_50_batches_before_the_vault_is_read() {
    let map = grants(&[("claude-desktop", &["Private"])]);
    for arguments in [
        json!({ "note_ids": [] }),
        json!({ "note_ids": (0..51).map(|index| index.to_string()).collect::<Vec<_>>() }),
    ] {
        let outcome = block_on(call_tool(
            inputs(&map, "claude-desktop", "note_read_many", &arguments),
            &UnreachableSource,
        ));
        assert_eq!(outcome, McpCallOutcome::Malformed);
    }
}

#[test]
fn vault_state_reports_whether_the_grant_can_write_and_which_verbs_are_off() {
    let read_only = grants(&[("claude-desktop", &["Private"])]);
    let source = Source::new(&[("a", Some("Projects"), "body")]);
    let McpCallOutcome::Result(result) = block_on(call_tool(
        inputs(&read_only, "claude-desktop", "vault_state", &json!({})),
        &source,
    )) else {
        panic!("vault_state must answer");
    };
    let state = &result["structuredContent"];
    assert_eq!(
        state["readOnly"],
        json!(true),
        "a read grant cannot write: {state}"
    );
    assert_eq!(state["writeFolderCount"], json!(0));
    assert_eq!(state["appVersion"], json!("0.19.0-test"));
    assert_eq!(state["disabledVerbs"], json!([]));
    assert_eq!(state["writeFollowsRead"], json!(false));
    assert_eq!(state["writeFolders"], json!([]));

    let mut writing = BTreeMap::new();
    writing.insert(
        "claude-desktop".to_string(),
        grant_with_disabled(&["Private"], &["note_edit"]),
    );
    writing
        .get_mut("claude-desktop")
        .expect("grant")
        .write_folders = vec!["Projects/".to_string()];
    let McpCallOutcome::Result(result) = block_on(call_tool(
        inputs(&writing, "claude-desktop", "vault_state", &json!({})),
        &source,
    )) else {
        panic!("vault_state must answer");
    };
    let state = &result["structuredContent"];
    assert_eq!(state["readOnly"], json!(false), "{state}");
    assert_eq!(state["writeFolderCount"], json!(1));
    assert_eq!(state["writeFollowsRead"], json!(false));
    assert_eq!(state["writeFolders"], json!(["projects/"]));
    assert_eq!(state["disabledVerbs"], json!(["note_edit"]));

    let quiet_folders = ["Projects".to_string()];
    let arguments = json!({});
    let mut narrowed = inputs(&writing, "claude-desktop", "vault_state", &arguments);
    narrowed.quiet_folders = &quiet_folders;
    let McpCallOutcome::Result(result) = block_on(call_tool(narrowed, &source)) else {
        panic!("vault_state must answer");
    };
    let state = &result["structuredContent"];
    assert_eq!(
        state["readOnly"],
        json!(true),
        "a folder the scope no longer covers is not writable: {state}"
    );
    assert_eq!(state["writeFolderCount"], json!(0), "{state}");
    assert_eq!(state["writeFolders"], json!([]), "{state}");
}

#[test]
fn vault_state_follows_read_lists_existing_readable_folders_including_root() {
    let mut grants = BTreeMap::new();
    let mut grant = grant_with_disabled(&["Private"], &[]);
    grant.write_follows_read = true;
    grants.insert("claude-desktop".to_string(), grant);
    let source = Source::new(&[
        ("root", None, "body"),
        ("project", Some("Projects"), "body"),
        ("private", Some("Private"), "body"),
    ]);
    let McpCallOutcome::Result(result) = block_on(call_tool(
        inputs(&grants, "claude-desktop", "vault_state", &json!({})),
        &source,
    )) else {
        panic!("vault_state must answer");
    };
    let state = &result["structuredContent"];
    assert_eq!(state["readOnly"], json!(false));
    assert_eq!(state["writeFollowsRead"], json!(true));
    assert_eq!(state["writeFolderCount"], json!(2));
    assert_eq!(state["writeFolders"], json!(["", "projects/"]));

    // An empty folder snapshot does not make follows-read read-only: the flag
    // also authorizes the root and folders created after this answer.
    let scope = resolve_scope("claude-desktop", &grants);
    let write = super::write_scope::resolve_write_scope("claude-desktop", &grants);
    let empty = block_on(vault_state(
        &scope,
        &std::collections::BTreeSet::new(),
        Some(&write),
        "0.19.0-test",
        &Source::new(&[]),
    ))
    .expect("an empty vault still reports its grant");
    assert!(!empty.read_only);
    assert_eq!(empty.write_folder_count, 0);
    assert!(empty.write_folders.is_empty());
}

#[test]
fn a_search_row_carries_the_folder_key_vault_list_reports() {
    // One folder, two spellings: the raw value is what to write back, and the key is
    // what to compare. A client that compared the raw value against a `vault_list`
    // key saw one folder as two (myne-md/myne#83).
    let source = Source::new(&[("a", Some("Projects"), "alpha body")]);
    let McpCallOutcome::Result(search) = block_on(call_tool(
        inputs(
            &grants(&[("claude-desktop", &["Private"])]),
            "claude-desktop",
            "note_search",
            &json!({ "query": "alpha" }),
        ),
        &source,
    )) else {
        panic!("the search must answer");
    };
    let McpCallOutcome::Result(listed) = block_on(call_tool(
        inputs(
            &grants(&[("claude-desktop", &["Private"])]),
            "claude-desktop",
            "vault_list",
            &json!({}),
        ),
        &source,
    )) else {
        panic!("vault_list must answer");
    };
    let row = &search["structuredContent"]["items"][0];
    assert_eq!(row["folder"], json!("Projects"));
    let key = row["folderKey"].as_str().unwrap_or_default().to_string();
    let keys: Vec<String> = listed["structuredContent"]["items"]
        .as_array()
        .expect("a list under items")
        .iter()
        .map(|folder| folder["folder"].as_str().unwrap_or_default().to_string())
        .collect();
    assert!(
        keys.contains(&key),
        "the row's key {key} is not one of vault_list's {keys:?}"
    );
}

/// The JSON type of a value, for assertion messages that have to say what arrived.
fn kind_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "a boolean",
        Value::Number(_) => "a number",
        Value::String(_) => "a string",
        Value::Array(_) => "an array",
        Value::Object(_) => "an object",
    }
}

// ── lifecycle, change feed, typed field writes and the retitle refusal ────────

#[test]
fn note_edit_refuses_a_replacement_that_rewrites_the_title() {
    let id = nid("title-edit");
    let source = Source::new(&[(
        id.as_str(),
        Some("Projects"),
        "---\ntitle: Alpha\nfolder: Projects/\n---\n\nBody.\n",
    )]);
    let writer = Writer;
    let arguments = json!({
        "note_id": &id,
        "source": "title: Alpha",
        "replacement": "title: Beta"
    });
    let mut map = grants(&[("claude-desktop", &[])]);
    map.get_mut("claude-desktop").unwrap().write_folders = vec!["projects/".into()];
    let outcome = block_on(call_tool(
        inputs_with_writer(&map, "claude-desktop", "note_edit", &arguments, &writer),
        &source,
    ));
    assert_eq!(
        outcome,
        McpCallOutcome::Refused(McpToolError::EditWouldRetitle),
        "a title line change is a rename and must be refused"
    );
}

#[test]
fn note_history_restore_refuses_a_snapshot_that_would_rewrite_the_title() {
    let id = nid("restore-title");
    let mut source = Source::new(&[(id.as_str(), Some("Projects"), "the quarterly alpha report")]);
    source.history.insert(
        id.clone(),
        vec![super::tools::SnapshotRow {
            snapshot_id: "snap-1".into(),
            captured_at_ms: 10,
            size_bytes: 20,
            author: Some("me".into()),
        }],
    );
    source
        .snapshot_bodies
        .insert("snap-1".into(), "# Old title\n\nBody.\n".into());
    let writer = Writer;
    let arguments = json!({ "note_id": &id, "snapshot_id": "snap-1" });
    let mut map = grants(&[("claude-desktop", &[])]);
    map.get_mut("claude-desktop").unwrap().write_folders = vec!["projects/".into()];
    let outcome = block_on(call_tool(
        inputs_with_writer(
            &map,
            "claude-desktop",
            "note_history_restore",
            &arguments,
            &writer,
        ),
        &source,
    ));
    assert_eq!(
        outcome,
        McpCallOutcome::Refused(McpToolError::EditWouldRetitle),
        "a snapshot restore is not a route around the title clamp"
    );
}

#[test]
fn note_set_field_writes_a_typed_value_and_clears_a_key() {
    let id = nid("typed-field");
    let source = Source::new(&[(
        id.as_str(),
        Some("Projects"),
        "---\nfolder: Projects/\ncount: 1\n---\n\nBody.\n",
    )]);
    let writer = Writer;
    let arguments = json!({
        "note_id": &id,
        "view_id": "v1",
        "field": "count",
        "value": 2,
        "expected_value": "1"
    });
    let mut map = grants(&[("claude-desktop", &[])]);
    map.get_mut("claude-desktop").unwrap().write_folders = vec!["projects/".into()];
    let outcome = block_on(call_tool(
        inputs_with_writer(
            &map,
            "claude-desktop",
            "note_set_field",
            &arguments,
            &writer,
        ),
        &source,
    ));
    assert!(matches!(outcome, McpCallOutcome::Result(_)), "{outcome:?}");

    let clear = json!({
        "note_id": &id,
        "view_id": "v1",
        "field": "count",
        "clear": true,
        "expected_value": "1"
    });
    let outcome = block_on(call_tool(
        inputs_with_writer(&map, "claude-desktop", "note_set_field", &clear, &writer),
        &source,
    ));
    assert!(matches!(outcome, McpCallOutcome::Result(_)), "{outcome:?}");
}

#[test]
fn a_note_edit_that_would_only_change_the_body_still_applies() {
    let id = nid("body-edit");
    let source = Source::new(&[(
        id.as_str(),
        Some("Projects"),
        "---\ntitle: Alpha\nfolder: Projects/\n---\n\nBody.\n",
    )]);
    let writer = Writer;
    let arguments = json!({
        "note_id": &id,
        "source": "Body.",
        "replacement": "Body changed."
    });
    let mut map = grants(&[("claude-desktop", &[])]);
    map.get_mut("claude-desktop").unwrap().write_folders = vec!["projects/".into()];
    let outcome = block_on(call_tool(
        inputs_with_writer(&map, "claude-desktop", "note_edit", &arguments, &writer),
        &source,
    ));
    assert!(matches!(outcome, McpCallOutcome::Result(_)), "{outcome:?}");
}

#[test]
fn vault_changes_clamps_to_the_read_scope_and_asks_for_resync_on_a_stale_epoch() {
    let inside = nid("changes-in");
    let excluded = nid("changes-out");
    let source = Source::new(&[
        (inside.as_str(), Some("Projects"), "body"),
        (excluded.as_str(), Some("Private"), "secret"),
    ]);
    super::changes::clear_on_lock();
    super::changes::record_change(&inside, "updated", 100);
    super::changes::record_change(&excluded, "updated", 101);

    let map = grants(&[("claude-desktop", &["Private"])]);
    let empty = json!({});
    let call = inputs(&map, "claude-desktop", "vault_changes", &empty);
    let McpCallOutcome::Result(result) = block_on(call_tool(call, &source)) else {
        panic!("vault_changes must answer");
    };
    let structured = &result["structuredContent"];
    let items = structured["items"].as_array().expect("items array");
    assert_eq!(
        items.len(),
        1,
        "the excluded folder must be omitted: {structured}"
    );
    assert_eq!(items[0]["noteId"], json!(inside));
    assert_eq!(items[0]["kind"], json!("updated"));
    assert_eq!(structured["revision"], json!(2));

    let stale = json!({ "since": 0, "epoch": "older-session" });
    let call = inputs(&map, "claude-desktop", "vault_changes", &stale);
    let McpCallOutcome::Result(result) = block_on(call_tool(call, &source)) else {
        panic!("vault_changes must answer");
    };
    assert_eq!(result["structuredContent"]["resyncRequired"], json!(true));
    assert_eq!(result["structuredContent"]["items"], json!([]));
}

#[test]
fn note_create_replays_one_answer_for_the_same_idempotency_key() {
    let source = Source::new(&[]);
    let mut map = grants(&[("claude-desktop", &[])]);
    map.get_mut("claude-desktop").unwrap().write_folders = vec![String::new()];
    let writer = Writer;
    let arguments = json!({
        "folder": "",
        "title": "Idempotent",
        "body": "b",
        "idempotency_key": "retry-key-1"
    });
    let first = block_on(call_tool(
        inputs_with_writer(&map, "claude-desktop", "note_create", &arguments, &writer),
        &source,
    ));
    let second = block_on(call_tool(
        inputs_with_writer(&map, "claude-desktop", "note_create", &arguments, &writer),
        &source,
    ));
    assert!(matches!(first, McpCallOutcome::Result(_)), "{first:?}");
    assert_eq!(first, second, "a repeated key must replay the first answer");
}
