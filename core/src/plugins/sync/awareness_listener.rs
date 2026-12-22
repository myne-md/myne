// SPDX-License-Identifier: AGPL-3.0-only
//! The `/sync/awareness` SSE listener (epic live-collab, sub-feature 4).
//!
//! A **sibling** of the poke supervisor (`poke_listener.rs`, `SYNC-32`): both
//! share the reconnect/park/route-identity machinery out of
//! [`super::stream_supervisor`], but each runs its own lifecycle. This one keeps
//! ONE long-lived `GET /sync/awareness` stream open per unlocked, foregrounded
//! enrolled vault, gated on exactly the poke's predicate (unlocked AND not
//! suspended, `SYNC-30`).
//!
//! It transports **opaque** awareness frames (a cursor/selection/presence update
//! or an opaque Automerge change delta) that the relay cannot read; this module
//! never parses a frame, it moves envelope payloads between the wire and an
//! in-RAM sink ([`AwarenessSignal`]), and the editor/presence layer interprets
//! them. The frame crypto (sealing, room-id derivation) lives in
//! `collab-awareness-crypto`; the relay is `collab-relay-server`.
//!
//! One stream per **device**, subscribed to the rooms of its open notes (the
//! GET's `?rooms=`, `SYNC-9`). A session that has just opened (or attached) emits
//! a JOIN presence frame so peers re-announce their presence (`SYNC-29`): that is
//! the one-shot `join_pending` flag inside `live::awareness::seal_local_presence`,
//! which is where the keypair and epoch live, so this key-less signal layer never
//! seals a frame itself. The
//! up-path drains the outbox through the shared ~100 ms coalescer
//! ([`super::awareness_coalesce`]) and `POST`s one batch per window.

use std::collections::BTreeSet;
use std::io::BufRead;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Emitter, Manager, Runtime};

use super::awareness_coalesce::{encode_batch, Coalescer, AWARENESS_MAX_FRAMES_PER_POST};
use super::loop_control::FailureClass;
use super::stream_supervisor::{
    decide, fingerprint_of, gather_snapshot, sleep_interruptible, teardown, Backoff, ChunkedFrames,
    ConnSnapshot, Decision, StreamIdentity, WorkerHandle, SSE_READ_TIMEOUT,
};
use super::transport::{HttpMethod, NamespacedTransport, SseOpenError, SseStream, SyncTransport};

/// The awareness route.
pub const AWARENESS_PATH: &str = "/sync/awareness";

/// Awareness supervisor decision/wakeup cadence. The poke supervisor stays 1 s.
pub(crate) const AWARENESS_TICK_MS: u64 = 100;

/// Wall-clock cadence for refreshing endpoint/token/context files.
const SNAPSHOT_REFRESH_INTERVAL: Duration = Duration::from_secs(5);

/// Bound on each in-RAM queue (frames are self-contained snapshots; a newer one
/// supersedes an older, so drop-oldest is not data loss).
const QUEUE_CAP: usize = 256;

/// Bound on the identity-free echo record (see [`AwarenessSignal::push_outgoing`]).
/// The same order as [`QUEUE_CAP`] on purpose: a frame comes back within one relay
/// round trip, so a few dozen entries would do, and this leaves room for a backlog
/// without the record growing with the session.
const POSTED_CAP: usize = 256;

/// The per-frame tag used by the identity-free echo filter: the frame's own 24-byte
/// AEAD nonce, at the fixed offset the header layout gives it
/// (`room_id (16) || nonce (24) || version (1) || ciphertext`).
///
/// A nonce is unique per frame BY CONSTRUCTION (it is drawn from `getrandom` for every
/// seal, and AEAD security depends on that), so comparing tags is comparing frames
/// exactly. Using the nonce rather than, say, a hash of the whole frame keeps this
/// allocation-free and keeps a 24-byte opaque value instead of a second derivation.
fn frame_tag(frame: &[u8]) -> Option<[u8; protocol::AEAD_NONCE_LEN]> {
    const START: usize = protocol::awareness_frame::AWARENESS_ROOM_ID_LEN;
    frame
        .get(START..START + protocol::AEAD_NONCE_LEN)?
        .try_into()
        .ok()
}

/// Backoff after a 429 on the up-path POST, the `RateLimited` cadence
/// (`SYNC-22`), not the plain transport ladder.
const POST_RATE_LIMIT_RETRY_MS: u64 = 60_000;

fn now_unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Map a POST response status to a [`FailureClass`] (a 429 is the server's own
/// throttle, `SYNC-22`).
fn classify_post_status(status: u16) -> FailureClass {
    match status {
        429 => FailureClass::RateLimited,
        401 => FailureClass::Unauthenticated,
        _ => FailureClass::Other,
    }
}

/// POST one coalesced batch. The body is opaque to the transport.
fn post_batch(
    transport: &dyn SyncTransport,
    token_hex: &str,
    body: &[u8],
) -> Result<u16, super::transport::TransportError> {
    transport
        .request(HttpMethod::Post, AWARENESS_PATH, body, Some(token_hex))
        .map(|r| r.status)
}

/// Take the next due batch of at most `AWARENESS_MAX_FRAMES_PER_POST` frames.
/// The coalescer window stays open while later chunks remain due.
fn take_due_awareness_batch(
    uplink: &mut Coalescer<([u8; 16], Vec<u8>)>,
    now_ms: u64,
) -> Vec<([u8; 16], Vec<u8>)> {
    if !uplink.is_due(now_ms) {
        return Vec::new();
    }
    uplink.take_batch_max(AWARENESS_MAX_FRAMES_PER_POST)
}

/// POST one coalesced batch through the vault-scoped transport when this vault
/// has a published namespace.
fn post_batch_scoped(
    transport: &dyn SyncTransport,
    token_hex: &str,
    account_hex: Option<&str>,
    body: &[u8],
) -> Result<u16, super::transport::TransportError> {
    match account_hex {
        Some(account) => {
            let scoped = NamespacedTransport::new(transport, account);
            post_batch(&scoped, token_hex, body)
        }
        None => post_batch(transport, token_hex, body),
    }
}

/// The room-subscription diff sent over `POST /sync/awareness`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct RoomUpdate {
    pub(crate) subscribe: Vec<[u8; 16]>,
    pub(crate) unsubscribe: Vec<[u8; 16]>,
}

impl RoomUpdate {
    pub(crate) fn is_empty(&self) -> bool {
        self.subscribe.is_empty() && self.unsubscribe.is_empty()
    }
}

/// Compute the subscribe/unsubscribe delta from the desired room set and the
/// set the live connection last acknowledged. Outputs are sorted for a stable
/// body and test.
pub(crate) fn room_update_diff(desired: &[[u8; 16]], applied: &[[u8; 16]]) -> RoomUpdate {
    let desired_set: BTreeSet<[u8; 16]> = desired.iter().copied().collect();
    let applied_set: BTreeSet<[u8; 16]> = applied.iter().copied().collect();
    RoomUpdate {
        subscribe: desired_set.difference(&applied_set).copied().collect(),
        unsubscribe: applied_set.difference(&desired_set).copied().collect(),
    }
}

/// Build the JSON body for a room update POST. Empty halves are omitted.
pub(crate) fn encode_room_update(update: &RoomUpdate) -> Vec<u8> {
    #[derive(serde::Serialize)]
    struct Body {
        #[serde(skip_serializing_if = "Vec::is_empty")]
        rooms_subscribe: Vec<String>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        rooms_unsubscribe: Vec<String>,
    }
    let hex = |rooms: &[[u8; 16]]| {
        rooms
            .iter()
            .map(|room| protocol::hex::encode_lower(room))
            .collect::<Vec<_>>()
    };
    serde_json::to_vec(&Body {
        rooms_subscribe: hex(&update.subscribe),
        rooms_unsubscribe: hex(&update.unsubscribe),
    })
    .unwrap_or_default()
}

/// Parse `streams_updated` from a room-update POST response. Missing or
/// malformed answers are 0, which means the update must be retried.
pub(crate) fn parse_streams_updated(body: &[u8]) -> u64 {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return 0;
    };
    match value.get("streams_updated") {
        Some(serde_json::Value::Bool(true)) => 1,
        Some(other) => other.as_u64().unwrap_or(0),
        None => 0,
    }
}

/// POST a room update through the vault-scoped transport. Returns true only
/// when the server acknowledged `streams_updated > 0`.
fn post_room_update_scoped(
    transport: &dyn SyncTransport,
    token_hex: &str,
    account_hex: Option<&str>,
    update: &RoomUpdate,
) -> bool {
    if update.is_empty() {
        return true;
    }
    let body = encode_room_update(update);
    let response = match account_hex {
        Some(account) => NamespacedTransport::new(transport, account).request(
            HttpMethod::Post,
            AWARENESS_PATH,
            &body,
            Some(token_hex),
        ),
        None => transport.request(HttpMethod::Post, AWARENESS_PATH, &body, Some(token_hex)),
    };
    match response {
        Ok(r) if r.status == 200 => parse_streams_updated(&r.body) > 0,
        _ => false,
    }
}

/// Desired vs server-applied room sets for the live connection. A reconnect
/// clears `applied` so the full desired set is re-sent idempotently once the
/// new stream is up; a failed or unacknowledged POST keeps `dirty` set for the
/// next supervisor tick/wake.
#[derive(Default)]
struct RoomSubscriptions {
    desired: Vec<[u8; 16]>,
    applied: Vec<[u8; 16]>,
    dirty: bool,
}

impl RoomSubscriptions {
    fn set_desired(&mut self, rooms: Vec<[u8; 16]>) {
        if self.desired != rooms {
            self.desired = rooms;
            self.dirty = true;
        }
    }

    fn mark_reconnected(&mut self) {
        self.applied.clear();
        self.dirty = true;
    }

    fn pending_update(&self) -> RoomUpdate {
        room_update_diff(&self.desired, &self.applied)
    }

    fn has_pending_update(&self) -> bool {
        self.dirty && !self.pending_update().is_empty()
    }

    fn mark_applied(&mut self) {
        self.applied = self.desired.clone();
        self.dirty = false;
    }

    fn mark_failed(&mut self) {
        self.dirty = true;
    }
}

#[derive(Default)]
struct AwarenessInner {
    /// Received RAW sealed frames (the SSE reader decodes the server's
    /// `{"room_id_hex","frame_b64"}` envelope before queueing, so a frame's first 16
    /// bytes are the room id the router matches on).
    inbox: Vec<Vec<u8>>,
    /// Outgoing `(room_id, opaque frame)` pairs awaiting the coalesced POST.
    outbox: Vec<([u8; 16], Vec<u8>)>,
    /// The device's subscribed room set (its open notes), one stream per device.
    rooms: Vec<[u8; 16]>,
    /// The local participant label this device advertises in its presence frames
    /// (`collab-presence-ui`): the synced device name, set by the client once.
    /// `None` lets a peer fall back to the actor id.
    local_label: Option<String>,
    /// Bumped on every (re)connect (observability / test).
    generation: u64,
    /// Inbound frames this device's SSE reader has taken off the wire
    /// (`collab-verification` task 3 diagnostics): the count that separates "the
    /// server never sent it" from "it arrived and was dropped".
    received: u64,
    /// Of those, how many routed as a presence (opened + room-matched). The rest
    /// were a wrong room, a stale/tampered frame, or a self-echo.
    presence_routed: u64,
    /// Inbound frames whose room matched no open note.
    rx_no_room: u64,
    /// Inbound frames dropped as this device's own echo (the relay fans a frame out
    /// to its publisher too). Separated from `rx_no_room` so "the peer leg delivered
    /// nothing" is distinguishable from "it delivered and was dropped".
    rx_self_echo: u64,
    /// The tags (AEAD nonces) of the frames THIS connection has posted, oldest first.
    ///
    /// The identity-free half of the self-echo guard (myne-md/myne#958). The other
    /// half compares the frame's actor against the open session's, which answers
    /// "ours?" only when this device knows its own id: the reported vault had no id in
    /// `sync-state.json`, the frame was sealed with sixteen zero bytes, the comparison
    /// had nothing to compare against, and the device rendered its own caret back to
    /// itself as "Device 000000". `posted` does not depend on any of that: a frame
    /// whose bytes this connection sent is its own, whatever it claims to be.
    posted_tags: Vec<[u8; protocol::AEAD_NONCE_LEN]>,
    /// Inbound frames carrying a change for a note with no open session.
    rx_no_session: u64,
    /// Inbound frames that arrived while NO note had an open session at all.
    rx_no_open_note: u64,
    /// Which shared tier the awareness keypair derives through right now: `true` for
    /// the `NTV6` group arm, `false` for the owner root arm. A boolean, never key or
    /// room material.
    keypair_group: bool,
    /// The room of the LAST frame this device queued outbound (RAM only; the room id is
    /// already carried in `outbox`). Compared against an inbound frame's header room to
    /// tell "our own frame came back and the route derivation no longer agrees with the
    /// send derivation" apart from "the relay delivered someone else's frame".
    last_out_room: Option<[u8; 16]>,
    /// Inbound frames whose header room equals THIS device's last outgoing room but
    /// which matched no open session's derived room: the send path and the route path
    /// derived different rooms on the SAME device.
    rx_out_room_missed: u64,
    /// Inbound frames that failed to open (wrong key/vault/epoch AAD, or tamper).
    rx_open_failed: u64,
    /// Up-path observability (`collab-verification` task 3): the coalesced
    /// `POST /sync/awareness` batches this device has emitted, the frames they
    /// carried, the encoded length of the last one, and the millisecond window
    /// they span. Read by `sync_awareness_stats` so the leak budget's emitted-rate
    /// and envelope-size assertions have a surface. Counters only; no payload.
    batches_posted: u64,
    frames_posted: u64,
    last_batch_len: usize,
    first_batch_ms: Option<u64>,
    last_batch_ms: Option<u64>,
}

/// Up-path observability for the awareness leak budget (`collab-verification`
/// task 3). Counts and lengths only: never frame bytes, a room id or a note id.
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AwarenessStats {
    pub batches_posted: u64,
    pub frames_posted: u64,
    pub last_batch_len: usize,
    /// The (re)connect generation: one stream per device, so a value above 1 means
    /// the stream reconnected (a note opened or closed, a token change).
    pub generation: u64,
    /// How many rooms are subscribed right now (the open notes).
    pub rooms: u64,
    /// Inbound frames taken off the wire (a diagnostic, not a leak assertion).
    pub received: u64,
    /// Of those, how many routed as a presence (a diagnostic).
    pub presence_routed: u64,
    /// Of those, how many were dropped because no open note's room matched.
    pub rx_no_room: u64,
    /// Of those, how many were this device's own echoed frame.
    pub rx_self_echo: u64,
    /// Of those, how many carried a change for a note with no open session.
    pub rx_no_session: u64,
    /// Of those, how many arrived while NO note had an open session at all.
    pub rx_no_open_note: u64,
    /// The shared tier the keypair currently derives through (`true` = `NTV6` group).
    pub keypair_group: bool,
    /// Inbound frames that carried THIS device's own last outgoing room yet matched no
    /// open session's derived room.
    pub rx_out_room_missed: u64,
    /// Of those, how many failed to open (wrong key/vault/epoch AAD, or tamper).
    pub rx_open_failed: u64,
    /// Wall-clock window, ms: `frames_posted` over it is the emitted frame rate.
    pub window_ms: u64,
}

/// The app-managed awareness state: a RAM-only sink the worker writes received
/// frames into and the up-path drains outbound frames from. Holds no key: the
/// frames are opaque to this layer.
#[derive(Clone, Default)]
pub struct AwarenessSignal(Arc<Mutex<AwarenessInner>>, Arc<tokio::sync::Notify>);

fn push_bounded<T>(v: &mut Vec<T>, item: T, cap: usize) {
    if v.len() >= cap {
        v.remove(0); // drop the oldest
    }
    v.push(item);
}

impl AwarenessSignal {
    pub fn new() -> Self {
        Self::default()
    }

    /// Wake the awareness supervisor so inbound frames route and outbound work
    /// runs without waiting for the next 100 ms tick.
    pub fn wake(&self) {
        self.1.notify_one();
    }

    pub(crate) fn wake_handle(&self) -> Arc<tokio::sync::Notify> {
        self.1.clone()
    }

    /// Replace the subscribed room set (the open notes). The worker reads it on
    /// its next (re)connect for the GET `?rooms=`; live changes ride POST room
    /// updates on the existing connection.
    pub fn set_rooms(&self, rooms: Vec<[u8; 16]>) {
        if let Ok(mut g) = self.0.lock() {
            g.rooms = rooms;
        }
    }

    /// Set the local participant label advertised in this device's presence frames
    /// (`collab-presence-ui`). The client sets it once from the synced device name.
    pub fn set_local_label(&self, label: Option<String>) {
        if let Ok(mut g) = self.0.lock() {
            g.local_label = label;
        }
    }

    /// The local participant label, if the client has set one.
    #[must_use]
    pub fn local_label(&self) -> Option<String> {
        self.0.lock().ok().and_then(|g| g.local_label.clone())
    }

    /// Record one emitted batch for the leak-budget readout
    /// (`collab-verification` task 3). Counters only: frame count, encoded byte
    /// length, and the wall clock. No frame bytes, no room id, no note id.
    fn record_batch(&self, frames: usize, bytes: usize, now_ms: u64) {
        if let Ok(mut g) = self.0.lock() {
            g.batches_posted += 1;
            g.frames_posted += frames as u64;
            g.last_batch_len = bytes;
            if g.first_batch_ms.is_none() {
                g.first_batch_ms = Some(now_ms);
            }
            g.last_batch_ms = Some(now_ms);
        }
    }

    /// The up-path counters the leak budget reads.
    #[must_use]
    pub fn stats(&self) -> AwarenessStats {
        match self.0.lock() {
            Ok(g) => AwarenessStats {
                batches_posted: g.batches_posted,
                frames_posted: g.frames_posted,
                last_batch_len: g.last_batch_len,
                generation: g.generation,
                rooms: g.rooms.len() as u64,
                received: g.received,
                presence_routed: g.presence_routed,
                rx_no_room: g.rx_no_room,
                rx_self_echo: g.rx_self_echo,
                rx_no_session: g.rx_no_session,
                rx_no_open_note: g.rx_no_open_note,
                keypair_group: g.keypair_group,
                rx_out_room_missed: g.rx_out_room_missed,
                rx_open_failed: g.rx_open_failed,
                window_ms: match (g.first_batch_ms, g.last_batch_ms) {
                    (Some(a), Some(b)) => b.saturating_sub(a),
                    _ => 0,
                },
            },
            Err(_) => AwarenessStats::default(),
        }
    }

    /// Queue an outgoing `(room, opaque frame)` for the coalesced POST.
    ///
    /// The frame's own nonce is recorded FIRST, as the tag the inbound half compares
    /// against: this is the one moment the send side knows exactly which bytes it put
    /// on the wire, and the record has to be in place before the relay can hand them
    /// back.
    pub fn push_outgoing(&self, room: [u8; 16], frame: Vec<u8>) {
        if let Ok(mut g) = self.0.lock() {
            if let Some(tag) = frame_tag(&frame) {
                push_bounded(&mut g.posted_tags, tag, POSTED_CAP);
            }
            push_bounded(&mut g.outbox, (room, frame), QUEUE_CAP);
            g.last_out_room = Some(room);
        }
    }

    /// Forget the record of what this connection posted, on vault lock.
    ///
    /// Not payload material (a nonce names a frame, it does not decrypt one), and
    /// cleared anyway on the same rule that forgets `local_label`: a locked vault holds
    /// nothing about the vault it left. It also keeps a frame from the previous vault
    /// from being mistaken for one of this session's.
    pub fn forget_posted_frames(&self) {
        if let Ok(mut g) = self.0.lock() {
            g.posted_tags.clear();
        }
    }

    /// The room of this device's last queued outbound frame, if any.
    fn last_out_room(&self) -> Option<[u8; 16]> {
        self.0.lock().ok().and_then(|g| g.last_out_room)
    }

    /// Count inbound frames that carried this device's OWN last outgoing room yet
    /// matched no open session's derived room (`collab-verification` diagnostics).
    fn add_out_room_missed(&self, n: u64) {
        if let Ok(mut g) = self.0.lock() {
            g.rx_out_room_missed += n;
        }
    }

    /// Drain and return the received envelope payloads (opaque).
    pub fn take_incoming(&self) -> Vec<Vec<u8>> {
        match self.0.lock() {
            Ok(mut g) => core::mem::take(&mut g.inbox),
            Err(_) => Vec::new(),
        }
    }

    /// Drain and return the queued outgoing frames.
    pub fn take_outgoing(&self) -> Vec<([u8; 16], Vec<u8>)> {
        match self.0.lock() {
            Ok(mut g) => core::mem::take(&mut g.outbox),
            Err(_) => Vec::new(),
        }
    }

    /// The current subscribed room set (for tests/observability).
    pub fn rooms(&self) -> Vec<[u8; 16]> {
        self.0.lock().map(|g| g.rooms.clone()).unwrap_or_default()
    }

    /// The (re)connect generation (for tests/observability).
    pub fn generation(&self) -> u64 {
        self.0.lock().map(|g| g.generation).unwrap_or(0)
    }

    fn rooms_query(&self) -> String {
        let Ok(g) = self.0.lock() else {
            return String::new();
        };
        let mut s = String::new();
        for (i, r) in g.rooms.iter().enumerate() {
            if i > 0 {
                s.push(',');
            }
            for b in r {
                s.push(char::from_digit((b >> 4) as u32, 16).unwrap());
                s.push(char::from_digit((b & 0x0f) as u32, 16).unwrap());
            }
        }
        s
    }

    /// On a successful (re)connect, bump the generation. The presence JOIN
    /// re-announce (`SYNC-29`) is emitted per OPEN session by
    /// `seal_local_presence` (its one-shot `join_pending` flag), which is where the
    /// keypair and epoch are in hand: this signal layer holds no key, so it cannot
    /// seal a join frame itself.
    fn on_connect(&self) {
        if let Ok(mut g) = self.0.lock() {
            g.generation = g.generation.wrapping_add(1);
        }
    }

    fn push_incoming(&self, payload: Vec<u8>) {
        let mut queued = false;
        if let Ok(mut g) = self.0.lock() {
            g.received += 1;
            // The identity-free self-echo drop (myne-md/myne#958): a frame carrying a
            // tag this connection posted IS this connection's own frame, relayed back.
            // Dropped here rather than in the router because here is where the frame
            // stops being bytes on a wire, and because this check needs no session, no
            // key, no host and no device identity, so no later change can make it
            // vacuous by leaving one of those absent.
            if frame_tag(&payload).is_some_and(|tag| g.posted_tags.contains(&tag)) {
                g.rx_self_echo += 1;
            } else {
                push_bounded(&mut g.inbox, payload, QUEUE_CAP);
                queued = true;
            }
        }
        if queued {
            self.wake();
        }
    }

    /// Record the shared tier the keypair derives through (`collab-verification`
    /// diagnostics: a room two devices derive differently is traceable to the tier).
    fn set_tier(&self, group: bool) {
        if let Ok(mut g) = self.0.lock() {
            g.keypair_group = group;
        }
    }

    /// Count inbound frames that routed as a presence (`collab-verification` task 3
    /// diagnostics).
    fn add_presence_routed(&self, n: u64) {
        if let Ok(mut g) = self.0.lock() {
            g.presence_routed += n;
        }
    }

    /// Count inbound frames dropped at routing, per reason (`collab-verification`
    /// task 3 diagnostics): a room mismatch, this device's own echo, or a change for
    /// a note with no open session, versus an open failure.
    fn add_rx_counts(
        &self,
        no_room: u64,
        no_open_note: u64,
        self_echo: u64,
        no_session: u64,
        open_failed: u64,
    ) {
        if let Ok(mut g) = self.0.lock() {
            g.rx_no_room += no_room;
            g.rx_no_open_note += no_open_note;
            g.rx_self_echo += self_echo;
            g.rx_no_session += no_session;
            g.rx_open_failed += open_failed;
        }
    }
}

fn spawn_worker(
    snap: ConnSnapshot,
    identity: StreamIdentity,
    signal: AwarenessSignal,
) -> WorkerHandle {
    let stop = Arc::new(AtomicBool::new(false));
    let sock: Arc<Mutex<Option<std::net::TcpStream>>> = Arc::new(Mutex::new(None));
    let unauth = Arc::new(AtomicBool::new(false));
    let (stop2, sock2, unauth2) = (stop.clone(), sock.clone(), unauth.clone());
    let join = std::thread::Builder::new()
        .name("myne-awareness".into())
        .spawn(move || worker_main(snap, stop2, sock2, unauth2, signal))
        .ok();
    WorkerHandle {
        stop,
        sock,
        unauth,
        join,
        identity,
    }
}

/// The awareness routing inputs cached at the snapshot cadence: the vault's
/// `account_number_hash` (frame AAD) and the group-key epoch (`None` for an owner
/// vault). Best-effort, a missing vault/state/`vault.meta` is `None` and routing is
/// simply skipped that cycle.
async fn gather_awareness_ctx<R: Runtime>(app: &AppHandle<R>) -> Option<([u8; 16], Option<u64>)> {
    use crate::vault_io::VaultIo as _;
    let state = app.try_state::<crate::plugins::vault_unlock::state::VaultRuntimeState>()?;
    let root = crate::paths::active_vault_root_io(app, state.active_vault_id().await).ok()?;
    let meta = crate::vault_io::StdVaultIo
        .read(&root.join("vault.meta"))
        .await
        .ok()?;
    let account = protocol::parse_vault_meta_any(&meta)
        .ok()?
        .account_number_hash;
    // The group-key epoch binds the awareness frame AAD (`SYNC-21`, `collab-b2b-sessions`
    // task 4): an `NTV6` B2B vault carries it, so a frame sealed under a RETIRED epoch
    // fails to open (`open_awareness_frame` takes it as AAD). A single-user (or pre-B2B)
    // vault has none, and the epoch stays `None`.
    // Both tail generations carry the epoch (`NTV7` is `NTV6` plus the person wrap), and a
    // member of a person-born vault is on `NTV7`: reading only the `NTV6` frame left `epoch`
    // as `None` there, so frames were sealed without the AAD component this function exists
    // to bind.
    let epoch = protocol::parse_b2b_tail_any(&meta)
        .ok()
        .map(|m| m.group_key_epoch);
    Some((account, epoch))
}

/// The awareness keypair from the unlocked slot (`collab-editor-bridge` task 7):
/// owner from `root_key`, member from the shared `group_key`. `None` when locked or
/// not in an aware state.
async fn awareness_keys_from_slot<R: Runtime>(
    app: &AppHandle<R>,
) -> Option<crate::plugins::live::awareness::AwarenessKeypair> {
    use crate::plugins::live::awareness::AwarenessKeypair;
    use crate::plugins::vault_unlock::state::{SharedSingletonKey, Slot};
    let state = app.try_state::<crate::plugins::vault_unlock::state::VaultRuntimeState>()?;
    let slot = state.slot_read_active().await;
    match &*slot {
        Slot::Unlocked(uv) => match uv.shared_singleton_key() {
            SharedSingletonKey::OwnerRoot(root) => Some(AwarenessKeypair::Owner(root)),
            SharedSingletonKey::Group(group) => {
                Some(AwarenessKeypair::Group(protocol::GroupKey::new(*group)))
            }
        },
        _ => None,
    }
}

/// Read-only awareness transport counters for the leak budget
/// (`collab-verification` task 3). Counts and lengths only: never a frame byte, a
/// room id or a note id.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub fn sync_awareness_stats(signal: tauri::State<'_, AwarenessSignal>) -> AwarenessStats {
    signal.stats()
}

/// Spawn the awareness supervisor, beside `spawn_sync_loop` / `spawn_poke_supervisor`
/// in both hosts. Owns the worker lifecycle; holds no vault secrets.
pub fn spawn_awareness_supervisor<R: Runtime>(app: AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        let mut worker: Option<WorkerHandle> = None;
        let mut parked: Option<u64> = None;
        let mut snapshot: Option<ConnSnapshot> = None;
        let mut awareness_ctx: Option<([u8; 16], Option<u64>)> = None;
        let mut next_refresh = Instant::now();
        let mut uplink: Coalescer<([u8; 16], Vec<u8>)> = Coalescer::default();
        let mut post_park_until: u64 = 0;
        let mut last_generation: u64 = 0;
        let mut stream_connected = false;
        let mut room_subs = RoomSubscriptions::default();
        let wake = app
            .try_state::<AwarenessSignal>()
            .map(|s| s.wake_handle())
            .unwrap_or_default();
        let mut ticker = tokio::time::interval(Duration::from_millis(AWARENESS_TICK_MS));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            {
                let notified = wake.notified();
                let tick = ticker.tick();
                futures_util::pin_mut!(notified);
                futures_util::pin_mut!(tick);
                let _ = futures_util::future::select(notified, tick).await;
            }

            let signal = app
                .try_state::<AwarenessSignal>()
                .map(|s| s.inner().clone());

            let unlocked =
                match app.try_state::<crate::plugins::vault_unlock::state::VaultRuntimeState>() {
                    Some(s) => s.active_vault_id().await.is_some(),
                    None => false,
                };
            let suspended = app
                .try_state::<super::loop_control::SyncLifecycleSignal>()
                .map(|s| s.is_suspended())
                .unwrap_or(false);

            if Instant::now() >= next_refresh {
                snapshot = if unlocked {
                    gather_snapshot(&app).await
                } else {
                    None
                };
                awareness_ctx = if unlocked {
                    gather_awareness_ctx(&app).await
                } else {
                    None
                };
                next_refresh = Instant::now() + SNAPSHOT_REFRESH_INTERVAL;
            }

            if let Some(w) = &worker {
                if w.unauth.load(Ordering::Relaxed) {
                    parked = Some(w.identity.fingerprint);
                    teardown(worker.take());
                    stream_connected = false;
                }
            }
            let fp = snapshot.as_ref().map(fingerprint_of);
            if parked.is_some() && parked != fp {
                parked = None;
            }

            // The OPEN notes' awareness rooms. Room changes ride POST updates on
            // the existing connection (no stream respawn); the worker's GET uses
            // the current set as its initial subscription on connect.
            let awareness_keys = if unlocked {
                awareness_keys_from_slot(&app).await
            } else {
                None
            };
            let rooms: Vec<[u8; 16]> = match (
                awareness_keys.as_ref(),
                app.try_state::<crate::plugins::live::LiveSessionRegistry>(),
            ) {
                (Some(k), Some(reg)) => {
                    crate::plugins::live::awareness::subscribed_rooms(reg.inner(), k)
                }
                _ => Vec::new(),
            };
            if let Some(sig) = &signal {
                sig.set_rooms(rooms.clone());
                sig.set_tier(awareness_keys.as_ref().is_some_and(|k| k.is_group()));
            }
            room_subs.set_desired(rooms);

            let wanted = if unlocked && !suspended && parked.is_none() {
                snapshot
                    .as_ref()
                    .and_then(super::stream_supervisor::stream_identity)
            } else {
                None
            };
            match decide(worker.as_ref().map(|w| w.identity), wanted) {
                Decision::Spawn => {
                    let snap = snapshot
                        .clone()
                        .expect("a wanted identity implies a snapshot");
                    let identity = wanted.expect("Spawn implies a wanted identity");
                    let Some(sig) = signal.clone() else {
                        continue;
                    };
                    worker = Some(spawn_worker(snap, identity, sig));
                    stream_connected = false;
                }
                Decision::Teardown => {
                    teardown(worker.take());
                    stream_connected = false;
                    // The live stream left (401 / route change / suspended). Tell the
                    // presence store to start its grace window rather than clear at
                    // once, so a reconnect does not flicker the cursors away
                    // (`collab-presence-ui` task 3).
                    let _ = app.emit("sync://awareness-dropped", ());
                }
                Decision::Idle => {}
            }

            // `SYNC-29`: an awareness-stream (re)connect re-announces this device.
            // The connect generation also re-arms the full desired room set so a
            // SetToken/POST race cannot leave the new stream without subscriptions.
            if let Some(sig) = &signal {
                let generation = sig.generation();
                if generation != last_generation {
                    last_generation = generation;
                    if worker.is_some() && unlocked && !suspended {
                        stream_connected = true;
                        room_subs.mark_reconnected();
                    }
                    if let Some(reg) = app.try_state::<crate::plugins::live::LiveSessionRegistry>()
                    {
                        reg.mark_all_join_pending();
                    }
                }
            }
            if worker.is_none() {
                stream_connected = false;
            }

            // Route inbound awareness frames and keep the subscribed room set in step
            // with the OPEN sessions (`collab-editor-bridge` task 7). The keypair is
            // rebuilt each tick (HKDF only, no Argon2id); a carried content change is
            // applied to its session and the pane is told to drain + dispatch it as one
            // ChangeSet (`sync://live-remote-merged`).
            if let (Some(sig), Some(reg), Some((acct, epoch)), Some(keys)) = (
                signal.as_ref(),
                app.try_state::<crate::plugins::live::LiveSessionRegistry>(),
                awareness_ctx.as_ref(),
                awareness_keys.as_ref(),
            ) {
                {
                    // Heartbeat: any open session silent for PRESENCE_HEARTBEAT_MS
                    // re-announces its last known presence (a normal Presence frame,
                    // never a Join). The pending flag coalesces repeated checks.
                    let heartbeat_now = now_unix_millis();
                    reg.request_due_heartbeats(heartbeat_now);
                    let incoming = sig.take_incoming();
                    let last_out_room = sig.last_out_room();
                    let drain = crate::plugins::live::awareness::drain_and_route(
                        reg.inner(),
                        keys,
                        acct,
                        *epoch,
                        &incoming,
                        last_out_room.as_ref(),
                    );
                    sig.add_rx_counts(
                        drain.no_room,
                        drain.no_open_note,
                        drain.self_echo,
                        drain.no_session,
                        drain.open_failed,
                    );
                    sig.add_out_room_missed(drain.out_room_missed);
                    for note_id in drain.changed {
                        // A LIVE peer edit, not a durable merge: the pane applies it in
                        // front of the user, so it must NOT raise the "updated from
                        // another device" hint. Only the durable merge path emits
                        // `sync://remote-merged`, which the hint listens to
                        // (myne-md/myne#857).
                        let _ = app.emit("sync://live-remote-merged", note_id);
                    }
                    // Presence frames reach the awareness store (`collab-presence-ui`).
                    {
                        let mut routed = 0u64;
                        for presence in drain.presence {
                            routed += 1;
                            let _ = app.emit("sync://awareness", presence);
                        }
                        sig.add_presence_routed(routed);
                    }
                    // Send half: seal every pending LOCAL change and queue it on the
                    // transport's outbox (SYNC-5 coalescing + POST are the up-path's).
                    for (room, frame) in crate::plugins::live::awareness::seal_local_changes(
                        reg.inner(),
                        keys,
                        acct,
                        *epoch,
                    ) {
                        sig.push_outgoing(room, frame);
                    }
                    // Presence half: seal this device's pending caret/selection (and a
                    // one-shot join per freshly opened session) so peers render its
                    // cursor (`collab-presence-ui`).
                    let label = sig.local_label();
                    for (room, frame) in crate::plugins::live::awareness::seal_local_presence(
                        reg.inner(),
                        keys,
                        acct,
                        *epoch,
                        label.as_deref(),
                        now_unix_millis(),
                    ) {
                        sig.push_outgoing(room, frame);
                    }
                }
            }

            // Room subscription updates ride the existing connection: subscribe newly
            // opened notes, unsubscribe closed ones. A failed/0 acknowledgement stays
            // dirty for the next tick/wake; the stream itself is never torn down.
            if stream_connected
                && worker.is_some()
                && unlocked
                && !suspended
                && room_subs.has_pending_update()
            {
                let update = room_subs.pending_update();
                if let Some(snap) = snapshot.clone() {
                    let ok = tauri::async_runtime::spawn_blocking(move || {
                        let Ok(t) = super::http_transport::build_transport(&snap.url) else {
                            return false;
                        };
                        post_room_update_scoped(
                            &*t,
                            &snap.token_hex,
                            snap.account_hex.as_deref(),
                            &update,
                        )
                    })
                    .await
                    .unwrap_or(false);
                    if ok {
                        room_subs.mark_applied();
                    } else {
                        room_subs.mark_failed();
                    }
                } else {
                    room_subs.mark_failed();
                }
            }

            // Up-path: drain the outbox, coalesce on the ~100 ms window, and POST
            // batches of at most `AWARENESS_MAX_FRAMES_PER_POST` frames until the
            // due queue empties (SYNC-5). A 429 parks the lane on the RateLimited
            // cadence, not the transport ladder.
            if let Some(sig) = &signal {
                let now = now_unix_millis();
                for pair in sig.take_outgoing() {
                    uplink.push(pair, now);
                }
                while now >= post_park_until {
                    let batch = take_due_awareness_batch(&mut uplink, now);
                    if batch.is_empty() {
                        break;
                    }
                    let Some(snap) = snapshot.clone() else {
                        break;
                    };
                    let body = encode_batch(&batch);
                    let body_len = body.len();
                    let frames = batch.len();
                    let status = tauri::async_runtime::spawn_blocking(move || {
                        let Ok(t) = super::http_transport::build_transport(&snap.url) else {
                            return None;
                        };
                        post_batch_scoped(&*t, &snap.token_hex, snap.account_hex.as_deref(), &body)
                            .ok()
                    })
                    .await
                    .ok()
                    .flatten();
                    match status {
                        Some(200) => {
                            // Leak-budget readout (`collab-verification` task 3):
                            // count a batch that reached the server, with its
                            // frame count and encoded length.
                            sig.record_batch(frames, body_len, now);
                            continue;
                        }
                        Some(s) if classify_post_status(s) == FailureClass::RateLimited => {
                            post_park_until = now_unix_millis() + POST_RATE_LIMIT_RETRY_MS;
                            break;
                        }
                        _ => break,
                    }
                }
            }
        }
    });
}

enum StreamExit {
    Unauthorized,
    GotData,
    Failed,
    Stopped,
}

fn worker_main(
    snap: ConnSnapshot,
    stop: Arc<AtomicBool>,
    sock_slot: Arc<Mutex<Option<std::net::TcpStream>>>,
    unauth: Arc<AtomicBool>,
    signal: AwarenessSignal,
) {
    let mut backoff = Backoff::new();
    while !stop.load(Ordering::Relaxed) {
        match connect_and_stream(&snap, &stop, &sock_slot, &signal) {
            StreamExit::Unauthorized => {
                unauth.store(true, Ordering::Relaxed);
                return;
            }
            StreamExit::Stopped => return,
            StreamExit::GotData => backoff.reset(),
            StreamExit::Failed => {}
        }
        sleep_interruptible(Duration::from_millis(backoff.next_jittered()), &stop);
    }
}

fn open_awareness_stream(
    transport: &dyn SyncTransport,
    snap: &ConnSnapshot,
    rooms_query: &str,
) -> Result<SseStream, SseOpenError> {
    let path = if rooms_query.is_empty() {
        AWARENESS_PATH.to_string()
    } else {
        format!("{AWARENESS_PATH}?rooms={rooms_query}")
    };
    match snap.account_hex.as_deref() {
        Some(account) => NamespacedTransport::new(transport, account).open_sse(
            &path,
            &snap.token_hex,
            SSE_READ_TIMEOUT,
        ),
        None => transport.open_sse(&path, &snap.token_hex, SSE_READ_TIMEOUT),
    }
}

fn connect_and_stream(
    snap: &ConnSnapshot,
    stop: &AtomicBool,
    sock_slot: &Mutex<Option<std::net::TcpStream>>,
    signal: &AwarenessSignal,
) -> StreamExit {
    let Ok(transport) = super::http_transport::build_transport(&snap.url) else {
        return StreamExit::Failed;
    };
    let SseStream {
        reader,
        chunked,
        socket,
    } = match open_awareness_stream(&*transport, snap, &signal.rooms_query()) {
        Ok(s) => s,
        Err(SseOpenError::Unauthorized) => return StreamExit::Unauthorized,
        Err(_) => return StreamExit::Failed,
    };
    if let Ok(mut slot) = sock_slot.lock() {
        *slot = Some(socket);
    }
    if stop.load(Ordering::Relaxed) {
        if let Ok(mut slot) = sock_slot.lock() {
            if let Some(s) = slot.take() {
                let _ = s.shutdown(std::net::Shutdown::Both);
            }
        }
        return StreamExit::Stopped;
    }

    // A (re)connect bumps the generation, which the supervisor tick reads to mark
    // every open session as owing a JOIN (`SYNC-29`): the join itself is sealed by
    // `seal_local_presence`, which holds the keypair, not here.
    signal.on_connect();

    let got_data = drain_stream(reader, chunked, stop, signal);

    if let Ok(mut slot) = sock_slot.lock() {
        slot.take();
    }
    if stop.load(Ordering::Relaxed) {
        return StreamExit::Stopped;
    }
    if got_data {
        StreamExit::GotData
    } else {
        StreamExit::Failed
    }
}

/// Decode one SSE `data:` payload into the RAW sealed awareness frame.
///
/// The server envelopes a frame as `{"room_id_hex":"<32 hex>","frame_b64":"<base64>"}`
/// (`server-protocol.md` §3.5); the router needs the FRAME, whose first 16 bytes are
/// the room id it matches a subscription against. Extracted by hand rather than with a
/// JSON parser: the envelope is produced by our own server from opaque bytes, its shape
/// is pinned by the coalescer's encoder, and a parser dependency buys nothing here. A
/// payload that is not that shape yields `None` and is dropped.
fn decode_inbound_envelope(payload: &[u8]) -> Option<Vec<u8>> {
    use base64::engine::general_purpose::STANDARD as B64;
    use base64::Engine as _;
    const KEY: &[u8] = b"\"frame_b64\":\"";
    let start = payload.windows(KEY.len()).position(|w| w == KEY)? + KEY.len();
    let rest = &payload[start..];
    let end = rest.iter().position(|b| *b == b'"')?;
    B64.decode(&rest[..end]).ok()
}

/// Read SSE lines until EOF/timeout/stop, delivering each `data:` payload's FRAME to
/// the sink. A `:`-comment is the server heartbeat (liveness only).
pub(crate) fn drain_stream(
    reader: Box<dyn BufRead + Send>,
    chunked: bool,
    stop: &AtomicBool,
    signal: &AwarenessSignal,
) -> bool {
    let mut reader: Box<dyn BufRead + Send> = if chunked {
        Box::new(std::io::BufReader::new(ChunkedFrames {
            inner: reader,
            left: 0,
            done: false,
        }))
    } else {
        reader
    };
    let mut got_data = false;
    let mut line = Vec::new();
    loop {
        if stop.load(Ordering::Relaxed) {
            return got_data;
        }
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) => return got_data,
            Ok(_) => {
                got_data = true;
                if let Some(payload) = line.strip_prefix(b"data:") {
                    // SSE allows at most one optional space after the colon.
                    let payload = payload.strip_prefix(b" ").unwrap_or(payload);
                    let payload = payload.strip_suffix(b"\n").unwrap_or(payload);
                    let payload = payload.strip_suffix(b"\r").unwrap_or(payload);
                    // The `data:` payload is the server's envelope,
                    // `{"room_id_hex":"<32 hex>","frame_b64":"<base64>"}`. The router
                    // matches a frame's first 16 bytes as its CLEARTEXT ROOM ID, so the
                    // FRAME has to be queued, not the envelope: queueing the envelope
                    // made every inbound frame compare its `{"room_id_hex":"` prefix as a
                    // room id and fail the room match (`rxNoRoom`), which is how the whole
                    // peer leg read as "the relay delivers but the client drops
                    // everything". A payload that is not that shape is dropped, never
                    // queued as if it were a frame.
                    if let Some(frame) = decode_inbound_envelope(payload) {
                        signal.push_incoming(frame);
                    }
                }
                // ':'-comment heartbeats and blank dispatch lines: liveness only.
            }
            Err(_) => return got_data,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::awareness_coalesce::{encode_batch, Coalescer, AWARENESS_COALESCE_MS};
    use super::super::transport::FakeTransport;
    use super::*;

    #[test]
    fn signal_queues_are_bounded_and_drain() {
        let s = AwarenessSignal::new();
        for i in 0..(QUEUE_CAP + 10) {
            s.push_outgoing([i as u8; 16], vec![i as u8]);
        }
        let out = s.take_outgoing();
        assert_eq!(out.len(), QUEUE_CAP, "outbox is bounded");
        assert_eq!(out[0].1, vec![10], "drop-oldest keeps the newest");
        assert!(s.take_outgoing().is_empty(), "drain clears");
    }

    /// A frame with the shape the filter reads: `room_id (16) || nonce (24) || version`.
    /// Nothing here is ever opened (no key, no AAD), because the filter must not need
    /// one: it decides on the frame's own bytes.
    fn sealed_lookalike(nonce: [u8; protocol::AEAD_NONCE_LEN]) -> Vec<u8> {
        let mut v = vec![0xABu8; protocol::awareness_frame::AWARENESS_ROOM_ID_LEN];
        v.extend_from_slice(&nonce);
        v.push(protocol::awareness_frame::AWARENESS_FRAME_VERSION);
        v.extend_from_slice(b"ciphertext-placeholder");
        v
    }

    /// **The identity-free half of the self-echo guard (myne-md/myne#958).**
    ///
    /// The other half compares the frame's actor against the open session's, which
    /// answers "ours?" only if this device knows its own id. The reported device did
    /// not: its frame was sealed with sixteen zero bytes, the comparison had nothing to
    /// match, and its own caret came back to it as "Device 000000". This drop needs no
    /// key, no session, no host and no identity, so nothing can make it vacuous by
    /// leaving one of those absent.
    ///
    /// Reverting the filter makes the first assertion fail: the frame lands in the inbox
    /// and gets routed as a peer.
    #[test]
    fn a_frame_this_connection_posted_never_reaches_the_inbox() {
        let s = AwarenessSignal::new();
        let mine = sealed_lookalike([0x33u8; protocol::AEAD_NONCE_LEN]);
        s.push_outgoing([0xABu8; 16], mine.clone());
        assert_eq!(s.take_outgoing().len(), 1, "the POST drained the outbox");
        // …and the relay fans it back to its publisher.
        s.push_incoming(mine.clone());
        assert!(
            s.take_incoming().is_empty(),
            "this connection's own frame is never queued for routing"
        );
        let stats = s.stats();
        assert_eq!(stats.received, 1, "it did arrive");
        assert_eq!(
            stats.rx_self_echo, 1,
            "…and was counted as this device's echo"
        );

        // Another device's frame, same shape, a different nonce: queued normally.
        s.push_incoming(sealed_lookalike([0x44u8; protocol::AEAD_NONCE_LEN]));
        assert_eq!(s.take_incoming().len(), 1, "a peer frame is still routed");
        assert_eq!(s.stats().rx_self_echo, 1, "and is not counted as an echo");
    }

    /// The record is bounded like every other queue here, and it is dropped on vault
    /// lock. The bound keeps a long session's memory flat; the clear is the teardown
    /// rule (a locked vault holds nothing describing the vault it left), which is why
    /// it is wired beside `set_local_label(None)`.
    #[test]
    fn the_posted_record_is_bounded_and_forgotten_on_lock() {
        let s = AwarenessSignal::new();
        let tag = |i: usize| {
            let mut n = [0u8; protocol::AEAD_NONCE_LEN];
            n[0] = (i & 0xff) as u8;
            n[1] = (i >> 8) as u8;
            n
        };
        // One more than the cap, so the FIRST frame is evicted.
        for i in 0..=POSTED_CAP {
            s.push_outgoing([0xABu8; 16], sealed_lookalike(tag(i)));
        }
        let _ = s.take_outgoing();
        s.push_incoming(sealed_lookalike(tag(POSTED_CAP)));
        assert!(
            s.take_incoming().is_empty(),
            "the newest posted frame is still recognised"
        );
        s.push_incoming(sealed_lookalike(tag(0)));
        assert_eq!(
            s.take_incoming().len(),
            1,
            "the oldest was evicted, so it is routed again rather than silently dropped"
        );

        // Lock: the record is empty, so a frame posted before it is no longer known.
        let s = AwarenessSignal::new();
        let mine = sealed_lookalike([0x55u8; protocol::AEAD_NONCE_LEN]);
        s.push_outgoing([0xABu8; 16], mine.clone());
        let _ = s.take_outgoing();
        s.forget_posted_frames();
        s.push_incoming(mine);
        assert_eq!(s.take_incoming().len(), 1, "a locked vault keeps no record");
    }

    #[test]
    fn set_rooms_renders_a_query_and_is_reported() {
        let s = AwarenessSignal::new();
        let room = [0xABu8; 16];
        s.set_rooms(vec![room]);
        assert_eq!(s.rooms(), vec![room]);
        assert_eq!(s.rooms_query(), "abababababababababababababababab");
    }

    #[test]
    fn on_connect_bumps_the_generation() {
        let s = AwarenessSignal::new();
        s.set_rooms(vec![[0x01u8; 16], [0x02u8; 16]]);
        assert_eq!(s.generation(), 0);
        s.on_connect();
        assert_eq!(s.generation(), 1, "a connect bumps the generation");
        assert!(
            s.take_outgoing().is_empty(),
            "on_connect seals no frame: the per-session join is emitted by seal_local_presence"
        );
        s.on_connect();
        assert_eq!(s.generation(), 2, "each (re)connect bumps again");
    }

    #[test]
    fn drain_delivers_the_decoded_frame_and_drops_a_malformed_envelope() {
        use base64::engine::general_purpose::STANDARD as B64;
        use base64::Engine as _;
        // The sealed frame the server relays: the room id (16 bytes) then the seal.
        let frame: Vec<u8> = [0xABu8; 16]
            .iter()
            .copied()
            .chain([0x01u8, 0x02, 0x03].iter().copied())
            .collect();
        let wire = format!(
            "data: {{\"room_id_hex\":\"{room}\",\"frame_b64\":\"{b64}\"}}\n\n:hb\n\n\
             data: {{\"nope\":1}}\n\n",
            room = "ab".repeat(16),
            b64 = B64.encode(&frame),
        );
        let wire: &'static [u8] = Box::leak(wire.into_bytes().into_boxed_slice());
        let reader: Box<dyn BufRead + Send> = Box::new(std::io::BufReader::new(wire));
        let stop = AtomicBool::new(false);
        let signal = AwarenessSignal::new();
        let got = drain_stream(reader, false, &stop, &signal);
        assert!(got);
        let inbox = signal.take_incoming();
        assert_eq!(
            inbox.len(),
            1,
            "the well-formed envelope only; the malformed one is dropped, the heartbeat skipped"
        );
        assert_eq!(
            inbox[0], frame,
            "the RAW frame is queued, not the JSON envelope: the router reads its first 16 bytes as the room id"
        );
    }

    #[test]
    fn post_batch_records_a_post_and_classifies_a_429() {
        let t = FakeTransport::new();
        t.on(HttpMethod::Post, AWARENESS_PATH, 200, b"{}".to_vec());
        let body = encode_batch(&[([0xABu8; 16], vec![0xDE, 0xAD])]);
        let status = post_batch(&t, "deadbeef", &body).expect("post");
        assert_eq!(status, 200);
        let seen = t.requests();
        assert_eq!(seen.len(), 1, "one POST recorded");
        assert_eq!(seen[0].1, AWARENESS_PATH);
        assert_eq!(seen[0].2, body, "the opaque body went verbatim");
        assert_eq!(classify_post_status(429), FailureClass::RateLimited);
        assert_eq!(classify_post_status(200), FailureClass::Other);
    }

    #[test]
    fn scoped_awareness_post_keeps_the_body_and_adds_the_account_selector() {
        let t = FakeTransport::new();
        let ns = "aabbccddeeff00112233445566778899";
        let scoped_path = format!("{AWARENESS_PATH}?account={ns}");
        t.on(HttpMethod::Post, &scoped_path, 200, b"{}".to_vec());
        let body = encode_batch(&[([0xABu8; 16], vec![0xDE, 0xAD])]);
        let status = post_batch_scoped(&t, "deadbeef", Some(ns), &body).expect("post");
        assert_eq!(status, 200);
        let seen = t.requests();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].1, scoped_path);
        assert_eq!(seen[0].2, body, "the opaque body went verbatim");
        assert_eq!(seen[0].3.as_deref(), Some("deadbeef"));
    }

    struct RecordingSse {
        seen: Mutex<Vec<(String, String)>>,
    }

    impl SyncTransport for RecordingSse {
        fn request(
            &self,
            _: HttpMethod,
            _: &str,
            _: &[u8],
            _: Option<&str>,
        ) -> Result<
            super::super::transport::TransportResponse,
            super::super::transport::TransportError,
        > {
            Err(super::super::transport::TransportError::NotConfigured)
        }

        fn open_sse(
            &self,
            path: &str,
            token: &str,
            _: Duration,
        ) -> Result<SseStream, SseOpenError> {
            self.seen
                .lock()
                .unwrap()
                .push((path.to_string(), token.to_string()));
            Err(SseOpenError::Unsupported)
        }
    }

    #[test]
    fn awareness_stream_url_joins_rooms_and_account_scope() {
        let rec = RecordingSse {
            seen: Mutex::new(Vec::new()),
        };
        let ns = "aabbccddeeff00112233445566778899";
        let scoped = ConnSnapshot {
            url: "https://sync.example".to_string(),
            token_hex: "deadbeef".to_string(),
            account_hex: Some(ns.to_string()),
        };
        let legacy = ConnSnapshot {
            account_hex: None,
            ..scoped.clone()
        };
        let _ = open_awareness_stream(&rec, &scoped, "0102030405060708090a0b0c0d0e0f10");
        let _ = open_awareness_stream(&rec, &scoped, "");
        let _ = open_awareness_stream(&rec, &legacy, "");
        let seen = rec.seen.lock().unwrap();
        assert_eq!(
            seen[0].0,
            format!("{AWARENESS_PATH}?rooms=0102030405060708090a0b0c0d0e0f10&account={ns}")
        );
        assert_eq!(seen[0].1, "deadbeef");
        assert_eq!(seen[1].0, format!("{AWARENESS_PATH}?account={ns}"));
        assert_eq!(seen[2].0, AWARENESS_PATH);
    }

    #[test]
    fn a_40_frame_batch_posts_as_16_16_8() {
        let t = FakeTransport::new();
        t.on(HttpMethod::Post, AWARENESS_PATH, 200, b"{}".to_vec());
        let mut uplink: Coalescer<([u8; 16], Vec<u8>)> = Coalescer::default();
        let now = 1_000u64;
        for i in 0..40u8 {
            uplink.push(([i; 16], vec![i]), 0);
        }
        let mut counts = Vec::new();
        loop {
            let batch = take_due_awareness_batch(&mut uplink, now);
            if batch.is_empty() {
                break;
            }
            counts.push(batch.len());
            let body = encode_batch(&batch);
            assert_eq!(post_batch(&t, "deadbeef", &body).expect("post"), 200);
        }
        assert_eq!(counts, vec![16, 16, 8]);
        assert_eq!(t.requests().len(), 3);
    }

    #[test]
    fn the_uplink_coalescer_batches_a_burst_into_one_window() {
        let mut c: Coalescer<([u8; 16], Vec<u8>)> = Coalescer::default();
        c.push(([1u8; 16], vec![1]), 0);
        c.push(([2u8; 16], vec![2]), 50);
        assert!(!c.is_due(50));
        assert!(c.is_due(AWARENESS_COALESCE_MS));
        assert_eq!(c.take_batch().len(), 2, "one batch carries the burst");
    }
}

#[cfg(test)]
mod p1b_tests {
    use super::super::transport::FakeTransport;
    use super::*;
    use crate::test_support::block_on;

    fn room(byte: u8) -> [u8; 16] {
        [byte; 16]
    }

    #[test]
    fn awareness_tick_is_100ms_and_outbound_still_honours_the_floor() {
        assert_eq!(AWARENESS_TICK_MS, 100);
        let mut uplink: Coalescer<([u8; 16], Vec<u8>)> = Coalescer::default();
        uplink.push((room(1), vec![1]), 0);
        assert!(take_due_awareness_batch(&mut uplink, 99).is_empty());
        assert_eq!(take_due_awareness_batch(&mut uplink, 100).len(), 1);
    }

    #[test]
    fn a_queued_incoming_frame_wakes_the_supervisor_immediately() {
        let signal = AwarenessSignal::new();
        let wake = signal.wake_handle();
        block_on(async {
            let frame = {
                let mut frame = vec![0xABu8; protocol::awareness_frame::AWARENESS_ROOM_ID_LEN];
                frame.extend_from_slice(&[0x11u8; protocol::AEAD_NONCE_LEN]);
                frame.push(protocol::awareness_frame::AWARENESS_FRAME_VERSION);
                frame.extend_from_slice(b"ciphertext");
                frame
            };
            let waiter = tokio::spawn(async move {
                wake.notified().await;
            });
            signal.push_incoming(frame);
            tokio::time::timeout(Duration::from_millis(250), waiter)
                .await
                .expect("wake must not wait for a 1 s tick")
                .expect("waiter task");
        });
        assert_eq!(signal.take_incoming().len(), 1);
    }

    #[test]
    fn room_update_diff_builds_subscribe_and_unsubscribe() {
        let desired = vec![room(1), room(3)];
        let applied = vec![room(2), room(1)];
        let update = room_update_diff(&desired, &applied);
        assert_eq!(update.subscribe, vec![room(3)]);
        assert_eq!(update.unsubscribe, vec![room(2)]);
        assert!(!update.is_empty());
    }

    #[test]
    fn room_update_body_uses_lower_hex_and_omits_empty_halves() {
        let update = RoomUpdate {
            subscribe: vec![room(0xAB)],
            unsubscribe: vec![],
        };
        let body = encode_room_update(&update);
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            value["rooms_subscribe"][0],
            "abababababababababababababababab"
        );
        assert!(value.get("rooms_unsubscribe").is_none());
        assert_eq!(parse_streams_updated(br#"{"streams_updated":1}"#), 1);
        assert_eq!(parse_streams_updated(br#"{"streams_updated":0}"#), 0);
        assert_eq!(parse_streams_updated(b"{}"), 0);
    }

    #[test]
    fn room_update_retries_until_streams_updated_is_positive() {
        let ns = "aabbccddeeff00112233445566778899";
        let path = format!("{AWARENESS_PATH}?account={ns}");
        let t = FakeTransport::new();
        let mut subs = RoomSubscriptions::default();
        subs.mark_reconnected();
        subs.set_desired(vec![room(7)]);
        assert!(subs.has_pending_update());
        let update = subs.pending_update();
        assert_eq!(update.subscribe, vec![room(7)]);
        assert!(update.unsubscribe.is_empty());

        t.on(
            HttpMethod::Post,
            &path,
            200,
            br#"{"streams_updated":0}"#.to_vec(),
        );
        assert!(!post_room_update_scoped(&t, "tok", Some(ns), &update));
        subs.mark_failed();
        assert!(
            subs.has_pending_update(),
            "a 0 acknowledgement keeps it dirty"
        );

        t.on(
            HttpMethod::Post,
            &path,
            200,
            br#"{"streams_updated":1}"#.to_vec(),
        );
        assert!(post_room_update_scoped(&t, "tok", Some(ns), &update));
        let seen = t.requests();
        assert_eq!(seen[1].1, path, "the room update is account-scoped");
        assert_eq!(seen[1].3.as_deref(), Some("tok"));
        let body: serde_json::Value = serde_json::from_slice(&seen[1].2).unwrap();
        assert_eq!(
            body["rooms_subscribe"][0],
            "07070707070707070707070707070707"
        );
        subs.mark_applied();
        assert!(!subs.has_pending_update());
    }

    #[test]
    fn reconnect_resends_the_full_desired_room_set() {
        let mut subs = RoomSubscriptions::default();
        subs.set_desired(vec![room(1), room(2)]);
        subs.mark_reconnected();
        let update = subs.pending_update();
        assert_eq!(update.subscribe, vec![room(1), room(2)]);
        assert!(update.unsubscribe.is_empty());
        subs.mark_applied();
        assert!(!subs.has_pending_update());

        // A reconnect clears the applied set and re-sends all desired rooms.
        subs.mark_reconnected();
        let again = subs.pending_update();
        assert_eq!(again.subscribe, vec![room(1), room(2)]);
        assert!(again.unsubscribe.is_empty());
        subs.mark_applied();

        // Closing one note and opening another becomes unsubscribe + subscribe.
        subs.set_desired(vec![room(2), room(3)]);
        let delta = subs.pending_update();
        assert_eq!(delta.subscribe, vec![room(3)]);
        assert_eq!(delta.unsubscribe, vec![room(1)]);
    }
}
