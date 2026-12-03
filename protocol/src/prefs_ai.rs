// SPDX-License-Identifier: AGPL-3.0-only

//! The AI-provider family of `vault.prefs`: the opt-in toggle, the folder
//! exclusion set, the remote provider triple, and the device-scope consent
//! vocabulary the gate compares against.
//!
//! Second family split out of [`super::prefs`] (the god module), which keeps the
//! canonical KEY ORDER — the sorted sequence of `vault.prefs` keys is one
//! document-wide fact and stays in `canonical_json_encode` / `canonical_json_decode`.
//! What lives here is the family's own bytes and the parser that reads them back.
//!
//! The split is a MOVE, not a redesign: the function bodies and the doc comments
//! below are the ones that were in `prefs.rs`, so the wire bytes are the bytes they
//! were. `super::` is reachable because this module is a child of `prefs`
//! (declared with `#[path]`), and `prefs.rs` re-exports the public names, so
//! `protocol::prefs::device_scoped_consent` and every external import keep
//! resolving.

use super::{
    canonical_folder_list, parse_json_string, parse_json_string_array, PrefsBlobError, PrefsView,
};
use crate::canonical_json::push_json_string;
use alloc::string::String;
use alloc::vec::Vec;
use unicode_normalization::UnicodeNormalization;
use zeroize::Zeroizing;

/// serde-derive bridge for [`super::PrefsView::ai_provider_key`]'s
/// `Zeroizing<String>` (myne-md/myne#444).
///
/// Hand-rolled rather than reached for by enabling `zeroize/serde`, which
/// `src-tauri/AGENTS.md` rejects by name: that feature wraps the `Deserialize`
/// impl with zeroize-on-drop semantics without touching serde's own parsing
/// intermediates, so it buys dependency surface (TB9 is an audit anchor) for a
/// property it does not actually deliver. Four lines here deliver the part that
/// is real — the value this struct HOLDS wipes when it drops.
///
/// It is near-unreachable in practice: the field is `skip_serializing`, so no
/// Myne-written JSON ever carries the key and a decode lands on `default`.
/// `PrefsView`'s `Deserialize` derive still needs the field to have one.
pub(super) fn deserialize_optional_zeroizing_string<'de, D>(
    deserializer: D,
) -> Result<Option<Zeroizing<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::Deserialize as _;
    Ok(Option::<String>::deserialize(deserializer)?.map(Zeroizing::new))
}

/// Emit the family in canonical key order — `ai_enabled`, `ai_excluded_folders`,
/// `ai_provider`, `ai_provider_consent`, `ai_provider_key`, `ai_provider_model` —
/// each member followed by its trailing comma.
///
/// The run is CONTIGUOUS in the document (`active_workspace` precedes it,
/// `archive_disabled` follows), which is why the whole family has one call site.
/// Every member is omitted entirely at its default, so the default state leaves no
/// trace in the blob at all: an untouched vault stays byte-identical to one that
/// predates the family.
///
/// The key IS written to the blob — it is encrypted vault content. What it must
/// never do is cross IPC, which is the `#[serde(skip_serializing)]` on the field,
/// not anything here.
pub(super) fn push_ai_family(out: &mut Vec<u8>, prefs: &PrefsView) {
    // AI opt-in toggle (local-ai epic, SYNC-12). Emitted ONLY when true; omitted
    // entirely when false (the default). Per-vault + encrypted — no at-rest "uses
    // AI" fingerprint.
    if prefs.ai_enabled {
        out.extend_from_slice(b"\"ai_enabled\":true,");
    }

    // Folders the AI never reads or indexes (SYNC-14): a set, so the same
    // encoding as `deliberate_folders` (NFC-normalized, sorted, exact-deduped).
    let ai_folders = canonical_folder_list(&prefs.ai_excluded_folders);
    if !ai_folders.is_empty() {
        out.extend_from_slice(b"\"ai_excluded_folders\":[");
        for (i, f) in ai_folders.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            push_json_string(out, f);
        }
        out.extend_from_slice(b"],");
    }

    // The remote-provider triple (ai-remote-providers, SYNC-15/SYNC-22). NFC on
    // every value so the canonical form is stable; provider keys are ASCII in
    // practice, so the fold is a no-op that keeps the rule uniform.
    if let Some(ref provider) = prefs.ai_provider {
        out.extend_from_slice(b"\"ai_provider\":");
        push_json_string(out, &provider.nfc().collect::<String>());
        out.push(b',');
    }
    if let Some(ref granted_for) = prefs.ai_provider_consent {
        out.extend_from_slice(b"\"ai_provider_consent\":");
        push_json_string(out, &granted_for.nfc().collect::<String>());
        out.push(b',');
    }
    if let Some(ref key) = prefs.ai_provider_key {
        out.extend_from_slice(b"\"ai_provider_key\":");
        push_json_string(out, &key.nfc().collect::<String>());
        out.push(b',');
    }
    // The chosen model (SYNC-24 — no shipped default; the user picks from the
    // provider's own list). A published model name, not a credential, so it is the
    // one member of the quartet that also crosses IPC.
    if let Some(ref model) = prefs.ai_provider_model {
        out.extend_from_slice(b"\"ai_provider_model\":");
        push_json_string(out, &model.nfc().collect::<String>());
        out.push(b',');
    }
}

/// The family's decoded values, in the order the document carries them.
pub(super) struct AiFields {
    pub(super) ai_enabled: bool,
    pub(super) ai_excluded_folders: Vec<String>,
    pub(super) ai_provider: Option<String>,
    pub(super) ai_provider_consent: Option<String>,
    pub(super) ai_provider_key: Option<Zeroizing<String>>,
    pub(super) ai_provider_model: Option<String>,
}

/// What one walk of the family leaves behind: the values, and the two cursor
/// positions the rest of the decoder depends on.
pub(super) struct AiRun<'a> {
    pub(super) fields: AiFields,
    /// The bytes after `ai_excluded_folders`. [`super::canonical_json_decode`]'s
    /// `auto_lock_seconds` arm rewinds here when the key is absent, and that is
    /// safe only because every field AFTER `auto_lock_seconds` is located by
    /// search rather than by `strip_prefix`.
    pub(super) post_ai_excluded: &'a [u8],
    /// The bytes after the last member of the run, which is where
    /// `archive_disabled`'s own `strip_prefix` starts.
    pub(super) post_ai_provider_model: &'a [u8],
}

/// Parse the family from the front of `rest`, which begins exactly where
/// `active_workspace` left the document.
///
/// Every member is a literal PREFIX of what the previous one left:
/// `strip_prefix`, not `find_subslice`, so a folder name or a provider string
/// containing an `"ai_provider":`-looking substring cannot fool the walk. Absent
/// means the member's default, which is also the state a vault that never enabled
/// the family is in.
///
/// `None =>` returns the block's OWN predecessor cursor. Rewinding further back is
/// safe only when every field after the block is located by search, and the four
/// fields after `ai_provider_model` (`archive_disabled`, `archived_folders`, the two
/// `attachment_*` toggles) all `strip_prefix` — an early start makes them miss and
/// silently take their defaults. See `super::canonical_json_decode` for the full
/// contract and for the one arm that does rewind.
pub(super) fn parse_ai_family(rest: &[u8]) -> Result<AiRun<'_>, PrefsBlobError> {
    let (ai_enabled, post_ai_enabled) = match rest.strip_prefix(b"\"ai_enabled\":") {
        Some(after) => {
            // The encoder emits only `true`; `false` is tolerated for robustness.
            let (val, after_val) = if let Some(r) = after.strip_prefix(b"true") {
                (true, r)
            } else if let Some(r) = after.strip_prefix(b"false") {
                (false, r)
            } else {
                return Err(PrefsBlobError::PlaintextParseFailed);
            };
            // `,` is REQUIRED: `screen_capture_protection` is mandatory and
            // canonically later, so a well-formed member is always followed by one.
            let rest = after_val
                .strip_prefix(b",")
                .ok_or(PrefsBlobError::PlaintextParseFailed)?;
            (val, rest)
        }
        None => (false, rest),
    };

    let (ai_excluded_folders, post_ai_excluded) =
        match post_ai_enabled.strip_prefix(b"\"ai_excluded_folders\":") {
            Some(after) => {
                let (list, consumed) =
                    parse_json_string_array(after).ok_or(PrefsBlobError::PlaintextParseFailed)?;
                let rest = after[consumed..]
                    .strip_prefix(b",")
                    .ok_or(PrefsBlobError::PlaintextParseFailed)?;
                (list, rest)
            }
            None => (Vec::new(), post_ai_enabled),
        };

    let (ai_provider, post_ai_provider) = match post_ai_excluded.strip_prefix(b"\"ai_provider\":") {
        Some(after) => {
            let (val, consumed) =
                parse_json_string(after).ok_or(PrefsBlobError::PlaintextParseFailed)?;
            let rest = after[consumed..]
                .strip_prefix(b",")
                .ok_or(PrefsBlobError::PlaintextParseFailed)?;
            (Some(val), rest)
        }
        None => (None, post_ai_excluded),
    };
    let (ai_provider_consent, post_ai_provider_consent) =
        match post_ai_provider.strip_prefix(b"\"ai_provider_consent\":") {
            Some(after) => {
                let (val, consumed) =
                    parse_json_string(after).ok_or(PrefsBlobError::PlaintextParseFailed)?;
                let rest = after[consumed..]
                    .strip_prefix(b",")
                    .ok_or(PrefsBlobError::PlaintextParseFailed)?;
                (Some(val), rest)
            }
            None => (None, post_ai_provider),
        };
    let (ai_provider_key, post_ai_provider_key) =
        match post_ai_provider_consent.strip_prefix(b"\"ai_provider_key\":") {
            Some(after) => {
                let (val, consumed) =
                    parse_json_string(after).ok_or(PrefsBlobError::PlaintextParseFailed)?;
                let rest = after[consumed..]
                    .strip_prefix(b",")
                    .ok_or(PrefsBlobError::PlaintextParseFailed)?;
                // Wrapped the moment it exists, so every path out of the decoder —
                // including the `?` on a LATER field's parse failure — wipes the
                // buffer on the way (myne-md/myne#444).
                (Some(Zeroizing::new(val)), rest)
            }
            None => (None, post_ai_provider_consent),
        };
    let (ai_provider_model, post_ai_provider_model) =
        match post_ai_provider_key.strip_prefix(b"\"ai_provider_model\":") {
            Some(after) => {
                let (val, consumed) =
                    parse_json_string(after).ok_or(PrefsBlobError::PlaintextParseFailed)?;
                let rest = after[consumed..]
                    .strip_prefix(b",")
                    .ok_or(PrefsBlobError::PlaintextParseFailed)?;
                (Some(val), rest)
            }
            None => (None, post_ai_provider_key),
        };

    Ok(AiRun {
        fields: AiFields {
            ai_enabled,
            ai_excluded_folders,
            ai_provider,
            ai_provider_consent,
            ai_provider_key,
            ai_provider_model,
        },
        post_ai_excluded,
        post_ai_provider_model,
    })
}

/// The suffix marking an `ai_provider_consent` recorded **on the reading
/// device, under the device-local classification**, rather than inherited.
///
/// **Why the value carries its own classification** (myne-md/myne#456, found by
/// review). Two populations hold a consent that no longer means what the gate
/// reads it to mean, and neither can be told apart from a fresh one by the
/// value alone:
///
/// * A desktop install that named a provider, consented, stored a key and then
///   turned Developer mode OFF. Under the previous build `developer_mode` was a
///   request-time precondition AND the backend selection consulted it, so that
///   configuration was answered by the in-process local arm and nothing left
///   the device. With the precondition gone the identical preferences authorize
///   the REMOTE arm, so note plaintext begins crossing TB13 on upgrade with no
///   user act and no notice.
/// * A device enrolled BEFORE the reclassification, which inherited the value
///   under the old SHARED class. The prefs merge keeps the local value always,
///   so no merge will ever revise it, while `threat-model.md` TB13,
///   `sync-protocol.md` 10.2 and `CONSENT_DEVICE_SCOPE` in `@myne/copy` all now
///   state device scope without qualification.
///
/// **One token rather than a migration.** A one-time clear needs somewhere to
/// record that it ran, which is a new field or a new device-local blob; making
/// the value carry its classification makes the field its own marker. A legacy
/// value fails the gate, the surface shows the consent screen, the user agrees,
/// and the scoped value is written. Fail-closed for both populations,
/// self-extinguishing, and no new format family.
///
/// `@` cannot appear in a provider wire name (`openrouter`, `ollama-cloud`), so
/// the split is unambiguous and a legacy value is RECOGNISABLE rather than
/// merely unequal, which is what lets a surface say "you agreed once, under a
/// build with a second gate" instead of "you never agreed".
pub const CONSENT_DEVICE_SUFFIX: &str = "@device";

/// The stored value for a consent recorded on this device for `provider_wire`.
///
/// Every writer goes through this rather than formatting the string, so a
/// second spelling cannot appear: the gate compares for equality and a mismatch
/// is a silent refusal rather than an error anybody sees.
pub fn device_scoped_consent(provider_wire: &str) -> String {
    let mut out = String::with_capacity(provider_wire.len() + CONSENT_DEVICE_SUFFIX.len());
    out.push_str(provider_wire);
    out.push_str(CONSENT_DEVICE_SUFFIX);
    out
}

/// Whether `stored` is a consent recorded on THIS device for `provider_wire`.
///
/// A legacy bare-wire-name value is deliberately not accepted; that is the fix
/// rather than an oversight, and [`CONSENT_DEVICE_SUFFIX`] carries the reason.
pub fn consent_is_device_scoped(stored: Option<&str>, provider_wire: &str) -> bool {
    match stored {
        Some(v) => match v.strip_suffix(CONSENT_DEVICE_SUFFIX) {
            Some(name) => name == provider_wire,
            None => false,
        },
        None => false,
    }
}

/// Whether `stored` is a LEGACY consent for `provider_wire`: the bare wire
/// name, recorded before the reclassification.
///
/// Separated from "no consent at all" so a surface can say the true thing. The
/// user did agree once, to this same provider, under a build where a second
/// host-side precondition also had to hold.
pub fn consent_is_legacy(stored: Option<&str>, provider_wire: &str) -> bool {
    stored == Some(provider_wire)
}
