// SPDX-License-Identifier: AGPL-3.0-only
//! Per-connection in-memory idempotency keys for the two verbs that can
//! duplicate on retry: `note_create` and `note_append`.
//!
//! Everything else on the surface already fails loudly on a replay: an anchored
//! edit consumed its anchor (`anchor_not_found`), a move to the same folder is
//! refused, and a field write is idempotent in value. Create and append would
//! silently do the work twice, so they accept an optional `idempotency_key` and
//! the host returns the first answer for a repeated key within the window.
//!
//! The store is process memory on purpose (decision on #56): a restart loses the
//! keys, and a retry after one repeats the call — the honest limit of a surface
//! that writes no extra vault state for this.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde_json::Value;

/// How long a successful answer stays replayable.
pub const WINDOW_MS: u64 = 10 * 60 * 1000;
/// The most remembered keys before the oldest are dropped.
pub const MAX_ENTRIES: usize = 256;

struct Entry {
    result: Value,
    stored_at_ms: u64,
}

#[derive(Default)]
pub struct IdempotencyStore {
    entries: HashMap<String, Entry>,
}

impl IdempotencyStore {
    fn prune(&mut self, now_ms: u64) {
        self.entries
            .retain(|_, entry| now_ms.saturating_sub(entry.stored_at_ms) <= WINDOW_MS);
    }

    fn key(connection: &str, verb: &str, key: &str) -> String {
        format!("{connection}\u{0}{verb}\u{0}{key}")
    }

    /// The stored answer for this key, if it is still inside the window.
    pub fn get(&mut self, connection: &str, verb: &str, key: &str, now_ms: u64) -> Option<Value> {
        self.prune(now_ms);
        self.entries
            .get(&Self::key(connection, verb, key))
            .map(|entry| entry.result.clone())
    }

    /// Drop every remembered answer, for a lock or a vault switch.
    pub fn clear(&mut self) {
        self.entries.clear();
    }

    /// Remember one successful answer, evicting the oldest key when full.
    pub fn put(&mut self, connection: &str, verb: &str, key: &str, result: Value, now_ms: u64) {
        self.prune(now_ms);
        if self.entries.len() >= MAX_ENTRIES {
            if let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.stored_at_ms)
                .map(|(key, _)| key.clone())
            {
                self.entries.remove(&oldest);
            }
        }
        self.entries.insert(
            Self::key(connection, verb, key),
            Entry {
                result,
                stored_at_ms: now_ms,
            },
        );
    }
}

/// The process's one store, used by the door. Tests build their own.
pub fn process_store() -> &'static Mutex<IdempotencyStore> {
    static STORE: OnceLock<Mutex<IdempotencyStore>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(IdempotencyStore::default()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stored_answer_replays_within_the_window_and_expires_after() {
        let mut store = IdempotencyStore::default();
        store.put(
            "conn",
            "note_create",
            "k1",
            serde_json::json!({"noteId": "n1"}),
            1000,
        );
        assert_eq!(
            store.get("conn", "note_create", "k1", 1000 + WINDOW_MS),
            Some(serde_json::json!({"noteId": "n1"}))
        );
        assert_eq!(
            store.get("conn", "note_create", "k1", 1000 + WINDOW_MS + 1),
            None
        );
    }

    #[test]
    fn keys_are_scoped_to_the_connection_and_the_verb() {
        let mut store = IdempotencyStore::default();
        store.put("conn-a", "note_create", "k1", serde_json::json!(1), 10);
        assert_eq!(
            store.get("conn-a", "note_create", "k1", 20),
            Some(serde_json::json!(1))
        );
        assert_eq!(store.get("conn-b", "note_create", "k1", 20), None);
        assert_eq!(store.get("conn-a", "note_append", "k1", 20), None);
    }

    #[test]
    fn the_store_is_bounded() {
        let mut store = IdempotencyStore::default();
        for index in 0..(MAX_ENTRIES + 10) {
            store.put(
                "conn",
                "note_create",
                &format!("k{index}"),
                serde_json::json!(index),
                index as u64,
            );
        }
        assert_eq!(
            store.get("conn", "note_create", "k0", MAX_ENTRIES as u64),
            None
        );
        assert_eq!(
            store.get(
                "conn",
                "note_create",
                &format!("k{}", MAX_ENTRIES + 9),
                MAX_ENTRIES as u64 + 9
            ),
            Some(serde_json::json!(MAX_ENTRIES + 9))
        );
    }
}
