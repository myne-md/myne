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
use crate::plugins::notes::commands::note_create_with_dir;
use crate::plugins::vault_indices::state::NoteRecord;
use crate::plugins::vault_indices::VaultIndicesState;
use crate::plugins::vault_unlock::state::{
    fixture_unlocked_with_keys, test_vault_id, VaultRuntimeState,
};
use crate::search::SearchIndexState;
use crate::test_support::{seed_real_vault_meta, ScopedTempDir};
use crate::vault_io::{StdVaultIo, VaultIo};
use serde_json::json;
use std::collections::BTreeMap;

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
        io: &StdVaultIo,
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
            disabled_verbs: Vec::new(),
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
