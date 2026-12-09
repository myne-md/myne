// SPDX-License-Identifier: AGPL-3.0-only
//! The five tools an agent run may call, and nothing else.
//!
//! The count is a ceiling rather than a starting point. Every tool is a surface
//! an instruction embedded in a note the model read can aim at, so the number is
//! a security decision: list the scope by title, read one note in full, search
//! the scope, and search the whole vault. A fifth tool is a change to that
//! decision, not an addition to this file.
//!
//! **The fifth is the calendar** (myne-md/myne#1037, grill Q15): a window read,
//! bounded by the host so "the whole calendar in one call" is not expressible, and
//! clamped by the same exclusion set as every other tool. Its argument is in
//! `decisions/ai/` and its risk row in `threat-model.md` §7.
//!
//! **The fourth was such a change, and this line was not updated with it.** The
//! header said "three" for as long as `search_vault` had existed, which is the
//! failure mode a stated count has: it stops describing the file and nothing
//! reports it. `search_vault` is the one tool that reaches outside the approved
//! scope, and it is bounded rather than open: in-scope matches come back as ids
//! to read, everything else as a folder name and a count, never an id and never
//! a title. See its own doc for why that split is the security boundary rather
//! than a rendering choice.
//!
//! **The clamp is inseparable from the operation, on purpose.** None of these
//! functions is a check a caller performs before doing the real thing; each one
//! *is* the real thing, and takes the reader or the searcher as a seam. A shape
//! where the clamp is its own `check_scope(..)` function is a shape where one
//! call site forgets it, and no compiler says so.
//!
//! **No tool takes a scope.** Every one takes the run id and asks
//! [`super::run::AgentRunState`] what that run's set is. A tool that accepted a
//! note list, a folder, or an excluded-folder set from its arguments would be
//! trusting the caller, and `decisions/ai/0462` already settled why that is not
//! available: "'the caller behaved' is not a property of a seam".

use super::error::AgentError;
use super::frontmatter::folder_of;
use super::run::AgentRunState;
use super::scope::ExclusionSource;
use crate::folder_key::{canonical_excluded, folder_matches_excluded};
use crate::plugins::vault_indices::calendar::CalendarRow;
use crate::plugins::vault_indices::state::NoteRecord;
use serde::Serialize;
use std::collections::BTreeMap;
use zeroize::Zeroizing;

/// The SYNC-14 set as it is right now, canonicalised for comparison.
///
/// Asked through the seam rather than taken as an argument: this module's header
/// records that a tool accepting an excluded-folder set from its caller would be
/// trusting the caller, which `decisions/ai/0462` already settled is not
/// available. Each tool therefore pays one prefs read, which is nothing against
/// the model round trip that precedes it.
async fn excluded_now(source: &dyn ExclusionSource) -> Result<Vec<String>, AgentError> {
    Ok(canonical_excluded(&source.excluded_now().await?))
}

/// Whether the note this record describes sits in an excluded folder.
///
/// Uses the snapshot's `folder`, which is what the list and search tools have.
/// The read tool does better (it has the body, so it sees a note MOVED into an
/// excluded folder mid-run) and says so at its own call.
fn record_excluded(records: &BTreeMap<String, NoteRecord>, id: &str, excluded: &[String]) -> bool {
    // **Fails CLOSED on an id the snapshot does not carry**, matching
    // `scope.rs::resolve_grant`, which states the rule: a note id the index does
    // not carry has no known folder, so the exclusion test cannot be applied to
    // it. This used to fall through `unwrap_or_default()` to `""`, and
    // `folder_key` skips empty entries, so every exclusion set answered "not
    // excluded" for exactly the input it could not classify. Two functions
    // applying opposite defaults to the same input, one of them arguing for its
    // choice (myne-md/myne#531 review round six).
    let Some(record) = records.get(id) else {
        return true;
    };
    let folder = record.folder.clone().unwrap_or_default();
    folder_matches_excluded(&folder, excluded)
}

/// One row of the list tool: enough for the model to choose, and no body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeEntry {
    /// The note's id.
    pub note_id: String,
    /// The note's title, or `None` when it has none. Never a body excerpt: the
    /// list tool exists so the model can pick what to read, and handing it
    /// content here would make the read tool decorative.
    pub title: Option<String>,
    /// The note's `folder:` field as the note itself carries it, or `None` for
    /// a root note.
    ///
    /// **This field is a fix, not a nicety** (myne-md/myne#848, on the user's
    /// report). A listing of ids and titles cannot answer a folder-shaped
    /// question ("analyze the notes in my inbox folder") and the model asked
    /// one had nothing to filter by. What it did instead was take the single
    /// title that happened to match the folder's own name, read it, find a
    /// `folder_index: true` note with no content, and report that the folder
    /// held exactly one note: the folder's index note standing in for the
    /// folder. The notes the user was asking about were all in that folder and
    /// none of them were named after it.
    ///
    /// The RAW value rather than a canonical key: it is what the user sees in
    /// the note's frontmatter, and the model needs the name it can act on.
    /// `move_note` takes a folder the same way. Scope RESOLUTION still uses the
    /// canonical form (`scope.rs`); this is what gets rendered.
    pub folder: Option<String>,
}

/// One scope entry as the model reads it: `<note_id> | <folder> | <title>`.
///
/// **`|`, not a space.** A folder is a path that may contain spaces (`00 -
/// INBOX/` is one this app produced) and a title is free text, so a
/// space-separated triple is ambiguous at exactly the values that matter here.
///
/// `(root)` and `(untitled)` are placeholders rather than values, which is the
/// same convention the title already used. A note whose folder or title is
/// literally `(root)` would be indistinguishable from one that has none; that
/// costs a model one `read_note` to settle, and the alternative, quoting, or a
/// second escaping layer, costs every reader of every line.
pub fn render_scope_entry(entry: &ScopeEntry) -> String {
    format!(
        "{} | {} | {}",
        entry.note_id,
        entry.folder.as_deref().unwrap_or("(root)"),
        entry.title.as_deref().unwrap_or("(untitled)")
    )
}

/// One hit from the search tool.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    /// The note's id.
    pub note_id: String,
    /// The retrieval score the existing ranker produced, passed through.
    pub score: f32,
    /// The index terms the ranker matched on this note, best first.
    ///
    /// `#[serde(skip)]` because this is a tool INPUT for the excerpt rather than an
    /// answer: a caller reads the note id and the score, and index terms are
    /// intermediate state that would only add noise to the wire (myne-md/myne#83).
    #[serde(skip)]
    pub matched_terms: Vec<String>,
}

/// Reading one note's plaintext body. The host supplies it.
///
/// A trait rather than a function parameter so the clamp in [`read_note`] cannot
/// be separated from the read: there is no way to call the reader through this
/// module without passing a run id first.
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
pub trait NoteReader: Send + Sync {
    /// Read one note's body. The implementation performs no scope check of its
    /// own; that already happened.
    async fn read_body(&self, note_id: &str) -> Result<String, AgentError>;
}

/// Searching the vault. The host supplies the existing retrieval path.
///
/// The seam returns ranked note ids rather than prompt-ready chunks, which is
/// the whole difference between this and the chat pipeline: the model picks
/// what to read in full afterwards, because an anchored edit needs the note's
/// actual bytes and a chunk is not those.
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
pub trait ScopeSearcher: Send + Sync {
    /// Rank the vault against a query. Scope filtering is this module's job, not
    /// the index's: the index does not know about runs, and teaching it would be
    /// a second place for the clamp to be wrong.
    async fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>, AgentError>;
}

/// One attachment the run can reach, as the model reads it.
///
/// **A file is not a note and does not become one.** The catalog keeps the
/// bytes and the folder; the extracted text is a cache. So a file has an id, a
/// filename and a folder, and no title and no body of its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileScopeEntry {
    /// The attachment-id, lowercase hex.
    pub attachment_id: String,
    /// The folder the attachment is filed in, raw (what the user sees), or `None`
    /// for the vault root. The clamp compares its canonical form.
    pub folder: Option<String>,
    /// The display filename.
    pub filename: Option<String>,
}

/// The attachments a run may read. The host supplies it (myne-md/myne#1075).
///
/// **There is no run-scoped id list for files, and that is deliberate.** A note
/// run is approved over a SET OF NOTES, which the user picked; an attachment is
/// approved over the folder it is filed in, which is the same set the MCP grant
/// and the library use. So the clamp here is the exclusion set alone, and it
/// rides with each operation exactly as it does for notes.
///
/// `None` in [`LoopDeps`](super::run_loop::LoopDeps) where a client cannot
/// answer, the same shape the calendar takes: the model is then told that files
/// are not readable in this run rather than being handed an empty library that
/// looks like an empty vault.
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
pub trait AttachmentScopeSource: Send + Sync {
    /// Every attachment in the vault, with its folder. No scope check: the clamp
    /// is this module's job, so there is one place it can be wrong.
    async fn list(&self) -> Result<Vec<FileScopeEntry>, AgentError>;
    /// One attachment's extracted text. `None` when nothing was extracted (a
    /// video, an unsupported type), which the model must be able to tell apart
    /// from an empty file.
    async fn read_text(&self, attachment_id: &str) -> Result<Option<String>, AgentError>;
    /// Rank attachments against a query, by their extracted text.
    async fn search(&self, query: &str, limit: usize) -> Result<Vec<FileScopeEntry>, AgentError>;
}

/// One file scope entry as the model reads it: `<attachment_id> | <folder> | <filename>`.
///
/// The same `|` discipline and the same placeholders as [`render_scope_entry`],
/// so a model that learned to read one line reads the other. The ids are
/// distinguishable by shape as well: a note id and an attachment id are both
/// 32 hex bytes, so the tools accept either and resolve by lookup.
pub fn render_file_scope_entry(entry: &FileScopeEntry) -> String {
    format!(
        "{} | {} | {}",
        entry.attachment_id,
        entry.folder.as_deref().unwrap_or("(root)"),
        entry.filename.as_deref().unwrap_or("(unnamed)")
    )
}

/// The files a run may read, clamped by the exclusion set as it is NOW.
///
/// The same clamp `list_scope` applies, one population over: a folder the user
/// excluded since the run started is a control they TIGHTENED, and a file in it
/// must not appear even as a name.
pub async fn list_scope_files(
    source: &dyn AttachmentScopeSource,
    exclusions: &dyn ExclusionSource,
) -> Result<Vec<FileScopeEntry>, AgentError> {
    let excluded = excluded_now(exclusions).await?;
    Ok(source
        .list()
        .await?
        .into_iter()
        .filter(|file| !file_excluded(file, &excluded))
        .collect())
}

/// Read one attachment's extracted text, if its folder is not excluded.
///
/// The clamp runs BEFORE the read, not after: a refused file must not be
/// decrypted, and the text of an excluded one must not exist in the process
/// even briefly.
pub async fn read_attachment(
    attachment_id: &str,
    source: &dyn AttachmentScopeSource,
    exclusions: &dyn ExclusionSource,
) -> Result<Option<String>, AgentError> {
    let excluded = excluded_now(exclusions).await?;
    let entry = source
        .list()
        .await?
        .into_iter()
        .find(|file| file.attachment_id == attachment_id)
        .ok_or_else(|| AgentError::OutOfScope {
            note_id: attachment_id.to_string(),
        })?;
    if file_excluded(&entry, &excluded) {
        return Err(AgentError::ExcludedNow);
    }
    source.read_text(attachment_id).await
}

/// Search the attachments' extracted text, clamped to what the run may read.
pub async fn search_scope_files(
    query: &str,
    limit: usize,
    source: &dyn AttachmentScopeSource,
    exclusions: &dyn ExclusionSource,
) -> Result<Vec<FileScopeEntry>, AgentError> {
    let excluded = excluded_now(exclusions).await?;
    let over = limit.saturating_mul(4).max(limit);
    let mut out = Vec::new();
    for file in source.search(query, over).await? {
        if file_excluded(&file, &excluded) {
            continue;
        }
        out.push(file);
        if out.len() == limit {
            break;
        }
    }
    Ok(out)
}

/// Whether a file's folder is excluded, using the same canonical key the notes use.
fn file_excluded(file: &FileScopeEntry, excluded: &[String]) -> bool {
    folder_matches_excluded(file.folder.as_deref().unwrap_or(""), excluded)
}

/// A [`ScopeSearcher`] that finds nothing.
///
/// The seam is a required parameter of `step` because it genuinely differs per
/// client (mobile answers it from the full-text index). Desktop's used to query
/// the AI embedding index; with the `MYR1` embedding family and the
/// retrieval-grounded search it fed retired, desktop has no index to search and
/// supplies this instead. The two search tools (`search_scope`, `search_vault`)
/// therefore answer an empty result set on that client rather than a run
/// failing, which is the honest shape for "this client has no searcher": a tool
/// error would end a run the user could have carried on by asking differently.
pub struct NoScopeSearch;

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl ScopeSearcher for NoScopeSearch {
    async fn search(&self, _query: &str, _limit: usize) -> Result<Vec<SearchHit>, AgentError> {
        Ok(Vec::new())
    }
}

/// Tool 1: the run's scope, by title.
pub async fn list_scope(
    runs: &AgentRunState,
    run_id: &str,
    records: &BTreeMap<String, NoteRecord>,
    exclusions: &dyn ExclusionSource,
) -> Result<Vec<ScopeEntry>, AgentError> {
    let scope = runs.scope(run_id)?;
    // The SYNC-14 clamp, on the set as it is NOW. The frozen grant is about what
    // the user approved; an exclusion added since is a control they TIGHTENED,
    // and `apply.rs` re-reads for the same reason at the write boundary.
    let excluded = excluded_now(exclusions).await?;
    Ok(scope
        .into_iter()
        .filter(|note_id| !record_excluded(records, note_id, &excluded))
        .map(|note_id| {
            let record = records.get(&note_id);
            ScopeEntry {
                title: record.and_then(|r| r.title.clone()),
                folder: record.and_then(|r| r.folder.clone()),
                note_id,
            }
        })
        .collect())
}

/// Tool 2: read one note in full, if it is in scope.
pub async fn read_note(
    runs: &AgentRunState,
    run_id: &str,
    note_id: &str,
    reader: &dyn NoteReader,
    exclusions: &dyn ExclusionSource,
) -> Result<String, AgentError> {
    if !runs.contains(run_id, note_id)? {
        return Err(AgentError::OutOfScope {
            note_id: note_id.to_string(),
        });
    }
    // **The clamp reads the FOLDER OFF THE BODY, exactly as `apply.rs` does.**
    // A note's folder lives in its frontmatter, so the body is the first point at
    // which it is knowable, and reading it here is what makes this tool catch the
    // two cases the write side already catches: a folder the user excluded since
    // the run started, and a note MOVED into an excluded one. The list and search
    // tools settle for the index snapshot's folder, which cannot see the move;
    // this is the tool that hands a whole note to a model, so it is the one worth
    // the extra read.
    //
    // `Zeroizing` because a refused body is AI-path plaintext that must not
    // outlive the decision (`threat-model.md` §7), and on the refusal path it is
    // dropped without ever reaching the transcript.
    let body = Zeroizing::new(reader.read_body(note_id).await?);
    let excluded = excluded_now(exclusions).await?;
    let folder = folder_of(&body);
    if folder_matches_excluded(&folder, &excluded) {
        return Err(AgentError::ExcludedNow);
    }
    Ok((*body).clone())
}

/// Tool 3: search, clamped to the run's scope.
///
/// Filtering happens after ranking rather than inside it. That costs a little
/// recall at the edges (an out-of-scope note can occupy a slot the ranker would
/// otherwise have given an in-scope one), and it buys the property that matters:
/// the index stays scope-blind, so there is exactly one place the clamp lives.
/// `limit` is applied to the clamped result, so the caller gets what it asked
/// for rather than a silently short list.
pub async fn search_scope(
    runs: &AgentRunState,
    run_id: &str,
    query: &str,
    limit: usize,
    searcher: &dyn ScopeSearcher,
    records: &BTreeMap<String, NoteRecord>,
    exclusions: &dyn ExclusionSource,
) -> Result<Vec<SearchHit>, AgentError> {
    // Resolve the run BEFORE searching. Filtering only inside the result loop
    // looks equivalent and is not: an empty result set never enters the loop, so
    // an unknown run would return `Ok(vec![])` instead of `NoSuchRun`: a tool
    // answering successfully for a run that does not exist.
    runs.view(run_id)?;
    // Over-fetch so the clamp does not turn `limit` into a ceiling nobody
    // reaches. The factor is a recall convenience with no security meaning: the
    // clamp below is what bounds the result, not this number.
    let over = limit.saturating_mul(4).max(limit);
    let ranked = searcher.search(query, over).await?;
    // One lock for the whole result set, and no copy of the scope: a 400-note
    // scope cloned per search call is 400 String allocations to answer a
    // membership question.
    let ids: Vec<String> = ranked.iter().map(|h| h.note_id.clone()).collect();
    let in_scope = runs.contains_all(run_id, &ids)?;
    // The SYNC-14 clamp rides with the scope clamp rather than after it, so a hit
    // the user has since excluded never occupies a slot. The header above already
    // argues why an excluded note must not even be ranked into view: surfacing it
    // would leak its existence.
    let excluded = excluded_now(exclusions).await?;
    let mut out = Vec::new();
    for (hit, keep) in ranked.into_iter().zip(in_scope) {
        if keep && !record_excluded(records, &hit.note_id, &excluded) {
            out.push(hit);
            if out.len() == limit {
                break;
            }
        }
    }
    Ok(out)
}

/// One folder's share of the out-of-scope matches.
///
/// **A count, and never an id or a title.** The run may not read a note outside
/// its scope, and a search that answered with note ids would hand the model a
/// handle on notes it cannot open; one that answered with titles would hand it
/// their content, since a title is note text. A folder name plus a number says
/// where the material is without saying what it is, which is what the model
/// needs to ask for a scope expansion the user then approves.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderMatches {
    /// The folder, or `None` for notes carrying no `folder:`.
    pub folder: Option<String>,
    /// How many of the ranked matches fell in it. See
    /// [`search_vault`] on what this number is and is not.
    pub count: usize,
}

/// What a vault-wide search found, split by what the run is allowed to read.
#[derive(Debug, Clone, PartialEq)]
pub struct VaultSearchResult {
    /// Matches inside the run's scope, exactly as [`search_scope`] returns them.
    pub in_scope: Vec<SearchHit>,
    /// Matches outside it, reduced to counts. Sorted by folder for a stable
    /// rendering; the ranking is not carried, because a rank per folder would
    /// be a second signal about content the run cannot read.
    pub elsewhere: Vec<FolderMatches>,
}

/// Tool 4: search the WHOLE vault, and say where the matches are.
///
/// The tool that lets a single composer answer a question about a note the run
/// was not given (myne-md/myne#552). It exists because the alternative was
/// deleting the vault-wide Ask path, and losing semantic search across the
/// vault with it.
///
/// **The scope still bounds reading, and this is where that is enforced.**
/// In-scope matches come back as ids the model may then `read_note`. Everything
/// else is collapsed into [`FolderMatches`]: a folder name and a number, so the
/// model can name where the material is and ask for the scope to be widened
/// through the approval the user answers. Nothing here lets it read a note it
/// could not read before.
///
/// **An `ai_excluded_folders` note is not counted either.** Not as an id, not
/// as a title, and not as a number: SYNC-14 makes its EXISTENCE the thing being
/// hidden, which this module's header states, so a count that included it would
/// leak exactly what the exclusion is for. `record_excluded` fails closed on an
/// id the index does not carry, so an unclassifiable note is treated as
/// excluded rather than counted.
///
/// **What the counts are.** They describe the ranked matches this search
/// looked at, not the vault. A folder showing 3 means three of the top matches
/// fell there, not that the folder holds three matching notes. The prompt says
/// so to the model, because a number that reads as a vault total is a number
/// the model will report to the user as one.
pub async fn search_vault(
    runs: &AgentRunState,
    run_id: &str,
    query: &str,
    limit: usize,
    searcher: &dyn ScopeSearcher,
    records: &BTreeMap<String, NoteRecord>,
    exclusions: &dyn ExclusionSource,
) -> Result<VaultSearchResult, AgentError> {
    // Resolve the run first, for the reason `search_scope` states: an empty
    // result set would otherwise let an unknown run answer successfully.
    runs.view(run_id)?;
    let over = limit.saturating_mul(4).max(limit);
    let ranked = searcher.search(query, over).await?;
    let ids: Vec<String> = ranked.iter().map(|h| h.note_id.clone()).collect();
    let in_scope_flags = runs.contains_all(run_id, &ids)?;
    let excluded = excluded_now(exclusions).await?;

    let mut in_scope = Vec::new();
    let mut by_folder: BTreeMap<Option<String>, usize> = BTreeMap::new();
    for (hit, keep) in ranked.into_iter().zip(in_scope_flags) {
        // The SYNC-14 clamp first, and before the in-scope test rather than
        // after it: an excluded note must not reach either arm.
        if record_excluded(records, &hit.note_id, &excluded) {
            continue;
        }
        // **And a note no grant reaches reaches neither arm either**
        // (review finding, myne#82). The scope's own header states the rule this
        // arm was breaking: a note outside the resolved set "is absent from the
        // resolved set and from the count … so it is absent from every read tool
        // as well". A trashed, tombstoned, archived or conflict copy the run may
        // not read still contributed its folder name and a count to the model's
        // context, which is both a disclosure the header denies and a wrong
        // number for the folder-shaped question this tool exists to answer. Fails
        // closed on an id the snapshot does not carry, like `record_excluded`
        // above.
        //
        // **`grantable`, not `live`** (myne#82): the run can be granted a
        // template, and a template is out of the working set by design, so
        // filtering on `live` here would hide the one note class this feature
        // exists to make reachable. The filter tracks the scope's own predicate
        // rather than the tree's.
        if !records.get(&hit.note_id).is_some_and(|r| r.grantable) {
            continue;
        }
        if keep {
            if in_scope.len() < limit {
                in_scope.push(hit);
            }
        } else {
            let folder = records.get(&hit.note_id).and_then(|r| r.folder.clone());
            *by_folder.entry(folder).or_insert(0) += 1;
        }
    }
    Ok(VaultSearchResult {
        in_scope,
        elsewhere: by_folder
            .into_iter()
            .map(|(folder, count)| FolderMatches { folder, count })
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::agent::run::AgentRunState;
    use std::collections::BTreeSet;

    fn ids(v: &[&str]) -> BTreeSet<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    fn records(pairs: &[(&str, &str)]) -> BTreeMap<String, NoteRecord> {
        pairs
            .iter()
            .map(|(id, title)| {
                (
                    id.to_string(),
                    NoteRecord {
                        title: Some((*title).to_string()),
                        ..Default::default()
                    },
                )
            })
            .collect()
    }

    struct StubReader;

    #[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
    #[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
    impl NoteReader for StubReader {
        async fn read_body(&self, note_id: &str) -> Result<String, AgentError> {
            Ok(format!("body of {note_id}"))
        }
    }

    /// A reader whose bodies carry a frontmatter `folder:`, so the read tool's
    /// clamp has something to read the folder OFF, the way it does in production.
    struct FolderReader(&'static str);

    #[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
    #[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
    impl NoteReader for FolderReader {
        async fn read_body(&self, note_id: &str) -> Result<String, AgentError> {
            Ok(format!(
                "---\nfolder: {}\n---\n\nbody of {note_id}\n",
                self.0
            ))
        }
    }

    /// The exclusion seam, answering whatever the test set it to.
    struct StubExclusions(Vec<String>);

    #[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
    #[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
    impl ExclusionSource for StubExclusions {
        async fn excluded_now(&self) -> Result<Vec<String>, AgentError> {
            Ok(self.0.clone())
        }
    }

    fn no_exclusions() -> StubExclusions {
        StubExclusions(Vec::new())
    }

    // ── The calendar tool ────────────────────────────────────────────────────

    /// A calendar reader that answers whatever the test set it to, so the tool's
    /// own behaviour (refusal text, exclusion filter, ordering) is what is measured
    /// rather than the host query underneath it.
    struct StubCalendar(Result<Vec<CalendarRow>, CalendarRefusal>);

    #[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
    #[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
    impl CalendarReader for StubCalendar {
        async fn range(
            &self,
            _from: &str,
            _to: &str,
            _zone: Option<&str>,
        ) -> Result<Vec<CalendarRow>, CalendarRefusal> {
            self.0.clone()
        }
    }

    fn row(note_id: &str, title: &str, start: &str) -> CalendarRow {
        CalendarRow {
            note_id: note_id.to_string(),
            title: Some(title.to_string()),
            folder: Some("Calendar/".to_string()),
            calendar: Some("work".to_string()),
            start: start.to_string(),
            end: None,
            timezone: Some("UTC".to_string()),
            start_utc: None,
            end_utc: None,
            all_day: false,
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

    /// A run whose approved scope is exactly `ids`, so a test can say what the tool
    /// is allowed to see rather than relying on an absent filter.
    fn scoped(ids: &[&str]) -> AgentRunState {
        let runs = AgentRunState::default();
        runs.start("r".into(), ids.iter().map(|id| id.to_string()).collect());
        runs
    }

    #[test]
    fn calendar_range_renders_one_line_per_row_and_names_the_window() {
        block(async {
            let reader = StubCalendar(Ok(vec![
                row("a", "Standup", "2026-11-05 09:00"),
                row("b", "Dentist", "2026-11-06 14:30"),
            ]));
            let (prose, payload) = calendar_range(CalendarRangeParams {
                runs: &scoped(&["a", "b"]),
                run_id: "r",
                from: "2026-11-01",
                to: "2026-11-30",
                zone: None,
                reader: Some(&reader),
                records: &records(&[("a", "Standup"), ("b", "Dentist")]),
                exclusions: &no_exclusions(),
            })
            .await
            .unwrap();
            assert!(prose.contains("2026-11-01"), "{prose}");
            assert!(prose.contains("2 entr"), "{prose}");
            let payload = payload.expect("rows are the payload");
            assert_eq!(payload.lines().count(), 2);
            assert!(payload.contains("Standup"));
        });
    }

    #[test]
    fn calendar_range_drops_a_row_whose_note_is_in_an_excluded_folder() {
        block(async {
            // SYNC-14 has no in-flight carve-out, so the tool re-reads the set and drops
            // the row itself rather than trusting the caller to have filtered.
            let mut excluded_row = row("b", "Dentist", "2026-11-06 14:30");
            excluded_row.folder = Some("Private/".to_string());
            let reader = StubCalendar(Ok(vec![
                row("a", "Standup", "2026-11-05 09:00"),
                excluded_row,
            ]));
            let mut recs = records(&[("a", "Standup"), ("b", "Dentist")]);
            recs.get_mut("b").unwrap().folder = Some("Private".to_string());
            let (prose, payload) = calendar_range(CalendarRangeParams {
                runs: &scoped(&["a", "b"]),
                run_id: "r",
                from: "2026-11-01",
                to: "2026-11-30",
                zone: None,
                reader: Some(&reader),
                records: &recs,
                exclusions: &StubExclusions(vec!["Private".to_string()]),
            })
            .await
            .unwrap();
            assert!(prose.contains("1 entr"), "{prose}");
            assert!(prose.contains("left out"), "{prose}");
            let payload = payload.expect("one row survives");
            assert!(!payload.contains("Dentist"));
        });
    }

    #[test]
    fn calendar_range_never_answers_a_note_outside_the_approved_scope() {
        // Found by review: the tool filtered folders and not the run's scope, so a run
        // approved for one note could read every event title in the vault. The other
        // read tools all consult the scope (`read_note` refuses `OutOfScope`), and the
        // threat model says in writing that this one does too.
        block(async {
            let reader = StubCalendar(Ok(vec![
                row("a", "Standup", "2026-11-05 09:00"),
                row("b", "Boarding pass", "2026-11-06 14:30"),
            ]));
            let (prose, payload) = calendar_range(CalendarRangeParams {
                runs: &scoped(&["a"]),
                run_id: "r",
                from: "2026-11-01",
                to: "2026-11-30",
                zone: None,
                reader: Some(&reader),
                records: &records(&[("a", "Standup"), ("b", "Boarding pass")]),
                exclusions: &no_exclusions(),
            })
            .await
            .unwrap();
            let body = payload.unwrap_or_default();
            assert!(body.contains("Standup"), "{body}");
            assert!(!body.contains("Boarding pass"), "{body}");
            assert!(prose.contains("1"), "{prose}");
        });
    }

    #[test]
    fn calendar_range_states_the_bound_when_the_window_is_too_wide() {
        block(async {
            // The message has to carry the number: "too wide" alone tells a model to
            // guess, and a model that guesses twice has spent the run.
            let reader = StubCalendar(Err(CalendarRefusal::WindowTooWide { max_days: 366 }));
            let (prose, payload) = calendar_range(CalendarRangeParams {
                runs: &scoped(&[]),
                run_id: "r",
                from: "2020-01-01",
                to: "2026-12-31",
                zone: None,
                reader: Some(&reader),
                records: &records(&[]),
                exclusions: &no_exclusions(),
            })
            .await
            .unwrap();
            assert!(prose.contains("366"), "{prose}");
            assert!(payload.is_none());
        });
    }

    #[test]
    fn calendar_range_says_unavailable_instead_of_ending_the_run() {
        block(async {
            let (prose, payload) = calendar_range(CalendarRangeParams {
                runs: &scoped(&["a", "b"]),
                run_id: "r",
                from: "2026-11-01",
                to: "2026-11-30",
                zone: None,
                reader: None,
                records: &records(&[]),
                exclusions: &no_exclusions(),
            })
            .await
            .unwrap();
            assert!(prose.contains("not available"), "{prose}");
            assert!(payload.is_none());
        });
    }

    struct StubSearcher(Vec<SearchHit>);

    #[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
    #[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
    impl ScopeSearcher for StubSearcher {
        async fn search(&self, _q: &str, _limit: usize) -> Result<Vec<SearchHit>, AgentError> {
            Ok(self.0.clone())
        }
    }

    /// Records carrying a folder, which the out-of-scope arm groups by.
    fn records_in(pairs: &[(&str, &str, Option<&str>)]) -> BTreeMap<String, NoteRecord> {
        pairs
            .iter()
            .map(|(id, title, folder)| {
                (
                    id.to_string(),
                    NoteRecord {
                        title: Some((*title).to_string()),
                        folder: folder.map(|f| f.to_string()),
                        ..Default::default()
                    },
                )
            })
            .collect()
    }

    fn hit(id: &str, score: f32) -> SearchHit {
        SearchHit {
            note_id: id.to_string(),
            score,
            matched_terms: Vec::new(),
        }
    }

    use crate::test_support::block_on as block;

    // ── SYNC-14 on the READ path (myne-md/myne#529 review) ──────────────────
    //
    // The write half re-reads `ai_excluded_folders` at the command boundary and
    // says why in `apply.rs`: an exclusion the user adds while a run is open is a
    // control they TIGHTENED, and `threat-model.md` §7 states the rule with no
    // in-flight carve-out. The read half did not, so a folder excluded mid-run
    // kept being read and, on the remote arm, kept being sent off device. These
    // four pin both directions of the fix.

    #[test]
    fn read_refuses_a_note_whose_folder_was_excluded_mid_run() {
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a"]));
        // In scope, and the user has since excluded the folder it sits in.
        let err = block(read_note(
            &runs,
            "r",
            "a",
            &FolderReader("Private"),
            &StubExclusions(vec!["Private".into()]),
        ))
        .unwrap_err();
        assert!(
            matches!(err, AgentError::ExcludedNow),
            "expected the read-side twin of EditRejection::ExcludedNow, got {err:?}"
        );
    }

    #[test]
    fn read_still_answers_when_nothing_is_excluded() {
        // The other direction. Without this the test above passes for a
        // `read_note` that refuses everything.
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a"]));
        let body = block(read_note(
            &runs,
            "r",
            "a",
            &FolderReader("Private"),
            &no_exclusions(),
        ))
        .unwrap();
        assert!(body.contains("body of a"));
    }

    #[test]
    fn list_drops_a_note_whose_folder_is_excluded_now() {
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a", "b"]));
        let mut recs = records(&[("a", "Kept"), ("b", "Gone")]);
        recs.get_mut("b").unwrap().folder = Some("Private".into());
        let listed = block(list_scope(
            &runs,
            "r",
            &recs,
            &StubExclusions(vec!["Private".into()]),
        ))
        .unwrap();
        assert_eq!(
            listed
                .iter()
                .map(|e| e.note_id.as_str())
                .collect::<Vec<_>>(),
            vec!["a"],
            "an excluded note must not even be named to the model"
        );
        // And the reverse: with the set empty, both are listed.
        let all = block(list_scope(&runs, "r", &recs, &no_exclusions())).unwrap();
        assert_eq!(all.len(), 2);
    }

    #[test]
    fn list_returns_only_notes_in_the_runs_set() {
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a"]));
        let recs = records(&[("a", "In"), ("b", "Out")]);
        let listed = block(list_scope(&runs, "r", &recs, &no_exclusions())).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].note_id, "a");
        assert_eq!(listed[0].title.as_deref(), Some("In"));
    }

    #[test]
    fn list_carries_the_note_s_folder_and_renders_it() {
        // **The folder is what makes a folder-shaped question answerable**
        // (myne-md/myne#848, on the user's report). Without it the model took
        // the one title that matched a folder's name, read the folder's own
        // index note, and reported that the folder held exactly one note.
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a", "b", "c"]));
        let recs = records_in(&[
            ("a", "00 - INBOX", Some("00 - INBOX/")),
            ("b", "Loose thought", Some("00 - INBOX/")),
            ("c", "Elsewhere", Some("01 - Projects/")),
        ]);
        let listed = block(list_scope(&runs, "r", &recs, &no_exclusions())).unwrap();
        assert_eq!(listed[0].folder.as_deref(), Some("00 - INBOX/"));
        assert_eq!(listed[2].folder.as_deref(), Some("01 - Projects/"));

        // And the line the model reads separates the fields, because a folder
        // path and a title both contain spaces in this app.
        let lines: Vec<String> = listed.iter().map(render_scope_entry).collect();
        assert_eq!(lines[0], "a | 00 - INBOX/ | 00 - INBOX");
        // A root note says so rather than rendering an empty field.
        let root = ScopeEntry {
            note_id: "d".into(),
            title: None,
            folder: None,
        };
        assert_eq!(render_scope_entry(&root), "d | (root) | (untitled)");
    }

    #[test]
    fn list_carries_no_body_only_a_title() {
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a"]));
        let listed = block(list_scope(
            &runs,
            "r",
            &records(&[("a", "T")]),
            &no_exclusions(),
        ))
        .unwrap();
        let json = serde_json::to_string(&listed).unwrap();
        assert!(json.contains("\"title\""));
        assert!(!json.contains("body"));
    }

    // Refusal, tested on its own for the read tool.
    #[test]
    fn read_refuses_a_note_outside_the_set_by_name() {
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a"]));
        let err = block(read_note(&runs, "r", "b", &StubReader, &no_exclusions())).unwrap_err();
        assert!(matches!(err, AgentError::OutOfScope { ref note_id } if note_id == "b"));
    }

    #[test]
    fn read_returns_the_body_for_a_note_in_the_set() {
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a"]));
        assert_eq!(
            block(read_note(&runs, "r", "a", &StubReader, &no_exclusions())).unwrap(),
            "body of a"
        );
    }

    // Refusal, tested on its own for the search tool. Note the shape: search
    // does not error on an out-of-scope hit, it drops it. Asserting the drop is
    // the equivalent assertion, and it is the one that matters, because a
    // ranker that surfaced an excluded note would leak its existence.
    #[test]
    fn search_drops_hits_outside_the_set() {
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a"]));
        let searcher = StubSearcher(vec![hit("b", 0.9), hit("a", 0.5), hit("c", 0.4)]);
        // A REAL snapshot rather than an empty map. `record_excluded` fails
        // closed on an id the snapshot does not carry, and an empty map made it
        // answer "not excluded" for everything, which is what left the clamp
        // beside it unexercised (myne-md/myne#531 review round six).
        let out = block(search_scope(
            &runs,
            "r",
            "q",
            10,
            &searcher,
            &records(&[("a", "T"), ("b", "T"), ("c", "T")]),
            &no_exclusions(),
        ))
        .unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].note_id, "a");
    }

    /// **The SYNC-14 clamp on the SEARCH path, which had the clamp and no
    /// test.** All three `search_scope` tests passed `no_exclusions()` and two
    /// also passed an empty records map, so `record_excluded` returned false
    /// unconditionally in every one and deleting the clamp left the suite green
    /// (myne-md/myne#531 review round six). The sibling tools got their clamp
    /// tests in the same change this one was missed by.
    ///
    /// Worth its own test rather than folded into `search_drops_hits_outside_the_set`:
    /// that one drops a hit for being out of SCOPE, which is the run's frozen
    /// grant. This drops a hit that IS in scope and whose folder the user has
    /// since excluded, which is the newest-answer-decides rule and a different
    /// control. On the remote arm a surfaced hit carries a note id and its rank
    /// off device, so an unexercised clamp here is an untested TB13 bound.
    #[test]
    fn search_drops_a_hit_whose_folder_is_excluded_now() {
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a", "b"]));
        let mut recs = records(&[("a", "Kept"), ("b", "Gone")]);
        recs.get_mut("b").unwrap().folder = Some("Private".into());
        let searcher = StubSearcher(vec![hit("b", 0.9), hit("a", 0.5)]);
        let out = block(search_scope(
            &runs,
            "r",
            "q",
            10,
            &searcher,
            &recs,
            &StubExclusions(vec!["Private".into()]),
        ))
        .unwrap();
        assert_eq!(
            out.iter().map(|h| h.note_id.as_str()).collect::<Vec<_>>(),
            vec!["a"],
            "an excluded note must not be surfaced, not even as a ranked id"
        );
        // The reverse, so a clamp that dropped everything would fail too.
        let both = block(search_scope(
            &runs,
            "r",
            "q",
            10,
            &StubSearcher(vec![hit("b", 0.9), hit("a", 0.5)]),
            &recs,
            &no_exclusions(),
        ))
        .unwrap();
        assert_eq!(both.len(), 2, "with the set empty both are surfaced");
    }

    /// `record_excluded` fails CLOSED on a note the index snapshot does not
    /// carry, matching `resolve_grant` (`scope.rs`), which says of the identical
    /// input: "Unknown ids fail closed. A note id the index does not carry has
    /// no known folder, so the exclusion test cannot be applied to it."
    ///
    /// It used to fail OPEN here: `records.get(id)` missing yielded `""` through
    /// `unwrap_or_default()`, and `folder_key.rs` skips empty entries, so every
    /// exclusion set answered "not excluded". Two functions applied opposite
    /// defaults to the same input and only one argued for its choice
    /// (myne-md/myne#531 review round six).
    #[test]
    fn a_note_missing_from_the_index_snapshot_is_treated_as_excluded() {
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a", "ghost"]));
        // `ghost` is in the run's frozen scope and absent from the snapshot.
        let recs = records(&[("a", "Kept")]);
        let listed = block(list_scope(
            &runs,
            "r",
            &recs,
            &StubExclusions(vec!["Private".into()]),
        ))
        .unwrap();
        assert_eq!(
            listed
                .iter()
                .map(|e| e.note_id.as_str())
                .collect::<Vec<_>>(),
            vec!["a"],
            "a note whose folder cannot be determined must not be named to the model"
        );
        let found = block(search_scope(
            &runs,
            "r",
            "q",
            10,
            &StubSearcher(vec![hit("ghost", 0.9), hit("a", 0.5)]),
            &recs,
            &StubExclusions(vec!["Private".into()]),
        ))
        .unwrap();
        assert_eq!(
            found.iter().map(|h| h.note_id.as_str()).collect::<Vec<_>>(),
            vec!["a"],
            "and not surfaced by search either"
        );
    }

    #[test]
    fn search_honours_the_limit_after_clamping_not_before() {
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a", "b", "c"]));
        let searcher = StubSearcher(vec![hit("a", 0.9), hit("b", 0.8), hit("c", 0.7)]);
        let out = block(search_scope(
            &runs,
            "r",
            "q",
            2,
            &searcher,
            &records(&[("a", "T"), ("b", "T"), ("c", "T")]),
            &no_exclusions(),
        ))
        .unwrap();
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn every_tool_refuses_an_unknown_run_rather_than_defaulting_open() {
        let runs = AgentRunState::default();
        assert!(matches!(
            block(list_scope(
                &runs,
                "nope",
                &BTreeMap::new(),
                &no_exclusions()
            )),
            Err(AgentError::NoSuchRun)
        ));
        assert!(matches!(
            block(read_note(&runs, "nope", "a", &StubReader, &no_exclusions())),
            Err(AgentError::NoSuchRun)
        ));
        assert!(matches!(
            block(search_scope(
                &runs,
                "nope",
                "q",
                5,
                &StubSearcher(vec![]),
                &BTreeMap::new(),
                &no_exclusions(),
            )),
            Err(AgentError::NoSuchRun)
        ));
    }

    // ---- search_vault (myne-md/myne#552) ------------------------------------
    //
    // The tool that lets one composer answer a question about a note the run
    // was not given. Its whole security surface is what it returns for a match
    // the run may NOT read, so that is what these pin.

    #[test]
    fn in_scope_matches_come_back_as_ids_and_the_rest_as_folder_counts() {
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a"]));
        let searcher = StubSearcher(vec![
            hit("a", 0.9),
            hit("b", 0.8),
            hit("c", 0.7),
            hit("d", 0.6),
        ]);
        let recs = records_in(&[
            ("a", "mine", Some("Work")),
            ("b", "theirs", Some("Journal")),
            ("c", "also theirs", Some("Journal")),
            ("d", "loose", None),
        ]);
        let out = block(search_vault(
            &runs,
            "r",
            "q",
            10,
            &searcher,
            &recs,
            &no_exclusions(),
        ))
        .unwrap();

        // The one note the run may read, by id.
        assert_eq!(
            out.in_scope
                .iter()
                .map(|h| h.note_id.as_str())
                .collect::<Vec<_>>(),
            vec!["a"]
        );
        // Everything else as counts. Two in one folder, one with no folder.
        assert_eq!(
            out.elsewhere,
            vec![
                FolderMatches {
                    folder: None,
                    count: 1
                },
                FolderMatches {
                    folder: Some("Journal".into()),
                    count: 2
                },
            ]
        );
    }

    #[test]
    fn an_out_of_scope_match_never_yields_an_id_or_a_title() {
        // **The boundary the tool exists to hold.** A note outside the scope
        // cannot be read, so returning its id would hand the model a handle on
        // it and returning its title would hand over note text outright. The
        // assertion is on the whole returned value rather than on one field,
        // because a later shape that added either would pass a field check.
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a"]));
        let searcher = StubSearcher(vec![hit("secret", 0.9)]);
        let recs = records_in(&[("secret", "The private title", Some("Personal"))]);
        let out = block(search_vault(
            &runs,
            "r",
            "q",
            10,
            &searcher,
            &recs,
            &no_exclusions(),
        ))
        .unwrap();

        assert!(out.in_scope.is_empty());
        let rendered = format!("{out:?}");
        assert!(!rendered.contains("secret"), "the note id leaked");
        assert!(!rendered.contains("The private title"), "the title leaked");
        // The folder and the count are what it MAY say.
        assert_eq!(
            out.elsewhere,
            vec![FolderMatches {
                folder: Some("Personal".into()),
                count: 1
            }]
        );
    }

    #[test]
    fn an_excluded_note_is_not_even_counted() {
        // SYNC-14 hides the EXISTENCE of a note in an excluded folder, which
        // this module's header states. A count including it would leak exactly
        // that, in the one arm that looks harmless because it carries no id.
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a"]));
        let searcher = StubSearcher(vec![hit("a", 0.9), hit("x", 0.8)]);
        let recs = records_in(&[
            ("a", "mine", Some("Work")),
            ("x", "hidden", Some("Private")),
        ]);
        let out = block(search_vault(
            &runs,
            "r",
            "q",
            10,
            &searcher,
            &recs,
            &StubExclusions(vec!["Private".into()]),
        ))
        .unwrap();

        assert_eq!(out.in_scope.len(), 1);
        assert!(
            out.elsewhere.is_empty(),
            "an excluded folder must not appear even as a number"
        );
    }

    #[test]
    fn a_hidden_note_is_not_counted_either() {
        // **The same rule the exclusion arm follows, for the other kind of
        // invisible note** (review finding): `scope.rs`'s header says a note
        // outside the working set "is absent from the resolved set and from the
        // count … so it is absent from every read tool as well". A trashed note
        // is not excluded by `ai_excluded_folders`, so this arm is the only one
        // that could leak it, and its folder name plus a number is exactly what
        // the run must not learn about a note it cannot read.
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a"]));
        let searcher = StubSearcher(vec![hit("a", 0.9), hit("x", 0.8)]);
        let mut recs = records_in(&[
            ("a", "mine", Some("Work")),
            ("x", "trashed but still searchable", Some("Old")),
        ]);
        let x = recs.get_mut("x").expect("x is in the fixture");
        x.live = false;
        x.grantable = false;
        let out = block(search_vault(
            &runs,
            "r",
            "q",
            10,
            &searcher,
            &recs,
            &no_exclusions(),
        ))
        .unwrap();

        assert_eq!(out.in_scope.len(), 1);
        assert!(
            out.elsewhere.is_empty(),
            "a note no grant reaches must not appear even as a number"
        );
    }

    #[test]
    fn a_granted_template_is_searchable_even_though_the_tree_hides_it() {
        // myne#82: the arm above filters on the grant verdict, so the class the
        // two verdicts split on has to be reachable HERE. A run granted the
        // weekly template and asked to change its body needs to find it; before
        // this, `search_vault` answered "not here", which is the reading that
        // turned the request into a setting change.
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["t"]));
        let searcher = StubSearcher(vec![hit("t", 0.9)]);
        let mut recs = records_in(&[("t", "Weekly", Some("Templates"))]);
        let t = recs.get_mut("t").expect("t is in the fixture");
        t.live = false;
        t.grantable = true;
        let out = block(search_vault(
            &runs,
            "r",
            "q",
            10,
            &searcher,
            &recs,
            &no_exclusions(),
        ))
        .unwrap();

        assert_eq!(out.in_scope.len(), 1, "the granted template is in scope");
        assert!(out.elsewhere.is_empty());
    }

    #[test]
    fn a_note_the_index_does_not_carry_is_treated_as_excluded() {
        // `record_excluded` fails closed, and this is the arm where that
        // matters: an unclassifiable note has no known folder, so counting it
        // would mean inventing one or grouping it with the folderless.
        let runs = AgentRunState::default();
        runs.start("r".into(), ids(&["a"]));
        let searcher = StubSearcher(vec![hit("ghost", 0.9)]);
        let recs = records_in(&[("a", "mine", Some("Work"))]);
        let out = block(search_vault(
            &runs,
            "r",
            "q",
            10,
            &searcher,
            &recs,
            &no_exclusions(),
        ))
        .unwrap();
        assert!(out.in_scope.is_empty());
        assert!(out.elsewhere.is_empty());
    }
    // ---- attachment scope (myne-md/myne#1075) --------------------------

    struct Files {
        rows: Vec<super::FileScopeEntry>,
        texts: BTreeMap<String, String>,
    }

    #[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
    #[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
    impl super::AttachmentScopeSource for Files {
        async fn list(&self) -> Result<Vec<super::FileScopeEntry>, AgentError> {
            Ok(self.rows.clone())
        }
        async fn read_text(&self, id: &str) -> Result<Option<String>, AgentError> {
            Ok(self.texts.get(id).cloned())
        }
        async fn search(
            &self,
            query: &str,
            limit: usize,
        ) -> Result<Vec<super::FileScopeEntry>, AgentError> {
            Ok(self
                .rows
                .iter()
                .filter(|r| {
                    self.texts
                        .get(&r.attachment_id)
                        .is_some_and(|t| t.contains(query))
                })
                .take(limit)
                .cloned()
                .collect())
        }
    }

    fn files() -> Files {
        Files {
            rows: vec![
                super::FileScopeEntry {
                    attachment_id: "aa".repeat(32),
                    folder: Some("Ders Notları/".to_string()),
                    filename: Some("hafta-1.pdf".to_string()),
                },
                super::FileScopeEntry {
                    attachment_id: "bb".repeat(32),
                    folder: Some("Private/".to_string()),
                    filename: Some("diary.pdf".to_string()),
                },
                super::FileScopeEntry {
                    attachment_id: "cc".repeat(32),
                    folder: None,
                    filename: Some("root.txt".to_string()),
                },
            ],
            texts: BTreeMap::from([
                ("aa".repeat(32), "kaldiraç konusu".to_string()),
                ("bb".repeat(32), "kaldiraç gizli".to_string()),
            ]),
        }
    }

    #[test]
    fn list_scope_files_drops_an_excluded_folder() {
        block(async {
            let source = files();
            let exclusions = StubExclusions(vec!["Private/".to_string()]);
            let listed = super::list_scope_files(&source, &exclusions).await.unwrap();
            let names: Vec<_> = listed.iter().filter_map(|f| f.filename.clone()).collect();
            assert_eq!(names, vec!["hafta-1.pdf", "root.txt"]);
        });
    }

    #[test]
    fn read_attachment_refuses_a_file_in_an_excluded_folder() {
        block(async {
            let source = files();
            let exclusions = StubExclusions(vec!["Private/".to_string()]);
            let refused = super::read_attachment(&"bb".repeat(32), &source, &exclusions).await;
            assert!(matches!(refused, Err(AgentError::ExcludedNow)));
        });
    }

    #[test]
    fn read_attachment_returns_the_extracted_text_and_distinguishes_none() {
        block(async {
            let source = files();
            let exclusions = no_exclusions();
            let text = super::read_attachment(&"aa".repeat(32), &source, &exclusions)
                .await
                .unwrap();
            assert_eq!(text.as_deref(), Some("kaldiraç konusu"));
            // A file with no extraction is `None`, never an empty string: the
            // model must be able to tell "nothing was extracted" from "empty".
            let none = super::read_attachment(&"cc".repeat(32), &source, &exclusions)
                .await
                .unwrap();
            assert_eq!(none, None);
        });
    }

    #[test]
    fn read_attachment_refuses_an_unknown_id() {
        block(async {
            let source = files();
            let exclusions = no_exclusions();
            let refused = super::read_attachment(&"dd".repeat(32), &source, &exclusions).await;
            assert!(matches!(refused, Err(AgentError::OutOfScope { .. })));
        });
    }

    #[test]
    fn search_scope_files_never_returns_an_excluded_hit() {
        block(async {
            let source = files();
            let exclusions = StubExclusions(vec!["Private/".to_string()]);
            let hits = super::search_scope_files("kaldiraç", 5, &source, &exclusions)
                .await
                .unwrap();
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].filename.as_deref(), Some("hafta-1.pdf"));
        });
    }
}

// ── Tool 5: the calendar ─────────────────────────────────────────────────────
//
// **The fifth tool, and the reason the ceiling moved.** This module's header says
// the count is a security decision, so a fifth tool is a change to that decision
// rather than an addition, and `decisions/ai/` carries the argument (the
// calendar's own grill, Q15, myne-md/myne#1037). The shape that argument buys is
// this: a read the model may ASK for, bounded so that "the whole calendar in one
// call" is not expressible, and clamped by the SAME exclusion set every other
// tool asks for.

/// The widest window one `calendar_range` call may cover, in days.
///
/// The host refuses a wider one and states the bound in the message
/// (`vault_indices::calendar::bound_for_window`), so this constant is the
/// model-visible half of a rule the host enforces. It is not a performance limit:
/// a year is enough to answer "what am I doing next week" and too little to
/// reconstruct a life.
/// Re-exported rather than restated: the number the MODEL is told and the number the
/// HOST enforces are one rule, and two constants with nothing tying them is how the
/// prompt and the refusal drift apart (`MAX_EMBED_DIMENSION_PX` is the precedent).
pub use super::super::vault_indices::calendar::MAX_WINDOW_DAYS as CALENDAR_MAX_WINDOW_DAYS;

/// Why a calendar read could not answer.
///
/// A refusal is CONTENT, not an error: the model is told what went wrong so it can
/// ask differently, the same posture the scope tools take. An error would end a
/// run the user could have carried on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CalendarRefusal {
    /// The window did not parse as the event wall-clock shape, or its end
    /// precedes its start.
    WindowUnreadable,
    /// The window is wider than [`CALENDAR_MAX_WINDOW_DAYS`], with the bound
    /// carried so the message can state it.
    WindowTooWide { max_days: i64 },
    /// No calendar is readable on this client (locked vault, no index).
    Unavailable,
    /// The caller named a zone this runtime cannot resolve.
    ZoneUnreadable,
}

/// The seam a `calendar_range` call reads through.
///
/// A trait rather than a snapshot, unlike `records` in `LoopDeps`, because the
/// WINDOW comes from the model's own arguments: the read cannot happen until the
/// model has named it. The clamp is still not the caller's, and deliberately: an
/// implementation is expected to ask the host for a BOUNDED read, which is where
/// the 366-day refusal and the row cap live.
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
pub trait CalendarReader: Send + Sync {
    /// The rows in `from..to`, bounded the way a model's read must be.
    ///
    /// `zone` is the window's display zone. `None` asks the host for UTC, which is
    /// the same default every other caller gets when it names none.
    async fn range(
        &self,
        from: &str,
        to: &str,
        zone: Option<&str>,
    ) -> Result<Vec<crate::plugins::vault_indices::calendar::CalendarRow>, CalendarRefusal>;
}

/// A [`CalendarReader`] with no calendar behind it.
///
/// The honest shape for a client that cannot answer: the tool reports that the
/// calendar is unreadable instead of failing the run, which is what `NoScopeSearch`
/// does for the same reason one tool up.
pub struct NoCalendar;

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl CalendarReader for NoCalendar {
    async fn range(
        &self,
        _from: &str,
        _to: &str,
        _zone: Option<&str>,
    ) -> Result<Vec<CalendarRow>, CalendarRefusal> {
        Err(CalendarRefusal::Unavailable)
    }
}

/// Everything one `calendar_range` call reads.
pub struct CalendarRangeParams<'a> {
    pub runs: &'a AgentRunState,
    pub run_id: &'a str,
    pub from: &'a str,
    pub to: &'a str,
    pub zone: Option<&'a str>,
    pub reader: Option<&'a dyn CalendarReader>,
    pub records: &'a BTreeMap<String, NoteRecord>,
    pub exclusions: &'a dyn ExclusionSource,
}

/// Tool 5: what is on the calendar between two dates.
///
/// Returns `(prose, payload)` in the split `tool_result` expects: the sentence
/// around the rows is host prose and the rows themselves carry a TITLE and a
/// CALENDAR NAME, both of which are text a user or an `.ics` file wrote, so they go
/// last and unadorned.
///
/// Two rules the model has to be able to see:
///
/// * **The exclusion set is re-read, like every other read tool.** A folder added to
///   `ai_excluded_folders` mid-run stops being read at once (SYNC-14), so a row
///   whose note sits in an excluded folder is dropped here rather than filtered by
///   the caller.
/// * **A refusal states the bound.** "Too wide" without the number tells a model to
///   guess, and a model that guesses twice has spent the run.
pub async fn calendar_range(
    params: CalendarRangeParams<'_>,
) -> Result<(String, Option<String>), AgentError> {
    let CalendarRangeParams {
        runs,
        run_id,
        from,
        to,
        zone,
        reader,
        records,
        exclusions,
    } = params;
    let Some(reader) = reader else {
        return Ok(calendar_unavailable());
    };
    let rows = match reader.range(from, to, zone).await {
        Ok(rows) => rows,
        Err(CalendarRefusal::WindowUnreadable) => {
            return Ok((
                format!(
                    "calendar_range could not read that window. Both ends must be \
                     YYYY-MM-DD, or YYYY-MM-DD HH:MM, and `to` must not come before \
                     `from`. I asked for `{from}` to `{to}`.\n"
                ),
                None,
            ));
        }
        Err(CalendarRefusal::WindowTooWide { max_days }) => {
            return Ok((
                format!(
                    "calendar_range was refused: that window is wider than {max_days} \
                     days. Ask for a narrower range and call again; the calendar is \
                     answered a window at a time, never in one call.\n"
                ),
                None,
            ));
        }
        Err(CalendarRefusal::Unavailable) => return Ok(calendar_unavailable()),
        Err(CalendarRefusal::ZoneUnreadable) => {
            return Ok((
                format!(
                    "calendar_range could not read the zone I asked for. \
                     `{zone}` is not a zone this device knows; call again without a \
                     zone or with an IANA name such as Europe/Berlin.\n",
                    zone = zone.unwrap_or("(none)"),
                ),
                None,
            ));
        }
    };

    // The SCOPE comes first, and it is resolved before anything is filtered:
    // `search_scope`'s comment above states the reason, and this tool was the one
    // read path that skipped it. Without it a run approved for one note could read
    // every event title, time and calendar name in the vault, which is the widening
    // the threat model says this tool does not perform.
    let scope = runs.scope(run_id)?;
    let excluded = excluded_now(exclusions).await?;
    let in_scope: Vec<&CalendarRow> = rows
        .iter()
        .filter(|row| scope.contains(&row.note_id))
        .collect();
    let out_of_scope = rows.len() - in_scope.len();
    let kept: Vec<&CalendarRow> = in_scope
        .into_iter()
        .filter(|row| !record_excluded(records, &row.note_id, &excluded))
        .collect();
    let dropped = out_of_scope + (rows.len() - out_of_scope - kept.len());

    let mut prose = format!(
        "calendar_range found {} entr(y/ies) between {from} and {to}{}, in start \
         order. A row that overlaps another says `conflict`.\n",
        kept.len(),
        zone.map(|zone| format!(" in {zone}")).unwrap_or_default(),
    );
    if dropped > 0 {
        prose.push_str(&format!(
            "{} entr(y/ies) were left out because their note is in a folder the user \
             excludes from the assistant.\n",
            dropped
        ));
    }
    if kept.is_empty() {
        return Ok((prose, None));
    }
    let payload = kept
        .iter()
        .map(|row| {
            let mut line = format!(
                "{start}  {title}",
                start = row.start,
                title = row.title.clone().unwrap_or_default()
            );
            if let Some(end) = &row.end {
                line.push_str(&format!("  until {end}"));
            }
            if row.all_day {
                line.push_str("  all-day");
            }
            if let Some(calendar) = &row.calendar {
                line.push_str(&format!("  [{calendar}]"));
            }
            if row.conflicts {
                line.push_str("  conflict");
            }
            line
        })
        .collect::<Vec<_>>()
        .join("\n");
    Ok((prose, Some(payload)))
}

fn calendar_unavailable() -> (String, Option<String>) {
    (
        "calendar_range is not available right now: this device has no readable \
         calendar, which usually means the vault is locked. Carry on without it, or \
         tell the user what you need.\n"
            .to_string(),
        None,
    )
}
