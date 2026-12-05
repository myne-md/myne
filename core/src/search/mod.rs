// SPDX-License-Identifier: AGPL-3.0-only
//! In-memory full-text search index core (`search-index` feature, MYND-29,
//! Task 1).
//!
//! Engine-agnostic [`SearchIndex`] trait + the v0.1 custom inverted-index
//! implementation ([`InvertedIndex`]). BM25 ranking, AND-of-terms with a
//! prefix match on the FINAL query term (type-ahead), and a title-boost so
//! title matches rank above body-only matches.
//!
//! Tokenization is NFC + Unicode lowercasing + split on non-alphanumeric —
//! **RAW tokens only**; per-language stemming + Turkish-aware lowercasing
//! land in Task 2/3. No persistence here: [`SearchIndex::to_bytes`] /
//! [`SearchIndex::from_bytes`] are the plain in-memory form; Task 7 wraps
//! them in the dedicated encrypted blob.
//!
//! The custom-vs-tantivy choice is a PRE-SHIP decision (the Task-9
//! benchmark); this trait is what keeps the engine swappable. See
//! `private-companion/features/search-index/prd.md`.
//!
//! The engine is intentionally decoupled from the notes plugin — documents
//! carry their id as a plain `String` (the note's UUID). The Tauri search
//! command (Task 5) maps `NoteId` ↔ `String` at the boundary.

#![allow(dead_code)] // public surface is consumed by the Tauri search command (Task 5)

use crate::text::{default_lower, fold_diacritics, split_nfc, turkish_lower};
use rust_stemmers::{Algorithm, Stemmer};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use whatlang::Lang;

/// Encrypted persistence + load/reconcile/rebuild for the search index
/// (MYND-29 Task 7) — see `persist.rs`.
pub mod doc_id;
pub mod persist;

/// Budget-gated benchmark harness (MYND-29 Task 9) — test-only; see `bench.rs`.
#[cfg(test)]
mod bench;

/// BM25 term-frequency saturation parameter (Lucene-standard default).
const BM25_K1: f32 = 1.2;
/// BM25 document-length normalization parameter (Lucene-standard default).
const BM25_B: f32 = 0.75;
/// Title-field boost: a term occurrence in the title counts this many times
/// a body occurrence, so a title match outranks a body-only match of similar
/// frequency (satisfies the "title ranks above body" acceptance criterion).
const TITLE_BOOST: f32 = 3.0;

/// A document to index: a note's id plus its title and body text.
#[derive(Debug, Clone)]
pub struct Document {
    pub id: String,
    pub title: String,
    pub body: String,
}

/// Which field(s) a query matched in for a given hit (MYND-40). Drives the
/// UI's "matched in body" badge: a body-only hit (`{title:false, body:true}`)
/// is a note whose title does NOT contain the query, so the palette marks it
/// — the match is never a mystery. Computed from the per-field term
/// frequencies the index already stores while scoring, so it is precise
/// (uses the engine's own stemming) and carries no plaintext, no extra pass,
/// and no on-disk-format change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct MatchedIn {
    pub title: bool,
    pub body: bool,
}

/// How many matched index terms a hit carries.
///
/// Bounded because the LAST query term matches by prefix, and a one-letter
/// prefix can hit a large slice of the index vocabulary inside a single document.
/// Eight is more than any display or excerpt needs: the excerpt anchors on the
/// earliest of them, and a count nobody reads is a cost with no benefit.
pub const MAX_MATCHED_TERMS: usize = 8;

/// A ranked search result: the document id, its display title, the BM25 score,
/// which field(s) the query matched in, and WHICH index terms matched.
#[derive(Debug, Clone, PartialEq)]
pub struct SearchHit {
    pub id: String,
    pub title: String,
    pub score: f32,
    /// Which field(s) the query matched in — drives the UI body-match badge.
    pub matched_in: MatchedIn,
    /// The index terms that matched THIS document, best contribution first, at
    /// most [`MAX_MATCHED_TERMS`].
    ///
    /// **The ranker's own answer, so nothing downstream has to guess it.** A
    /// caller that highlights or excerpts a hit used to re-search the note body
    /// for the raw query string, which fails the moment the query is more than one
    /// adjacent word or matched through a stem: an excerpt then starts at the top
    /// of the note and shows no matched term at all (myne-md/myne#83). These are
    /// posting keys, so a stem or a diacritic-folded form can appear here where
    /// the document spells something longer; a consumer matches them as prefixes.
    pub matched_terms: Vec<String>,
}

/// Engine-agnostic search-index surface. The v0.1 implementation is
/// [`InvertedIndex`]; tantivy is the documented pre-ship fallback behind
/// this same trait (PRD engine decision).
pub trait SearchIndex {
    /// Build an index from a set of documents.
    fn build(docs: Vec<Document>) -> Self
    where
        Self: Sized;
    /// Add a document, replacing any existing document with the same id.
    fn add(&mut self, doc: Document);
    /// Remove a document by id (no-op if absent).
    fn remove(&mut self, id: &str);
    /// Query the index: AND of all terms, with a prefix match on the final
    /// term (type-ahead). Returns BM25-ranked hits, best score first; ties
    /// broken by ascending id for determinism.
    fn query(&self, query: &str) -> Vec<SearchHit>;
    /// Serialize the in-memory index to bytes (plain form — Task 7 wraps
    /// this in the encrypted blob). Named `to_bytes`/`from_bytes` to avoid a
    /// name clash with serde's `Serialize::serialize`/`Deserialize::deserialize`.
    fn to_bytes(&self) -> Vec<u8>;
    /// Deserialize from [`SearchIndex::to_bytes`] bytes; `None` on malformed
    /// input.
    fn from_bytes(bytes: &[u8]) -> Option<Self>
    where
        Self: Sized;
}

// Tokenization + casefolding primitives (`split_nfc`, `default_lower`,
// `turkish_lower`) moved to the shared `crate::text` module (SYNC-2) so the
// search index and the spell engine (MYND-262) agree on word boundaries +
// casefold. Imported at the top of this module.

/// Tokenize free text into RAW index terms: NFC + default lowercase + split.
/// The language-agnostic raw layer used by BOTH indexing and the query's raw
/// form. Per-note index-side stemming lands in Task 3; index stays raw today.
fn tokenize(text: &str) -> Vec<String> {
    split_nfc(text).iter().map(|t| default_lower(t)).collect()
}

/// Expand each query term into the set of index forms it could match: the
/// raw (default-lowercased) token plus its English, German, and Turkish
/// stems (Snowball via `rust-stemmers`). The query is too short to detect a
/// language, so it is multi-stemmed across all supported languages and
/// OR-matched — no query-language guessing. (PRD asymmetry: the index detects
/// then single-stems; the query always multi-stems.) Returns one deduped
/// form-set per query term, in order. The index is raw-only until Task 3, so
/// today the raw form does the matching and the stem forms light up once
/// notes carry stems.
fn query_expansions(query: &str) -> Vec<Vec<String>> {
    let english = Stemmer::create(Algorithm::English);
    let german = Stemmer::create(Algorithm::German);
    let turkish = Stemmer::create(Algorithm::Turkish);
    split_nfc(query)
        .iter()
        .map(|token| {
            let raw = default_lower(token);
            let mut forms = vec![raw.clone()];
            let candidates = [
                english.stem(&raw).into_owned(),
                german.stem(&raw).into_owned(),
                turkish.stem(&turkish_lower(token)).into_owned(),
                // Diacritic-folded form (MYND-441). Attachment docs are indexed
                // under this form as well, because on-device OCR flattens
                // Turkish diacritics; without it, a correctly-typed `şirket`
                // could never reach a scan that was recognized as `sirketin`.
                //
                // The reach of this form is EXACTLY the set of docs indexed with
                // folded terms — i.e. attachment docs. It does not widen
                // note-body matching, because a note's postings only ever carry
                // the raw (and stemmed) forms, and `sirket` neither equals nor
                // prefixes `şirketin`. Note search is unchanged; only extractor
                // output becomes reachable through both spellings.
                fold_diacritics(token),
            ];
            for c in candidates {
                if !c.is_empty() && !forms.contains(&c) {
                    forms.push(c);
                }
            }
            forms
        })
        .collect()
}

/// Minimum token count before attempting language detection. whatlang is
/// unreliable on a few words, so below this the document is indexed raw-only.
const MIN_DETECT_TOKENS: usize = 5;

/// Detect the document's language from `text` and map it to a supported
/// Snowball algorithm — or `None` when the text is too short, detection is
/// not reliable, or the language isn't EN/TR/DE. INDEX-side only; the query
/// never detects (too short — see [`query_expansions`]).
fn detect_supported_lang(text: &str, token_count: usize) -> Option<Algorithm> {
    if token_count < MIN_DETECT_TOKENS {
        return None;
    }
    // No `is_reliable()` gate: it is too conservative on single-sentence notes
    // (rejects correctly-detected text), and a mis-detection is SAFE here — the
    // raw token is always indexed, so a wrong language only loses that note's
    // stemmed recall, never its findability. The token-count floor above is the
    // guard against detecting on too little text.
    let info = whatlang::detect(text)?;
    match info.lang() {
        Lang::Eng => Some(Algorithm::English),
        Lang::Tur => Some(Algorithm::Turkish),
        Lang::Deu => Some(Algorithm::German),
        _ => None,
    }
}

/// Short language code stored per document for the detected stemming language.
fn lang_code(algo: Algorithm) -> &'static str {
    match algo {
        Algorithm::Turkish => "tr",
        Algorithm::German => "de",
        _ => "en",
    }
}

/// Stem `token` in `algo`, casefolding first (Turkish-aware for Turkish,
/// default otherwise — the original-case token is required so Turkish İ/I are
/// handled correctly before stemming).
fn stem_in(stemmer: &Stemmer, algo: Algorithm, token: &str) -> String {
    let cased = if matches!(algo, Algorithm::Turkish) {
        turkish_lower(token)
    } else {
        default_lower(token)
    };
    stemmer.stem(&cased).into_owned()
}

/// Bump a term's frequency in one field.
fn bump(freqs: &mut HashMap<String, FieldFreq>, term: String, is_title: bool) {
    let ff = freqs.entry(term).or_default();
    if is_title {
        ff.tf_title += 1;
    } else {
        ff.tf_body += 1;
    }
}

/// Accumulate a field's tokens into `freqs`: always the raw (default-lowercased)
/// form, plus — when `stem_ctx` is set (a note whose language was detected) —
/// the detected-language stem, so the index carries both the raw token and its
/// stem. The raw form guarantees a mis-detected note stays findable; the stem
/// gives recall for the detected language. A token counts ONCE toward document
/// length regardless of how many forms it produces (length is the caller's).
fn index_field(
    freqs: &mut HashMap<String, FieldFreq>,
    tokens: &[String],
    is_title: bool,
    stem_ctx: Option<(&Stemmer, Algorithm)>,
    fold: bool,
) {
    for tok in tokens {
        let raw = default_lower(tok);
        if let Some((stemmer, algo)) = stem_ctx {
            let stem = stem_in(stemmer, algo, tok);
            if !stem.is_empty() && stem != raw {
                bump(freqs, stem, is_title);
            }
        }
        // MYND-441: attachment docs are ALSO indexed under the diacritic-folded
        // form, because their text came from an extractor (OCR) that flattens
        // Turkish diacritics. Indexing both keeps an exact match exact while
        // making the flattened spelling reachable. Note bodies are typed by the
        // user and exact, so they are not folded.
        if fold {
            let folded = fold_diacritics(tok);
            if !folded.is_empty() && folded != raw {
                bump(freqs, folded, is_title);
            }
        }
        bump(freqs, raw, is_title);
    }
}

/// Per-(term, document) frequencies, split by field so the title can be
/// boosted independently of the body.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
struct FieldFreq {
    tf_title: u32,
    tf_body: u32,
}

/// Stored per-document metadata: the public id, the total token length (for
/// BM25 document-length normalization), and the detected language.
///
/// MYND-29 Task 9 dropped the per-doc `terms: Vec<String>` field — it
/// duplicated every postings key (the dominant index-RAM cost: ~48 MB at 10k
/// notes in the benchmark) purely to make `remove` O(terms-in-doc). `remove`
/// now scans the postings once (O(distinct-terms)); `build`/`add` of a NEW id
/// short-circuit before that scan, so bulk rebuild is unaffected and only an
/// edit/delete of an EXISTING note pays the (microsecond-scale, debounced)
/// scan. The drop also shrinks the at-rest blob. See the feature
/// `progress.md` Task 9 entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct DocEntry {
    id: String,
    /// Original-case display title, returned with search hits (so the UI need
    /// not re-resolve titles for results). NOT lowercased/stemmed — display only.
    title: String,
    len: u32,
    /// Detected stemming language code (`"en"`/`"tr"`/`"de"`), or `None` when
    /// the note was indexed raw-only (too short / unsupported / unreliable).
    lang: Option<String>,
}

/// The v0.1 custom in-memory inverted index.
///
/// Internal documents are keyed by a monotonic `u32` so removal never has to
/// shift other documents' ids. `postings` is a `BTreeMap` so the final
/// query term's prefix match is a contiguous range scan.
///
/// `Clone` is for the persist path ([`SearchIndexState::snapshot`]): the
/// CPU-bound serialize + AEAD runs off the state lock on a cloned index.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct InvertedIndex {
    next_doc: u32,
    docs: HashMap<u32, DocEntry>,
    id_to_doc: HashMap<String, u32>,
    postings: BTreeMap<String, HashMap<u32, FieldFreq>>,
    total_len: u64,
}

impl InvertedIndex {
    /// BM25 contribution of a single `term` to `docid`'s score, AND — in the
    /// same lookup — OR-accumulate which field(s) `term` occurs in for `docid`
    /// into `matched_in`. Folding field-presence into the scoring lookup means a
    /// single `postings`/`docid` probe per (term, doc) feeds BOTH the score and
    /// [`SearchHit::matched_in`] (no second pass). Returns 0 — and leaves
    /// `matched_in` untouched — when the term/doc pair is absent. Uses the
    /// title-boosted effective term frequency.
    fn score_term(
        &self,
        term: &str,
        docid: u32,
        dl: f32,
        avgdl: f32,
        n: f32,
        matched_in: &mut MatchedIn,
    ) -> f32 {
        let Some(plist) = self.postings.get(term) else {
            return 0.0;
        };
        let df = plist.len() as f32;
        let Some(ff) = plist.get(&docid) else {
            return 0.0;
        };
        matched_in.title |= ff.tf_title > 0;
        matched_in.body |= ff.tf_body > 0;
        let etf = ff.tf_body as f32 + TITLE_BOOST * ff.tf_title as f32;
        if etf <= 0.0 {
            return 0.0;
        }
        // Lucene-style IDF: ln(1 + (N - df + 0.5) / (df + 0.5)) — always >= 0.
        let idf = (1.0 + (n - df + 0.5) / (df + 0.5)).ln();
        idf * (etf * (BM25_K1 + 1.0)) / (etf + BM25_K1 * (1.0 - BM25_B + BM25_B * dl / avgdl))
    }

    /// Internal doc ids of every term that begins with `prefix`, as a union
    /// set, plus the matching terms themselves (a contiguous `BTreeMap` range
    /// scan since the keys are sorted).
    fn prefix_match(&self, prefix: &str) -> (Vec<&str>, HashSet<u32>) {
        let mut terms = Vec::new();
        let mut docs = HashSet::new();
        for (term, plist) in self.postings.range(prefix.to_string()..) {
            if !term.starts_with(prefix) {
                break;
            }
            terms.push(term.as_str());
            docs.extend(plist.keys().copied());
        }
        (terms, docs)
    }

    /// Zeroize the plaintext-derived contents in place, then reset to empty
    /// (MYND-29 Task 8). The index is plaintext-derived RAM — as sensitive as
    /// the `Slot::Unlocked` keys it is torn down beside — so the lock path
    /// overwrites the term/title/note-id bytes BEFORE the backing allocations
    /// free, mirroring the keys' `Zeroizing` discipline (A6 defense-in-depth,
    /// `threat-model.md` A6 / `decisions.md` 2026-05-30 auto-lock teardown).
    ///
    /// Sensitive (zeroized): `postings` keys (plaintext-derived terms),
    /// `id_to_doc` keys + `DocEntry.id` (note ids — DENY-list correlation
    /// tags), `DocEntry.title` (plaintext-derived). Non-sensitive (dropped
    /// only): term/doc frequencies, lengths, the monotonic `u32` doc ids,
    /// the 2-char `lang` code.
    fn zeroize_in_place(&mut self) {
        use zeroize::Zeroize;
        // Drain each map by value so the owned `String` keys/fields can be
        // overwritten before they drop (a `HashMap`/`BTreeMap` key cannot be
        // mutated in place behind its hash/order).
        for (mut term, _postings) in core::mem::take(&mut self.postings) {
            term.zeroize();
        }
        for (mut id, _docid) in core::mem::take(&mut self.id_to_doc) {
            id.zeroize();
        }
        for (_docid, mut entry) in core::mem::take(&mut self.docs) {
            entry.id.zeroize();
            entry.title.zeroize();
        }
        self.next_doc = 0;
        self.total_len = 0;
    }

    /// MYND-448a: the search doc-ids of every attachment doc that links back to
    /// `note_id` (`att:<attachment>:<note_id>`). Scans the id set — O(total
    /// docs), paid only on a note re-index / delete (interactive rate), never on
    /// bulk build (whose ids are all new → the fast `add`/`remove` path). Used to
    /// drop a note's stale attachment docs before re-deriving them, and to purge
    /// them when the note is deleted.
    /// Whether this note owns any `att:` document. The delta writer asks before it
    /// asserts an EMPTY attachment set for a note whose attachment side it never
    /// saw this session (myne-md/myne#87).
    pub fn has_attachment_docs(&self, note_id: &str) -> bool {
        !self.attachment_doc_ids_of_note(note_id).is_empty()
    }

    fn attachment_doc_ids_of_note(&self, note_id: &str) -> Vec<String> {
        self.id_to_doc
            .keys()
            .filter(|id| {
                matches!(
                    doc_id::parse_search_doc_id(id),
                    doc_id::SearchDocId::Attachment { note_id: owner, .. } if owner == note_id
                )
            })
            .cloned()
            .collect()
    }

    /// Whether this index holds a document under `id`.
    ///
    /// The persistence layer asks it before writing a nonce manifest: the
    /// manifest is a claim that the accompanying index already covers each note
    /// at that nonce, and a note the index has never seen must not be in it
    /// (myne#305). `add` inserts into `id_to_doc` unconditionally — an empty
    /// note is still a document — so this is exactly "has been indexed", not
    /// "has searchable text".
    pub fn contains_doc(&self, id: &str) -> bool {
        self.id_to_doc.contains_key(id)
    }

    /// MYND-448a: remove every attachment doc linked to `note_id` (note deleted,
    /// or a pre-refresh clear). No-op when the note has no attachment docs. The
    /// note's OWN body doc (keyed by the bare `note_id`) is untouched.
    pub fn remove_note_attachments(&mut self, note_id: &str) {
        for id in self.attachment_doc_ids_of_note(note_id) {
            self.remove(&id);
        }
    }

    /// MYND-448a: replace `note_id`'s attachment docs with `atts` (each
    /// `(attachment_id_hex, title, body)`): drop the note's current attachment
    /// docs, then add the given set as `att:<attachment_id_hex>:<note_id>` docs
    /// so each embedded attachment's extracted text is its OWN searchable doc,
    /// carrying its provenance in the id. The note's own body doc is untouched —
    /// it is upserted separately with the (unfolded) note plaintext.
    pub fn set_note_attachments(&mut self, note_id: &str, atts: &[(String, String, String)]) {
        self.remove_note_attachments(note_id);
        for (attachment_id_hex, title, body) in atts {
            self.add(Document {
                id: doc_id::make_attachment_doc_id(attachment_id_hex, note_id),
                title: title.clone(),
                body: body.clone(),
            });
        }
    }
}

impl SearchIndex for InvertedIndex {
    fn build(docs: Vec<Document>) -> Self {
        let mut index = Self::default();
        for doc in docs {
            index.add(doc);
        }
        index
    }

    fn add(&mut self, doc: Document) {
        // Replace semantics: drop any prior document with this id first.
        self.remove(&doc.id);

        // MYND-448a: an attachment doc (`att:<attachment>:<note>`) carries the
        // embedding note's title for DISPLAY only (the result-row context line).
        // Indexing that title would let the attachment match on the note's TITLE
        // — a spurious "in attachment" content hit that also ranks high via
        // TITLE_BOOST and multiplies per embedded attachment. So the title FIELD
        // is indexed ONLY for note docs; an attachment doc is searchable purely
        // by its extracted text (its `body`). `DocEntry.title` below still stores
        // the note title, so the row's display is unaffected.
        let index_title = !matches!(
            doc_id::parse_search_doc_id(&doc.id),
            doc_id::SearchDocId::Attachment { .. }
        );

        // Original-case tokens (so Turkish casefolding before stemming is
        // correct); the raw index form is the default-lowercased token.
        let title_split = split_nfc(&doc.title);
        let body_split = split_nfc(&doc.body);
        // Un-indexed title tokens are NOT counted toward the BM25 doc length (an
        // attachment doc's length is its body only) — counting them would dilute
        // its term-frequency normalization against content it can't match on.
        let len = if index_title {
            (title_split.len() + body_split.len()) as u32
        } else {
            body_split.len() as u32
        };

        // Detect the note's language (enough-text gated) and single-stem the
        // index in that one language; ALWAYS also index the raw token. The
        // query (Task 2) stays multi-stemmed — this is the deliberate asymmetry.
        // Detect on the body alone: it dominates the text, so this avoids
        // allocating a full title+body copy per note just to sample whatlang
        // (the gate still counts all tokens via `len`).
        let algo = detect_supported_lang(&doc.body, len as usize);
        let stemmer = algo.map(Stemmer::create);
        let stem_ctx = stemmer.as_ref().zip(algo);

        // MYND-441: an attachment doc's body is EXTRACTOR output, not typed
        // text. The OCR generation flattens Turkish diacritics (measured: no
        // available on-device model reproduces them reliably), so those docs are
        // additionally indexed under the diacritic-folded form and the query
        // carries a matching folded variant. `index_title` already identifies an
        // attachment doc, so it doubles as the flag — a note doc is typed by the
        // user, exact, and stays unfolded.
        let fold = !index_title;

        let mut freqs: HashMap<String, FieldFreq> = HashMap::new();
        if index_title {
            index_field(&mut freqs, &title_split, true, stem_ctx, false);
        }
        index_field(&mut freqs, &body_split, false, stem_ctx, fold);

        let docid = self.next_doc;
        self.next_doc += 1;
        for (term, ff) in freqs {
            self.postings.entry(term).or_default().insert(docid, ff);
        }
        self.docs.insert(
            docid,
            DocEntry {
                id: doc.id.clone(),
                title: doc.title.clone(),
                len,
                lang: algo.map(|a| lang_code(a).to_string()),
            },
        );
        self.id_to_doc.insert(doc.id, docid);
        self.total_len += u64::from(len);
    }

    fn remove(&mut self, id: &str) {
        let Some(docid) = self.id_to_doc.remove(id) else {
            return; // NEW id (the common `build`/`add` case) → O(1), no scan
        };
        if let Some(entry) = self.docs.remove(&docid) {
            self.total_len -= u64::from(entry.len);
        }
        // Drop `docid` from every posting list it appears in, pruning lists
        // that become empty. O(distinct-terms) — paid only when an EXISTING
        // note is re-indexed or deleted (interactive rate); bulk rebuild never
        // reaches here (its ids are new → early return above). Replaces the
        // former per-doc `terms` vector (dropped in Task 9 to slim index RAM).
        self.postings.retain(|_term, plist| {
            plist.remove(&docid);
            !plist.is_empty()
        });
    }

    fn query(&self, query: &str) -> Vec<SearchHit> {
        let expansions = query_expansions(query);
        if expansions.is_empty() || self.docs.is_empty() {
            return Vec::new();
        }
        let n = self.docs.len() as f32;
        let avgdl = if self.total_len == 0 {
            1.0
        } else {
            self.total_len as f32 / n
        };

        // Each query term carries an expansion set {raw, en/de/tr stems}; a
        // doc satisfies the term if it contains ANY form (OR within the set).
        // All terms but the last require an exact form match; the last term
        // matches any form as a PREFIX (type-ahead). A candidate must satisfy
        // EVERY term (AND across terms).
        let (exact_terms, last) = expansions.split_at(expansions.len() - 1);
        let last = &last[0];

        let mut required: Vec<HashSet<u32>> = Vec::with_capacity(expansions.len());
        for forms in exact_terms {
            let mut docs: HashSet<u32> = HashSet::new();
            for form in forms {
                if let Some(plist) = self.postings.get(form) {
                    docs.extend(plist.keys().copied());
                }
            }
            if docs.is_empty() {
                return Vec::new(); // no form of this term is present → AND fails
            }
            required.push(docs);
        }

        // Last term: union of prefix matches over each expansion form. Keep the
        // matched index terms (deduped) for scoring. A `HashSet` dedups in O(1)
        // per term — a broad prefix can match many postings, so the prior
        // `Vec::contains` guard was O(n²); scoring iterates the set order-free.
        let mut last_docs: HashSet<u32> = HashSet::new();
        let mut last_terms: HashSet<String> = HashSet::new();
        for form in last {
            let (terms, docs) = self.prefix_match(form);
            last_terms.extend(terms.into_iter().map(str::to_string));
            last_docs.extend(docs);
        }
        if last_docs.is_empty() {
            return Vec::new();
        }
        required.push(last_docs);

        // Intersect from the smallest set outward.
        required.sort_by_key(HashSet::len);
        let mut candidates = required[0].clone();
        for set in &required[1..] {
            candidates.retain(|d| set.contains(d));
            if candidates.is_empty() {
                return Vec::new();
            }
        }

        let mut hits: Vec<SearchHit> = candidates
            .into_iter()
            .map(|docid| {
                let entry = &self.docs[&docid];
                let dl = entry.len as f32;
                // One lookup per (term, doc) feeds BOTH the score and matched_in
                // (see `score_term`). Each exact term contributes its best-
                // matching form's BM25 (max over forms); the last term is the
                // best over its prefix-matched index keys. Exact terms match by
                // FORM (forms are posting keys); the last term matched by PREFIX,
                // so it iterates the already-resolved `last_terms` index keys (a
                // form like "prog" is not a posting key — "programming" is).
                let mut matched_in = MatchedIn::default();
                let mut score = 0.0_f32;
                // Every form that actually contributed, so the hit can say what
                // matched rather than leaving a consumer to re-derive it.
                let mut contributed: Vec<(&str, f32)> = Vec::new();
                for forms in exact_terms {
                    let mut best = 0.0_f32;
                    for f in forms {
                        let term_score = self.score_term(f, docid, dl, avgdl, n, &mut matched_in);
                        if term_score > 0.0 {
                            contributed.push((f.as_str(), term_score));
                        }
                        best = best.max(term_score);
                    }
                    score += best;
                }
                let mut last_best = 0.0_f32;
                for t in &last_terms {
                    let term_score = self.score_term(t, docid, dl, avgdl, n, &mut matched_in);
                    if term_score > 0.0 {
                        contributed.push((t.as_str(), term_score));
                    }
                    last_best = last_best.max(term_score);
                }
                score += last_best;

                // Best contribution first, then alphabetically so two equally good
                // forms on one document rank in a stable order: a hit that named
                // its terms differently run to run would make an excerpt jump.
                contributed.sort_by(|a, b| {
                    b.1.partial_cmp(&a.1)
                        .unwrap_or(std::cmp::Ordering::Equal)
                        .then_with(|| a.0.cmp(b.0))
                });
                contributed.truncate(MAX_MATCHED_TERMS);
                let matched_terms: Vec<String> = contributed
                    .into_iter()
                    .map(|(term, _)| term.to_string())
                    .collect();

                SearchHit {
                    id: entry.id.clone(),
                    title: entry.title.clone(),
                    score,
                    matched_in,
                    matched_terms,
                }
            })
            .collect();

        hits.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.id.cmp(&b.id))
        });
        hits
    }

    fn to_bytes(&self) -> Vec<u8> {
        // In-memory → compact postcard bytes (varint, no field names). Task 9
        // switched this off serde_json — the benchmark showed JSON blew the
        // at-rest blob-size + warm-unlock budgets. `encode_snapshot` (persist)
        // is the production blob path; this trait method mirrors it.
        postcard::to_allocvec(self).unwrap_or_default()
    }

    fn from_bytes(bytes: &[u8]) -> Option<Self> {
        postcard::from_bytes(bytes).ok()
    }
}

/// Tauri-managed handle to the live in-RAM search index (MYND-29 Task 4).
///
/// Updated incrementally by the notes lifecycle — `upsert` on create/update,
/// `remove` on delete — so the current session's search never sees stale
/// content without a rebuild. Queried by the search command (Task 5) and
/// cleared on lock (Task 8). The index is plaintext-derived RAM (as sensitive
/// as the open notes); its teardown is the lock path's job.
///
/// The `std::sync::Mutex` is only ever locked WITHOUT an `.await` held (the
/// notes wrappers lock after their async core returns), so it need not be
/// async. A poisoned lock degrades to a no-op / empty result rather than
/// panicking — a search hiccup must never take down a note write.
#[derive(Default)]
pub struct SearchIndexState {
    index: std::sync::Mutex<InvertedIndex>,
    /// Bumped by every mutation (myne-md/myne#81). The persistence side compares
    /// it against [`Self::persisted_revision`] so a flush with nothing behind it
    /// writes nothing: the periodic timer used to re-encode and rewrite the whole
    /// blob every two minutes on a vault nobody had touched.
    ///
    /// Deliberately NOT part of `InvertedIndex`: it answers "has this state moved
    /// since the last write", which is a fact about persistence, and keeping it
    /// outside the index means the mutators cannot forget it by going through
    /// `InvertedIndex` rather than the state.
    revision: std::sync::atomic::AtomicU64,
    /// The revision the last successful persist observed.
    persisted_revision: std::sync::atomic::AtomicU64,
    /// Notes whose indexed INPUTS changed since the last persist, so a flush can
    /// write one delta record for them instead of the whole index
    /// (myne-md/myne#87, `docs/spec/protocol.md` §9.6.10).
    ///
    /// It holds title and body text, so it is plaintext-derived RAM of the same
    /// class as the index and [`Self::clear`] wipes it on the same path. It is
    /// bounded by [`MAX_DIRTY_NOTES`]: past that the set is dropped and a
    /// compaction is requested instead, because a flush that cannot say what
    /// changed must not guess.
    ///
    /// Separate from the index mutex, and ordered: every mutator writes this
    /// BEFORE it bumps the revision, and a flush reads the revision first. So a
    /// revision R implies nothing changed after R, a stale read can only hand the
    /// encoder notes it has already seen (an idempotent re-upsert), and a missed
    /// entry leaves the state dirty, which retries the flush.
    dirty: std::sync::Mutex<DirtyNotes>,
    /// What hydrate learned about `vault.search.delta` this session: the header
    /// generation and the end of the last verified record. `None` means the log
    /// was absent or discarded, so the next flush starts one or compacts.
    delta: std::sync::Mutex<Option<DeltaCursor>>,
}

/// How many notes one flush may describe before it compacts instead.
pub const MAX_DIRTY_NOTES: usize = 256;

/// One note's indexed inputs, as the mutators last saw them.
///
/// `None` on a field means the mutator never supplied it, which is NOT the same
/// as "empty": the encoder refuses to describe a note whose body it never saw,
/// because a record that dropped a note's terms would replay into a smaller index
/// than the base it extends (§9.6.7's equivalence property).
#[derive(Debug, Clone, Default)]
struct DirtyNote {
    body: Option<(String, String)>,
    attachments: Option<Vec<(String, String, String)>>,
    removed: bool,
}

#[derive(Default)]
struct DirtyNotes {
    notes: std::collections::BTreeMap<String, DirtyNote>,
    /// A cap was hit and the set was dropped, so nothing here describes what
    /// changed. Cleared by the persist that compacts.
    overflowed: bool,
}

impl DirtyNotes {
    fn touch(&mut self, note_id: &str) -> &mut DirtyNote {
        if !self.notes.contains_key(note_id) && self.notes.len() >= MAX_DIRTY_NOTES {
            self.notes.clear();
            self.overflowed = true;
            return self.notes.entry(note_id.to_string()).or_default();
        }
        self.notes.entry(note_id.to_string()).or_default()
    }
}

/// Where the log this session replayed ends, for the next append.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeltaCursor {
    /// The generation the log's header carries (§9.6.8).
    pub epoch: u64,
    /// The base write the log names; a flush compares it against the base on disk.
    pub base_tag: [u8; 16],
    /// Bytes replay verified. The next append truncates the file to exactly this
    /// before it writes, so a torn tail costs one record and not the log.
    pub valid_len: u64,
}

/// What one flush needs from the state to encode a delta record.
#[derive(Debug, Default)]
pub struct DirtySnapshot {
    /// The revision observed. A persist marks this persisted only after its write
    /// returns, so a mutation that lands mid-write leaves the state dirty.
    pub revision: u64,
    /// The notes to describe, in id order.
    pub notes: Vec<DirtyInput>,
    /// The state cannot describe what changed, so the caller MUST write a base
    /// instead of a record: the index was replaced wholesale, or the set hit its
    /// cap.
    pub requires_compaction: bool,
}

/// One note as a flush will encode it.
#[derive(Debug, Clone)]
pub struct DirtyInput {
    pub note_id: String,
    pub title: Option<String>,
    pub body: Option<String>,
    pub attachments: Option<Vec<(String, String, String)>>,
    pub removed: bool,
}

impl SearchIndexState {
    /// Index (or re-index) a note by id with its title + body. Replace
    /// semantics — an existing doc with the same id is fully overwritten, so
    /// an edit drops the note's stale terms and adds the new ones.
    pub fn upsert(&self, id: &str, title: &str, body: &str) {
        if let Ok(mut index) = self.index.lock() {
            index.add(Document {
                id: id.to_string(),
                title: title.to_string(),
                body: body.to_string(),
            });
            self.mark_dirty(id, |note| {
                note.body = Some((title.to_string(), body.to_string()));
                note.removed = false;
            });
            self.bump_revision();
        }
    }

    /// Drop a note from the index by id (no-op if absent).
    pub fn remove(&self, id: &str) {
        if let Ok(mut index) = self.index.lock() {
            index.remove(id);
            self.mark_removed(id);
            self.bump_revision();
        }
    }

    /// MYND-448a: replace a note's attachment-derived docs in the live index
    /// (`att:<attachment>:<note_id>`), dropping any that are no longer embedded.
    /// The note's own body doc is upserted separately via [`Self::upsert`]. Each
    /// tuple is `(attachment_id_hex, title, body)`.
    pub fn set_note_attachments(&self, note_id: &str, atts: &[(String, String, String)]) {
        if let Ok(mut index) = self.index.lock() {
            index.set_note_attachments(note_id, atts);
            self.mark_dirty(note_id, |note| {
                note.attachments = Some(atts.to_vec());
            });
            self.bump_revision();
        }
    }

    /// MYND-448a: drop a note AND its attachment docs (note delete). The note
    /// body doc is keyed by the bare `note_id`; its attachment docs are
    /// `att:*:<note_id>`. No-op on a poisoned lock.
    pub fn remove_note_and_attachments(&self, note_id: &str) {
        if let Ok(mut index) = self.index.lock() {
            index.remove(note_id);
            index.remove_note_attachments(note_id);
            self.mark_removed(note_id);
            self.bump_revision();
        }
    }

    /// Query the live index (BM25-ranked). Empty on a poisoned lock.
    pub fn query(&self, query: &str) -> Vec<SearchHit> {
        self.index
            .lock()
            .map(|index| index.query(query))
            .unwrap_or_default()
    }

    /// The current mutation revision (myne-md/myne#81).
    pub fn revision(&self) -> u64 {
        self.revision.load(std::sync::atomic::Ordering::Acquire)
    }

    /// The revision the last successful persist recorded.
    pub fn persisted_revision(&self) -> u64 {
        self.persisted_revision
            .load(std::sync::atomic::Ordering::Acquire)
    }

    /// True when nothing has changed since the last persist, so a flush has
    /// nothing to write.
    pub fn is_clean(&self) -> bool {
        self.revision() == self.persisted_revision()
    }

    /// Record that the index just reached `revision` on disk. Called AFTER a
    /// successful write, never before: a write that fails must leave the state
    /// dirty so the next flush retries instead of skipping.
    pub fn mark_persisted(&self, revision: u64) {
        self.persisted_revision
            .store(revision, std::sync::atomic::Ordering::Release);
    }

    /// Bump AFTER the mutation, while the index lock is held.
    ///
    /// A flush reads this revision BEFORE it takes the snapshot, so a bump that
    /// lands before the lock lets the flush record a revision its snapshot does
    /// not contain; `is_clean` then skips the retry and a crash keeps stale
    /// search content (review). Bumping under the same lock makes "revision R"
    /// mean "a snapshot taken under this lock holds everything up to R".
    fn bump_revision(&self) {
        self.revision
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    }

    /// Record one note's change for the next flush. MUST be called before
    /// [`Self::bump_revision`], never after: the ordering is what makes a
    /// revision mean "nothing changed after this".
    fn mark_dirty(&self, note_id: &str, f: impl FnOnce(&mut DirtyNote)) {
        if let Ok(mut dirty) = self.dirty.lock() {
            f(dirty.touch(note_id));
        }
    }

    /// A delete. The note's title and body are dropped from the set: a tombstone
    /// needs the id alone (§9.6.7).
    fn mark_removed(&self, note_id: &str) {
        self.mark_dirty(note_id, |note| {
            *note = DirtyNote {
                removed: true,
                ..DirtyNote::default()
            };
        });
    }

    /// What the next flush should encode, and the revision it belongs to.
    pub fn dirty_snapshot(&self) -> DirtySnapshot {
        // Revision FIRST: a mutation that lands after this read leaves the state
        // dirty, so the flush retries rather than skipping.
        let revision = self.revision();
        let Ok(dirty) = self.dirty.lock() else {
            return DirtySnapshot {
                revision,
                notes: Vec::new(),
                requires_compaction: true,
            };
        };
        DirtySnapshot {
            revision,
            notes: dirty
                .notes
                .iter()
                .map(|(note_id, note)| DirtyInput {
                    note_id: note_id.clone(),
                    title: note.body.as_ref().map(|(title, _)| title.clone()),
                    body: note.body.as_ref().map(|(_, body)| body.clone()),
                    attachments: note.attachments.clone(),
                    removed: note.removed,
                })
                .collect(),
            requires_compaction: dirty.overflowed,
        }
    }

    /// Mark the revision persisted and forget the notes that were written.
    ///
    /// Forgets them ONLY when nothing landed since: a mutation mid-write leaves
    /// the whole set in place, and the next flush re-encodes a few notes it has
    /// already written. An idempotent upsert is cheaper than losing one.
    pub fn settle_persisted(&self, revision: u64, written: &[String]) {
        if self.revision() != revision {
            self.mark_persisted(revision);
            return;
        }
        if let Ok(mut dirty) = self.dirty.lock() {
            for note_id in written {
                dirty.notes.remove(note_id);
            }
            dirty.overflowed = false;
        }
        self.mark_persisted(revision);
    }

    /// Where this session's replay of `vault.search.delta` ended.
    pub fn delta_cursor(&self) -> Option<DeltaCursor> {
        self.delta.lock().ok().and_then(|cursor| *cursor)
    }

    /// Record (or clear) the delta state hydrate established.
    pub fn set_delta_cursor(&self, cursor: Option<DeltaCursor>) {
        if let Ok(mut guard) = self.delta.lock() {
            *guard = cursor;
        }
    }

    /// Record a note whose indexed state hydrate rebuilt, WITHOUT touching the
    /// index: the caller already applied it, and this only makes the first flush
    /// of the session describe it.
    ///
    /// Without this, a reconcile that re-indexed changed notes would be persisted
    /// by nothing, and every unlock would decrypt the same notes again
    /// (myne-md/myne#81 accepted that cost for the whole-snapshot writer; a delta
    /// log must not inherit it).
    pub fn note_reindexed(
        &self,
        id: &str,
        title: &str,
        body: &str,
        atts: &[(String, String, String)],
    ) {
        if let Ok(mut dirty) = self.dirty.lock() {
            *dirty.touch(id) = DirtyNote {
                body: Some((title.to_string(), body.to_string())),
                attachments: Some(atts.to_vec()),
                removed: false,
            };
            self.bump_revision();
        }
    }

    /// Record a note hydrate found deleted on disk (the tombstone half).
    pub fn note_removed(&self, id: &str) {
        if let Ok(mut dirty) = self.dirty.lock() {
            *dirty.touch(id) = DirtyNote {
                removed: true,
                ..DirtyNote::default()
            };
            self.bump_revision();
        }
    }

    /// Zeroize + reset the index — the lock path uses this to wipe the
    /// plaintext-derived index alongside the keys (MYND-29 Task 8). Wired
    /// into every slot-drop site (manual `vault_lock`, idle auto-lock
    /// teardown, `vault_delete`) so no plaintext-derived terms survive a
    /// lock. No-op on a poisoned lock. See [`InvertedIndex::zeroize_in_place`].
    pub fn clear(&self) {
        if let Ok(mut index) = self.index.lock() {
            index.zeroize_in_place();
        }
        // The dirty set holds note TITLE and BODY text, so it is as sensitive as
        // the index and dies with it (myne-md/myne#87). The delta cursor carries
        // no content and is dropped with it: a locked vault has no log state.
        if let Ok(mut dirty) = self.dirty.lock() {
            *dirty = DirtyNotes::default();
        }
        if let Ok(mut delta) = self.delta.lock() {
            *delta = None;
        }
    }

    /// Swap in a freshly-built index — the load/reconcile path
    /// (`persist::hydrate_*`, Task 7) uses this on unlock to replace the
    /// empty session index with the one reconstructed from `vault.search` +
    /// the notes dir. No-op on a poisoned lock (the index stays empty;
    /// incremental updates still populate it in-session).
    pub fn replace(&self, index: InvertedIndex) {
        if let Ok(mut guard) = self.index.lock() {
            *guard = index;
        }
        // The swap starts a fresh session, so nothing describes "what changed"
        // yet. Hydrate marks the notes it rebuilt through
        // [`Self::note_reindexed`], which is what keeps the first flush of an
        // unchanged unlock from rewriting the base.
        if let Ok(mut dirty) = self.dirty.lock() {
            *dirty = DirtyNotes::default();
        }
        // A hydrated index is content RELATIVE TO WHAT IS ON DISK, so the dirty
        // gate has to see it: a session that unlocks, reindexes and then only reads
        // would otherwise never persist the reconcile, and every unlock would pay
        // the same work again (myne-md/myne#81).
        self.bump_revision();
    }

    /// Clone the current index out for persistence (`persist::persist_*`,
    /// Task 7). Cloned under the lock, then released — the (CPU-bound)
    /// serialize + AEAD encrypt happens off the lock on the returned value.
    /// Returns an empty index on a poisoned lock (degrade-to-empty,
    /// consistent with [`Self::query`] / [`Self::clear`]).
    pub fn snapshot(&self) -> InvertedIndex {
        self.index
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod revision_tests {
    use super::SearchIndexState;

    /// myne-md/myne#81: the flush is worth nothing without this. A vault nobody
    /// touched must report clean (so the timer writes nothing), every mutation must
    /// dirty it, and a FAILED write must leave it dirty rather than pretending the
    /// work landed.
    #[test]
    fn the_index_is_clean_only_after_its_revision_was_persisted() {
        let state = SearchIndexState::default();
        // A fresh index has nothing to write.
        assert!(state.is_clean());

        state.upsert("a", "Alpha", "body");
        assert!(!state.is_clean());
        let after_upsert = state.revision();
        assert!(after_upsert > 0);

        // The write records the revision it covered.
        state.mark_persisted(after_upsert);
        assert!(state.is_clean());

        // Every mutator dirties it, including the attachment ones, because all
        // four change what the snapshot would contain.
        state.remove("a");
        assert!(!state.is_clean());
        state.mark_persisted(state.revision());
        state.set_note_attachments("a", &[("att1".into(), "T".into(), "b".into())]);
        assert!(!state.is_clean());
        state.mark_persisted(state.revision());
        state.remove_note_and_attachments("a");
        assert!(!state.is_clean());

        // A mutation that lands during a write leaves the newer revision marked
        // clean-relative-to-the-OLDER one: the next flush still runs.
        let covered = state.revision();
        state.upsert("b", "Beta", "body");
        state.mark_persisted(covered);
        assert!(!state.is_clean());
        state.mark_persisted(state.revision());
        assert!(state.is_clean());

        // The load path's `replace` is a mutation too: a hydrated index is
        // content relative to what is on disk, so a session that only reads must
        // still write the reconcile out (myne-md/myne#81).
        state.replace(crate::search::InvertedIndex::default());
        assert!(!state.is_clean());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(id: &str, title: &str, body: &str) -> Document {
        Document {
            id: id.to_string(),
            title: title.to_string(),
            body: body.to_string(),
        }
    }

    fn ids(hits: &[SearchHit]) -> Vec<&str> {
        hits.iter().map(|h| h.id.as_str()).collect()
    }

    // ---- tokenization -------------------------------------------------

    #[test]
    fn tokenize_lowercases_and_splits_on_punctuation() {
        assert_eq!(
            tokenize("Hello, World! rust-lang"),
            vec!["hello", "world", "rust", "lang"]
        );
    }

    #[test]
    fn tokenize_is_case_insensitive_for_matching() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "RUST", "Async Programming"));
        // Query in a different case still matches.
        assert_eq!(ids(&idx.query("rust")), vec!["a"]);
        assert_eq!(ids(&idx.query("ASYNC")), vec!["a"]);
    }

    #[test]
    fn tokenize_nfc_normalizes_so_decomposed_matches_precomposed() {
        // Body has decomposed "café" (e + U+0301); query uses precomposed é.
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "t", "cafe\u{0301} au lait"));
        assert_eq!(ids(&idx.query("caf\u{00e9}")), vec!["a"]);
    }

    // ---- ranking / title-boost ----------------------------------------

    #[test]
    fn title_match_ranks_above_body_only_match() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("title_hit", "rust guide", "an introduction"));
        idx.add(doc("body_hit", "introduction", "a guide to rust"));
        let hits = idx.query("rust");
        assert_eq!(ids(&hits), vec!["title_hit", "body_hit"]);
        assert!(hits[0].score > hits[1].score);
    }

    #[test]
    fn bm25_ranks_higher_term_frequency_first_within_same_field() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("many", "t", "rust rust rust everywhere"));
        idx.add(doc("few", "t", "a little rust here"));
        assert_eq!(ids(&idx.query("rust")), vec!["many", "few"]);
    }

    // ---- matched_in (MYND-40): which field a hit matched in --------------

    #[test]
    fn matched_in_title_only_when_term_is_in_title_not_body() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "rust guide", "lorem ipsum dolor"));
        let hits = idx.query("rust");
        assert_eq!(
            hits[0].matched_in,
            MatchedIn {
                title: true,
                body: false
            }
        );
    }

    #[test]
    fn matched_in_body_only_when_term_is_in_body_not_title() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "notes", "rust async runtime"));
        let hits = idx.query("rust");
        assert_eq!(
            hits[0].matched_in,
            MatchedIn {
                title: false,
                body: true
            }
        );
    }

    #[test]
    fn matched_in_both_when_term_is_in_title_and_body() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "rust notes", "rust async"));
        let hits = idx.query("rust");
        assert_eq!(
            hits[0].matched_in,
            MatchedIn {
                title: true,
                body: true
            }
        );
    }

    #[test]
    fn matched_in_title_true_via_stem_where_substring_check_would_fail() {
        // Title token "run" is matched by the query "running" through the
        // engine's English stemmer (running -> run) as a non-last EXACT term.
        // A frontend `title.includes("running")` would be false; matched_in
        // must still report title:true — proving it is computed with the
        // engine's stemmer, not a substring check (MYND-40 grill Q9).
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "run guide", "lorem ipsum dolor sit"));
        let hits = idx.query("running guide");
        assert_eq!(ids(&hits), vec!["a"]);
        assert!(
            hits[0].matched_in.title,
            "stemmed title match must set title:true"
        );
        assert!(!hits[0].matched_in.body, "term is not in the body");
    }

    // ---- AND semantics ------------------------------------------------

    #[test]
    fn multi_term_query_requires_all_terms() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("both", "t", "rust and async together"));
        idx.add(doc("rust_only", "t", "rust alone"));
        idx.add(doc("async_only", "t", "async alone"));
        // "async" is exact (not last); "rust" is the last (prefix) term.
        assert_eq!(ids(&idx.query("async rust")), vec!["both"]);
    }

    #[test]
    fn absent_exact_term_yields_no_results() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "t", "rust async"));
        // "missing" is an exact (non-last) term with no postings → AND fails.
        assert!(idx.query("missing rust").is_empty());
    }

    // ---- prefix (type-ahead) on the last term -------------------------

    #[test]
    fn last_term_matches_as_prefix() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "t", "programming languages"));
        assert_eq!(ids(&idx.query("prog")), vec!["a"]);
        assert_eq!(ids(&idx.query("program")), vec!["a"]);
    }

    #[test]
    fn prefix_combines_with_and_on_earlier_terms() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("match", "t", "rust programming"));
        idx.add(doc("no_prefix", "t", "rust cooking"));
        idx.add(doc("no_rust", "t", "python programming"));
        // exact "rust" AND prefix "prog"
        assert_eq!(ids(&idx.query("rust prog")), vec!["match"]);
    }

    #[test]
    fn unmatched_prefix_yields_no_results() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "t", "rust async"));
        assert!(idx.query("zzz").is_empty());
    }

    // ---- add / remove / build -----------------------------------------

    #[test]
    fn remove_drops_document_from_results() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "t", "rust async"));
        idx.add(doc("b", "t", "rust tokio"));
        assert_eq!(ids(&idx.query("rust")).len(), 2);
        idx.remove("a");
        assert_eq!(ids(&idx.query("rust")), vec!["b"]);
    }

    #[test]
    fn add_same_id_replaces_prior_document() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "t", "rust"));
        idx.add(doc("a", "t", "python")); // same id, new content
        assert!(idx.query("rust").is_empty());
        assert_eq!(ids(&idx.query("python")), vec!["a"]);
    }

    #[test]
    fn build_indexes_all_documents() {
        let idx = InvertedIndex::build(vec![doc("a", "rust", "x"), doc("b", "y", "rust")]);
        assert_eq!(idx.query("rust").len(), 2);
    }

    #[test]
    fn empty_query_returns_nothing() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "t", "rust"));
        assert!(idx.query("").is_empty());
        assert!(idx.query("   ").is_empty());
    }

    // ---- serialize round-trip -----------------------------------------

    #[test]
    fn to_bytes_round_trip_preserves_query_results() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "rust guide", "async tokio"));
        idx.add(doc("b", "intro", "a guide to rust"));
        let bytes = idx.to_bytes();
        let restored = InvertedIndex::from_bytes(&bytes).expect("round-trips");
        assert_eq!(idx.query("rust"), restored.query("rust"));
        assert_eq!(ids(&restored.query("rust")), vec!["a", "b"]);
    }

    #[test]
    fn from_bytes_rejects_garbage() {
        assert!(InvertedIndex::from_bytes(b"not json at all").is_none());
    }

    // ---- Task 2: stemming + query multi-stem -----
    // (`turkish_lower` now lives in `crate::text` and is tested there.)

    #[test]
    fn query_expansion_includes_raw_and_known_stems() {
        // English known pair: running → run; raw form always present.
        let en = query_expansions("running");
        assert!(en[0].contains(&"running".to_string()), "raw form present");
        assert!(en[0].contains(&"run".to_string()), "english stem present");
        // Turkish suffix stripping: kitaplar → kitap.
        let tr = query_expansions("kitaplar");
        assert!(tr[0].contains(&"kitap".to_string()), "turkish stem present");
    }

    #[test]
    fn query_matches_via_english_stem_against_raw_index() {
        // Index holds the raw token "run"; querying "running" matches via its
        // English stem "run", OR-matched against the raw index.
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "t", "i run daily"));
        assert_eq!(ids(&idx.query("running")), vec!["a"]);
    }

    #[test]
    fn query_matches_via_turkish_stem_against_raw_index() {
        // Index holds raw "kitap"; "kitaplar" matches via its Turkish stem.
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "t", "bir kitap"));
        assert_eq!(ids(&idx.query("kitaplar")), vec!["a"]);
    }

    #[test]
    fn raw_form_still_matches_after_stemming_plumbing() {
        // The raw form is always in the expansion → a NON-last (exact) term
        // still matches by its raw form through the multi-stem machinery, and
        // the AND across terms still holds. Multi-term on purpose: a single-term
        // query makes the term the last (prefix) one and never enters the
        // `exact_terms` branch this pins.
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "rust guide", "async tokio"));
        idx.add(doc("last_only", "t", "tokio runtime"));
        assert_eq!(ids(&idx.query("rust async tokio")), vec!["a"]);
    }

    // ---- Task 3: per-note language detection + index-side stemming -----

    fn lang_of(idx: &InvertedIndex, id: &str) -> Option<String> {
        let docid = idx.id_to_doc[id];
        idx.docs[&docid].lang.clone()
    }

    #[test]
    fn english_note_detected_and_stemmed() {
        let mut idx = InvertedIndex::default();
        idx.add(doc(
            "a",
            "Daily journal",
            "I have been running every morning and the dog runs with me before work",
        ));
        assert_eq!(lang_of(&idx, "a").as_deref(), Some("en"));
        // "running" → index stem "run"; exact (non-last) "run" matches it.
        // Without index-side stemming, exact "run" would NOT match "running".
        assert_eq!(ids(&idx.query("run dog")), vec!["a"]);
    }

    #[test]
    fn turkish_note_detected_and_stemmed() {
        let mut idx = InvertedIndex::default();
        idx.add(doc(
            "a",
            "Başlık",
            "bugün kütüphaneden çok güzel kitaplar ödünç aldım",
        ));
        assert_eq!(lang_of(&idx, "a").as_deref(), Some("tr"));
        // "kitaplar" → Turkish stem "kitap"; exact "kitap" matches it.
        assert_eq!(ids(&idx.query("kitap aldım")), vec!["a"]);
    }

    // ---- diacritic folding for extractor-derived docs (MYND-441) --------

    /// The core of the MYND-441 amendment: OCR flattens Turkish diacritics, so a
    /// correctly-typed query must still reach the scan.
    #[test]
    fn a_diacritic_query_finds_an_attachment_doc_that_lost_them() {
        let mut idx = InvertedIndex::default();
        // The body is what OCR really produced for `şirketin yıllık raporu`.
        idx.set_note_attachments(
            "note1",
            &[(
                "aa".repeat(32),
                "Scan".to_string(),
                "sirketin yillik raporu".to_string(),
            )],
        );
        assert_eq!(
            idx.query("şirket").len(),
            1,
            "a correctly-spelled query must reach OCR text that lost its diacritics"
        );
    }

    /// And the reverse: a user who types without diacritics reaches a document
    /// that has them. Turkish users routinely do this.
    #[test]
    fn an_ascii_query_finds_an_attachment_doc_that_kept_its_diacritics() {
        let mut idx = InvertedIndex::default();
        idx.set_note_attachments(
            "note1",
            &[(
                "bb".repeat(32),
                "Scan".to_string(),
                "şirketin yıllık raporu".to_string(),
            )],
        );
        assert_eq!(idx.query("sirket").len(), 1);
    }

    /// Folding must not damage exact matching — the raw form is indexed too.
    #[test]
    fn folding_does_not_break_an_exact_attachment_match() {
        let mut idx = InvertedIndex::default();
        idx.set_note_attachments(
            "note1",
            &[(
                "cc".repeat(32),
                "Scan".to_string(),
                "şirketin raporu".to_string(),
            )],
        );
        assert_eq!(idx.query("şirketin").len(), 1, "exact form still matches");
    }

    /// Folding is an INDEX key only. The document's stored text is whatever the
    /// extractor produced and must be handed back unchanged — the MYE1 cache and
    /// any future display surface depend on it.
    #[test]
    fn folding_does_not_alter_the_stored_document_text() {
        let mut idx = InvertedIndex::default();
        let body = "şirketin yıllık raporu";
        idx.set_note_attachments(
            "note1",
            &[("dd".repeat(32), "Scan".to_string(), body.to_string())],
        );
        let hit = idx.query("şirket");
        assert_eq!(hit.len(), 1);
        // The stored title/id round-trip untouched; the body is not folded in
        // place anywhere (the index only derives extra keys from it).
        let docid = idx.id_to_doc[hit[0].id.as_str()];
        assert_eq!(idx.docs[&docid].title, "Scan");
    }

    /// Note bodies are typed by the user and stay unfolded on the index side,
    /// and — the part worth pinning — the query's folded variant does NOT leak
    /// into note matching. Its reach is exactly the docs that carry folded
    /// postings, i.e. attachment docs. An early draft of this change claimed
    /// note search would become "mildly diacritic-tolerant"; it does not, and
    /// this test is what establishes that.
    #[test]
    fn folding_does_not_widen_note_body_matching() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("n1", "Başlık", "şirketin yıllık raporu burada"));
        assert!(
            !idx.postings.contains_key("sirketin"),
            "a note body must not add folded postings; found {:?}",
            idx.postings.keys().take(20).collect::<Vec<_>>()
        );
        assert!(idx.postings.contains_key("şirketin"), "raw form is indexed");
        assert!(
            idx.query("sirket").is_empty(),
            "an ASCII query must NOT reach an accented note body — only \
             attachment docs carry folded postings"
        );
        assert_eq!(
            idx.query("şirket").len(),
            1,
            "the accented query still works"
        );
    }

    #[test]
    fn short_note_falls_back_to_raw_only() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("a", "t", "running today")); // < MIN_DETECT_TOKENS
        assert_eq!(lang_of(&idx, "a"), None);
        // No stem indexed → exact (non-last) "run" does not match "running".
        assert!(idx.query("run today").is_empty());
        // Raw form is still findable.
        assert_eq!(ids(&idx.query("running")), vec!["a"]);
    }

    #[test]
    fn raw_token_present_even_when_stemmed() {
        let mut idx = InvertedIndex::default();
        idx.add(doc(
            "a",
            "Daily journal",
            "I have been running every morning and the dog runs with me before work",
        ));
        assert_eq!(lang_of(&idx, "a").as_deref(), Some("en"));
        // A stemmed (detected) note is still found by its exact raw word.
        assert_eq!(ids(&idx.query("running dog")), vec!["a"]);
    }

    // ---- Task 4: SearchIndexState incremental update -------------------

    fn hit_ids(hits: &[SearchHit]) -> Vec<String> {
        hits.iter().map(|h| h.id.clone()).collect()
    }

    #[test]
    fn state_upsert_makes_note_searchable() {
        // Create → searchable in-session without a rebuild.
        let s = SearchIndexState::default();
        s.upsert("a", "Title", "rust async runtime");
        assert_eq!(hit_ids(&s.query("rust")), vec!["a".to_string()]);
    }

    #[test]
    fn state_upsert_replaces_on_edit() {
        // Edit → stale terms gone, new terms present (replace semantics).
        let s = SearchIndexState::default();
        s.upsert("a", "t", "rust");
        s.upsert("a", "t", "python"); // edited content for the same note
        assert!(s.query("rust").is_empty());
        assert_eq!(hit_ids(&s.query("python")), vec!["a".to_string()]);
    }

    #[test]
    fn state_remove_drops_note() {
        let s = SearchIndexState::default();
        s.upsert("a", "t", "rust");
        s.remove("a");
        assert!(s.query("rust").is_empty());
    }

    #[test]
    fn state_clear_empties_index() {
        let s = SearchIndexState::default();
        s.upsert("a", "t", "rust");
        s.clear();
        assert!(s.query("rust").is_empty());
    }

    // ---- Task 8: zeroize-on-lock teardown ------------------------------

    #[test]
    fn clear_wipes_every_term_and_index_is_reusable() {
        // The lock-path state transition (criterion 1): a populated index →
        // `clear()` → NO plaintext-derived term survives, across title +
        // body + multiple docs. (The byte-level overwrite is delegated to
        // the `zeroize` crate's `String`/`Vec` impls — same posture as
        // `vault_unlock::state`'s key-zeroize test.)
        let s = SearchIndexState::default();
        s.upsert("a", "Alpha Title", "rust async runtime");
        s.upsert("b", "Beta Title", "python data science");
        assert!(!s.query("rust").is_empty());
        assert!(!s.query("python").is_empty());
        assert!(!s.query("alpha").is_empty()); // title term

        s.clear();

        // No term — body or title — survives the wipe.
        assert!(s.query("rust").is_empty());
        assert!(s.query("python").is_empty());
        assert!(s.query("alpha").is_empty());
        assert!(s.query("beta").is_empty());

        // The state is reusable after a wipe — the next unlock repopulates it.
        s.upsert("c", "Fresh", "rust again");
        assert_eq!(hit_ids(&s.query("rust")), vec!["c".to_string()]);
    }

    #[test]
    fn zeroize_in_place_resets_all_internal_counters() {
        // After a wipe the index is byte-for-byte a fresh `default()` as far
        // as BM25 is concerned: avgdl normalization (total_len / doc count)
        // must not carry stale length, so a re-indexed corpus ranks exactly
        // as it would in a brand-new index.
        let mut fresh = InvertedIndex::default();
        fresh.add(doc("x", "Gamma", "rust tokio"));

        let mut wiped = InvertedIndex::default();
        wiped.add(doc("a", "Alpha", "rust async runtime here"));
        wiped.add(doc("b", "Beta", "python data science corpus"));
        wiped.zeroize_in_place();
        wiped.add(doc("x", "Gamma", "rust tokio"));

        // Identical post-wipe scoring → no stale total_len / doc residue.
        assert_eq!(fresh.query("rust"), wiped.query("rust"));
    }

    // ---- MYND-448a: separate attachment docs --------------------------

    /// Build a `(attachment_id_hex, title, body)` triple with a CATALOG-SHAPED
    /// id: 64 lowercase hex, which is what `hex_encode` produces and what
    /// `parse_search_doc_id` now requires.
    ///
    /// The seed used to be pasted in as the id itself, so these fixtures ran on
    /// three-character ids no catalog could ever hold. That is not cosmetic: an
    /// unfaithful fixture is what let `make_attachment_doc_id`'s two `&str`
    /// arguments be transposed without a single test noticing.
    fn att_id(seed: &str) -> String {
        let mut id: String = seed.bytes().map(|b| char::from(b'a' + (b % 6))).collect();
        while id.len() < 64 {
            id.push_str(&id.clone());
        }
        id.truncate(64);
        id
    }

    fn att(seed: &str, title: &str, body: &str) -> (String, String, String) {
        (att_id(seed), title.to_string(), body.to_string())
    }

    #[test]
    fn attachment_docs_are_searchable_and_carry_note_provenance() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("note1", "My Note", "some prose"));
        idx.set_note_attachments(
            "note1",
            &[att("deadbeef", "My Note", "quarterly revenue spreadsheet")],
        );
        // The attachment's text is findable as its OWN doc, whose id decodes
        // back to (attachment, embedding-note).
        let hits = idx.query("revenue");
        assert_eq!(hits.len(), 1);
        assert_eq!(
            doc_id::parse_search_doc_id(&hits[0].id),
            doc_id::SearchDocId::Attachment {
                attachment_id: &att_id("deadbeef"),
                note_id: "note1",
            }
        );
        // The note's own body doc is untouched + independently findable.
        assert_eq!(
            idx.query("prose")
                .into_iter()
                .map(|h| h.id)
                .collect::<Vec<_>>(),
            vec!["note1".to_string()]
        );
    }

    #[test]
    fn set_note_attachments_drops_docs_no_longer_embedded() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("note1", "N", "prose"));
        idx.set_note_attachments(
            "note1",
            &[att("aaa", "N", "alpha text"), att("bbb", "N", "beta text")],
        );
        assert_eq!(idx.query("alpha").len(), 1);
        assert_eq!(idx.query("beta").len(), 1);
        // Re-index with only "aaa": "bbb"'s doc must be gone (attachment removed
        // from the note), "aaa" preserved, note body untouched.
        idx.set_note_attachments("note1", &[att("aaa", "N", "alpha text")]);
        assert_eq!(idx.query("alpha").len(), 1);
        assert!(
            idx.query("beta").is_empty(),
            "un-embedded attachment doc dropped"
        );
        assert_eq!(idx.query("prose").len(), 1);
    }

    #[test]
    fn attachment_doc_does_not_match_the_embedding_notes_title() {
        // MYND-448a review fix: an attachment doc carries the note title for
        // DISPLAY only — a query hitting ONLY the note title must NOT surface the
        // attachment doc as a (falsely paperclip-badged) content match.
        let mut idx = InvertedIndex::default();
        idx.add(doc("note1", "Quarterly Report", "some prose"));
        idx.set_note_attachments(
            "note1",
            &[att(
                "deadbeef",
                "Quarterly Report",
                "unrelated spreadsheet rows",
            )],
        );
        // "quarterly" is ONLY in the note title → the note body doc matches, the
        // attachment doc does NOT.
        let title_hits = idx.query("quarterly");
        assert_eq!(title_hits.len(), 1);
        assert_eq!(
            doc_id::parse_search_doc_id(&title_hits[0].id),
            doc_id::SearchDocId::Note { note_id: "note1" }
        );
        // The attachment doc still matches on its OWN extracted content...
        let body_hits = idx.query("spreadsheet");
        assert_eq!(body_hits.len(), 1);
        assert!(matches!(
            doc_id::parse_search_doc_id(&body_hits[0].id),
            doc_id::SearchDocId::Attachment { .. }
        ));
        // ...and STILL displays the note title for the row (display preserved).
        assert_eq!(body_hits[0].title, "Quarterly Report");
    }

    #[test]
    fn remove_note_attachments_purges_only_that_notes_attachment_docs() {
        let mut idx = InvertedIndex::default();
        idx.add(doc("note1", "N1", "prose one"));
        idx.add(doc("note2", "N2", "prose two"));
        idx.set_note_attachments("note1", &[att("aaa", "N1", "shared keyword")]);
        idx.set_note_attachments("note2", &[att("bbb", "N2", "shared keyword")]);
        // Both attachments match the shared term (two distinct docs).
        assert_eq!(idx.query("keyword").len(), 2);
        // Purge note1's attachment docs only.
        idx.remove_note_attachments("note1");
        let hits = idx.query("keyword");
        assert_eq!(hits.len(), 1);
        assert_eq!(
            doc_id::parse_search_doc_id(&hits[0].id),
            doc_id::SearchDocId::Attachment {
                attachment_id: &att_id("bbb"),
                note_id: "note2",
            }
        );
        // note1's own body doc survives (remove_note_attachments is body-safe).
        assert_eq!(idx.query("one").len(), 1);
    }
}
