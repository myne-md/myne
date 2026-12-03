// SPDX-License-Identifier: AGPL-3.0-only

//! The embedded family of `vault.prefs`: the values that carry their own
//! canonical-JSON sub-format — colour rules, home cards, browser-clipper pairings,
//! saved views (plus the entries this build cannot represent) — and the two
//! `v`-keyed bookkeeping arrays that ride beside them, `view_approvals` and
//! `view_order`.
//!
//! Fifth family split out of [`super::prefs`] (the god module), which keeps the
//! canonical KEY ORDER — the sorted sequence of `vault.prefs` keys is one
//! document-wide fact and stays in `canonical_json_encode` / `canonical_json_decode`.
//!
//! **This family is NOT contiguous**: its members sort into five separate places
//! (`col`, `hom`, `p`, `sav`, `vie`), so it exposes one push/parse pair per
//! contiguous run and `prefs.rs` keeps the sequence. Each member already has its
//! own module for the sub-format itself ([`crate::color_group`],
//! [`crate::home_layout`], [`crate::paired_extension`], [`crate::saved_view`]); what
//! lives here is only the prefs-level framing around them, which is why those four
//! modules were left alone.
//!
//! The split is a MOVE, not a redesign: the function bodies and the doc comments
//! below are the ones that were in `prefs.rs`, so the wire bytes are the bytes they
//! were. `super::` is reachable because this module is a child of `prefs`
//! (declared with `#[path]`).

use super::{
    find_top_level_marker, parse_optional_array_marker, parse_optional_u64_map_field,
    push_ordered_string_array, PrefsBlobError, PrefsView,
};
use crate::canonical_json::push_json_string;
use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec::Vec;
use unicode_normalization::UnicodeNormalization;

/// Emit `color_groups` — canonical key `col`, between `cli_rate_limit_disabled`
/// and `custom_theme`.
pub(super) fn push_color_groups(out: &mut Vec<u8>, prefs: &PrefsView) {
    // The ordered color-group rule list; order IS rule precedence, so the sub-codec
    // (crate::color_group) preserves it and this frame does not re-sort.
    if !prefs.color_groups.is_empty() {
        out.extend_from_slice(b"\"color_groups\":");
        out.extend_from_slice(&crate::color_group::canonical_encode_color_groups(
            &prefs.color_groups,
        ));
        out.push(b',');
    }
}

/// Emit `home_cards` — canonical key `hom`, after `hidden_bar_items` and before
/// `home_open_on_start`.
pub(super) fn push_home_cards(out: &mut Vec<u8>, prefs: &PrefsView) {
    // `home_cards` is an `Option` so `Some([])` (a home the user emptied) is
    // EMITTED as `[]` while `None` (never arranged) is omitted, which is what lets
    // the client seed its default layout only when the key is absent. The card
    // shape and its byte contract live in `crate::home_layout`.
    if let Some(ref cards) = prefs.home_cards {
        out.extend_from_slice(b"\"home_cards\":");
        crate::home_layout::push_home_cards(out, cards);
        out.push(b',');
    }
}

/// Emit `paired_extensions` — canonical key `p`, between
/// `new_note_location_folder` and `periodic_notes`.
pub(super) fn push_paired_extensions(out: &mut Vec<u8>, prefs: &PrefsView) {
    // A nested array of canonical PairedExtension objects, sorted by
    // (extension_id, token_value) (MYND-443); omitted entirely when empty.
    if !prefs.paired_extensions.is_empty() {
        out.extend_from_slice(b"\"paired_extensions\":");
        out.extend_from_slice(
            &crate::paired_extension::canonical_encode_paired_extensions(&prefs.paired_extensions),
        );
        out.push(b',');
    }
}

/// Emit `saved_views` — canonical key `sav`, between `right_panel_tab_order` and
/// `screen_capture_protection`.
pub(super) fn push_saved_views(out: &mut Vec<u8>, prefs: &PrefsView) {
    // A nested array of canonical SavedView objects, sorted by id (MYND-273);
    // omitted entirely when empty. Written through the opaque-aware encoder and
    // gated on BOTH vecs: a blob whose only views are ones this build cannot
    // represent must still be re-emitted, or this client's next write would delete
    // them.
    if !prefs.saved_views.is_empty() || !prefs.opaque_saved_views.is_empty() {
        out.extend_from_slice(b"\"saved_views\":");
        out.extend_from_slice(
            &crate::saved_view::canonical_encode_saved_views_with_opaque(
                &prefs.saved_views,
                &prefs.opaque_saved_views,
            ),
        );
        out.push(b',');
    }
}

/// Emit `view_approvals` then `view_order` — the `vie` pair, which sits after
/// `transcription_enabled` and is the last thing in the document.
///
/// Both members use a LEADING comma rather than a trailing one: they are emitted
/// after the last comma-terminated block (`screen_capture_protection` … `theme` …),
/// the same region discipline as `theme` and `time_*`.
pub(super) fn push_view_approvals_and_order(out: &mut Vec<u8>, prefs: &PrefsView) {
    // view_approvals (canonical key 'view_a…', after transcription_enabled
    // ['t' < 'v'], BEFORE view_order ['view_a' < 'view_o']). The device-local
    // approval map (view-manifests): `{view_id: approved_version}`. Same canonical
    // integer-map framing as field_clocks (NFC keys, lexicographic order); omitted
    // entirely when empty.
    if !prefs.view_approvals.is_empty() {
        out.extend_from_slice(b",\"view_approvals\":");
        super::push_canonical_u64_map(out, &prefs.view_approvals);
    }
    // view_order (canonical key 'v', after view_approvals ['view_a' < 'view_o']).
    // The saved-view display sequence (MYND-273); same order-preserving discipline
    // as item_order / favorites. Leading comma; omitted entirely when empty.
    if !prefs.view_order.is_empty() {
        out.extend_from_slice(b",\"view_order\":");
        push_ordered_string_array(out, &prefs.view_order);
    }
}

/// Parse the OPTIONAL `color_groups` nested-array-of-objects field (MYND-604),
/// searching `rest` from `*cursor` onward. On a hit, decodes the canonical
/// `ColorGroup` array via [`crate::color_group::parse_color_groups_array`] and
/// advances `*cursor` past the closing `]`; on a miss returns an empty `Vec` and
/// leaves `*cursor` unchanged. A malformed array (a `ColorGroup` that fails to
/// decode, or a non-array value) collapses to
/// [`PrefsBlobError::PlaintextParseFailed`] (the caller falls back to defaults per
/// § 9.5.5). The monotonic cursor keeps the canonical key-order discipline: the
/// following `custom_theme` find never matches inside a rule's content.
pub(super) fn parse_color_groups(
    rest: &[u8],
    cursor: &mut usize,
) -> Result<Vec<crate::color_group::ColorGroup>, PrefsBlobError> {
    match find_top_level_marker(rest, *cursor, b"\"color_groups\":") {
        Some(rel_idx) => {
            let val_start = *cursor + rel_idx + b"\"color_groups\":".len();
            let (groups, consumed) =
                crate::color_group::parse_color_groups_array(&rest[val_start..])
                    .map_err(|_| PrefsBlobError::PlaintextParseFailed)?;
            *cursor = val_start + consumed;
            Ok(groups)
        }
        None => Ok(Vec::new()),
    }
}

/// Parse the OPTIONAL `home_cards` nested-array-of-objects field
/// (myne-md/myne#1074), searching `rest` from `*cursor` onward. On a hit, decodes
/// the canonical [`crate::home_layout::HomeCard`] array and advances `*cursor` past
/// the closing `]`; on a miss returns `None` and leaves `*cursor` unchanged, which
/// is what keeps "never arranged" distinguishable from "deliberately emptied".
///
/// A malformed array collapses to `PlaintextParseFailed` for the same reason every
/// other member does: a blob whose bytes do not parse is not a blob whose OTHER
/// preferences should be trusted.
pub(super) fn parse_home_cards(
    rest: &[u8],
    cursor: &mut usize,
) -> Result<Option<Vec<crate::home_layout::HomeCard>>, PrefsBlobError> {
    match find_top_level_marker(rest, *cursor, b"\"home_cards\":") {
        Some(rel_idx) => {
            let val_start = *cursor + rel_idx + b"\"home_cards\":".len();
            let (cards, consumed) = crate::home_layout::parse_home_cards_array(&rest[val_start..])
                .map_err(|_| PrefsBlobError::PlaintextParseFailed)?;
            *cursor = val_start + consumed;
            Ok(Some(cards))
        }
        None => Ok(None),
    }
}

/// Parse the OPTIONAL `paired_extensions` nested-array-of-objects field
/// (MYND-443), searching `rest` from `*cursor` onward. On a hit, decodes the
/// canonical [`crate::paired_extension::PairedExtension`] array via
/// [`crate::paired_extension::parse_paired_extensions_array`] and advances
/// `*cursor` past the closing `]`; on a miss returns an empty `Vec` and leaves
/// `*cursor` unchanged. A malformed array (a record that fails to decode, or a
/// non-array value) collapses to [`PrefsBlobError::PlaintextParseFailed`] (the
/// caller falls back to defaults — an empty registry → the extension re-pairs,
/// § 9.5.5). The monotonic cursor keeps the canonical key-order discipline: the
/// following `saved_views` / `screen_capture_protection` finds never match inside a
/// record's content.
pub(super) fn parse_paired_extensions(
    rest: &[u8],
    cursor: &mut usize,
) -> Result<Vec<crate::paired_extension::PairedExtension>, PrefsBlobError> {
    match find_top_level_marker(rest, *cursor, b"\"paired_extensions\":") {
        Some(rel_idx) => {
            let val_start = *cursor + rel_idx + b"\"paired_extensions\":".len();
            let (records, consumed) =
                crate::paired_extension::parse_paired_extensions_array(&rest[val_start..])
                    .map_err(|_| PrefsBlobError::PlaintextParseFailed)?;
            *cursor = val_start + consumed;
            Ok(records)
        }
        None => Ok(Vec::new()),
    }
}

/// Parse the OPTIONAL `saved_views` nested-array-of-objects field (MYND-273),
/// searching `rest` from `*cursor` onward. On a hit, decodes the canonical
/// `SavedView` array via [`crate::saved_view::parse_saved_views_array_with_opaque`]
/// and advances `*cursor` past the closing `]`; on a miss returns two empty `Vec`s
/// and leaves `*cursor` unchanged.
///
/// The second vec is the entries this build cannot represent, which are carried
/// rather than treated as a parse failure: a newer client's `view_type` used to
/// collapse the WHOLE blob to defaults (§9.5.5) and then be overwritten by this
/// client's next write. Structural damage is still fatal and still collapses to
/// [`PrefsBlobError::PlaintextParseFailed`] (a non-array value, a malformed
/// `SavedView`, damaged JSON). The monotonic cursor keeps the canonical key-order
/// discipline: the following `screen_capture_protection` find never matches inside
/// a view's content.
pub(super) fn parse_saved_views(
    rest: &[u8],
    cursor: &mut usize,
) -> Result<
    (
        Vec<crate::saved_view::SavedView>,
        Vec<crate::saved_view::OpaqueSavedView>,
    ),
    PrefsBlobError,
> {
    match find_top_level_marker(rest, *cursor, b"\"saved_views\":") {
        Some(rel_idx) => {
            let val_start = *cursor + rel_idx + b"\"saved_views\":".len();
            let (views, opaque, consumed) =
                crate::saved_view::parse_saved_views_array_with_opaque(&rest[val_start..])
                    .map_err(|_| PrefsBlobError::PlaintextParseFailed)?;
            *cursor = val_start + consumed;
            Ok((views, opaque))
        }
        None => Ok((Vec::new(), Vec::new())),
    }
}

/// Parse `view_approvals` then `view_order` from the bytes after
/// `screen_capture_protection`'s value, in canonical key order.
///
/// view_approvals (key 'view_a…', between transcription_enabled [t] and
/// view_order, view-manifests) is TOLERANT on a malformed value
/// (`.unwrap_or_default()`), which is the deliberate choice rather than a
/// shortcut: this map is the gate a view has to pass before it may open, so the two
/// failure directions are not symmetric. Reading damage as "no approvals" makes
/// every pending view stay PENDING, which is the fail-closed direction and heals by
/// approving again, while every other preference in the blob survives. Refusing the
/// parse instead would drive §9.5.5's whole-blob fall-back to defaults, which clears
/// the approvals AND the theme, keymap and favorites, and then a write pushes that
/// loss to every device: the same class task 1 removed for `saved_views`.
///
/// view_order (key 'v', after view_approvals and after theme [t < v], MYND-273) is
/// a sequence array located by marker in the same region. Absent → empty;
/// present-but-malformed → `PlaintextParseFailed`.
pub(super) fn parse_view_approvals_and_order(
    after_key: &[u8],
) -> Result<(BTreeMap<String, u64>, Vec<String>), PrefsBlobError> {
    let view_approvals = {
        let mut approvals_cursor = 0usize;
        parse_optional_u64_map_field(after_key, &mut approvals_cursor, b"\"view_approvals\":")
            .unwrap_or_default()
    };
    let view_order = parse_optional_array_marker(after_key, b"\"view_order\":")?;
    Ok((view_approvals, view_order))
}

/// Append a canonical JSON object of string→string-array members (surrounding
/// `{` / `}`, comma-joined `"key":["c1","c2"]` members) for the `item_order`
/// container-keyed map (MYND-596). Keys (container paths) are NFC-normalized and
/// emitted in lexicographic KEY order (collecting into a fresh [`BTreeMap`]
/// re-sorts by the normalized key and collapses any post-NFC duplicate keys
/// last-wins — canonical input never produces them). Each value array is a
/// per-container **sequence**: order is the payload, so — UNLIKE
/// [`super::push_canonical_keymap`]'s set-canonical chord arrays — the elements are
/// NFC-normalized only (via [`push_ordered_string_array`]), NOT sorted and NOT
/// deduped. An empty value array is preserved as `[]` verbatim (a container
/// whose children were all removed but whose clock is still live). The caller
/// omits the field entirely when the MAP is empty, so this never emits `{}`.
pub(super) fn push_container_keyed_order_map(
    out: &mut Vec<u8>,
    map: &BTreeMap<String, Vec<String>>,
) {
    let normalized: BTreeMap<String, &Vec<String>> = map
        .iter()
        .map(|(k, seq)| (k.nfc().collect::<String>(), seq))
        .collect();
    out.push(b'{');
    for (i, (k, seq)) in normalized.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        push_json_string(out, k);
        out.push(b':');
        push_ordered_string_array(out, seq);
    }
    out.push(b'}');
}
