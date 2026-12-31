// SPDX-License-Identifier: AGPL-3.0-only
//! The live-vault source, and the door's call pipeline over it.
//!
//! Two properties are asserted here that the tool tests cannot reach, because
//! they are properties of the SOURCE rather than of a clamp:
//!
//! - a locked vault is an ERROR, not an empty vault (an empty index and an empty
//!   search result both read as "your vault has no notes"), and
//! - a search collapses one note's attachment documents into one hit, so a note
//!   whose embedded attachment matches does not occupy several of the caller's
//!   rows.
//!
//! The second one is asserted from both directions: the RAW index is checked to
//! hold two documents for the same note FIRST, so a fixture that could not reach
//! the duplicated state would fail here rather than pass and prove nothing.

use super::error::McpToolError;
use super::host_adapters::{door_call, DoorContext, VaultNoteSource};
use super::tools::{McpCallOutcome, McpNoteSource};
use crate::host::test_host::TestHost;
use crate::host::{EventPayload, HostCtx, HostPathError};
use crate::plugins::notes::commands::note_create_with_dir;
use crate::plugins::vault_indices::state::NoteRecord;
use crate::plugins::vault_indices::VaultIndicesState;
use crate::plugins::vault_unlock::state::{
    fixture_unlocked_with_keys, test_vault_id, VaultRuntimeState,
};
use crate::search::SearchIndexState;
use crate::test_support::{
    block_on, seed_real_vault_meta, seed_vault_meta, IndexCall, RecordingHooks, ScopedTempDir,
    SeededMeta,
};
use crate::vault_io::{StdVaultIo, VaultIo, WriteOpts};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

/// A note record in the sidebar's shape: title, folder, and live.
fn record(folder: Option<&str>, title: &str) -> NoteRecord {
    NoteRecord {
        title: Some(title.to_string()),
        folder: folder.map(str::to_string),
        ..Default::default()
    }
}

/// An unlocked state over no vault directory at all. These tests never read a
/// note body, so nothing resolves a path: the index and the search index are
/// in RAM and the slot is the only thing either question checks.
fn unlocked_state() -> (VaultRuntimeState, tokio::runtime::Runtime) {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime build");
    let state = VaultRuntimeState::default();
    rt.block_on(async {
        state
            .set_unlocked(test_vault_id(), fixture_unlocked_with_keys(0x51, 0x52, 3))
            .await;
    });
    (state, rt)
}

fn source<'a>(
    host: &'a TestHost,
    state: &'a VaultRuntimeState,
    indices: &'a VaultIndicesState,
    search: &'a SearchIndexState,
) -> VaultNoteSource<'a> {
    VaultNoteSource {
        host,
        state,
        indices,
        search,
        registry: None,
        io: &StdVaultIo,
        refs: Box::leak(Box::new(
            crate::plugins::attachments::reconcile::AttachmentRefsState::default(),
        )),
    }
}

// ── a bad window is the caller's problem, not the vault's ──────────────────

/// A reversed calendar range is answered with its OWN reason.
///
/// The host distinguished it already (`VaultIndicesError::CalendarWindowUnreadable`,
/// myne-md/myne#1037); this door folded every non-`TooWide` failure into
/// `vault_unavailable`, whose sentence tells the caller to unlock the vault and
/// retry. For a `from` later than `to` that is the wrong next action and a loop with
/// no exit, so the reason has to survive the mapping (myne-md/myne#1231).
#[test]
fn a_reversed_calendar_window_names_the_window_rather_than_the_vault() {
    let (state, rt) = unlocked_state();
    let host = TestHost::new(std::env::temp_dir());
    let indices = VaultIndicesState::default();
    let search = SearchIndexState::default();
    let source = source(&host, &state, &indices, &search);

    let error = rt
        .block_on(source.calendar("2026-12-31", "2026-01-01", None))
        .expect_err("a window whose end precedes its start cannot be answered");

    assert_eq!(
        error,
        McpToolError::CalendarWindowUnreadable,
        "a reversed range must not be reported as a locked vault"
    );
    let sentence = error.message();
    assert!(
        !sentence.contains("unlock the vault"),
        "the sentence sends the caller to unlock a vault that is already unlocked: {sentence}"
    );
    assert!(
        sentence.contains("start") && sentence.contains("end"),
        "the sentence must name the bound the caller got wrong: {sentence}"
    );
}

/// A day that does not exist is named as a date, not as a range.
///
/// `2026-02-30` is between a real start and a real end, so "the start has to be on
/// or before the end" described a window whose start already was: the caller edited
/// the wrong argument. The calendar's own reader decides what a date is, and the
/// door names the field that failed (myne-md/myne#83).
#[test]
fn an_impossible_calendar_day_names_the_field_that_is_not_a_day() {
    let (state, rt) = unlocked_state();
    let host = TestHost::new(std::env::temp_dir());
    let indices = VaultIndicesState::default();
    let search = SearchIndexState::default();
    let source = source(&host, &state, &indices, &search);

    for (from, to, field) in [
        ("2026-02-30", "2026-03-31", "from"),
        ("2026-01-01", "2026-02-30", "to"),
        ("2026-13-01", "2026-12-31", "from"),
        ("2026-01-32", "2026-12-31", "from"),
        ("not-a-date", "2026-12-31", "from"),
    ] {
        let error = rt
            .block_on(source.calendar(from, to, None))
            .expect_err("an impossible day cannot be answered");
        assert_eq!(
            error,
            McpToolError::InvalidDate {
                field: field.to_string()
            },
            "{from}..{to} was described as the wrong fault"
        );
        let sentence = error.message();
        assert!(
            sentence.contains("not a day that exists"),
            "the sentence must say the date is not a day: {sentence}"
        );
        assert!(
            !sentence.contains("on or before"),
            "the sentence must not describe a range order: {sentence}"
        );
    }
}

/// And the reversed range no longer claims a date could be unreadable: each reason
/// now means exactly one thing, which is what lets a caller choose the right fix.
#[test]
fn the_reversed_range_reason_no_longer_mentions_an_unreal_day() {
    let (state, rt) = unlocked_state();
    let host = TestHost::new(std::env::temp_dir());
    let indices = VaultIndicesState::default();
    let search = SearchIndexState::default();
    let source = source(&host, &state, &indices, &search);

    let error = rt
        .block_on(source.calendar("2026-12-31", "2026-01-01", None))
        .expect_err("a reversed window cannot be answered");
    assert_eq!(error, McpToolError::CalendarWindowUnreadable);
    let sentence = error.message();
    assert!(
        sentence.contains("backwards"),
        "the reversed range must say it is ordered backwards: {sentence}"
    );
    assert!(
        !sentence.contains("both as dates"),
        "the sentence still claims a date could be unreadable: {sentence}"
    );
}

/// And the window that IS too wide keeps its own reason, so the two refusals are
/// not one refusal wearing two names.
#[test]
fn a_window_wider_than_the_bound_still_names_the_bound() {
    let (state, rt) = unlocked_state();
    let host = TestHost::new(std::env::temp_dir());
    let indices = VaultIndicesState::default();
    let search = SearchIndexState::default();
    let source = source(&host, &state, &indices, &search);

    let error = rt
        .block_on(source.calendar("2020-01-01", "2026-01-01", None))
        .expect_err("six years is wider than this surface reads in one call");

    match error {
        McpToolError::CalendarWindowTooWide { max_days } => {
            assert_eq!(max_days, 366, "the bound the pane and the phone use");
        }
        other => panic!("expected a width refusal, got {other:?}"),
    }
}

// ── every field-write refusal keeps its own name ───────────────────────────

/// The field write's mapping, variant by variant.
///
/// Written as a list of (host refusal, expected wire reason) rather than as a
/// match, because the assertion that matters is not "it compiles" but "each of the
/// fourteen arrives as the reason whose sentence names the right next action". The
/// calendar window's reversed range reached a client as "unlock the vault" for
/// exactly this reason (myne-md/myne#1231); a field write has more ways to be
/// refused than a date range does.
#[test]
fn every_field_write_refusal_is_mapped_to_the_reason_it_earned() {
    use crate::io_failure_kind::IoFailureKind;
    use crate::plugins::notes::error::NoteSetFieldError;

    let cases: Vec<(NoteSetFieldError, &str)> = vec![
        (NoteSetFieldError::NotApproved, "view_not_approved"),
        (NoteSetFieldError::FieldNotDeclared, "field_not_writable"),
        (NoteSetFieldError::FieldReserved, "field_reserved"),
        (NoteSetFieldError::InvalidField, "invalid_field"),
        (NoteSetFieldError::ValueTooLarge, "value_too_large"),
        (NoteSetFieldError::FieldChanged, "note_changed"),
        (NoteSetFieldError::LiveSessionOpen, "note_open_in_editor"),
        (NoteSetFieldError::InvalidNoteId, "unknown_note"),
        (NoteSetFieldError::NoteNotFound, "unknown_note"),
        (NoteSetFieldError::VaultLocked, "vault_unavailable"),
        (NoteSetFieldError::CannotDecrypt, "vault_unavailable"),
        (NoteSetFieldError::PrefsUnreadable, "vault_unavailable"),
        (
            NoteSetFieldError::Io {
                io_error_kind: IoFailureKind::Other,
            },
            "vault_unavailable",
        ),
        (NoteSetFieldError::JoinFailure, "vault_unavailable"),
    ];
    for (error, expected) in cases {
        let described = format!("{error:?}");
        let mapped = super::host_adapters::set_field_refusal(error, "n", "v", "status");
        assert_eq!(
            mapped.reason(),
            expected,
            "{described} was mapped to {} instead of {expected}, and a caller acts on the \
             reason",
            mapped.reason()
        );
    }
}

// ── the lock is an error, never an empty answer ─────────────────────────────

#[test]
fn records_on_a_locked_vault_is_an_error_rather_than_an_empty_index() {
    let (state, rt) = unlocked_state();
    let host = TestHost::new(std::env::temp_dir());
    let indices = VaultIndicesState::default();
    indices.apply("a", record(Some("Projects"), "A"));
    let search = SearchIndexState::default();
    search.upsert("a", "A", "alpha");

    // While unlocked the index answers: this is the control, and it is what
    // makes the locked assertion below about the SLOT rather than about an
    // index that was empty all along.
    rt.block_on(async {
        let rows = source(&host, &state, &indices, &search)
            .records()
            .await
            .expect("an unlocked vault answers");
        assert_eq!(rows.len(), 1);
        state.take(test_vault_id()).await;
    });

    rt.block_on(async {
        assert_eq!(
            source(&host, &state, &indices, &search).records().await,
            Err(super::error::McpToolError::VaultUnavailable),
            "a locked vault must not answer with an empty index"
        );
    });
}

#[test]
fn search_on_a_locked_vault_is_an_error_rather_than_no_matches() {
    let (state, rt) = unlocked_state();
    let host = TestHost::new(std::env::temp_dir());
    let indices = VaultIndicesState::default();
    let search = SearchIndexState::default();
    search.upsert("a", "A", "alpha");

    rt.block_on(async {
        state.take(test_vault_id()).await;
        // The index still holds the document: nothing cleared it, because
        // clearing an index is the lock path's job, not this source's. That is
        // what makes the error below about the SLOT rather than about a genuine
        // no-match — a distinction `note_search_core` alone collapses, since it
        // degrades to an empty vector on a locked slot.
        assert!(!search.query("alpha").is_empty(), "the index still ranks");
        assert_eq!(
            source(&host, &state, &indices, &search)
                .search_exact("alpha", 10)
                .await,
            Err(super::error::McpToolError::VaultUnavailable)
        );
    });
}

// ── one note, several index documents, one hit ──────────────────────────────

#[test]
fn search_collapses_one_notes_attachment_docs_into_one_hit() {
    let (state, rt) = unlocked_state();
    let host = TestHost::new(std::env::temp_dir());
    let indices = VaultIndicesState::default();
    let search = SearchIndexState::default();
    // The note's own body doc AND an extracted-attachment doc, both matching the
    // same term and both decoding to the same note id. The attachment id must be
    // the canonical 64 lowercase hex, or `parse_search_doc_id` treats the whole
    // `att:…` string as a plain note id and the fixture never reaches the
    // duplicated state (which is how the first version of this test passed while
    // proving nothing).
    search.upsert("note-a", "Ledger", "the quarterly ledger");
    let attachment_id = "b".repeat(64);
    search.set_note_attachments(
        "note-a",
        &[(
            attachment_id,
            "ledger.pdf".to_string(),
            "the quarterly ledger, attached".to_string(),
        )],
    );

    // The fixture can reach the duplicated state, asserted on the RAW index:
    // with only one matching document the dedupe below would be untested.
    let raw = search.query("quarterly");
    assert_eq!(
        raw.len(),
        2,
        "the fixture must hold two documents for one note, or the dedupe is untested"
    );

    rt.block_on(async {
        let hits = source(&host, &state, &indices, &search)
            .search_exact("quarterly", 10)
            .await
            .expect("unlocked");
        assert_eq!(hits.len(), 1, "one note must come back as one hit");
        assert_eq!(hits[0].note_id, "note-a");
    });
}

#[test]
fn folder_search_filters_the_full_ranking_before_the_palette_cap() {
    let (state, rt) = unlocked_state();
    let host = TestHost::new(std::env::temp_dir());
    let indices = VaultIndicesState::default();
    let search = SearchIndexState::default();
    // Fifty-five short hits fill the old global top 50. The folder member's
    // long body ranks below them, and the other folder's bodies are never read:
    // folder filtering happens before row construction.
    for index in 0..55 {
        let id = format!("a-{index:02}");
        search.upsert(&id, &id, "shared term");
        indices.apply(&id, record(Some("Elsewhere/"), &id));
    }
    // A longer document scores lower for the same single match, keeping the
    // target below the cap without depending on id tie-breaking.
    search.upsert(
        "z-target",
        "Target",
        &format!("shared term {}", "filler ".repeat(1_000)),
    );
    indices.apply("z-target", record(Some("Wanted/"), "Target"));
    search.upsert(
        "z-target-2",
        "Target 2",
        &format!("shared term {}", "filler ".repeat(1_000)),
    );
    indices.apply("z-target-2", record(Some("Wanted/"), "Target 2"));
    let source = source(&host, &state, &indices, &search);
    rt.block_on(async {
        let raw = search.query_exact("shared");
        assert!(raw.len() > 50);
        assert!(
            raw.iter().take(50).all(|hit| hit.id != "z-target"),
            "the fixture must place the folder member below the old cap; position={:?}",
            raw.iter().position(|hit| hit.id == "z-target")
        );
        let all = source
            .search_exact("shared", usize::MAX)
            .await
            .expect("unlocked");
        assert_eq!(all.len(), 57, "the MCP source sees the uncapped pass");
        assert!(all.iter().any(|hit| hit.note_id == "z-target"));
        assert!(all.iter().any(|hit| hit.note_id == "z-target-2"));
    });

    // Exercise the full tool over the same adapter with a body-read wrapper:
    // only the surviving folder member's body is needed.
    struct WithTargetBody<'a> {
        inner: VaultNoteSource<'a>,
        body: String,
    }
    #[async_trait::async_trait]
    impl McpNoteSource for WithTargetBody<'_> {
        async fn records(&self) -> Result<BTreeMap<String, NoteRecord>, McpToolError> {
            self.inner.records().await
        }
        async fn read_body(&self, note_id: &str) -> Result<String, McpToolError> {
            if note_id.starts_with("z-target") {
                Ok(self.body.clone())
            } else {
                self.inner.read_body(note_id).await
            }
        }
        async fn search_exact(
            &self,
            query: &str,
            limit: usize,
        ) -> Result<Vec<crate::plugins::agent::tools::SearchHit>, McpToolError> {
            self.inner.search_exact(query, limit).await
        }
        async fn search_folded(
            &self,
            query: &str,
            limit: usize,
        ) -> Result<Vec<crate::plugins::agent::tools::SearchHit>, McpToolError> {
            self.inner.search_folded(query, limit).await
        }
        async fn files(&self) -> Result<Vec<super::tools::FileRow>, McpToolError> {
            self.inner.files().await
        }
        async fn file_text(&self, id: &str) -> Result<Option<String>, McpToolError> {
            self.inner.file_text(id).await
        }
        async fn calendar(
            &self,
            from: &str,
            to: &str,
            zone: Option<&str>,
        ) -> Result<Vec<crate::plugins::vault_indices::calendar::CalendarRow>, McpToolError>
        {
            self.inner.calendar(from, to, zone).await
        }
        async fn views(&self) -> Result<Vec<super::tools::ViewRow>, McpToolError> {
            self.inner.views().await
        }
    }
    let wrapped = WithTargetBody {
        inner: source,
        body: "---\nfolder: Wanted/\ntitle: Target\n---\nshared term".to_string(),
    };
    let page = rt
        .block_on(super::tools::note_search(
            &scope_excluding_private(),
            super::tools::NoteSearchRequest {
                recursive: false,
                cursor: None,
                state: None,
                tag: None,
                property: None,
                task: None,
                backlink_of: None,
                heading: None,

                query: "shared".to_string(),
                folder: Some("Wanted".to_string()),
                limit: Some(1),
            },
            &wrapped,
        ))
        .expect("the folder member below the global cap is found");
    assert_eq!(page.total_count, 2, "both folder members count");
    assert_eq!(page.len(), 1, "the requested limit still shapes the page");
    assert_eq!(page[0].note_id, "z-target");
    assert!(page.truncated);
}

#[test]
fn search_stops_at_the_limit_it_was_asked_for() {
    let (state, rt) = unlocked_state();
    let host = TestHost::new(std::env::temp_dir());
    let indices = VaultIndicesState::default();
    let search = SearchIndexState::default();
    for id in ["a", "b", "c"] {
        search.upsert(id, id, "shared term");
    }

    rt.block_on(async {
        let hits = source(&host, &state, &indices, &search)
            .search_exact("shared", 2)
            .await
            .expect("unlocked");
        assert_eq!(hits.len(), 2, "the caller's over-fetch bound is honoured");
    });
}

// ── the door's own order: the lock is answered before prefs are read ────────

#[test]
fn door_call_answers_vault_locked_before_it_touches_prefs() {
    // No vault directory is created and no prefs blob exists: if the prefs read
    // ran first this would answer `Io`. `VaultLocked` is therefore proof that
    // the slot check comes first, which is what keeps a locked vault from being
    // reported as a failing disk.
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime build");
    let host = TestHost::new(std::env::temp_dir());
    let state = VaultRuntimeState::default();
    let indices = VaultIndicesState::default();
    let search = SearchIndexState::default();
    let hooks: crate::hooks::Hooks = std::sync::Arc::new(crate::hooks::NoopHooks);
    let arguments = json!({ "query": "alpha" });

    rt.block_on(async {
        let registry = crate::plugins::live::LiveSessionRegistry::new();
        let outcome = door_call(
            DoorContext {
                host: &host,
                state: &state,
                indices: &indices,
                search: &search,
                hooks: &hooks,
                registry: &registry,
                io: &StdVaultIo,
                app_version: "0.19.0-test",
                refs: Box::leak(Box::new(
                    crate::plugins::attachments::reconcile::AttachmentRefsState::default(),
                )),
            },
            super::tools::WireCall {
                connection: "claude-desktop",
                tool: "note_search",
                arguments: &arguments,
            },
        )
        .await;
        assert_eq!(outcome, McpCallOutcome::VaultLocked);
    });
}

// ── myne#84: the folded fallback, through the door's own source ─────────────

/// A grant that reads everything except `Private/`.
fn scope_excluding_private() -> super::scope::ConnectionScope {
    use protocol::{McpConnectionGrant, McpScopeModel};
    let mut map: BTreeMap<String, McpConnectionGrant> = BTreeMap::new();
    map.insert(
        "claude-desktop".to_string(),
        McpConnectionGrant {
            model: McpScopeModel::Exclude,
            folders: Vec::new(),
            excluded_folders: vec!["Private".to_string()],
            approved_at: 1_700_000_000,
            last_used_at: None,
            write_folders: Vec::new(),
            write_follows_read: false,
            disabled_verbs: Vec::new(),
            visible_states: Vec::new(),
        },
    );
    super::scope::resolve_scope("claude-desktop", &map)
}

/// The desktop index, the door's source and the tool's clamp, in that order.
///
/// The index decides exact-first, so `sirket` with a literal `sirket` note in the
/// vault is answered by THAT note and the folded pass is not merged into it. The
/// clamp then runs on that answer, and the literal note sits in a folder the grant
/// leaves out — which is the case myne-md/myne#170 is about: the exact answer is
/// real, but every row of it is discarded, so the door asks for the folded pass
/// itself rather than returning nothing while `şirketin` sits in the vault.
///
/// A real note on disk, because a surviving row costs a body read. `test_vault_id()`
/// is the legacy id, so the host resolves the vault root to `<app_data>/vault`.
#[test]
fn a_folded_hit_reaches_the_door_when_every_exact_hit_is_clamped_away() {
    let (state, rt) = unlocked_state();
    let dir = ScopedTempDir::new("mcp-door-folded").expect("temp dir");
    let host = TestHost::new(dir.path());
    let vault_root = dir
        .path()
        .join("data")
        .join(crate::paths::LEGACY_VAULT_DIR_NAME);
    rt.block_on(StdVaultIo.create_dir_all(&vault_root))
        .expect("vault root");
    seed_real_vault_meta(&vault_root, 0x5a);
    rt.block_on(StdVaultIo.create_dir_all(&vault_root.join("notes")))
        .expect("notes dir");

    let indices = VaultIndicesState::default();
    let search = SearchIndexState::default();

    let accented = rt
        .block_on(note_create_with_dir(
            vault_root.join("notes"),
            &state,
            "şirketin yıllık geliri".to_string(),
            &StdVaultIo,
            &host,
        ))
        .expect("create the accented note");
    search.upsert(&accented, "Rapor", "şirketin yıllık geliri");
    indices.apply(&accented, record(Some("Projects/"), "Rapor"));
    // In the INDEX and outside the grant: the exact hit the door has to discard.
    search.upsert("literal", "Report", "the sirket report");
    indices.apply("literal", record(Some("Private/"), "Report"));

    let scope = scope_excluding_private();
    let source = source(&host, &state, &indices, &search);

    rt.block_on(async {
        // Exact first, at the source the door actually calls.
        let hits = source.search_exact("sirket", 10).await.expect("unlocked");
        assert_eq!(
            hits.iter().map(|h| h.note_id.as_str()).collect::<Vec<_>>(),
            vec!["literal"],
            "an exact hit ends the query; the folded note is not merged in"
        );

        // The clamp discards that one hit, so the door retries folded and the
        // accented note — live, and inside the grant — becomes the row.
        let rows = super::tools::note_search(
            &scope,
            super::tools::NoteSearchRequest {
                recursive: false,
                cursor: None,
                state: None,
                tag: None,
                property: None,
                task: None,
                backlink_of: None,
                heading: None,

                query: "sirket".to_string(),
                folder: None,
                limit: None,
            },
            &source,
        )
        .await
        .expect("granted");
        assert_eq!(
            rows.items
                .iter()
                .map(|row| row.note_id.as_str())
                .collect::<Vec<_>>(),
            vec![accented.as_str()],
            "rows: {:?}",
            rows.items
        );
        assert_eq!(rows.total_count, 1);
        assert!(!rows.truncated);
        assert!(
            scope.covers_key("private"),
            "precondition: the literal note's folder is outside the grant"
        );
    });
}

// ── live editor sessions, through the real MCP door ───────────────────────

const LIVE_VIEW_ID: &str = "0190a000-0000-7000-8000-0000000000aa";

struct LiveDoorFixture {
    _dir: ScopedTempDir,
    host: Arc<TestHost>,
    state: VaultRuntimeState,
    indices: VaultIndicesState,
    search: SearchIndexState,
    recorder: Arc<RecordingHooks>,
    registry: Arc<crate::plugins::live::LiveSessionRegistry>,
    note_id: String,
}

impl LiveDoorFixture {
    async fn new(label: &str, open: bool) -> Self {
        use protocol::saved_view::{FilterNode, SavedView, ViewType};
        use protocol::{
            derive_subkey_versioned, encode_prefs_blob_versioned, McpConnectionGrant,
            McpScopeModel, MetaVersion, PrefsView, SubkeyRole,
        };

        let dir = ScopedTempDir::new(label).expect("temp dir");
        let host = Arc::new(TestHost::new(dir.path()));
        let vault_root = dir
            .path()
            .join("data")
            .join(crate::paths::LEGACY_VAULT_DIR_NAME);
        StdVaultIo
            .create_dir_all(&vault_root.join("notes"))
            .await
            .expect("vault notes dir");
        // NC05 is the live-session format. A v0.1 fixture would silently test only
        // the legacy stateless writer, however many live assertions it carried.
        seed_vault_meta(&vault_root, 0x5a, SeededMeta::V02);
        let state = VaultRuntimeState::default();
        state
            .set_unlocked(test_vault_id(), fixture_unlocked_with_keys(0x42, 0x99, 1))
            .await;

        let saved_view = SavedView {
            id: LIVE_VIEW_ID.to_string(),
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
            write_fields: vec!["status".to_string()],
            lanes: Vec::new(),
            template: None,
        };
        let grant = McpConnectionGrant {
            model: McpScopeModel::Exclude,
            folders: Vec::new(),
            excluded_folders: Vec::new(),
            approved_at: 1_700_000_000,
            last_used_at: None,
            write_folders: Vec::new(),
            write_follows_read: true,
            disabled_verbs: Vec::new(),
            visible_states: Vec::new(),
        };
        let prefs = PrefsView {
            saved_views: vec![saved_view],
            view_order: vec![LIVE_VIEW_ID.to_string()],
            view_approvals: BTreeMap::from([(LIVE_VIEW_ID.to_string(), 1)]),
            mcp_connections: BTreeMap::from([("claude-desktop".to_string(), grant)]),
            ..PrefsView::default()
        };
        let prefs_key =
            derive_subkey_versioned(MetaVersion::V0_2, &[0x42; 32], SubkeyRole::PrefsKey);
        let prefs_blob =
            encode_prefs_blob_versioned(MetaVersion::V0_2, &prefs_key, &[0x5a; 16], &prefs)
                .expect("seal prefs");
        StdVaultIo
            .write(
                &vault_root.join("vault.prefs"),
                &prefs_blob,
                WriteOpts::default(),
            )
            .await
            .expect("write prefs");

        let note_id = note_create_with_dir(
            vault_root.join("notes"),
            &state,
            "---\ntitle: Live note\nfolder: Projects/\n---\noriginal body\n".to_string(),
            &StdVaultIo,
            host.as_ref(),
        )
        .await
        .expect("create NC05 note");
        let indices = VaultIndicesState::default();
        indices.apply(&note_id, record(Some("Projects/"), "Live note"));
        let search = SearchIndexState::default();
        let recorder = RecordingHooks::new();
        let registry = Arc::new(crate::plugins::live::LiveSessionRegistry::new());
        if open {
            crate::plugins::live::commands::live_session_open_from_host(
                host.as_ref(),
                &state,
                registry.as_ref(),
                &StdVaultIo,
                note_id.clone(),
            )
            .await
            .expect("open the real note in a live session");
        }
        Self {
            _dir: dir,
            host,
            state,
            indices,
            search,
            recorder,
            registry,
            note_id,
        }
    }

    fn hooks(&self) -> crate::hooks::Hooks {
        self.recorder.clone()
    }

    async fn call(&self, tool: &str, arguments: &serde_json::Value) -> McpCallOutcome {
        self.call_with_io(tool, arguments, &StdVaultIo).await
    }

    async fn call_with_io(
        &self,
        tool: &str,
        arguments: &serde_json::Value,
        io: &dyn VaultIo,
    ) -> McpCallOutcome {
        let hooks = self.hooks();
        door_call(
            DoorContext {
                host: self.host.as_ref(),
                state: &self.state,
                indices: &self.indices,
                search: &self.search,
                hooks: &hooks,
                registry: self.registry.as_ref(),
                io,
                app_version: "0.19.0-test",
                refs: Box::leak(Box::new(
                    crate::plugins::attachments::reconcile::AttachmentRefsState::default(),
                )),
            },
            super::tools::WireCall {
                connection: "claude-desktop",
                tool,
                arguments,
            },
        )
        .await
    }

    fn session_text(&self) -> String {
        crate::plugins::live::commands::live_session_read_from_host(
            self.registry.as_ref(),
            self.note_id.clone(),
        )
        .expect("session remains open")
    }

    async fn disk_text(&self) -> String {
        crate::plugins::notes::commands::note_read_from_host(
            self.host.as_ref(),
            &self.state,
            self.note_id.clone(),
            &StdVaultIo,
        )
        .await
        .expect("read durable note")
    }

    fn merge_events(&self) -> usize {
        self.host
            .events()
            .iter()
            .filter(|(name, payload)| {
                *name == "sync://live-remote-merged"
                    && *payload == EventPayload::Text(self.note_id.clone())
            })
            .count()
    }

    fn assert_last_index_matches(&self, expected: &str) {
        let last = self
            .recorder
            .index_calls()
            .into_iter()
            .rev()
            .find_map(|call| match call {
                IndexCall::SearchUpsert { note_id, body, .. } if note_id == self.note_id => {
                    Some(body)
                }
                _ => None,
            })
            .expect("the durable write fed the search index");
        assert_eq!(
            last, expected,
            "the index describes the text that reached disk"
        );
    }
}

fn applied(outcome: McpCallOutcome) -> serde_json::Value {
    match outcome {
        McpCallOutcome::Result(result) => result,
        other => panic!("the MCP door refused a granted call: {other:?}"),
    }
}

#[test]
fn live_session_read_and_every_existing_note_write_go_through_the_door() {
    block_on(async {
        let fixture = LiveDoorFixture::new("mcp-door-live-writes", true).await;
        let before = fixture.session_text();
        let ram_only = format!("{before}\nRAM-only editor text\n");
        fixture
            .registry
            .with_note_mut(&fixture.note_id, |session| {
                session.apply_body_markdown(&ram_only, 1_700_000_001_000)
            })
            .expect("open session")
            .expect("apply an unflushed editor edit");
        assert!(
            !fixture.disk_text().await.contains("RAM-only"),
            "the fixture's editor edit must start ahead of disk"
        );

        let read = applied(
            fixture
                .call("note_read", &json!({"note_id": fixture.note_id}))
                .await,
        );
        assert_eq!(read["structuredContent"]["body"], json!(ram_only));
        assert_eq!(fixture.merge_events(), 0, "a read is not a remote merge");

        for (tool, arguments) in [
            (
                "note_append",
                json!({"note_id": fixture.note_id, "markdown": "mcp appended"}),
            ),
            (
                "note_edit",
                json!({
                    "note_id": fixture.note_id,
                    "source": "mcp appended",
                    "replacement": "mcp edited"
                }),
            ),
            (
                "note_move",
                json!({"note_id": fixture.note_id, "folder": "Work/"}),
            ),
            (
                "note_set_field",
                json!({
                    "note_id": fixture.note_id,
                    "view_id": LIVE_VIEW_ID,
                    "field": "status",
                    "value": "done"
                }),
            ),
        ] {
            let before_events = fixture.merge_events();
            applied(fixture.call(tool, &arguments).await);
            let session = fixture.session_text();
            let disk = fixture.disk_text().await;
            assert_eq!(disk, session, "{tool} flushed the session it patched");
            fixture.assert_last_index_matches(&session);
            assert_eq!(
                fixture.merge_events(),
                before_events + 1,
                "{tool} told the open pane to adopt the merged session"
            );
        }

        let final_text = fixture.session_text();
        assert!(final_text.contains("RAM-only editor text"));
        assert!(final_text.contains("mcp edited"));
        assert!(!final_text.contains("mcp appended"));
        assert!(final_text.contains("folder: Work/"));
        assert!(final_text.contains("status: done"));
        assert!(fixture.registry.is_note_open(&fixture.note_id));
        assert_eq!(fixture.merge_events(), 4);
    });
}

#[test]
fn the_non_open_write_keeps_the_ordinary_stateless_disk_path() {
    block_on(async {
        let fixture = LiveDoorFixture::new("mcp-door-stateless-write", false).await;
        applied(
            fixture
                .call(
                    "note_append",
                    &json!({"note_id": fixture.note_id, "markdown": "stateless append"}),
                )
                .await,
        );
        let disk = fixture.disk_text().await;
        assert!(disk.contains("stateless append"));
        fixture.assert_last_index_matches(&disk);
        assert!(!fixture.registry.is_note_open(&fixture.note_id));
        assert_eq!(fixture.merge_events(), 0);
    });
}

#[test]
fn disk_field_preflight_still_refuses_the_session_mcp_is_allowed_to_patch() {
    block_on(async {
        let fixture = LiveDoorFixture::new("mcp-field-preflight-live", true).await;
        let error = crate::plugins::notes::commands::note_set_field_check_from_host(
            fixture.host.as_ref(),
            &fixture.state,
            fixture.note_id.clone(),
            LIVE_VIEW_ID.to_string(),
            "status".to_string(),
            &StdVaultIo,
            fixture.registry.as_ref(),
        )
        .await
        .expect_err("the ordinary disk writer cannot take over a live-owned note");
        assert_eq!(
            error,
            crate::plugins::notes::error::NoteSetFieldError::LiveSessionOpen
        );
        crate::plugins::notes::commands::note_set_field_authorization_from_host(
            fixture.host.as_ref(),
            &fixture.state,
            fixture.note_id.clone(),
            LIVE_VIEW_ID.to_string(),
            "status".to_string(),
            &StdVaultIo,
        )
        .await
        .expect("MCP's session-independent authority check permits its live route");
    });
}

/// A host that lands a competing session edit at the restore-point clock read.
/// That is after the verb read and hashed its base, and before its guarded patch.
struct StaleSessionOnCapture {
    inner: Arc<TestHost>,
    registry: Arc<crate::plugins::live::LiveSessionRegistry>,
    note_id: String,
    fired: AtomicBool,
}

impl HostCtx for StaleSessionOnCapture {
    fn app_data_dir(&self) -> Result<PathBuf, HostPathError> {
        self.inner.app_data_dir()
    }
    fn app_config_dir(&self) -> Result<PathBuf, HostPathError> {
        self.inner.app_config_dir()
    }
    fn emit(&self, event: &'static str, payload: EventPayload) {
        self.inner.emit(event, payload);
    }
    fn now_unix_millis(&self) -> u64 {
        if !self.fired.swap(true, Ordering::SeqCst) {
            self.registry
                .with_note_mut(&self.note_id, |session| {
                    let current = session.markdown().expect("session markdown");
                    session
                        .apply_body_markdown(
                            &format!("{current}\nconcurrent session edit\n"),
                            1_700_000_002_000,
                        )
                        .expect("competing edit");
                })
                .expect("session is open at the race point");
        }
        self.inner.now_unix_millis()
    }
    fn monotonic_millis(&self) -> u64 {
        self.inner.monotonic_millis()
    }
}

#[test]
fn a_live_base_mismatch_reaches_the_mcp_caller_as_note_changed() {
    block_on(async {
        let fixture = LiveDoorFixture::new("mcp-door-live-base-mismatch", true).await;
        let host = StaleSessionOnCapture {
            inner: fixture.host.clone(),
            registry: fixture.registry.clone(),
            note_id: fixture.note_id.clone(),
            fired: AtomicBool::new(false),
        };
        let hooks = fixture.hooks();
        let outcome = door_call(
            DoorContext {
                host: &host,
                state: &fixture.state,
                indices: &fixture.indices,
                search: &fixture.search,
                hooks: &hooks,
                registry: fixture.registry.as_ref(),
                io: &StdVaultIo,
                app_version: "0.19.0-test",
                refs: Box::leak(Box::new(
                    crate::plugins::attachments::reconcile::AttachmentRefsState::default(),
                )),
            },
            super::tools::WireCall {
                connection: "claude-desktop",
                tool: "note_append",
                arguments: &json!({"note_id": fixture.note_id, "markdown": "must not land"}),
            },
        )
        .await;
        assert_eq!(
            outcome,
            McpCallOutcome::Refused(McpToolError::NoteChanged {
                note_id: fixture.note_id.clone()
            })
        );
        let session = fixture.session_text();
        assert!(session.contains("concurrent session edit"));
        assert!(!session.contains("must not land"));
        assert_eq!(fixture.merge_events(), 0);
    });
}

/// Closes the clean session on the third prefs read: the door's grant read, the
/// verb's preflight, then the live writer's repeated authority check. The close
/// therefore lands between the live route's check and its session read/patch.
struct CloseSessionOnSecondPrefsRead<'a> {
    host: &'a TestHost,
    state: &'a VaultRuntimeState,
    registry: &'a crate::plugins::live::LiveSessionRegistry,
    hooks: &'a crate::hooks::Hooks,
    note_id: &'a str,
    prefs_reads: AtomicUsize,
}

impl CloseSessionOnSecondPrefsRead<'_> {
    async fn maybe_close(&self, path: &Path) {
        if path.file_name().and_then(|name| name.to_str()) != Some("vault.prefs")
            || self.prefs_reads.fetch_add(1, Ordering::SeqCst) != 1
        {
            return;
        }
        crate::plugins::live::commands::live_session_close_from_host(
            self.host,
            self.state,
            self.registry,
            self.hooks,
            &StdVaultIo,
            self.note_id.to_string(),
        )
        .await
        .expect("close at the deterministic race point");
    }
}

#[async_trait::async_trait]
impl VaultIo for CloseSessionOnSecondPrefsRead<'_> {
    async fn read(&self, path: &Path) -> crate::vault_io::IoResult<Vec<u8>> {
        self.maybe_close(path).await;
        StdVaultIo.read(path).await
    }
    async fn read_prefix(&self, path: &Path, len: usize) -> crate::vault_io::IoResult<Vec<u8>> {
        StdVaultIo.read_prefix(path, len).await
    }
    async fn write(
        &self,
        path: &Path,
        bytes: &[u8],
        opts: crate::vault_io::WriteOpts,
    ) -> crate::vault_io::IoResult<()> {
        StdVaultIo.write(path, bytes, opts).await
    }
    async fn remove_file(&self, path: &Path) -> crate::vault_io::IoResult<()> {
        StdVaultIo.remove_file(path).await
    }
    async fn remove_dir_all(&self, path: &Path) -> crate::vault_io::IoResult<()> {
        StdVaultIo.remove_dir_all(path).await
    }
    async fn create_dir_all(&self, path: &Path) -> crate::vault_io::IoResult<()> {
        StdVaultIo.create_dir_all(path).await
    }
    async fn read_dir(
        &self,
        path: &Path,
    ) -> crate::vault_io::IoResult<Vec<crate::vault_io::DirEntry>> {
        StdVaultIo.read_dir(path).await
    }
    async fn exists(&self, path: &Path) -> crate::vault_io::IoResult<bool> {
        StdVaultIo.exists(path).await
    }
    async fn is_dir(&self, path: &Path) -> crate::vault_io::IoResult<bool> {
        StdVaultIo.is_dir(path).await
    }
    async fn stat(
        &self,
        path: &Path,
    ) -> crate::vault_io::IoResult<Option<crate::vault_io::FileStat>> {
        StdVaultIo.stat(path).await
    }
    async fn rename(&self, from: &Path, to: &Path) -> crate::vault_io::IoResult<()> {
        StdVaultIo.rename(from, to).await
    }
}

#[test]
fn a_session_closed_before_the_field_patch_falls_back_to_guarded_disk_write() {
    block_on(async {
        let fixture = LiveDoorFixture::new("mcp-door-live-close-race", true).await;
        let hooks = fixture.hooks();
        let io = CloseSessionOnSecondPrefsRead {
            host: fixture.host.as_ref(),
            state: &fixture.state,
            registry: fixture.registry.as_ref(),
            hooks: &hooks,
            note_id: &fixture.note_id,
            prefs_reads: AtomicUsize::new(0),
        };
        applied(
            fixture
                .call_with_io(
                    "note_set_field",
                    &json!({
                        "note_id": fixture.note_id,
                        "view_id": LIVE_VIEW_ID,
                        "field": "status",
                        "value": "done"
                    }),
                    &io,
                )
                .await,
        );
        assert!(!fixture.registry.is_note_open(&fixture.note_id));
        let disk = fixture.disk_text().await;
        assert!(disk.contains("status: done"), "{disk}");
        fixture.assert_last_index_matches(&disk);
        assert_eq!(
            fixture.merge_events(),
            0,
            "the stateless fallback has no live session to notify"
        );
    });
}
