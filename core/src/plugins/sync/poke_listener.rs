// SPDX-License-Identifier: AGPL-3.0-only
//! The `/sync/poke` SSE listener (MYND-423 client half).
//!
//! Keeps ONE long-lived SSE stream open per unlocked, enrolled vault so a push
//! on another device turns into a pull here within seconds instead of the next
//! 30 s poll boundary. Per the amended `sync-protocol.md` §8.3 the stream is
//! **baseline behaviour, not an opt-in layer**: the fixed-interval polling
//! already disclosed presence at poll granularity while unlocked, so the
//! continuous connection's marginal A13 delta no longer carries a user-facing
//! toggle. What remains load-bearing is the signal's shape — the poke is
//! LITERALLY zero-payload (no note-id, version, count, or cursor), and this
//! listener extracts exactly one bit from it ("something changed, pull").
//!
//! ## Shape
//!
//! - **Supervisor** — a tokio task (spawned from both hosts' setup, like
//!   `spawn_sync_loop`) that decides each tick whether a stream SHOULD exist
//!   (`unlocked && !suspended && endpoint && token && !parked-on-401 && the
//!   routing gate answers a route`) and starts/stops the worker to match.
//! - **Worker** — a dedicated `std::thread` ("myne-sse"): blocking reads with a
//!   65 s socket read-timeout (two missed 30 s server heartbeats + margin) are
//!   the dead-connection detector; reconnects ride a jittered 1 s → 60 s
//!   exponential backoff, reset whenever the stream actually delivered bytes.
//!   NOT `spawn_blocking` — parking a tokio blocking-pool slot for a
//!   connection's whole lifetime (hours) would misuse the pool every command
//!   shares. Teardown is `stop`-flag + `TcpStream::shutdown` on a cloned
//!   handle, so a lock/suspend kills the blocking read within milliseconds.
//! - **Delivery** — the worker bumps the app-managed [`SsePokeSignal`] counter;
//!   `spawn_sync_loop` reads it each tick and asks the scheduler for one
//!   immediate pull. Every successful (re)connect ALSO bumps once — the
//!   catch-up pull that closes the "poke sent while we were disconnected" gap.
//! - **401 → park** — a rejected token must not reconnect-spin. The worker
//!   parks the supervisor on the failing `(endpoint, token)` identity; a
//!   re-enroll / endpoint change (different fingerprint) un-parks it.
//!
//! ## The route is part of the connection's identity (MYND-650)
//!
//! This is the one long-lived socket in the sync tree, and a long-lived socket
//! has a second axis the `no_bypass` ratchet cannot see: a connect that was
//! correctly gated **when it happened** keeps carrying bytes after the gate
//! moves. `build_transport` consults [`super::proxy`] before every connect, so
//! a *new* stream is always routed correctly — but a stream opened before the
//! user turned Tor on would otherwise stay open, direct to the sync server,
//! for the life of the app: `SSE_READ_TIMEOUT` sits deliberately above the
//! server's heartbeat cadence, so a healthy connection never times out.
//!
//! So the route the gate answers for this endpoint is part of
//! [`StreamIdentity`] alongside `(endpoint, token)`, and it is re-read
//! **every** supervisor tick rather than on the 5-tick file-snapshot cadence
//! (it is an in-memory cell, not a file). A gate that moves — the toggle, a
//! bootstrap completing, a sidecar dying, the startup restore — is a different
//! identity, so the live stream is torn down and the next tick reconnects
//! through `build_transport`, which reads the gate. And a gate that *refuses*
//! (Tor mode on, tunnel not usable) yields no identity at all, so no stream
//! exists while the transport is fail-closed — the same answer the sync cycle
//! gets, rather than a second opinion about it.

use std::io::BufRead;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime};

use super::stream_supervisor::{
    decide, fingerprint_of, gather_snapshot, sleep_interruptible, stream_identity, teardown,
    Backoff, ChunkedFrames, ConnSnapshot, Decision, StreamIdentity, WorkerHandle,
    SNAPSHOT_REFRESH_TICKS, SSE_READ_TIMEOUT, SUPERVISOR_TICK_MS,
};
use super::transport::{NamespacedTransport, SseOpenError, SseStream, SyncTransport};

/// App-managed poke counter: the worker thread bumps it, the sync loop reads it
/// each tick (`SyncLocalChange` pattern; the `Arc` inner lets the worker hold a
/// clone of the managed instance's counter).
#[derive(Clone, Default)]
pub struct SsePokeSignal(Arc<AtomicU64>);

impl SsePokeSignal {
    /// A poke arrived (or a stream (re)connected — the catch-up bump).
    pub fn bump(&self) {
        self.0.fetch_add(1, Ordering::Relaxed);
    }
    pub(crate) fn get(&self) -> u64 {
        self.0.load(Ordering::Relaxed)
    }
}

fn spawn_worker(
    snap: ConnSnapshot,
    identity: StreamIdentity,
    signal: SsePokeSignal,
) -> WorkerHandle {
    let stop = Arc::new(AtomicBool::new(false));
    let sock: Arc<Mutex<Option<std::net::TcpStream>>> = Arc::new(Mutex::new(None));
    let unauth = Arc::new(AtomicBool::new(false));
    let (stop2, sock2, unauth2) = (stop.clone(), sock.clone(), unauth.clone());
    let join = std::thread::Builder::new()
        .name("myne-sse".into())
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

/// Spawn the poke supervisor (wired in both hosts' setup, right after
/// `spawn_sync_loop`). Owns the worker lifecycle; holds no vault secrets — the
/// snapshot is `(url, token)`, all device-local transport material.
/// How long a 401 parks the poke stream before one retry is allowed.
pub(crate) const UNAUTH_PARK_COOLDOWN_MS: u64 = 15 * 60 * 1_000;
/// Upper bound of the small decorrelation jitter added to the 401 cooldown.
pub(crate) const UNAUTH_PARK_JITTER_MS: u64 = 30_000;

/// A parked `(endpoint, token, account)` identity and when it may retry once.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct UnauthorizedPark {
    pub(crate) fingerprint: u64,
    pub(crate) retry_at_ms: u64,
}

impl UnauthorizedPark {
    fn new(fingerprint: u64, now_ms: u64) -> Self {
        let jitter = if UNAUTH_PARK_JITTER_MS == 0 {
            0
        } else {
            fingerprint % (UNAUTH_PARK_JITTER_MS + 1)
        };
        Self {
            fingerprint,
            retry_at_ms: now_ms
                .saturating_add(UNAUTH_PARK_COOLDOWN_MS)
                .saturating_add(jitter),
        }
    }
}

fn now_unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Whether a park still blocks the same snapshot identity at `now_ms`.
///
/// A changed identity un-parks immediately; the same identity is released once
/// the cooldown elapses so the supervisor can attempt exactly one retry.
pub(crate) fn parked_blocks_retry(
    park: Option<UnauthorizedPark>,
    snapshot_fingerprint: Option<u64>,
    now_ms: u64,
) -> bool {
    match park {
        Some(park) => snapshot_fingerprint == Some(park.fingerprint) && now_ms < park.retry_at_ms,
        None => false,
    }
}

pub fn spawn_poke_supervisor<R: Runtime>(app: AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        let mut worker: Option<WorkerHandle> = None;
        let mut parked: Option<UnauthorizedPark> = None;
        let mut snapshot: Option<ConnSnapshot> = None;
        let mut refresh_in = 0u32;
        let mut ticker = tokio::time::interval(Duration::from_millis(SUPERVISOR_TICK_MS));
        loop {
            ticker.tick().await;

            let unlocked =
                match app.try_state::<crate::plugins::vault_unlock::state::VaultRuntimeState>() {
                    Some(s) => s.active_vault_id().await.is_some(),
                    None => false,
                };
            let suspended = app
                .try_state::<super::loop_control::SyncLifecycleSignal>()
                .map(|s| s.is_suspended())
                .unwrap_or(false);

            if refresh_in == 0 {
                snapshot = if unlocked {
                    gather_snapshot(&app).await
                } else {
                    None
                };
                refresh_in = SNAPSHOT_REFRESH_TICKS;
            }
            refresh_in -= 1;

            // A worker that exited on 401 parks this (endpoint, token) identity
            // — no reconnect spinning on a revoked token. A different identity
            // (re-enroll, endpoint change) un-parks. Keyed on the snapshot
            // fingerprint alone: a revoked token is revoked over every route.
            if let Some(w) = &worker {
                if w.unauth.load(Ordering::Relaxed) {
                    parked = Some(UnauthorizedPark::new(
                        w.identity.fingerprint,
                        now_unix_millis(),
                    ));
                    teardown(worker.take());
                }
            }
            let fp = snapshot.as_ref().map(fingerprint_of);
            let now_ms = now_unix_millis();
            if parked.is_some_and(|p| fp != Some(p.fingerprint) || now_ms >= p.retry_at_ms) {
                parked = None;
            }
            let blocked = parked_blocks_retry(parked, fp, now_ms);

            // The route term is re-read here, on EVERY tick — it is an
            // in-memory cell, and it is what a Tor toggle moves under a stream
            // that is otherwise healthy enough never to time out.
            let wanted = if unlocked && !suspended && !blocked {
                snapshot.as_ref().and_then(stream_identity)
            } else {
                None
            };
            match decide(worker.as_ref().map(|w| w.identity), wanted) {
                Decision::Spawn => {
                    let snap = snapshot
                        .clone()
                        .expect("a wanted identity implies a snapshot");
                    let identity = wanted.expect("Spawn implies a wanted identity");
                    let Some(signal) = app.try_state::<SsePokeSignal>() else {
                        continue; // host manages no signal — nothing to drive
                    };
                    worker = Some(spawn_worker(snap, identity, signal.inner().clone()));
                }
                Decision::Teardown => teardown(worker.take()),
                Decision::Idle => {}
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Worker: connect → drain events → reconnect with backoff.
// ---------------------------------------------------------------------------

enum StreamExit {
    /// 401 — park, do not reconnect.
    Unauthorized,
    /// The stream delivered bytes before dying — reset the backoff.
    GotData,
    /// Connect/open failed or the stream died silently — back off.
    Failed,
    /// The stop flag ended the stream — exit the worker.
    Stopped,
}

fn worker_main(
    snap: ConnSnapshot,
    stop: Arc<AtomicBool>,
    sock_slot: Arc<Mutex<Option<std::net::TcpStream>>>,
    unauth: Arc<AtomicBool>,
    signal: SsePokeSignal,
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

fn open_poke_stream(
    transport: &dyn SyncTransport,
    snap: &ConnSnapshot,
) -> Result<SseStream, SseOpenError> {
    match snap.account_hex.as_deref() {
        Some(account) => NamespacedTransport::new(transport, account).open_sse(
            "/sync/poke",
            &snap.token_hex,
            SSE_READ_TIMEOUT,
        ),
        None => transport.open_sse("/sync/poke", &snap.token_hex, SSE_READ_TIMEOUT),
    }
}

fn connect_and_stream(
    snap: &ConnSnapshot,
    stop: &AtomicBool,
    sock_slot: &Mutex<Option<std::net::TcpStream>>,
    signal: &SsePokeSignal,
) -> StreamExit {
    // Fresh transport per connection, byte-identical TLS semantics to the sync
    // cycles (`build_transport` is the single factory).
    let Ok(transport) = super::http_transport::build_transport(&snap.url) else {
        return StreamExit::Failed;
    };
    let SseStream {
        reader,
        chunked,
        socket,
    } = match open_poke_stream(&*transport, snap) {
        Ok(s) => s,
        Err(SseOpenError::Unauthorized) => return StreamExit::Unauthorized,
        Err(_) => return StreamExit::Failed,
    };
    if let Ok(mut slot) = sock_slot.lock() {
        *slot = Some(socket);
    }
    // Close the teardown race: if stop flipped while we were connecting, the
    // supervisor's shutdown may have missed the socket we just stored.
    if stop.load(Ordering::Relaxed) {
        if let Ok(mut slot) = sock_slot.lock() {
            if let Some(s) = slot.take() {
                let _ = s.shutdown(std::net::Shutdown::Both);
            }
        }
        return StreamExit::Stopped;
    }

    // Catch-up pull: pokes sent while we were disconnected are unobservable —
    // one bump now closes that gap (and covers the first connect after unlock,
    // coalescing with the unlock-edge arm in the scheduler).
    signal.bump();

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

/// Read SSE lines until EOF/timeout/stop. Only two shapes matter: a line
/// starting with `data` is a poke (bump), a line starting with `:` is the
/// server heartbeat (liveness only). Returns whether ANY bytes arrived (the
/// backoff-reset signal). No full SSE parser — the wire carries exactly
/// `data:\n\n` events and `:hb\n\n` comments, both zero-information beyond
/// their arrival.
pub(crate) fn drain_stream(
    reader: Box<dyn BufRead + Send>,
    chunked: bool,
    stop: &AtomicBool,
    signal: &SsePokeSignal,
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
            Ok(0) => return got_data, // clean EOF — server closed
            Ok(_) => {
                got_data = true;
                if line.starts_with(b"data") {
                    signal.bump();
                }
                // ':'-comment heartbeats and blank dispatch lines: liveness only.
            }
            // Read-timeout (dead connection), shutdown, or socket error.
            Err(_) => return got_data,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::sync::proxy::{ProxyGate, Route, TorProxyState};
    use crate::plugins::sync::stream_supervisor::*;
    use std::io::{Read, Write};

    #[test]
    fn backoff_doubles_to_cap_with_bounded_jitter() {
        let mut b = Backoff::new();
        let mut base = BACKOFF_START_MS;
        for _ in 0..10 {
            let d = b.next_jittered();
            assert!(
                d >= base - base / 4 && d <= base + base / 4,
                "delay {d} outside ±25% of base {base}"
            );
            base = (base * 2).min(BACKOFF_CAP_MS);
        }
        assert_eq!(base, BACKOFF_CAP_MS, "base saturated at the cap");
        b.reset();
        let d = b.next_jittered();
        assert!(
            d <= BACKOFF_START_MS + BACKOFF_START_MS / 4,
            "reset re-arms the start value"
        );
    }

    // --- the worker's connection identity (MYND-650) -----------------------

    fn snap(url: &str) -> ConnSnapshot {
        ConnSnapshot {
            url: url.to_string(),
            token_hex: "deadbeef".into(),
            account_hex: None,
        }
    }

    /// The identity carries the route, so a gate that moves under a live
    /// stream is a *different* stream. This is the whole fix: `SSE_READ_TIMEOUT`
    /// sits above the server heartbeat, so a healthy direct connection would
    /// otherwise outlive the toggle that was supposed to tunnel it.
    #[test]
    fn a_moved_route_is_a_different_stream_identity() {
        let s = snap("https://sync.myne.md");
        let direct = StreamIdentity {
            fingerprint: fingerprint_of(&s),
            route: Route::Direct,
        };
        let tunneled = StreamIdentity {
            route: Route::Socks5 { socks_port: 9150 },
            ..direct
        };
        assert_ne!(direct, tunneled, "the route is part of the identity");
        assert_eq!(
            decide(Some(direct), Some(tunneled)),
            Decision::Teardown,
            "a live direct stream must be dropped the moment the gate says Socks5"
        );
        assert_eq!(
            decide(Some(tunneled), Some(tunneled)),
            Decision::Idle,
            "an unchanged identity keeps its stream"
        );
    }

    /// A refusing gate yields no identity at all — with Tor mode on and the
    /// tunnel unusable there is no stream, which is the same fail-closed answer
    /// `ProxyGate::route` gives the sync cycle.
    #[test]
    fn a_refusing_gate_yields_no_stream() {
        let live = StreamIdentity {
            fingerprint: 1,
            route: Route::Direct,
        };
        assert_eq!(decide(Some(live), None), Decision::Teardown);
        assert_eq!(decide(None, None), Decision::Idle);
        assert_eq!(decide(None, Some(live)), Decision::Spawn);
    }

    /// No gate is installed in this crate's test binary, so the read-back is the
    /// default (Tor mode off) and every endpoint routes `Direct` — which is what
    /// keeps the listener's behaviour unchanged for every install that never
    /// touches the toggle. An endpoint that does not parse yields nothing rather
    /// than a worker that would reconnect-spin on `build_transport`.
    #[test]
    fn identity_is_direct_by_default_and_absent_for_an_unparseable_endpoint() {
        let s = snap("https://sync.myne.md");
        assert_eq!(
            stream_identity(&s),
            Some(StreamIdentity {
                fingerprint: fingerprint_of(&s),
                route: Route::Direct,
            })
        );
        assert_eq!(stream_identity(&snap("not a url")), None);
    }

    /// The gate is the thing that moves, so drive a **real** one through the
    /// lifecycle a toggle actually produces — off → on before the sidecar is up
    /// → bootstrapping → ready → died → off — and assert the supervisor's
    /// decision at every step. The tests above it reason about identities the
    /// test built by hand; this one reasons about the object the transport
    /// obeys, which is where the Critical lived.
    #[test]
    fn a_real_gate_walked_through_the_toggle_lifecycle_drives_the_decisions() {
        let s = snap("https://sync.myne.md");
        let gate = ProxyGate::new();

        // Tor mode off — today's client, and a healthy direct stream.
        let direct = stream_identity_over(&s, &gate).expect("a direct stream exists");
        assert_eq!(direct.route, Route::Direct);

        // The user flips the toggle. `sync_set_tor_routing` closes the gate
        // BEFORE spawning arti, so from this instant the gate refuses — and the
        // live direct stream, which would otherwise never time out, must go.
        gate.set_enabled(true);
        assert_eq!(
            stream_identity_over(&s, &gate),
            None,
            "a gate that refuses yields no stream at all"
        );
        assert_eq!(
            decide(Some(direct), stream_identity_over(&s, &gate)),
            Decision::Teardown,
            "the direct stream opened before the toggle must be dropped"
        );

        gate.set_state(TorProxyState::Starting);
        assert_eq!(
            stream_identity_over(&s, &gate),
            None,
            "sync is paused while the tunnel bootstraps, and so is the stream"
        );

        // Bootstrap completes: a stream may exist again, and it is a DIFFERENT
        // one — which is what makes the supervisor reconnect through
        // `build_transport` instead of reusing the direct socket.
        gate.set_state(TorProxyState::Ready { socks_port: 9150 });
        let tunneled = stream_identity_over(&s, &gate).expect("a tunneled stream exists");
        assert_eq!(tunneled.route, Route::Socks5 { socks_port: 9150 });
        assert_ne!(tunneled, direct);
        assert_eq!(decide(None, Some(tunneled)), Decision::Spawn);
        assert_eq!(decide(Some(tunneled), Some(tunneled)), Decision::Idle);

        // The sidecar dies under a live tunneled stream: fail-closed again.
        gate.set_state(TorProxyState::Failed);
        assert_eq!(
            decide(Some(tunneled), stream_identity_over(&s, &gate)),
            Decision::Teardown,
            "a dead Tor client must not leave a stream behind"
        );

        // Toggled back off: direct again, and the identity is the original —
        // the route term adds an axis, it does not rewrite the old one.
        gate.set_enabled(false);
        assert_eq!(stream_identity_over(&s, &gate), Some(direct));
    }

    /// A `Decision::Teardown` is only worth anything if it actually kills the
    /// stream. So this drives the whole back half against a **live** SSE
    /// connection: a real loopback server, a real `open_sse`, a real
    /// `drain_stream` blocked on read with the production
    /// [`SSE_READ_TIMEOUT`] — the timeout that sits deliberately above the
    /// server's heartbeat cadence, which is exactly why a healthy direct stream
    /// would otherwise outlive the toggle meant to tunnel it — and then the
    /// real [`teardown`] the supervisor calls.
    ///
    /// `shutdown_unblocks_a_blocking_drain` below asserts that *a* shutdown
    /// unblocks the drain; this asserts that `teardown` is what performs one, so
    /// there is no gap between the decision and the dead socket.
    ///
    /// `join: None` rather than the worker's handle: the off-thread join is a
    /// scheduling detail (it keeps a worker mid-`connect()` from stalling the
    /// supervisor tick), and joining the drain here observes the same exit
    /// directly rather than through `tauri::async_runtime`.
    #[test]
    fn teardown_kills_a_live_sse_stream_under_the_production_read_timeout() {
        use super::super::transport::SyncTransport;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local addr").port();
        std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().expect("accept");
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf);
            let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n");
            // Then healthy and silent, holding the connection open — the state a
            // real poke stream spends nearly all of its life in.
            std::thread::sleep(Duration::from_secs(5));
        });

        let stream = super::super::http_transport::HttpTransport::new("127.0.0.1", port)
            .open_sse("/sync/poke", "tok", SSE_READ_TIMEOUT)
            .expect("open_sse");
        let sock = Arc::new(Mutex::new(Some(
            stream.socket.try_clone().expect("clone socket"),
        )));
        let stop = Arc::new(AtomicBool::new(false));

        let stop_in_worker = stop.clone();
        let drain = std::thread::spawn(move || {
            let signal = SsePokeSignal::default();
            drain_stream(stream.reader, stream.chunked, &stop_in_worker, &signal)
        });
        // Let the drain reach its blocking read before the gate moves under it.
        std::thread::sleep(Duration::from_millis(150));

        let started = std::time::Instant::now();
        teardown(Some(WorkerHandle {
            stop: stop.clone(),
            sock,
            unauth: Arc::new(AtomicBool::new(false)),
            join: None,
            identity: StreamIdentity {
                fingerprint: 0,
                route: Route::Direct,
            },
        }));
        drain.join().expect("drain thread");

        assert!(
            started.elapsed() < Duration::from_secs(3),
            "teardown must end the stream in milliseconds. It returned only after \
             {:?}, which means the socket outlived the decision — and a stream \
             opened before the routing gate moved is precisely the one that must \
             not.",
            started.elapsed()
        );
        assert!(
            stop.load(Ordering::Relaxed),
            "the worker is told to stop as well as having its socket pulled — the \
             flag is what keeps it from reconnecting on its way out"
        );
    }

    /// A worker that ended by panic is joined without taking `teardown` down with it,
    /// which is the behaviour the record hangs off.
    ///
    /// **The record itself is NOT asserted here, and the reason is mechanical rather
    /// than an omission.** `teardown` joins on a blocking thread, and
    /// `tracing_test::traced_test` captures only records carrying its test span, so a
    /// record emitted from that thread never reaches `logs_contain` even though it is
    /// printed (verified: the assertion fails while the line appears on stdout). The
    /// branch is `join.join().is_err()`, and this fixture is what proves the ERROR arm
    /// is reachable and harmless; its emission is held by review and by the shape's
    /// one call site, not by a test.
    #[test]
    fn a_panicking_worker_is_joined_without_failing_the_teardown() {
        let join = std::thread::spawn(|| panic!("the worker exploded"));
        teardown(Some(WorkerHandle {
            stop: Arc::new(AtomicBool::new(false)),
            sock: Arc::new(Mutex::new(None)),
            unauth: Arc::new(AtomicBool::new(false)),
            join: Some(join),
            identity: StreamIdentity {
                fingerprint: 0,
                route: Route::Direct,
            },
        }));
        // The join runs on a blocking thread; a bounded wait keeps the assertion from
        // depending on the runtime's scheduler without hiding a hang.
        std::thread::sleep(Duration::from_millis(50));
    }

    /// Endpoint/token rotation still tears the stream down — the pre-existing
    /// behaviour the route term is layered on top of, not a replacement for.
    #[test]
    fn a_rotated_endpoint_or_token_is_still_a_different_stream() {
        let a = stream_identity(&snap("https://sync.myne.md")).expect("identity");
        let b = stream_identity(&snap("https://other.example")).expect("identity");
        assert_ne!(a, b);
        assert_eq!(decide(Some(a), Some(b)), Decision::Teardown);
    }

    #[test]
    fn chunked_frames_deframe_and_skip_trailing_crlf() {
        // Two chunks carrying an SSE poke + heartbeat, then the zero chunk.
        let wire = b"7\r\ndata:\n\n\r\n4\r\n:hb\n\r\n0\r\n\r\n";
        let mut r = ChunkedFrames {
            inner: Box::new(std::io::Cursor::new(&wire[..])),
            left: 0,
            done: false,
        };
        let mut out = Vec::new();
        r.read_to_end(&mut out).unwrap();
        assert_eq!(out, b"data:\n\n:hb\n");
    }

    #[test]
    fn drain_counts_pokes_and_ignores_heartbeats() {
        let signal = SsePokeSignal::default();
        let stop = AtomicBool::new(false);
        let stream: &[u8] = b":hb\n\ndata:\n\n:hb\n\ndata:\n\n";
        let got = drain_stream(
            Box::new(std::io::Cursor::new(stream)),
            false,
            &stop,
            &signal,
        );
        assert!(got, "bytes flowed");
        assert_eq!(signal.get(), 2, "exactly the two data events bumped");
    }

    #[test]
    fn drain_over_chunked_wire() {
        let signal = SsePokeSignal::default();
        let stop = AtomicBool::new(false);
        let wire = b"4\r\n:hb\n\r\n7\r\ndata:\n\n\r\n0\r\n\r\n";
        let got = drain_stream(
            Box::new(std::io::Cursor::new(&wire[..])),
            true,
            &stop,
            &signal,
        );
        assert!(got);
        assert_eq!(signal.get(), 1);
    }

    #[test]
    fn a_401_park_allows_one_bounded_retry_after_cooldown() {
        let now = 1_000_000u64;
        let park = UnauthorizedPark::new(7, now);
        assert!(
            park.retry_at_ms >= now + UNAUTH_PARK_COOLDOWN_MS,
            "retry is never faster than the fixed cooldown"
        );
        assert!(
            park.retry_at_ms <= now + UNAUTH_PARK_COOLDOWN_MS + UNAUTH_PARK_JITTER_MS,
            "jitter stays small and bounded"
        );
        assert!(parked_blocks_retry(Some(park), Some(7), now + 1));
        assert!(!parked_blocks_retry(Some(park), Some(7), park.retry_at_ms));
        assert!(
            !parked_blocks_retry(Some(park), Some(8), now + 1),
            "a different identity un-parks immediately"
        );
    }

    struct RecordingSse {
        seen: Mutex<Vec<(String, String)>>,
    }

    impl SyncTransport for RecordingSse {
        fn request(
            &self,
            _: super::super::transport::HttpMethod,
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
    fn poke_stream_url_carries_the_account_selector_only_when_scoped() {
        let rec = RecordingSse {
            seen: Mutex::new(Vec::new()),
        };
        let mut scoped = snap("https://sync.example");
        scoped.account_hex = Some("aabbccddeeff00112233445566778899".to_string());
        let _ = open_poke_stream(&rec, &scoped);
        let _ = open_poke_stream(&rec, &snap("https://sync.example"));
        let seen = rec.seen.lock().unwrap();
        assert_eq!(
            seen[0].0,
            "/sync/poke?account=aabbccddeeff00112233445566778899"
        );
        assert_eq!(seen[0].1, "deadbeef");
        assert_eq!(seen[1].0, "/sync/poke");
    }

    // --- loopback: open_sse over the plain-HTTP transport -------------------

    #[test]
    fn open_sse_streams_events_over_loopback() {
        use super::super::transport::SyncTransport;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n")
                .unwrap();
            sock.write_all(b":hb\n\ndata:\n\ndata:\n\n").unwrap();
            // close → clean EOF ends the drain
            req
        });

        let t = super::super::http_transport::HttpTransport::new("127.0.0.1", port);
        let stream = t
            .open_sse("/sync/poke", "tok", Duration::from_secs(2))
            .expect("open_sse");
        assert!(!stream.chunked);
        let signal = SsePokeSignal::default();
        let stop = AtomicBool::new(false);
        let got = drain_stream(stream.reader, stream.chunked, &stop, &signal);
        assert!(got);
        assert_eq!(signal.get(), 2, "both pokes delivered");
        let req = handle.join().unwrap();
        assert!(req.contains("GET /sync/poke HTTP/1.1"));
        assert!(req.contains("Authorization: Bearer tok"));
        assert!(req.contains("Accept: text/event-stream"));
    }

    #[test]
    fn open_sse_maps_401_to_unauthorized() {
        use super::super::transport::SyncTransport;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf);
            let _ = sock.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        });
        let t = super::super::http_transport::HttpTransport::new("127.0.0.1", port);
        match t.open_sse("/sync/poke", "tok", Duration::from_secs(2)) {
            Err(SseOpenError::Unauthorized) => {}
            Err(e) => panic!("expected Unauthorized, got {e:?}"),
            Ok(_) => panic!("expected Unauthorized, got a live stream"),
        }
    }

    #[test]
    fn shutdown_unblocks_a_blocking_drain() {
        use super::super::transport::SyncTransport;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf);
            let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n");
            // ... then go silent, keeping the connection open.
            std::thread::sleep(Duration::from_secs(5));
        });
        let t = super::super::http_transport::HttpTransport::new("127.0.0.1", port);
        let stream = t
            .open_sse("/sync/poke", "tok", Duration::from_secs(30))
            .expect("open_sse");
        let socket = stream.socket.try_clone().unwrap();
        let signal = SsePokeSignal::default();
        let stop = AtomicBool::new(false);
        // Shut the socket down shortly after the drain blocks on read.
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            let _ = socket.shutdown(std::net::Shutdown::Both);
        });
        let started = std::time::Instant::now();
        let _ = drain_stream(stream.reader, stream.chunked, &stop, &signal);
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "shutdown must unblock the read (teardown latency is ms, not the read timeout)"
        );
    }
}
