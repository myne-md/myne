// SPDX-License-Identifier: AGPL-3.0-only

//! The external-MCP family of `vault.prefs`: the connection grants, the queued
//! read/write requests, and their canonical-JSON codecs.
//!
//! First family split out of [`super::prefs`] (the god module), which keeps the
//! canonical KEY ORDER — the sorted sequence of `vault.prefs` keys is one
//! document-wide fact and stays in `canonical_json_encode` / `canonical_json_decode`.
//! What lives here is the shape of the family's own two values: the bytes of
//! `mcp_connections` and `mcp_write_requests`, and the parsers that read them back.
//!
//! The split is a MOVE, not a redesign: every function body and every doc comment
//! below is the one that was in `prefs.rs`, unchanged, so the wire bytes are the
//! bytes they were. `super::` is reachable because this module is a child of
//! `prefs` (declared with `#[path]`), and `prefs.rs` re-exports the public names,
//! so `protocol::prefs::McpConnectionGrant` and every external import keep
//! resolving.

use super::{
    canonical_folder_list, canonical_verb_list, find_top_level_marker, parse_json_bool,
    parse_json_string, parse_json_string_array, parse_json_uint64, push_json_string,
    push_json_uint64, push_ordered_string_array, PrefsBlobError,
};
use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec::Vec;
use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

/// Which narrowing model a connection's grant was written under.
///
/// **The model is a stored discriminator rather than an inferred shape**, and
/// the reason is the one thing shape-inference cannot do here: an allow list and
/// a deny list are both arrays of folder paths. Read the wrong way round, an
/// allow list of `private/` means "everything except `private/`", which is the
/// exact inverse of the consent the user gave, and nothing in the bytes would
/// look wrong.
///
/// [`McpScopeModel::Folders`] is what the released build minted. It is still
/// DECODED and preserved verbatim, and it is refused at call time with a named
/// reason instead of being reinterpreted, because widening a connection's reach
/// as a side effect of an upgrade is worse than asking the user again.
/// [`McpScopeModel::Exclude`] is what this build mints: the connection may read
/// the whole vault except the stored paths.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpScopeModel {
    /// Legacy allow list: [`McpConnectionGrant::folders`], frozen at approval.
    /// No longer minted; readable so an existing approval is never silently
    /// dropped or inverted.
    #[default]
    Folders,
    /// Deny list: [`McpConnectionGrant::excluded_folders`]. Every other folder
    /// in the vault is readable.
    Exclude,
}

impl McpScopeModel {
    /// The canonical JSON token for the model. `Folders` has none: it is the
    /// default, and the codec omits a default rather than spelling it out, so a
    /// legacy blob re-encodes byte for byte.
    pub fn canonical_token(self) -> Option<&'static str> {
        match self {
            McpScopeModel::Folders => None,
            McpScopeModel::Exclude => Some("exclude"),
        }
    }

    /// Parse the canonical token. `None` is an unknown model, which the parser
    /// refuses rather than defaulting: a future model read as `Folders` would be
    /// served with the legacy semantics it was not written under.
    pub fn from_canonical_token(token: &str) -> Option<Self> {
        match token {
            "folders" => Some(McpScopeModel::Folders),
            "exclude" => Some(McpScopeModel::Exclude),
            _ => None,
        }
    }
}

/// What a queued request asks the person to decide
/// (mcp external access rework, myne-md/myne#1052).
///
/// Two kinds, and they move the grant in OPPOSITE directions: accepting a write
/// request adds a folder to the write allow list, and accepting a read request
/// removes a folder from the read deny list. Both are one folder, both re-read the
/// grant at the moment of acceptance, and neither is authority the queue holds.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpRequestKind {
    /// The client tried to write into a folder it may read but was not granted for
    /// writing. This is every row written before the read kind existed, so it is
    /// the default and carries no token.
    #[default]
    Write,
    /// The client named a folder the user left out, and asked to read it.
    Read,
}

impl McpRequestKind {
    /// The canonical JSON token, or `None` for the default (a write request),
    /// which is omitted so a row written before this member existed re-encodes byte
    /// for byte.
    pub fn canonical_token(self) -> Option<&'static str> {
        match self {
            McpRequestKind::Write => None,
            McpRequestKind::Read => Some("read"),
        }
    }

    /// Parse the canonical token. `None` is an unknown kind, refused rather than
    /// defaulted: a future kind read as `Write` would widen where it meant to
    /// narrow.
    pub fn from_canonical_token(token: &str) -> Option<Self> {
        match token {
            "write" => Some(McpRequestKind::Write),
            "read" => Some(McpRequestKind::Read),
            _ => None,
        }
    }
}

/// One external MCP connection's grant: what a named client may read, when the
/// user approved it, and when it last ran a tool (external-mcp-connection,
/// myne-md/myne#923).
///
/// **The narrowing is a folder PATH SET, not a note list.** A note the user
/// later puts inside a covered folder is covered, because the unit is the path
/// rather than the note ids; a note-id set would make the grant decay as the
/// user works, which teaches them to re-approve without reading.
///
/// **Which paths are covered is [`McpScopeModel`]'s answer, and the model owns
/// exactly one of the two arrays.** A grant carrying both is refused by the
/// decoder rather than resolved by a precedence rule, because a precedence rule
/// is how one of the two meanings eventually gets read as the other.
///
/// **The name is a label, not a credential.** It distinguishes well-behaved
/// clients and makes per-connection scope and revocation possible; it stops
/// nothing a program running as the same OS user could not already do. That is
/// why an approval is recorded per name on ONE device rather than as a secret:
/// see [`super::PrefsView::mcp_connections`] for the classification and why it does not
/// sync.
///
/// **The write scope is a separate, narrower ALLOW list on the same record.**
/// [`write_folders`](Self::write_folders) names the folders a connection may
/// write in, and it is an allow list while the read scope beside it is a deny
/// list. The asymmetry is the decision rather than an oversight: reading a folder
/// the user did not think about is recoverable by revoking, and writing into one
/// is not. `decisions/ai/0752`.
///
/// **An absent write list is not "everywhere" unless `write_follows_read` is
/// true.** The member is omitted when no folder was named, which keeps a grant
/// written before it existed round-tripping byte for byte. With follows-read
/// absent or false, both the resolver and the empty-list reading agree that an
/// absent or empty list means the connection may write NOWHERE. That is stated
/// here rather than left to the call site because "empty means everything" is
/// exactly the reading a later implementation would reach for by analogy with
/// [`excluded_folders`](Self::excluded_folders).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpConnectionGrant {
    /// The model this grant was written under. Omitted from the canonical JSON
    /// when it is [`McpScopeModel::Folders`], which is what makes a legacy blob
    /// round-trip byte for byte.
    #[serde(default)]
    pub model: McpScopeModel,
    /// **Legacy, and only meaningful under [`McpScopeModel::Folders`].** The
    /// canonical trailing-slash folder paths this connection may read: the whole
    /// of its reach, captured at approval. Never minted by this build; kept so a
    /// downgrade or a re-encode cannot silently drop an existing approval, and
    /// refused at call time rather than read as an exclusion list.
    /// **Set semantics**: NFC-normalized, lexicographically sorted,
    /// exact-deduplicated by the encoder.
    #[serde(default)]
    pub folders: Vec<alloc::string::String>,
    /// The canonical folder paths this connection may NOT read. Under
    /// [`McpScopeModel::Exclude`] the scope is every folder in the vault except
    /// these, and an entry takes its SUBTREE with it (prefix subtraction):
    /// excluding `Projects/` while leaving `Projects/2026/` readable would be
    /// the surprise the exclusion exists to remove.
    ///
    /// Empty is a real value under this model, meaning the whole vault, and the
    /// approval screen is what states that in words. **Set semantics**: NFC,
    /// sorted, exact-deduped, like every other folder set in this blob.
    #[serde(default)]
    pub excluded_folders: Vec<alloc::string::String>,
    /// When the user approved this connection, in Unix epoch **seconds**
    /// (`last_backup_at`'s unit: this is a "when did this happen" stamp shown to
    /// a person, not a last-write-wins clock compared across devices).
    #[serde(default)]
    pub approved_at: u64,
    /// When this connection last ran a tool, in Unix epoch seconds, or `None`
    /// for "never". Omitted entirely from the canonical JSON when `None`, so a
    /// freshly approved connection costs no bytes for a timestamp that does not
    /// exist yet.
    #[serde(default)]
    pub last_used_at: Option<u64>,
    /// The canonical folder paths this connection may **write** in: the folders
    /// the user named at approval for this connection. An **allow list**, and
    /// strictly narrower than the read scope, because a write into a folder the
    /// user never pictured is the surprise the whole feature is written against.
    ///
    /// **Empty means "nowhere" when `write_follows_read` is false**, and the
    /// encoder omits the member when the list is empty so a grant that predates
    /// the write scope still re-encodes byte for byte. The follows-read flag is
    /// the separate, explicit way to authorize every readable folder.
    ///
    /// **Set semantics**: NFC-normalized, lexicographically sorted,
    /// exact-deduplicated by the encoder, like every other folder set in this
    /// blob. Membership is exact-match on the folder key, not by prefix: writing
    /// into a folder created after the approval is a grant the user did not give,
    /// which is why the write scope is the one that stays a list of names.
    #[serde(default)]
    pub write_folders: Vec<alloc::string::String>,
    /// Whether the write scope follows the read scope instead of the explicit
    /// allow list above. Under [`McpScopeModel::Exclude`], `true` permits writes
    /// in every readable folder, including the root and folders created later.
    /// It must not be combined with a non-empty `write_folders`: the two are
    /// alternative write models, not permissions to merge. Absent and `false`
    /// both preserve the exact allow-list semantics, and the canonical encoder
    /// omits the member unless it is `true`.
    #[serde(default)]
    pub write_follows_read: bool,
    /// The verbs this connection may NOT call, as wire identifiers
    /// (`note_edit`, `note_move`, …), which is the switch bank on the approval
    /// screen (mcp external access rework, myne-md/myne#1052).
    ///
    /// **Absent or empty means every verb the catalog names is available.** That
    /// is the reading every grant written before this member existed must keep,
    /// and it is the opposite of [`write_folders`](Self::write_folders), where
    /// empty means "nowhere": a verb set that defaulted to "nothing enabled"
    /// would turn an upgrade into a revocation.
    ///
    /// **A name this build does not know is inert.** The catalog is the roster
    /// (`mcp/src/tool_list.rs`, nine verbs, all of them static literals), and a
    /// verb missing from it is not callable in the first place, so an unknown
    /// entry narrows nothing and widens nothing.
    ///
    /// **Set semantics**: lexicographically sorted and exact-deduplicated by the
    /// encoder, like every other set in this record.
    ///
    /// Omitted from the canonical JSON when empty, so a grant that disables
    /// nothing re-encodes byte for byte. Note the asymmetry with the parser, which
    /// REFUSES the member on a legacy ([`McpScopeModel::Folders`]) grant: such a
    /// grant serves nothing until it is approved again, so a verb set beside one
    /// would be a restriction nothing enforces.
    #[serde(default)]
    pub disabled_verbs: Vec<alloc::string::String>,
    /// The non-live note states this connection may see and touch: a subset of
    /// [`VISIBLE_STATE_TOKENS`], sorted and deduplicated by the encoder.
    ///
    /// **Absent or empty means LIVE notes only**, which is exactly the reading a
    /// grant written before this member existed must keep. A state named here
    /// unlocks the read verbs' `state` argument for that state AND lets the write
    /// verbs address a note sitting in it; the live state never needs an entry.
    ///
    /// Omitted from the canonical JSON when empty, so a grant with no state access
    /// re-encodes byte for byte. The parser REFUSES the member on a legacy
    /// ([`McpScopeModel::Folders`]) grant for the same reason `disabled_verbs` is
    /// refused there: a legacy grant serves nothing until it is approved again.
    #[serde(default)]
    pub visible_states: Vec<alloc::string::String>,
}

/// The only state tokens [`McpConnectionGrant::visible_states`] may name.
///
/// Closed on purpose: a token this build does not read would widen nothing and
/// narrow nothing, and a typo silently ignored is a switch that does not work.
/// `live` is deliberately absent — it needs no grant.
pub const VISIBLE_STATE_TOKENS: [&str; 4] = ["archive", "conflict", "template", "trash"];

/// Canonical set encoding for [`McpConnectionGrant::visible_states`]: NFC,
/// sorted, exact-deduplicated, unknown tokens dropped by the encoder.
fn canonical_visible_states(states: &[alloc::string::String]) -> Vec<alloc::string::String> {
    let mut v: Vec<alloc::string::String> = states
        .iter()
        .map(|s| s.nfc().collect::<alloc::string::String>())
        .filter(|s| VISIBLE_STATE_TOKENS.contains(&s.as_str()))
        .collect();
    v.sort();
    v.dedup();
    v
}

/// One write a connection attempted into a folder it may READ but not WRITE
/// (external-mcp-connection, myne-md/myne#923 task 13; `decisions/ai/0752`).
///
/// **The request is a proposal, never a pending write.** Nothing here is applied:
/// accepting one extends the grant by exactly [`folder`](Self::folder), and the
/// client retries against the wider scope it now holds. That is the whole reason
/// the record exists. A plain refusal is answered by a client retrying, and a
/// client retrying is indistinguishable from a client probing.
///
/// **`summary` is user text and AS3-class.** It is a title or a first line the
/// client offered so the person can recognise the write, it stays inside the AEAD
/// envelope with every other field, and it never reaches a log line. It is omitted
/// from the canonical JSON when empty, so a request that carries no summary costs
/// no bytes.
///
/// **Bounded by the writer, not by the codec.** The prefs plaintext budget already
/// caps the whole blob; the queue keeps itself short (`MAX_PENDING_WRITES` in
/// `core/src/plugins/mcp/queue.rs`) so a client in a retry loop cannot spend that
/// budget on its own refusals.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpWriteRequest {
    /// The declared connection name the write arrived under. NFC-normalized, like
    /// the grant map's keys, so the card addresses the same connection the
    /// approval did.
    #[serde(default)]
    pub connection: alloc::string::String,
    /// The folder the write named, canonical (`projects/`, the root as `""`).
    #[serde(default)]
    pub folder: alloc::string::String,
    /// When the client asked, in Unix epoch **seconds**: a "when did this
    /// happen" stamp shown to a person, like `approved_at`.
    #[serde(default)]
    pub requested_at: u64,
    /// What the client said it wanted to write, as one line: a title, a first
    /// sentence, or the field and value. USER TEXT (AS3-class): never logged.
    /// Omitted from the canonical JSON when empty.
    #[serde(default)]
    pub summary: alloc::string::String,
    /// The verb it called (`note_create`, `note_append`, …), so the card can say
    /// what was attempted rather than only where.
    #[serde(default)]
    pub verb: alloc::string::String,
    /// Which direction accepting this row moves the grant. Omitted from the
    /// canonical JSON for [`McpRequestKind::Write`], which is what every row
    /// written before the member existed already means.
    #[serde(default)]
    pub kind: McpRequestKind,
}

/// Emit the `mcp_connections` map (name → grant object) in canonical form.
///
/// Names are NFC-normalized and emitted in `BTreeMap` (lexicographic) order;
/// each grant object's own keys are emitted in canonical order (`approved_at` <
/// `excluded_folders` < `folders` < `last_used_at` < `model`), each folder array
/// goes through the canonical set encoding (NFC, sorted, exact-deduped), and
/// both `last_used_at` and the model token are omitted when they are the
/// default. A second opinion about any of those rules is a second byte layout
/// for the same field.
///
/// **Only the array the model owns is written.** A `Folders` grant emits
/// `folders` (and no `excluded_folders`), an `Exclude` grant emits
/// `excluded_folders` (and no `folders`), and a grant whose model and arrays
/// disagree therefore cannot produce bytes the decoder would then refuse: the
/// model decides, so re-encoding is always a fixed point.
/// The canonical bytes of ONE grant object, without the map around it.
///
/// The unit the vector family pins, and the reason it is exported rather than a
/// test helper: an independent implementation needs a named encoder to compare
/// against, and it is the same bytes [`push_mcp_connections_map`] writes inside
/// the map (this function slices them out of the real encoder instead of
/// restating the layout, so the two cannot disagree).
pub fn canonical_encode_mcp_connection_grant(grant: &McpConnectionGrant) -> Vec<u8> {
    let mut map: BTreeMap<String, McpConnectionGrant> = BTreeMap::new();
    map.insert(String::from("a"), grant.clone());
    let mut out = Vec::new();
    push_mcp_connections_map(&mut out, &map);
    // `{"a":{…}}` → the inner object, braces included: start after the member
    // boundary `:{`, drop the map's own closing brace.
    let boundary = out
        .windows(2)
        .position(|pair| pair == b":{")
        .expect("the map encoder always writes a member boundary");
    out[boundary + 1..out.len() - 1].to_vec()
}

pub(super) fn push_mcp_connections_map(
    out: &mut Vec<u8>,
    map: &BTreeMap<alloc::string::String, McpConnectionGrant>,
) {
    out.push(b'{');
    for (index, (name, grant)) in map.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        push_json_string(out, &name.nfc().collect::<String>());
        out.push(b':');
        out.push(b'{');
        out.extend_from_slice(b"\"approved_at\":");
        push_json_uint64(out, grant.approved_at);
        // Sorts before `excluded_folders` (`app` < `dis` < `exc`) and omitted
        // when empty, which keeps a grant written before the verb switches
        // existed round-tripping byte for byte.
        if !grant.disabled_verbs.is_empty() {
            out.push(b',');
            out.extend_from_slice(b"\"disabled_verbs\":");
            push_ordered_string_array(out, &canonical_verb_list(&grant.disabled_verbs));
        }
        if matches!(grant.model, McpScopeModel::Exclude) {
            if !grant.excluded_folders.is_empty() {
                out.push(b',');
                out.extend_from_slice(b"\"excluded_folders\":");
                push_ordered_string_array(out, &canonical_folder_list(&grant.excluded_folders));
            }
        } else {
            // Always emitted, even empty: under the legacy model an absent list
            // and an empty one are different statements ("nothing was captured"
            // against "nothing is readable"), and the released parser refused
            // the absent shape for exactly that reason.
            out.push(b',');
            out.extend_from_slice(b"\"folders\":");
            push_ordered_string_array(out, &canonical_folder_list(&grant.folders));
        }
        if let Some(last_used_at) = grant.last_used_at {
            out.push(b',');
            out.extend_from_slice(b"\"last_used_at\":");
            push_json_uint64(out, last_used_at);
        }
        if let Some(token) = grant.model.canonical_token() {
            out.push(b',');
            out.extend_from_slice(b"\"model\":");
            push_json_string(out, token);
        }
        // Sorts after `model` (`model` < `visible_states` < `write_folders`) and
        // omitted when empty, so a grant with no state access stays byte-identical.
        if !grant.visible_states.is_empty() && matches!(grant.model, McpScopeModel::Exclude) {
            let states = canonical_visible_states(&grant.visible_states);
            if !states.is_empty() {
                out.push(b',');
                out.extend_from_slice(b"\"visible_states\":");
                push_ordered_string_array(out, &states);
            }
        }
        // Last in key order (`model` < `write_folders`) and omitted when empty,
        // which is what makes a grant written before the write scope existed
        // round-trip byte for byte. Absent and empty are the same reading here
        // (may write nowhere), unlike the legacy `folders` member where they were
        // different statements.
        if !grant.write_folders.is_empty() {
            out.push(b',');
            out.extend_from_slice(b"\"write_folders\":");
            push_ordered_string_array(out, &canonical_folder_list(&grant.write_folders));
        }
        // Last in key order (`write_folders` < `write_follows_read`), and only
        // meaningful under the model whose read scope it can follow.
        if grant.write_follows_read && matches!(grant.model, McpScopeModel::Exclude) {
            out.extend_from_slice(b",\"write_follows_read\":true");
        }
        out.push(b'}');
    }
    out.push(b'}');
}

/// Parse the OPTIONAL `mcp_connections` field from the monotonic cursor
/// (external-mcp-connection, myne-md/myne#923). Absent → empty map ("no
/// connection granted"); present-but-malformed →
/// [`PrefsBlobError::PlaintextParseFailed`], the same contract as every other
/// optional field. Locating the marker from the cursor rather than by
/// `strip_prefix` is what keeps a folder path in an earlier field (a value the
/// user authored) from being read as this field's key.
pub(super) fn parse_optional_mcp_connections_field(
    rest: &[u8],
    cursor: &mut usize,
    marker: &[u8],
) -> Result<BTreeMap<alloc::string::String, McpConnectionGrant>, PrefsBlobError> {
    match find_top_level_marker(rest, *cursor, marker) {
        Some(rel_idx) => {
            let obj_start = *cursor + rel_idx + marker.len();
            let (map, consumed) = parse_json_mcp_connections(&rest[obj_start..])
                .ok_or(PrefsBlobError::PlaintextParseFailed)?;
            *cursor = obj_start + consumed;
            Ok(map)
        }
        None => Ok(BTreeMap::new()),
    }
}

/// Parse a JSON object of `connection name -> grant object` members starting at
/// `bytes[0] == '{'`. Returns the decoded map + bytes consumed (through the
/// closing `}`), or `None` on any malformation.
///
/// The one nested-object-map shape in this codec, which is why it is its own
/// parser rather than a reuse of [`super::parse_json_string_map`]: a grant is an object,
/// not a string. Member ORDER is not enforced, because the decoder's job is to
/// read what an encoder wrote and the canonical order is the encoder's; the
/// encoder's shape is pinned by the golden-byte tests instead.
fn parse_json_mcp_connections(
    bytes: &[u8],
) -> Option<(BTreeMap<alloc::string::String, McpConnectionGrant>, usize)> {
    if bytes.first() != Some(&b'{') {
        return None;
    }
    let mut i = 1;
    let mut out: BTreeMap<alloc::string::String, McpConnectionGrant> = BTreeMap::new();
    if bytes.get(i) == Some(&b'}') {
        return Some((out, i + 1));
    }
    loop {
        if bytes.get(i) != Some(&b'"') {
            return None;
        }
        let (name, consumed) = parse_json_string(&bytes[i..])?;
        i += consumed;
        if bytes.get(i) != Some(&b':') {
            return None;
        }
        i += 1;
        let (grant, consumed) = parse_mcp_connection_grant(&bytes[i..])?;
        i += consumed;
        out.insert(name, grant);
        match bytes.get(i) {
            Some(&b',') => {
                i += 1;
                continue;
            }
            Some(&b'}') => return Some((out, i + 1)),
            _ => return None,
        }
    }
}

/// Emit `mcp_write_requests` in canonical form.
///
/// **Order and de-duplication are decided here, once.** A request sorts by
/// `(connection, folder, verb)` and, within that triple, newest `requested_at`
/// first; the first of a triple is kept and the rest are dropped, which is what
/// makes a client in a retry loop cost one row rather than a hundred. Every
/// string is NFC-normalized like the rest of this blob.
///
/// Members are emitted in canonical order (`connection` < `folder` <
/// `requested_at` < `summary` < `verb`), and `summary` is omitted when empty.
pub(super) fn push_mcp_write_requests(out: &mut Vec<u8>, requests: &[McpWriteRequest]) {
    let mut canonical: Vec<McpWriteRequest> = requests.to_vec();
    for request in &mut canonical {
        request.connection = request.connection.nfc().collect();
        request.folder = request.folder.nfc().collect();
        // A title or a first line: NFC so the same text never encodes twice.
        request.summary = request.summary.nfc().collect();
    }
    canonical.sort_by(|a, b| {
        a.connection
            .cmp(&b.connection)
            .then(a.folder.cmp(&b.folder))
            .then(a.verb.cmp(&b.verb))
            .then(b.requested_at.cmp(&a.requested_at))
    });
    canonical.dedup_by(|later, kept| {
        kept.connection == later.connection
            && kept.folder == later.folder
            && kept.verb == later.verb
    });

    out.push(b'[');
    for (index, request) in canonical.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        out.push(b'{');
        out.extend_from_slice(b"\"connection\":");
        push_json_string(out, &request.connection);
        out.push(b',');
        out.extend_from_slice(b"\"folder\":");
        push_json_string(out, &request.folder);
        if let Some(token) = request.kind.canonical_token() {
            out.push(b',');
            out.extend_from_slice(b"\"kind\":");
            push_json_string(out, token);
        }
        out.push(b',');
        out.extend_from_slice(b"\"requested_at\":");
        push_json_uint64(out, request.requested_at);
        if !request.summary.is_empty() {
            out.push(b',');
            out.extend_from_slice(b"\"summary\":");
            push_json_string(out, &request.summary);
        }
        out.push(b',');
        out.extend_from_slice(b"\"verb\":");
        push_json_string(out, &request.verb);
        out.push(b'}');
    }
    out.push(b']');
}

/// Parse the OPTIONAL `mcp_write_requests` field from the monotonic cursor.
/// Absent → empty ("nothing waiting"); present-but-malformed →
/// [`PrefsBlobError::PlaintextParseFailed`], the same contract as every other
/// optional field.
pub(super) fn parse_optional_mcp_write_requests_field(
    rest: &[u8],
    cursor: &mut usize,
    marker: &[u8],
) -> Result<Vec<McpWriteRequest>, PrefsBlobError> {
    match find_top_level_marker(rest, *cursor, marker) {
        Some(rel_idx) => {
            let arr_start = *cursor + rel_idx + marker.len();
            let (requests, consumed) = parse_json_mcp_write_requests(&rest[arr_start..])
                .ok_or(PrefsBlobError::PlaintextParseFailed)?;
            *cursor = arr_start + consumed;
            Ok(requests)
        }
        None => Ok(Vec::new()),
    }
}

/// Parse a JSON array of request objects starting at `bytes[0] == '['`. Returns
/// the decoded requests + bytes consumed (through the closing `]`), or `None` on
/// any malformation.
///
/// Member order is not enforced here for the same reason it is not enforced for a
/// grant: the decoder's job is to read what an encoder wrote, and the encoder's
/// order is pinned by the golden-byte tests. An UNKNOWN member IS refused, again
/// like a grant: the forward-compatible extension point for this object is a field
/// a later build adds, and a build that dropped it silently would answer the card
/// with half a request.
fn parse_json_mcp_write_requests(bytes: &[u8]) -> Option<(Vec<McpWriteRequest>, usize)> {
    if bytes.first() != Some(&b'[') {
        return None;
    }
    let mut i = 1;
    let mut out: Vec<McpWriteRequest> = Vec::new();
    if bytes.get(i) == Some(&b']') {
        return Some((out, i + 1));
    }
    loop {
        let (request, consumed) = parse_mcp_write_request(&bytes[i..])?;
        i += consumed;
        out.push(request);
        match bytes.get(i) {
            Some(&b',') => {
                i += 1;
                continue;
            }
            Some(&b']') => return Some((out, i + 1)),
            _ => return None,
        }
    }
}

/// Parse one request object starting at `bytes[0] == '{'`.
///
/// A repeated member is refused rather than last-wins, for the same reason a
/// repeated field is refused everywhere else in this codec: two values for one
/// key is a blob this build did not write, and picking one of them silently is
/// how a queue row ends up describing a write nobody made.
///
/// **`connection`, `folder`, `requested_at` and `verb` are required**, and a
/// request missing one is refused. Only `summary` may be absent. A row with no
/// folder cannot be accepted (there is nothing to extend the grant BY), a row
/// with no connection cannot be matched to a grant, and a row with no verb cannot
/// be described to the person deciding: a parser that defaulted them would hand
/// the card a proposal that cannot be granted, which reads as a Myne bug rather
/// than as a client's malformed blob.
pub fn parse_mcp_write_request(bytes: &[u8]) -> Option<(McpWriteRequest, usize)> {
    if bytes.first() != Some(&b'{') {
        return None;
    }
    let mut i = 1;
    let mut request = McpWriteRequest::default();
    let mut seen: [bool; 6] = [false; 6];
    if bytes.get(i) == Some(&b'}') {
        return None;
    }
    loop {
        if bytes.get(i) != Some(&b'"') {
            return None;
        }
        let (key, consumed) = parse_json_string(&bytes[i..])?;
        i += consumed;
        if bytes.get(i) != Some(&b':') {
            return None;
        }
        i += 1;
        let slot = match key.as_str() {
            "connection" => 0,
            "folder" => 1,
            "kind" => 5,
            "requested_at" => 2,
            "summary" => 3,
            "verb" => 4,
            _ => return None,
        };
        if core::mem::replace(&mut seen[slot], true) {
            return None;
        }
        match slot {
            0 => {
                let (value, consumed) = parse_json_string(&bytes[i..])?;
                request.connection = value;
                i += consumed;
            }
            1 => {
                let (value, consumed) = parse_json_string(&bytes[i..])?;
                request.folder = value;
                i += consumed;
            }
            2 => {
                let (value, consumed) = parse_json_uint64(&bytes[i..]).ok()?;
                request.requested_at = value;
                i += consumed;
            }
            3 => {
                let (value, consumed) = parse_json_string(&bytes[i..])?;
                request.summary = value;
                i += consumed;
            }
            4 => {
                let (value, consumed) = parse_json_string(&bytes[i..])?;
                request.verb = value;
                i += consumed;
            }
            _ => {
                let (value, consumed) = parse_json_string(&bytes[i..])?;
                request.kind = McpRequestKind::from_canonical_token(&value)?;
                i += consumed;
            }
        }
        match bytes.get(i) {
            Some(&b',') => {
                i += 1;
                continue;
            }
            Some(&b'}') => {
                let required = seen[0] && seen[1] && seen[2] && seen[4];
                return required.then_some((request, i + 1));
            }
            _ => return None,
        }
    }
}

/// Parse one grant object starting at `bytes[0] == '{'`.
///
/// Folder arrays are canonicalized on read too (NFC, sorted, deduped) rather
/// than trusted: the value came out of an AEAD-verified blob, so this is not an
/// attacker boundary, but a grant whose set is unsorted would otherwise
/// round-trip to different bytes on the next write, and "read then write is
/// byte-identical" is a property the vector family pins.
///
/// **Model and arrays must agree, and disagreement is a parse failure.** A
/// `Folders` grant carrying an exclusion list, or an `Exclude` grant carrying an
/// allow list, is refused rather than resolved by precedence: the two arrays
/// mean opposite things, and a precedence rule is exactly how one of them ends
/// up read as the other.
///
/// An UNKNOWN member is refused rather than skipped, unlike a whole unknown
/// top-level field: the forward-compatible extension point for this object is
/// the write grant that task 13 adds, and it arrives as a new member this build
/// must not silently drop. Refusing means an older build reports an unreadable
/// prefs blob instead of quietly narrowing a grant it cannot represent.
pub fn parse_mcp_connection_grant(bytes: &[u8]) -> Option<(McpConnectionGrant, usize)> {
    if bytes.first() != Some(&b'{') {
        return None;
    }
    let mut i = 1;
    let mut grant = McpConnectionGrant::default();
    let mut seen_folders = false;
    let mut seen_excluded_folders = false;
    let mut seen_approved_at = false;
    let mut seen_model = false;
    let mut seen_write_folders = false;
    let mut seen_write_follows_read = false;
    let mut seen_disabled_verbs = false;
    let mut seen_visible_states = false;
    if bytes.get(i) == Some(&b'}') {
        return None;
    }
    loop {
        if bytes.get(i) != Some(&b'"') {
            return None;
        }
        let (key, consumed) = parse_json_string(&bytes[i..])?;
        i += consumed;
        if bytes.get(i) != Some(&b':') {
            return None;
        }
        i += 1;
        match key.as_str() {
            "approved_at" => {
                if seen_approved_at {
                    return None;
                }
                let (value, consumed) = parse_json_uint64(&bytes[i..]).ok()?;
                i += consumed;
                grant.approved_at = value;
                seen_approved_at = true;
            }
            "disabled_verbs" => {
                if seen_disabled_verbs {
                    return None;
                }
                let (verbs, consumed) = parse_json_string_array(&bytes[i..])?;
                i += consumed;
                grant.disabled_verbs = canonical_verb_list(&verbs);
                seen_disabled_verbs = true;
            }
            "excluded_folders" => {
                if seen_excluded_folders {
                    return None;
                }
                let (folders, consumed) = parse_json_string_array(&bytes[i..])?;
                i += consumed;
                grant.excluded_folders = canonical_folder_list(&folders);
                seen_excluded_folders = true;
            }
            "folders" => {
                if seen_folders {
                    return None;
                }
                let (folders, consumed) = parse_json_string_array(&bytes[i..])?;
                i += consumed;
                grant.folders = canonical_folder_list(&folders);
                seen_folders = true;
            }
            "last_used_at" => {
                if grant.last_used_at.is_some() {
                    return None;
                }
                let (value, consumed) = parse_json_uint64(&bytes[i..]).ok()?;
                i += consumed;
                grant.last_used_at = Some(value);
            }
            "model" => {
                if seen_model {
                    return None;
                }
                let (token, consumed) = parse_json_string(&bytes[i..])?;
                i += consumed;
                grant.model = McpScopeModel::from_canonical_token(&token)?;
                seen_model = true;
            }
            "visible_states" => {
                if seen_visible_states {
                    return None;
                }
                let (states, consumed) = parse_json_string_array(&bytes[i..])?;
                i += consumed;
                // Closed vocabulary: every token has to be one this build reads.
                if states
                    .iter()
                    .any(|state| !VISIBLE_STATE_TOKENS.contains(&state.as_str()))
                {
                    return None;
                }
                grant.visible_states = canonical_visible_states(&states);
                seen_visible_states = true;
            }
            "write_folders" => {
                if seen_write_folders {
                    return None;
                }
                let (folders, consumed) = parse_json_string_array(&bytes[i..])?;
                i += consumed;
                grant.write_folders = canonical_folder_list(&folders);
                seen_write_folders = true;
            }
            "write_follows_read" => {
                if seen_write_follows_read {
                    return None;
                }
                let (value, rest) = parse_json_bool(&bytes[i..])?;
                i = bytes.len() - rest.len();
                grant.write_follows_read = value;
                seen_write_follows_read = true;
            }
            _ => return None,
        }
        match bytes.get(i) {
            Some(&b',') => {
                i += 1;
                continue;
            }
            Some(&b'}') => {
                if !seen_approved_at {
                    return None;
                }
                match grant.model {
                    // The legacy shape: the allow list is REQUIRED there, even
                    // when empty, because an absent list and "nothing is
                    // readable" were different statements in the released
                    // codec and that reading is preserved. A write list on one is
                    // refused: the grant itself is unreadable to this build, so a
                    // write scope beside it would be a promise nothing serves.
                    McpScopeModel::Folders => {
                        if !seen_folders
                            || seen_excluded_folders
                            || seen_write_folders
                            || seen_write_follows_read
                            || seen_disabled_verbs
                            || seen_visible_states
                        {
                            return None;
                        }
                    }
                    // The exclusion shape: no array is a legal, complete grant
                    // (nothing is excluded, so the whole vault is readable),
                    // and an allow list alongside it is the inversion this
                    // parser exists to refuse.
                    McpScopeModel::Exclude => {
                        if seen_folders
                            || (grant.write_follows_read && !grant.write_folders.is_empty())
                        {
                            return None;
                        }
                    }
                }
                return Some((grant, i + 1));
            }
            _ => return None,
        }
    }
}
