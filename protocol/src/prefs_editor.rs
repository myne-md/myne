// SPDX-License-Identifier: AGPL-3.0-only

//! The editor family of `vault.prefs`: the three-pane [`EditorLayout`] object and
//! the fourteen `editor_*` typography, focus, slash-menu and toolbar keys.
//!
//! Third family split out of [`super::prefs`] (the god module), which keeps the
//! canonical KEY ORDER — the sorted sequence of `vault.prefs` keys is one
//! document-wide fact and stays in `canonical_json_encode` / `canonical_json_decode`.
//! What lives here is the family's own bytes and the parsers that read them back.
//!
//! The split is a MOVE, not a redesign: the function bodies and the doc comments
//! below are the ones that were in `prefs.rs`, so the wire bytes are the bytes they
//! were. `super::` is reachable because this module is a child of `prefs`
//! (declared with `#[path]`), and `prefs.rs` re-exports the public name, so
//! `protocol::prefs::EditorLayout` and every external import keep resolving.

use super::{
    canonical_folder_list, find_top_level_marker, parse_json_bool, parse_json_uint,
    parse_optional_array_field, parse_optional_bool_field, parse_optional_string_field,
    PrefsBlobError, PrefsView,
};
use crate::canonical_json::{push_json_string, push_json_uint};
use alloc::string::String;
use alloc::vec::Vec;
use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

/// Editor three-pane layout state — sidebar widths + collapsed flags
/// (MYND-137). Persisted as a nested JSON object under the
/// `editor_layout` key of [`super::PrefsView`]. Present **only** when the user
/// has customized the layout (resized or collapsed a pane); a pristine
/// layout omits the whole field so a vault that never touched the
/// sidebars is byte-identical to a pre-MYND-137 `vault.prefs` (existing
/// golden vectors unaffected).
///
/// `*_width` are integer pixels (no floats per spec § 9.5.2; the `u32`
/// type enforces this on encode and the decoder rejects a fractional
/// value). The widths carry the **last non-collapsed** width so a
/// re-expand restores it; the collapse policy + min/max clamps live in
/// the client (the UI layer), NOT here — this codec faithfully persists
/// whatever the client wrote, exactly like `auto_lock_seconds`. These
/// are AS3-low-sensitivity (window-layout metadata) and ride inside the
/// AEAD-encrypted blob like every other field. Conflict semantics for
/// Phase 2 sync are deferred (last-writer-wins on the whole object is
/// the likely shape).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct EditorLayout {
    /// Left (notes) sidebar width in integer pixels — the last
    /// non-collapsed width.
    pub left_width: u32,
    /// Right (backlinks) sidebar width in integer pixels — the last
    /// non-collapsed width.
    pub right_width: u32,
    /// Whether the left sidebar is currently collapsed (hidden).
    pub left_collapsed: bool,
    /// Whether the right sidebar is currently collapsed (hidden).
    pub right_collapsed: bool,
}

/// Emit the family in canonical key order — `editor_content_width`,
/// `editor_default_view_mode`, `editor_focus_dim_inactive`,
/// `editor_focus_typewriter`, `editor_font_family`, `editor_layout`,
/// `editor_line_numbers`, `editor_line_spacing`, `editor_slash_hidden`,
/// `editor_slash_order`, `editor_text_size`, `editor_toolbar_hidden`,
/// `editor_toolbar_order`, `editor_vim_mode` — each member followed by its
/// trailing comma.
///
/// The run is CONTIGUOUS in the document (`device_names` precedes it,
/// `favorites` follows), which is why the whole family has one call site. Two
/// members are sequences (`editor_slash_order`, `editor_toolbar_order`: order is
/// the payload, preserved verbatim) and their `_hidden` siblings are sets (NFC,
/// sorted, exact-deduped); the rest are free enum strings or bare bools that the
/// client validates. Every member is omitted at its default, so a vault that never
/// touched the editor is byte-identical to a pre-feature `vault.prefs`.
pub(super) fn push_editor_family(out: &mut Vec<u8>, prefs: &PrefsView) {
    // content_width + default_view_mode + font_family sort BEFORE editor_layout
    // (`editor_c`/`editor_d`/`editor_f` < `editor_l`). Free enum strings — the
    // client validates and maps unknown→default.
    if let Some(ref v) = prefs.editor_content_width {
        out.extend_from_slice(b"\"editor_content_width\":");
        push_json_string(out, &v.nfc().collect::<String>());
        out.push(b',');
    }
    if let Some(ref v) = prefs.editor_default_view_mode {
        out.extend_from_slice(b"\"editor_default_view_mode\":");
        push_json_string(out, &v.nfc().collect::<String>());
        out.push(b',');
    }
    // editor_focus_* bools (MYND-348), before editor_font_family
    // (`editor_focus` < `editor_font`: 'c' < 'n'); dim_inactive < typewriter.
    if let Some(on) = prefs.editor_focus_dim_inactive {
        out.extend_from_slice(b"\"editor_focus_dim_inactive\":");
        out.extend_from_slice(if on { b"true" } else { b"false" });
        out.push(b',');
    }
    if let Some(on) = prefs.editor_focus_typewriter {
        out.extend_from_slice(b"\"editor_focus_typewriter\":");
        out.extend_from_slice(if on { b"true" } else { b"false" });
        out.push(b',');
    }
    if let Some(ref v) = prefs.editor_font_family {
        out.extend_from_slice(b"\"editor_font_family\":");
        push_json_string(out, &v.nfc().collect::<String>());
        out.push(b',');
    }
    // editor_layout: a nested object whose four keys are emitted in their own
    // canonical (lexicographic) order: left_collapsed < left_width <
    // right_collapsed < right_width.
    if let Some(layout) = prefs.editor_layout {
        out.extend_from_slice(b"\"editor_layout\":{\"left_collapsed\":");
        out.extend_from_slice(if layout.left_collapsed {
            b"true"
        } else {
            b"false"
        });
        out.extend_from_slice(b",\"left_width\":");
        push_json_uint(out, layout.left_width);
        out.extend_from_slice(b",\"right_collapsed\":");
        out.extend_from_slice(if layout.right_collapsed {
            b"true"
        } else {
            b"false"
        });
        out.extend_from_slice(b",\"right_width\":");
        push_json_uint(out, layout.right_width);
        out.extend_from_slice(b"},");
    }
    // editor_line_numbers (AFTER editor_layout: `editor_li` > `editor_la`; BEFORE
    // editor_line_spacing: `editor_line_n` < `editor_line_s`).
    if let Some(on) = prefs.editor_line_numbers {
        out.extend_from_slice(b"\"editor_line_numbers\":");
        out.extend_from_slice(if on { b"true" } else { b"false" });
        out.push(b',');
    }
    if let Some(ref v) = prefs.editor_line_spacing {
        out.extend_from_slice(b"\"editor_line_spacing\":");
        push_json_string(out, &v.nfc().collect::<String>());
        out.push(b',');
    }
    // editor_slash_hidden (set) then editor_slash_order (sequence). MYND-336.
    // Both between editor_line_spacing and editor_text_size
    // (`editor_li` < `editor_s` < `editor_te`).
    let editor_slash_hidden = canonical_folder_list(&prefs.editor_slash_hidden);
    if !editor_slash_hidden.is_empty() {
        out.extend_from_slice(b"\"editor_slash_hidden\":[");
        for (i, id) in editor_slash_hidden.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            push_json_string(out, id);
        }
        out.extend_from_slice(b"],");
    }
    if !prefs.editor_slash_order.is_empty() {
        out.extend_from_slice(b"\"editor_slash_order\":");
        super::push_ordered_string_array(out, &prefs.editor_slash_order);
        out.push(b',');
    }
    if let Some(ref v) = prefs.editor_text_size {
        out.extend_from_slice(b"\"editor_text_size\":");
        push_json_string(out, &v.nfc().collect::<String>());
        out.push(b',');
    }
    // editor_toolbar_hidden (set) then editor_toolbar_order (sequence). MYND-336.
    // Both after editor_text_size, before favorites
    // (`editor_te` < `editor_to` < `f`).
    let editor_toolbar_hidden = canonical_folder_list(&prefs.editor_toolbar_hidden);
    if !editor_toolbar_hidden.is_empty() {
        out.extend_from_slice(b"\"editor_toolbar_hidden\":[");
        for (i, id) in editor_toolbar_hidden.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            push_json_string(out, id);
        }
        out.extend_from_slice(b"],");
    }
    if !prefs.editor_toolbar_order.is_empty() {
        out.extend_from_slice(b"\"editor_toolbar_order\":");
        super::push_ordered_string_array(out, &prefs.editor_toolbar_order);
        out.push(b',');
    }
    // editor_vim_mode (vim-keyboard-mode, MYND-313): AFTER editor_toolbar_order
    // (`editor_to` < `editor_v`), BEFORE favorites.
    if let Some(on) = prefs.editor_vim_mode {
        out.extend_from_slice(b"\"editor_vim_mode\":");
        out.extend_from_slice(if on { b"true" } else { b"false" });
        out.push(b',');
    }
}

/// The family's decoded values.
pub(super) struct EditorFields {
    pub(super) editor_layout: Option<EditorLayout>,
    pub(super) editor_line_numbers: Option<bool>,
    pub(super) editor_vim_mode: Option<bool>,
    pub(super) editor_content_width: Option<String>,
    pub(super) editor_default_view_mode: Option<String>,
    pub(super) editor_focus_dim_inactive: Option<bool>,
    pub(super) editor_focus_typewriter: Option<bool>,
    pub(super) editor_font_family: Option<String>,
    pub(super) editor_line_spacing: Option<String>,
    pub(super) editor_slash_hidden: Vec<String>,
    pub(super) editor_slash_order: Vec<String>,
    pub(super) editor_text_size: Option<String>,
    pub(super) editor_toolbar_hidden: Vec<String>,
    pub(super) editor_toolbar_order: Vec<String>,
}

/// Parse the family from the shared monotonic cursor, in canonical key order.
///
/// Every member is located by `find_top_level_marker` from the cursor rather than
/// by `strip_prefix`, so an unknown key between two known ones is stepped over
/// and a later member's marker is never matched inside a prior member's array
/// content. That is also why this run may sit anywhere in the cursor region: it
/// is not positional.
pub(super) fn parse_editor_family(
    rest: &[u8],
    cursor: &mut usize,
) -> Result<EditorFields, PrefsBlobError> {
    let editor_content_width =
        parse_optional_string_field(rest, cursor, b"\"editor_content_width\":")?;
    let editor_default_view_mode =
        parse_optional_string_field(rest, cursor, b"\"editor_default_view_mode\":")?;
    let editor_focus_dim_inactive =
        parse_optional_bool_field(rest, cursor, b"\"editor_focus_dim_inactive\":")?;
    let editor_focus_typewriter =
        parse_optional_bool_field(rest, cursor, b"\"editor_focus_typewriter\":")?;
    let editor_font_family = parse_optional_string_field(rest, cursor, b"\"editor_font_family\":")?;
    let editor_layout = parse_optional_editor_layout(rest, cursor, b"\"editor_layout\":")?;
    let editor_line_numbers = parse_optional_bool_field(rest, cursor, b"\"editor_line_numbers\":")?;
    let editor_line_spacing =
        parse_optional_string_field(rest, cursor, b"\"editor_line_spacing\":")?;
    let editor_slash_hidden =
        parse_optional_array_field(rest, cursor, b"\"editor_slash_hidden\":")?;
    let editor_slash_order = parse_optional_array_field(rest, cursor, b"\"editor_slash_order\":")?;
    let editor_text_size = parse_optional_string_field(rest, cursor, b"\"editor_text_size\":")?;
    let editor_toolbar_hidden =
        parse_optional_array_field(rest, cursor, b"\"editor_toolbar_hidden\":")?;
    let editor_toolbar_order =
        parse_optional_array_field(rest, cursor, b"\"editor_toolbar_order\":")?;
    let editor_vim_mode = parse_optional_bool_field(rest, cursor, b"\"editor_vim_mode\":")?;

    Ok(EditorFields {
        editor_layout,
        editor_line_numbers,
        editor_vim_mode,
        editor_content_width,
        editor_default_view_mode,
        editor_focus_dim_inactive,
        editor_focus_typewriter,
        editor_font_family,
        editor_line_spacing,
        editor_slash_hidden,
        editor_slash_order,
        editor_text_size,
        editor_toolbar_hidden,
        editor_toolbar_order,
    })
}

/// Parse the OPTIONAL `editor_layout` nested object, searching `rest`
/// from `*cursor` onward (canonical key order: it follows
/// `deliberate_folders` and precedes `favorites`). On a hit, advances
/// `*cursor` past the closing `}` and returns `Some(EditorLayout)`; on a
/// miss returns `None` and leaves `*cursor` unchanged. The nested object
/// has a fixed canonical shape (four keys in lexicographic order); any
/// structural deviation rejects with [`PrefsBlobError::PlaintextParseFailed`]
/// (the caller collapses to defaults per spec § 9.5.5).
fn parse_optional_editor_layout(
    rest: &[u8],
    cursor: &mut usize,
    marker: &[u8],
) -> Result<Option<EditorLayout>, PrefsBlobError> {
    match find_top_level_marker(rest, *cursor, marker) {
        Some(rel_idx) => {
            let obj_start = *cursor + rel_idx + marker.len();
            let (layout, consumed) = parse_editor_layout_object(&rest[obj_start..])
                .ok_or(PrefsBlobError::PlaintextParseFailed)?;
            *cursor = obj_start + consumed;
            Ok(Some(layout))
        }
        None => Ok(None),
    }
}

/// Parse the fixed-shape `editor_layout` nested object starting at
/// `bytes[0] == '{'`. Expects exactly the canonical key order
/// `{"left_collapsed":<bool>,"left_width":<uint>,"right_collapsed":<bool>,"right_width":<uint>}`.
/// Returns the decoded [`EditorLayout`] + bytes consumed (through the
/// closing `}`), or `None` on any malformation. A fractional width (e.g.
/// `260.5`) parses the integer part then fails the required `,`/`}`
/// terminator — enforcing the spec § 9.5.2 float ban structurally.
fn parse_editor_layout_object(bytes: &[u8]) -> Option<(EditorLayout, usize)> {
    let rest = bytes.strip_prefix(b"{\"left_collapsed\":")?;
    let (left_collapsed, rest) = parse_json_bool(rest)?;
    let rest = rest.strip_prefix(b",\"left_width\":")?;
    let (left_width, n) = parse_json_uint(rest).ok()?;
    let rest = &rest[n..];
    let rest = rest.strip_prefix(b",\"right_collapsed\":")?;
    let (right_collapsed, rest) = parse_json_bool(rest)?;
    let rest = rest.strip_prefix(b",\"right_width\":")?;
    let (right_width, n) = parse_json_uint(rest).ok()?;
    let rest = &rest[n..];
    let rest = rest.strip_prefix(b"}")?;
    let consumed = bytes.len() - rest.len();
    Some((
        EditorLayout {
            left_width,
            right_width,
            left_collapsed,
            right_collapsed,
        },
        consumed,
    ))
}
