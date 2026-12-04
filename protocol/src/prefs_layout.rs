// SPDX-License-Identifier: AGPL-3.0-only

//! The layout/chrome family of `vault.prefs`: what the window shows around the
//! note — the left ribbon, the bottom bar, the right panel's tabs, and the
//! calendar's own settings map.
//!
//! Fourth family split out of [`super::prefs`] (the god module), which keeps the
//! canonical KEY ORDER — the sorted sequence of `vault.prefs` keys is one
//! document-wide fact and stays in `canonical_json_encode` / `canonical_json_decode`.
//!
//! **This family is NOT contiguous**, unlike the AI, editor and embedded families:
//! its members sort into four separate places (`b`, `c`, `h`, `r`), so what it
//! exposes is one push helper and one parse helper PER CONTIGUOUS RUN rather than
//! one per family. `prefs.rs` still owns the sequence and calls them in key order,
//! which is what keeps "where a key goes" in one place instead of four.
//!
//! The split is a MOVE, not a redesign: the function bodies and the doc comments
//! below are the ones that were in `prefs.rs`, so the wire bytes are the bytes they
//! were. `super::` is reachable because this module is a child of `prefs`
//! (declared with `#[path]`).

use super::{
    canonical_folder_list, parse_optional_array_field, parse_optional_array_field_opt,
    parse_optional_bool_field, parse_optional_string_field, parse_optional_string_map_field,
    push_ordered_string_array, PrefsBlobError, PrefsView,
};
use crate::canonical_json::push_json_string;
use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec::Vec;
use unicode_normalization::UnicodeNormalization;

/// Emit `bar_items_order` then `calendar_settings` — the `b`/`ca` pair, which is
/// adjacent in canonical order (`auto_lock_seconds` precedes it,
/// `chat_history_budget` follows).
pub(super) fn push_bar_and_calendar(out: &mut Vec<u8>, prefs: &PrefsView) {
    // bar_items_order (canonical key 'b' — after auto_lock_seconds [au < b], before custom_theme
    // [b < c]). The bottom-bar display sequence (MYND bottom-bar customization); same
    // order-preserving discipline as favorites / item_order / view_order — preserved verbatim, NOT
    // sorted/deduped. Omitted entirely when empty.
    if !prefs.bar_items_order.is_empty() {
        out.extend_from_slice(b"\"bar_items_order\":");
        push_ordered_string_array(out, &prefs.bar_items_order);
        out.push(b',');
    }

    // calendar_settings (canonical key 'calendar_settings', after bar_items_order ['ba' < 'ca'],
    // before chat_history_budget ['cal' < 'cha'], myne-md/myne#1037). The calendar's own settings
    // map: the all-day reminder anchor and one colour token per `calendar:` name. The
    // periodic_notes string-map encoder reused verbatim (lexicographic keys, NFC keys + values,
    // omitted entirely when empty), because the codec validates no half of a client-owned key.
    if !prefs.calendar_settings.is_empty() {
        out.extend_from_slice(b"\"calendar_settings\":");
        super::push_canonical_string_map(out, &prefs.calendar_settings);
        out.push(b',');
    }
}

/// Emit `hidden_bar_items` — canonical key `h`, between `folder_notes_enabled`
/// and `home_cards`.
pub(super) fn push_hidden_bar_items(out: &mut Vec<u8>, prefs: &PrefsView) {
    // A set-semantics array: NFC-normalized, sorted, exact-deduped
    // (canonical_folder_list, shared with deliberate_folders / spell_languages); omitted entirely
    // when empty.
    let hidden_bar = canonical_folder_list(&prefs.hidden_bar_items);
    if !hidden_bar.is_empty() {
        out.extend_from_slice(b"\"hidden_bar_items\":[");
        for (i, id) in hidden_bar.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            push_json_string(out, id);
        }
        out.extend_from_slice(b"],");
    }
}

/// Emit `ribbon_items`, `ribbon_visible` and the three `right_panel_*` keys — the
/// `r` run, which is adjacent in canonical order (`reminders_enabled` precedes it,
/// `saved_views` follows).
pub(super) fn push_ribbon_and_right_panel(out: &mut Vec<u8>, prefs: &PrefsView) {
    // ribbon_items (canonical key 'ribbon_items': after reminders_enabled ['re' < 'ri'], before
    // ribbon_visible, myne-md/myne#699). `Option` so `Some([])` (a deliberately emptied rail) is
    // EMITTED as `[]` while `None` (never configured) is omitted, which is what lets the client
    // seed its curated default only when the key is absent.
    if let Some(ref items) = prefs.ribbon_items {
        out.extend_from_slice(b"\"ribbon_items\":");
        push_ordered_string_array(out, items);
        out.push(b',');
    }
    // ribbon_visible (canonical key 'ribbon_visible': after ribbon_items ['ribbon_i' < 'ribbon_v'],
    // before right_panel_active_tab ['rib' < 'rig'], myne-md/myne#699). Default `true`, so only a
    // `false` is written; an untouched vault stays byte-identical.
    if !prefs.ribbon_visible {
        out.extend_from_slice(b"\"ribbon_visible\":false,");
    }
    // right_panel_active_tab (canonical key 'right_panel_a…' — after paired_extensions ['p' < 'r'],
    // before right_panel_hidden_tabs). A free enum string; omitted entirely when None.
    // NFC-normalized like active_workspace.
    if let Some(ref tab) = prefs.right_panel_active_tab {
        out.extend_from_slice(b"\"right_panel_active_tab\":");
        super::push_json_string(out, &tab.nfc().collect::<String>());
        out.push(b',');
    }
    // right_panel_hidden_tabs (canonical key 'right_panel_h…' — after right_panel_active_tab,
    // before right_panel_tab_order ['h' < 't']). A set-semantics array: NFC-normalized, sorted,
    // exact-deduped (canonical_folder_list, shared with hidden_bar_items); omitted entirely when
    // empty.
    let right_panel_hidden = canonical_folder_list(&prefs.right_panel_hidden_tabs);
    if !right_panel_hidden.is_empty() {
        out.extend_from_slice(b"\"right_panel_hidden_tabs\":[");
        for (i, id) in right_panel_hidden.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            push_json_string(out, id);
        }
        out.extend_from_slice(b"],");
    }
    // right_panel_tab_order (canonical key 'right_panel_t…' — after right_panel_hidden_tabs, before
    // saved_views ['r' < 'sav']). The right-panel tab display sequence; same order-preserving
    // discipline as bar_items_order — preserved verbatim, NOT sorted/deduped. Omitted entirely when
    // empty.
    if !prefs.right_panel_tab_order.is_empty() {
        out.extend_from_slice(b"\"right_panel_tab_order\":");
        push_ordered_string_array(out, &prefs.right_panel_tab_order);
        out.push(b',');
    }
}

/// The `b`/`ca` run's decoded values.
pub(super) struct BarCalendar {
    pub(super) bar_items_order: Vec<String>,
    pub(super) calendar_settings: BTreeMap<String, String>,
}

/// The `r` run's decoded values.
pub(super) struct RibbonRightPanel {
    pub(super) ribbon_items: Option<Vec<String>>,
    pub(super) ribbon_visible: bool,
    pub(super) right_panel_active_tab: Option<String>,
    pub(super) right_panel_hidden_tabs: Vec<String>,
    pub(super) right_panel_tab_order: Vec<String>,
}

/// Parse `bar_items_order` then `calendar_settings` from the shared monotonic
/// cursor, in canonical key order. Both are cursor-located, so an unknown key
/// between them is stepped over; `bar_items_order` is a sequence and the parse
/// preserves it verbatim.
pub(super) fn parse_bar_and_calendar(
    rest: &[u8],
    cursor: &mut usize,
) -> Result<BarCalendar, PrefsBlobError> {
    let bar_items_order = parse_optional_array_field(rest, cursor, b"\"bar_items_order\":")?;
    let calendar_settings =
        parse_optional_string_map_field(rest, cursor, b"\"calendar_settings\":")?;
    Ok(BarCalendar {
        bar_items_order,
        calendar_settings,
    })
}

/// Parse `hidden_bar_items` (canonical key `h`) from the shared monotonic cursor.
pub(super) fn parse_hidden_bar_items(
    rest: &[u8],
    cursor: &mut usize,
) -> Result<Vec<String>, PrefsBlobError> {
    parse_optional_array_field(rest, cursor, b"\"hidden_bar_items\":")
}

/// Parse the `r` run — `ribbon_items`, `ribbon_visible` and the three
/// `right_panel_*` keys — from the shared monotonic cursor, in canonical order, so
/// the following `saved_views` find is never fooled by a tab id that literally
/// contains a later marker text.
///
/// `ribbon_items` uses the Option-returning parse so ABSENT (never configured)
/// stays distinguishable from PRESENT-but-EMPTY (deliberately emptied);
/// `ribbon_visible` is omit-when-default, absent → `true`.
pub(super) fn parse_ribbon_and_right_panel(
    rest: &[u8],
    cursor: &mut usize,
) -> Result<RibbonRightPanel, PrefsBlobError> {
    let ribbon_items = parse_optional_array_field_opt(rest, cursor, b"\"ribbon_items\":")?;
    let ribbon_visible =
        parse_optional_bool_field(rest, cursor, b"\"ribbon_visible\":")?.unwrap_or(true);
    let right_panel_active_tab =
        parse_optional_string_field(rest, cursor, b"\"right_panel_active_tab\":")?;
    let right_panel_hidden_tabs =
        parse_optional_array_field(rest, cursor, b"\"right_panel_hidden_tabs\":")?;
    let right_panel_tab_order =
        parse_optional_array_field(rest, cursor, b"\"right_panel_tab_order\":")?;
    Ok(RibbonRightPanel {
        ribbon_items,
        ribbon_visible,
        right_panel_active_tab,
        right_panel_hidden_tabs,
        right_panel_tab_order,
    })
}
