// SPDX-License-Identifier: AGPL-3.0-only
//! Opaque offset cursors for the paged MCP read verbs.
//!
//! Every list and search verb pages the same way: a call ranks or sorts its
//! matches, hands back at most `limit` rows, and returns the rest behind an
//! opaque `nextCursor` the caller passes back as `cursor` for the next page. The
//! token binds the offset it encodes to the request that produced it — a cursor
//! from a different query, folder, filter or sort is refused with `invalid_cursor`
//! rather than silently resuming a different result set.
//!
//! **The cursor is an offset, not a row id.** `note_list` used to use the last
//! returned id, which only worked while the only ordering was ascending note id.
//! Filters and sort keys make that untrue, and one rule across all four verbs is
//! simpler than one rule per ordering. Like every cursor over a vault that can
//! change between calls it may skip or repeat a row if the vault mutates under
//! it; the alternative is a snapshot per connection, which this surface does not
//! keep.

use serde::Serialize;

/// FNV-1a 64-bit over the request JSON with `cursor` and `limit` removed, so the
/// same filters bind the same token and changing the page size does not.
pub fn request_fingerprint<T: Serialize>(request: &T) -> String {
    let mut value = serde_json::to_value(request).unwrap_or(serde_json::Value::Null);
    if let Some(map) = value.as_object_mut() {
        map.remove("cursor");
        map.remove("limit");
    }
    let text = value.to_string();
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Encode an offset for the request whose fingerprint is `fingerprint`.
pub fn encode(fingerprint: &str, offset: usize) -> String {
    format!("v1.{offset}.{fingerprint}")
}

/// Decode `token` and check it was minted for `fingerprint`; `None` on any
/// malformed token or mismatch, which the caller answers as `invalid_cursor`.
pub fn decode(token: &str, fingerprint: &str) -> Option<usize> {
    let mut parts = token.split('.');
    if parts.next()? != "v1" {
        return None;
    }
    let offset = parts.next()?.parse::<usize>().ok()?;
    let hash = parts.next()?;
    if parts.next().is_some() || hash != fingerprint {
        return None;
    }
    Some(offset)
}

/// The offset a request's `cursor` names, or `None` when absent; `Err(())` when
/// present but invalid for this request.
#[allow(clippy::result_unit_err)]
pub fn start_offset(cursor: Option<&str>, fingerprint: &str) -> Result<usize, ()> {
    match cursor {
        None => Ok(0),
        Some(token) => decode(token, fingerprint).ok_or(()),
    }
}
