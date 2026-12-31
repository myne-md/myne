// SPDX-License-Identifier: AGPL-3.0-only
//! The desktop door arm, end to end: the REAL `myne-mcp` binary, a real 0600
//! Unix socket, a real encrypted vault (external-mcp-connection,
//! myne-md/myne#923).
//!
//! ## Why this file exists rather than another unit test
//!
//! Every other test of this feature drives one side. `core`'s MCP tests drive the
//! policy over a fake [`McpNoteSource`]; `mcp`'s transport tests drive the shim
//! against a fake door; `dispatch.rs`'s tests drive the wire decode against a
//! fake seam. None of them can observe the thing the feature claims, which is
//! that a real client's `tools/call` reaches a real vault and comes back with an
//! answer clamped to the stored grant. That claim spans four crates and a
//! process boundary, and it was FALSE until this row: the shim forwarded
//! `mcp_call` to a door that had no such command, so every real call answered
//! `invalid_request`.
//!
//! So the chain here is the production one end to end: the spawned `myne-mcp`
//! process writes a frame over `cli_bridge::socket`'s real accept loop and real
//! rate limiter, `dispatch::serve_connection` decodes it, and the arm calls
//! `myne_core::plugins::mcp::host_adapters::door_call` against a vault created by
//! the app's own `note_create` path and a prefs blob written by the app's own
//! grant command. The only substitution is `TestHost` for `TauriHost` (the
//! registry lookup `try_state` cannot exist without a Tauri runtime), which is
//! the same seam `cli_bridge::scope`'s own tests use.
//!
//! ## The child's app-data directory
//!
//! `Transport::new()` resolves the door from `dirs::data_dir()`, with no
//! environment override by design — a production variable that could redirect a
//! security-load-bearing socket path would be a second way to configure it. The
//! test therefore points the CHILD at a temporary home (`HOME`, and
//! `XDG_DATA_HOME` removed) and binds the door where that home resolves to. That
//! is not a production override; it is the child's own environment, which is
//! exactly what a client's config is.
//!
//! ## The binary has to exist
//!
//! `myne-mcp` is a different crate, so `CARGO_BIN_EXE_*` cannot reach it.
//! [`shim_binary`] looks beside the test executable, which is where
//! `cargo nextest run --workspace` (the gate that matters) builds it. If it is absent
//! the test FAILS with the command to run rather than skipping: a test that
//! quietly skips when its subject is missing is a green tick over nothing.
//!
//! ## The web and mobile clients have no MCP surface, and that is the answer
//!
//! Every test here drives the DESKTOP door, and the reason it is the only one is
//! the transport rather than a policy decision left open. `myne-mcp` dials a Unix
//! domain socket at `<data_dir>/md.myne.desktop/cli.sock`, a path both ends spell
//! out independently: `mcp/src/transport.rs`'s `BUNDLE_IDENTIFIER` and
//! `SOCKET_BASENAME`, and [`socket::socket_path`] on the binding side. The only
//! code that binds it is `cli_bridge::socket::spawn`, called from
//! `src-tauri/src/lib.rs` — the desktop app's own crate.
//!
//! The WEB client has nothing to dial and nothing to bind. `web/` is a browser
//! target: its UI is the shared `src/` tree compiled by vite, and its only Rust is
//! `web/wasm` (`myne-web-wasm`), a `cdylib` built to wasm and hosted in a Worker
//! inside the page. A wasm module has no filesystem and no socket, so there is no
//! door on that target and no separate process whose calls a door would clamp.
//!
//! The MOBILE client does have a Tauri host, and it is a different one, so the
//! absence is checkable rather than assumed. `mobile/src-tauri/tauri.conf.json`
//! declares the identifier `md.myne.mobile`, which is not the `md.myne.desktop`
//! the shim hardcodes, so the path the shim computes is not that app's app-data
//! directory. And `mobile/src-tauri/src` carries no `cli_bridge` module and no
//! `UnixListener` or `UnixStream` at all: `grep -rn
//! "cli_bridge\|UnixListener\|UnixStream\|cli.sock" mobile/src-tauri/src` finds one
//! doc comment that MENTIONS this socket and no code. There is no listener to
//! answer a frame and no socket for a client to dial.
//!
//! So "the five write verbs work on web and mobile" is not a claim this file
//! makes. It is not a gap in the tests either: a test asserting it would be
//! asserting the absence of a feature. The surface reaches a client when that
//! client grows a door, and the row of myne-md/myne#86 that asked the question is
//! answered by this paragraph rather than by a test that cannot exist.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use myne_core::host::test_host::TestHost;
use myne_core::plugins::mcp::host_adapters::{door_call, DoorContext};
use myne_core::plugins::mcp::tools::WireCall;
use myne_core::plugins::notes::commands::note_create_with_dir;
use myne_core::plugins::prefs::commands::{
    set_mcp_connection_grant_from_host, set_view_approval_from_host, upsert_saved_view_from_host,
    ViewApproval,
};
use myne_core::plugins::vault_indices::state::NoteRecord;
use myne_core::plugins::vault_indices::VaultIndicesState;
use myne_core::plugins::vault_unlock::state::{
    fixture_unlocked_with_keys, test_vault_id, VaultRuntimeState,
};
use myne_core::search::SearchIndexState;
use myne_core::test_support::{block_on, seed_real_vault_meta};
use myne_core::vault_io::StdVaultIo;
use protocol::saved_view::{FilterNode, SavedView, ViewType};
use serde_json::{json, Value};

use super::activity::SharedLastAccess;
use super::dispatch::{
    DailyAppendOutcome, DailyOutcome, ListOutcome, McpCallOutcome, McpCallRequest, NewOutcome,
    NoteLister, OpenFileOutcome, SearchOutcome, ShowOutcome,
};
use super::rate_limit::SharedRateLimiter;
use super::socket::{self, ListenerHandle};

/// The connection name the shim is configured with, and the one the vault's
/// grant is written under.
const CONNECTION: &str = "claude-desktop";

/// The two folders the fixture's vault holds. The grant is a DENY list, so the
/// connection reads `Projects` by default and `Private` is the folder it leaves
/// out. Mixed case on purpose: the stored exclusion is canonicalised
/// (`canonical_input_folder`), so a test that passed the same case through both
/// sides could not tell the canonicaliser from an exact match.
const IN_SCOPE_FOLDER: &str = "Projects";
const OUT_OF_SCOPE_FOLDER: &str = "Private";

// ── a short directory (the kernel caps a socket path) ──────────────────────

struct ShortDir(PathBuf);

impl ShortDir {
    fn new() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering as O};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock after the epoch")
            .as_nanos();
        let name = format!("mcpm{}_{}", n % 100_000_000, SEQ.fetch_add(1, O::Relaxed));
        let path = std::env::temp_dir().join(&name);
        // `SUN_LEN` is ~104 bytes on macOS and the test's temp dir plus
        // `Library/Application Support/md.myne.desktop/cli.sock` crosses it, so
        // the fallback is `/tmp` — the same reason `socket.rs`'s `ShortDir` has
        // one.
        let path = if path.as_os_str().len() > 24 {
            PathBuf::from(format!("/tmp/{name}"))
        } else {
            path
        };
        std::fs::create_dir_all(&path).expect("create short temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for ShortDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Where `dirs::data_dir()` resolves for a process whose `HOME` is `home`.
///
/// Mirrors the `dirs` crate's own two arms rather than calling it, because the
/// value this process would compute is its OWN home and the child is the one
/// that has to find the socket.
fn data_dir_for_home(home: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        home.join("Library").join("Application Support")
    } else {
        home.join(".local").join("share")
    }
}

// ── the fixture: a real vault, a real grant, a real index ──────────────────

/// The production arm's exact pipeline over a `TestHost`, so the door the child
/// talks to is the shipped one rather than a re-implementation.
struct FixtureDoor {
    host: Arc<TestHost>,
    state: Arc<VaultRuntimeState>,
    indices: Arc<VaultIndicesState>,
    search: Arc<SearchIndexState>,
    hooks: myne_core::hooks::Hooks,
    /// The live co-editing registry: a write verb refuses a note a session owns,
    /// so the door cannot answer a write without it.
    registry: Arc<myne_core::plugins::live::LiveSessionRegistry>,
}

impl NoteLister for FixtureDoor {
    fn mcp_call(&self, request: McpCallRequest) -> McpCallOutcome {
        block_on(door_call(
            DoorContext {
                host: &*self.host,
                state: &self.state,
                indices: &self.indices,
                search: &self.search,
                hooks: &self.hooks,
                registry: &self.registry,
                io: &StdVaultIo,
                // The helper refuses any version that differs from the one it
                // was built beside as `stale_helper`, so the fixture must report
                // the app's own version, exactly as dispatch.rs does.
                app_version: env!("CARGO_PKG_VERSION"),
                refs: Box::leak(Box::new(
                    myne_core::plugins::attachments::reconcile::AttachmentRefsState::default(),
                )),
            },
            WireCall {
                connection: &request.connection,
                tool: &request.tool,
                arguments: &request.arguments,
            },
        ))
    }

    // This fixture drives the MCP surface only; the CLI commands have their own
    // suites. `Io` rather than a panic, because a panic on a connection thread
    // would surface as a dropped socket and read like a door failure.
    fn list_notes(&self) -> ListOutcome {
        ListOutcome::Io
    }
    fn show_note(&self, _id: &str) -> ShowOutcome {
        ShowOutcome::Io
    }
    fn search_notes(&self, _query: &str) -> SearchOutcome {
        SearchOutcome::Io
    }
    fn create_note(&self, _body: &str, _folder: Option<&str>) -> NewOutcome {
        NewOutcome::Io
    }
    fn period(&self, _period: &str) -> DailyOutcome {
        DailyOutcome::Io
    }
    fn period_append(&self, _period: &str, _line: &str) -> DailyAppendOutcome {
        DailyAppendOutcome::Io
    }
    fn open_plain_file(&self, _path: &str) -> OpenFileOutcome {
        OpenFileOutcome::Io
    }
}

struct Fixture {
    home: ShortDir,
    /// `<home>/Library/Application Support/md.myne.desktop` (macOS) or the XDG
    /// equivalent: where the child will look for `cli.sock`.
    app_data: PathBuf,
    host: Arc<TestHost>,
    state: Arc<VaultRuntimeState>,
    indices: Arc<VaultIndicesState>,
    search: Arc<SearchIndexState>,
    registry: Arc<myne_core::plugins::live::LiveSessionRegistry>,
    hooks: myne_core::hooks::Hooks,
    /// `Projects`: readable, because the grant excludes `Private` and not this
    /// one. Written through the app's own create path.
    in_scope: String,
    /// `Private`: named in the grant's exclusion list, so every tool must answer
    /// as though it does not exist.
    out_of_scope: String,
    limiter: Arc<SharedRateLimiter>,
    listener: Option<ListenerHandle>,
}

impl Fixture {
    fn new(excluded: &[&str]) -> Self {
        Self::with_write(excluded, &[])
    }

    /// The same vault, with `write` named in the grant's write list.
    ///
    /// A second constructor rather than a parameter on `new`, because twelve
    /// fixtures are about the READ gate and an empty write grant is the state every
    /// connection starts in; spelling `&[]` twelve times would obscure that.
    fn with_write(excluded: &[&str], write: &[&str]) -> Self {
        Self::with_grant(excluded, write, &[])
    }

    /// The same vault, with `disabled` named in the grant's switch-off list.
    ///
    /// The stored set is a list of WIRE verb names the person turned off, so it is
    /// written through the same approval command the connection tab calls and read
    /// back by the tool layer from those bytes.
    fn with_grant(excluded: &[&str], write: &[&str], disabled: &[&str]) -> Self {
        let home = ShortDir::new();
        let app_data = data_dir_for_home(home.path()).join("md.myne.desktop");
        std::fs::create_dir_all(&app_data).expect("create app data dir");
        let host = Arc::new(TestHost::with_dirs(
            app_data.clone(),
            home.path().join("config"),
        ));
        let state = Arc::new(VaultRuntimeState::default());
        let io = StdVaultIo;
        let hooks: myne_core::hooks::Hooks = Arc::new(myne_core::hooks::NoopHooks);

        let vault_root = myne_core::paths::vault_root_for_id_from_base(&app_data, test_vault_id());
        std::fs::create_dir_all(&vault_root).expect("create vault root");
        seed_real_vault_meta(&vault_root, 0x31);

        let (in_scope, out_of_scope) = block_on(async {
            state
                .set_unlocked(test_vault_id(), fixture_unlocked_with_keys(0x71, 0x72, 4))
                .await;
            let notes_dir = myne_core::paths::notes_dir_under(&vault_root).expect("notes dir");
            let in_scope = note_create_with_dir(
                notes_dir.clone(),
                &state,
                format!("---\nfolder: {IN_SCOPE_FOLDER}/\n---\nThe quarterly alpha report."),
                &io,
                &*host,
            )
            .await
            .expect("create the in-scope note");
            let out_of_scope = note_create_with_dir(
                notes_dir,
                &state,
                format!("---\nfolder: {OUT_OF_SCOPE_FOLDER}/\n---\nThe secret alpha plan."),
                &io,
                &*host,
            )
            .await
            .expect("create the out-of-scope note");

            // The grant, written by the command the approval screen calls. The
            // argument is the set of folders the connection may NOT read, so the
            // fixture names the one folder it wants out of reach rather than the
            // one it wants in. Under the previous allow-list model the same
            // array would have meant the opposite.
            let excluded_folders: Vec<String> = excluded.iter().map(|f| format!("{f}/")).collect();
            // Empty for `new` and `with_write`, which is not an oversight: an empty
            // write grant is the state every connection starts in, and an empty
            // switch-off list means every verb is on. Only a test that is ABOUT one of
            // those two lists passes a non-empty one.
            let write_folders: Vec<String> = write.iter().map(|f| format!("{f}/")).collect();
            let disabled_verbs: Vec<String> = disabled.iter().map(|v| v.to_string()).collect();
            let accepted = set_mcp_connection_grant_from_host(
                &*host,
                &state,
                &hooks,
                CONNECTION.to_string(),
                excluded_folders,
                write_folders,
                false,
                disabled_verbs,
                &io,
            )
            .await
            .expect("write the grant");
            assert!(accepted, "the grant must fit in the prefs blob");
            (in_scope, out_of_scope)
        });

        // The sidebar's index and the desktop search index, populated the way
        // their real producers do: one record per note and one body document
        // each. The gate is that these are the SAME structures the app answers
        // `myne search` from — there is no second index here.
        let indices = Arc::new(VaultIndicesState::default());
        let search = Arc::new(SearchIndexState::default());
        indices.apply(
            &in_scope,
            NoteRecord {
                title: Some("Quarterly alpha".into()),
                folder: Some(format!("{IN_SCOPE_FOLDER}/")),
                ..Default::default()
            },
        );
        indices.apply(
            &out_of_scope,
            NoteRecord {
                title: Some("Secret plan".into()),
                folder: Some(format!("{OUT_OF_SCOPE_FOLDER}/")),
                ..Default::default()
            },
        );
        search.upsert(
            &in_scope,
            "Quarterly alpha",
            &format!("---\nfolder: {IN_SCOPE_FOLDER}/\n---\nThe quarterly alpha report."),
        );
        search.upsert(
            &out_of_scope,
            "Secret plan",
            &format!("---\nfolder: {OUT_OF_SCOPE_FOLDER}/\n---\nThe secret alpha plan."),
        );

        Self {
            home,
            app_data,
            host,
            state,
            indices,
            search,
            registry: Arc::new(myne_core::plugins::live::LiveSessionRegistry::new()),
            hooks: std::sync::Arc::new(myne_core::hooks::NoopHooks),
            in_scope,
            out_of_scope,
            limiter: Arc::new(SharedRateLimiter::new(u32::MAX, Duration::from_secs(60))),
            listener: None,
        }
    }

    fn open_door(&mut self) {
        let door = Arc::new(FixtureDoor {
            host: Arc::clone(&self.host),
            state: Arc::clone(&self.state),
            indices: Arc::clone(&self.indices),
            search: Arc::clone(&self.search),
            hooks: std::sync::Arc::clone(&self.hooks),
            registry: Arc::clone(&self.registry),
        });
        self.listener = Some(
            socket::spawn(
                &self.app_data,
                door,
                Arc::clone(&self.limiter),
                SharedLastAccess::default(),
            )
            .expect("bind the command socket"),
        );
    }

    /// Reopen the door over a tighter limiter. Used to prove a refusal costs a
    /// token, which needs a budget small enough to observe.
    fn open_door_with(&mut self, limiter: Arc<SharedRateLimiter>) {
        if let Some(handle) = self.listener.take() {
            socket::teardown(Some(handle));
        }
        self.limiter = limiter;
        self.open_door();
    }

    fn close_door(&mut self) {
        socket::teardown(self.listener.take());
    }

    /// The stored grant's `last_used_at`, read through the production read path.
    ///
    /// `None` means the connection has no grant at all; `Some(None)` means it has
    /// one and has never been used. The distinction is what makes the assertion
    /// below able to fail for the right reason.
    fn stamped_last_used(&self) -> Option<Option<u64>> {
        let root = myne_core::paths::vault_root_for_id_from_base(&self.app_data, test_vault_id());
        let prefs = block_on(myne_core::plugins::prefs::commands::prefs_read_with_dir(
            &root,
            &self.state,
            &StdVaultIo,
        ))
        .expect("read the stored prefs");
        prefs
            .mcp_connections
            .get(CONNECTION)
            .map(|grant| grant.last_used_at)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.close_door();
    }
}

// ── the child process ──────────────────────────────────────────────────────

/// The `myne-mcp` binary beside this test's own executable.
///
/// `MYNE_MCP_BIN` overrides it for a caller who staged the sidecar elsewhere.
fn shim_binary() -> PathBuf {
    if let Some(explicit) = std::env::var_os("MYNE_MCP_BIN") {
        return PathBuf::from(explicit);
    }
    let exe = std::env::current_exe().expect("test executable path");
    // <target>/debug/deps/<test>-<hash> -> <target>/debug/myne-mcp
    let Some(debug_dir) = exe.parent().and_then(Path::parent) else {
        panic!("the test executable is not under a Cargo target dir: {exe:?}");
    };
    let candidate = debug_dir.join("myne-mcp");
    assert!(
        candidate.is_file(),
        "the end-to-end test needs the shim binary at {candidate:?}. Build it first: \
         `cargo build -p myne-mcp`. (This test refuses to skip: a green tick over an absent \
         client is not evidence.)"
    );
    candidate
}

/// One live stdio session with a real `myne-mcp` process.
struct Session {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    /// Kills the child if the test hangs, so a stuck read fails the suite
    /// instead of blocking it forever.
    deadline: Deadline,
}

impl Session {
    fn spawn(home: &Path, connection: Option<&str>) -> Self {
        let mut command = Command::new(shim_binary());
        command
            .env("HOME", home)
            // The child must resolve `dirs::data_dir()` under its own HOME, so an
            // inherited XDG_DATA_HOME (which wins on Linux) is cleared.
            .env_remove("XDG_DATA_HOME")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        match connection {
            Some(name) => {
                command.env("MYNE_MCP_CONNECTION", name);
            }
            // A hand-configured client that names nothing: the shim falls back to
            // its own `unnamed-client`, and nobody approved that.
            None => {
                command.env_remove("MYNE_MCP_CONNECTION");
            }
        }
        let mut child = command.spawn().expect("spawn myne-mcp");
        let stdin = child.stdin.take().expect("child stdin");
        let stdout = BufReader::new(child.stdout.take().expect("child stdout"));
        let deadline = Deadline::arm(child.id(), Duration::from_secs(120));
        Self {
            child,
            stdin,
            stdout,
            deadline,
        }
    }

    /// One `tools/call`, one reply. Returns the whole JSON-RPC response.
    fn call(&mut self, id: u64, tool: &str, arguments: Value) -> Value {
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": { "name": tool, "arguments": arguments },
        });
        self.write_frame(&frame)
    }

    fn write_frame(&mut self, frame: &Value) -> Value {
        let mut line = serde_json::to_string(frame).expect("frame encodes");
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .expect("write the frame");
        self.stdin.flush().expect("flush the frame");
        let mut reply = String::new();
        self.stdout
            .read_line(&mut reply)
            .expect("read the reply line");
        assert!(
            !reply.trim().is_empty(),
            "the shim answered nothing; it may have exited, see its stderr"
        );
        serde_json::from_str(&reply).expect("the reply is JSON")
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.stdin.flush();
        let _ = self.child.kill();
        let _ = self.child.wait();
        self.deadline.disarm();
    }
}

/// Kill the child if the session outlives its deadline. The shape (a
/// `recv_timeout` on a channel the owner disarms by dropping the sender) is
/// `cli_bridge::socket`'s own watchdog, for the same reason: a test that blocks
/// on a stuck peer must fail rather than hang the suite.
struct Deadline {
    disarm: Option<std::sync::mpsc::Sender<()>>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl Deadline {
    fn arm(pid: u32, after: Duration) -> Self {
        let (disarm, rx) = std::sync::mpsc::channel::<()>();
        let join = std::thread::Builder::new()
            .name("myne-mcp-door-test-deadline".to_string())
            .spawn(move || {
                if let Err(std::sync::mpsc::RecvTimeoutError::Timeout) = rx.recv_timeout(after) {
                    // SIGKILL, so a wedged read fails loudly at once. Nothing in
                    // the child owns state a signal could corrupt: it holds no
                    // key and writes no file.
                    unsafe {
                        libc::kill(pid as libc::pid_t, libc::SIGKILL);
                    }
                }
            })
            .expect("spawn the deadline thread");
        Self {
            disarm: Some(disarm),
            join: Some(join),
        }
    }

    fn disarm(&mut self) {
        self.disarm.take();
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

// ── a direct client, for what the shim would refuse before forwarding ──────

/// Write one length-prefixed frame and read one reply, over a raw connection.
/// Used for the frames the shim itself validates (malformed arguments), because
/// those never reach the door through a real client.
fn ask_door(app_data: &Path, body: &[u8]) -> Value {
    use std::io::Read;
    let mut client = std::os::unix::net::UnixStream::connect(socket::socket_path(app_data))
        .expect("connect to the door");
    client
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("read timeout");
    let mut wire = (body.len() as u32).to_le_bytes().to_vec();
    wire.extend_from_slice(body);
    client.write_all(&wire).expect("write the frame");
    let mut prefix = [0u8; 4];
    client
        .read_exact(&mut prefix)
        .expect("read the reply prefix");
    let len = u32::from_le_bytes(prefix) as usize;
    let mut reply = vec![0u8; len];
    client.read_exact(&mut reply).expect("read the reply body");
    serde_json::from_slice(&reply).expect("the reply is JSON")
}

// ── tests ──────────────────────────────────────────────────────────────────

#[test]
fn a_real_client_searches_inside_the_grant_and_never_outside_it() {
    let mut fixture = Fixture::new(&[OUT_OF_SCOPE_FOLDER]);
    fixture.open_door();
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    // In scope: the note comes back, with the fields the tool promises.
    let reply = session.call(1, "note_search", json!({ "query": "alpha" }));
    let result = &reply["result"];
    assert_eq!(result["isError"], false, "reply: {reply}");
    let rows = result["structuredContent"]["items"]
        .as_array()
        .expect("the search's structuredContent.items is the row array");
    assert_eq!(rows.len(), 1, "expected one in-scope row: {rows:?}");
    assert_eq!(rows[0]["noteId"], fixture.in_scope.as_str());
    assert_eq!(rows[0]["folder"], format!("{IN_SCOPE_FOLDER}/"));
    assert!(
        rows[0]["excerpt"]
            .as_str()
            .is_some_and(|e| e.contains("quarterly")),
        "the excerpt must come from the decrypted note: {rows:?}"
    );

    // Out of scope: the SAME term, matching a note the index really holds (the
    // in-scope query above proves the index ranks, and the note exists on disk
    // because `myne`'s own create path wrote it). An empty row set, not an
    // error and not a different shape: an excluded hit and a genuine no-match
    // must be indistinguishable, or the reply is an oracle for a folder the user
    // did not grant.
    let reply = session.call(2, "note_search", json!({ "query": "secret" }));
    assert_eq!(
        reply["result"]["structuredContent"],
        json!({ "items": [], "nextCursor": null, "totalCount": 0, "truncated": false }),
        "an out-of-scope hit must not come back: {reply}"
    );

    // Reading it directly by id is refused with a named reason rather than
    // silently empty, because the caller asked for one specific note.
    let reply = session.call(
        3,
        "note_read",
        json!({ "note_id": fixture.out_of_scope.as_str() }),
    );
    assert_eq!(reply["result"]["isError"], true, "reply: {reply}");
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "out_of_scope",
        "reply: {reply}"
    );

    // And the in-scope one reads back its whole plaintext.
    let reply = session.call(
        4,
        "note_read",
        json!({ "note_id": fixture.in_scope.as_str() }),
    );
    let text = reply["result"]["content"][0]["text"]
        .as_str()
        .expect("the note is the text block");
    assert!(text.contains("The quarterly alpha report."), "{text}");
}

/// The exclusion has no hole where the index has one: an unindexed note whose own
/// `folder:` is the left-out one is refused, with the same `out_of_scope` reason an
/// indexed note gets.
#[test]
fn a_real_client_cannot_read_an_unindexed_note_in_a_left_out_folder() {
    let mut fixture = Fixture::new(&[OUT_OF_SCOPE_FOLDER]);
    fixture.open_door();
    // Written by the app's own create path, then removed from the index: the state
    // a note is in before the WebView has indexed it.
    let private_id = block_on(myne_core::plugins::notes::commands::note_create_with_dir(
        myne_core::paths::notes_dir_under(&myne_core::paths::vault_root_for_id_from_base(
            &fixture.app_data,
            test_vault_id(),
        ))
        .expect("notes dir"),
        &fixture.state,
        format!("---\nfolder: {OUT_OF_SCOPE_FOLDER}/\n---\n\nThe secret alpha plan."),
        &StdVaultIo,
        &*fixture.host,
    ))
    .expect("create the left-out note");
    fixture.indices.remove(&private_id);

    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));
    let reply = session.call(1, "note_read", json!({ "note_id": private_id }));
    assert_eq!(reply["result"]["isError"], true, "reply: {reply}");
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "out_of_scope",
        "an unindexed note in a left-out folder must be refused for the reason it \
         would have got with an index record: {reply}"
    );
}

#[test]
fn a_real_client_that_names_no_connection_is_refused_with_no_grant() {
    // No `MYNE_MCP_CONNECTION`: the shim sends `unnamed-client`, the vault holds
    // a grant for a DIFFERENT name, and the call is refused rather than treated
    // as the owner. This is the acceptance criterion that keeps a hand-configured
    // client from arriving with the user's own authority.
    let mut fixture = Fixture::new(&[OUT_OF_SCOPE_FOLDER]);
    fixture.open_door();
    let mut session = Session::spawn(fixture.home.path(), None);

    let reply = session.call(1, "note_search", json!({ "query": "alpha" }));
    assert_eq!(reply["result"]["isError"], true, "reply: {reply}");
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "no_grant",
        "reply: {reply}"
    );
    let sentence = reply["result"]["content"][0]["text"]
        .as_str()
        .expect("a refusal carries its sentence");
    assert!(
        sentence.contains("Myne"),
        "the sentence a human reads must name the product: {sentence}"
    );

    // A name that was never approved is the same answer, not a different one.
    drop(session);
    let mut session = Session::spawn(fixture.home.path(), Some("some-other-client"));
    let reply = session.call(2, "vault_state", json!({}));
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "no_grant",
        "reply: {reply}"
    );
}

#[test]
fn a_call_made_while_the_vault_is_locked_answers_vault_locked_and_an_unlock_resumes_the_session() {
    let mut fixture = Fixture::new(&[OUT_OF_SCOPE_FOLDER]);
    fixture.open_door();
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    // Unlocked first, so the locked answer below cannot be an artifact of a door
    // that never worked.
    let reply = session.call(1, "vault_state", json!({}));
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");

    // Two synthetic readings of the state's own clock, far enough apart that a
    // reset anywhere between them changes the answer. The FIRST reading claims
    // the state's activity origin and returns 0, so the gap is what the second
    // one must reproduce — an assertion built as "before == after" cannot fail
    // here, because both would be 0 whatever happened in between.
    let idle_before = fixture.state.idle_millis(1_000_000);

    // Lock the vault underneath the live session. The door's own socket would be
    // torn down by the lifecycle supervisor within a tick; here the socket stays
    // bound so the DOOR's lock arm is what answers, which is the narrower case.
    block_on(async { fixture.state.take(test_vault_id()).await });

    let reply = session.call(2, "vault_state", json!({}));
    assert_eq!(reply["result"]["isError"], true, "reply: {reply}");
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "vault_locked",
        "reply: {reply}"
    );

    // A6: the call must not have reset the auto-lock idle clock. `report_activity`
    // is the only sink that resets it, and nothing on this path calls it — the
    // CLI door's threat-model bullet states this as a guarantee, so it is
    // asserted rather than assumed. The idle time is expected to have grown by
    // EXACTLY the synthetic gap: any activity record between the two readings
    // would make it smaller, and a record at or after the second reading makes
    // it zero.
    assert_eq!(
        fixture.state.idle_millis(2_000_000),
        idle_before + 1_000_000,
        "an MCP call must never reset the auto-lock idle clock"
    );

    // Unlock, on the SAME client connection: the session survives, which is the
    // client-side half of lock survival (the shim never recon­nects).
    block_on(async {
        fixture
            .state
            .set_unlocked(test_vault_id(), fixture_unlocked_with_keys(0x71, 0x72, 4))
            .await
    });
    let reply = session.call(3, "note_search", json!({ "query": "alpha" }));
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");
    assert_eq!(
        reply["result"]["structuredContent"]["items"][0]["noteId"],
        fixture.in_scope.as_str()
    );
}

#[test]
fn a_malformed_call_is_answered_with_invalid_request() {
    // The shim refuses a non-object `arguments` itself, so these frames come
    // from a direct client: the DOOR's own malformed answer is what is under
    // test. A field the tool does not know, a missing required field and a
    // non-object arguments value are all refused as malformed rather than
    // silently accepted with the unknown field ignored (`deny_unknown_fields`).
    let mut fixture = Fixture::new(&[OUT_OF_SCOPE_FOLDER]);
    fixture.open_door();

    for body in [
        // A scope field smuggled into the arguments: there is no field for it,
        // and inventing one must not be tolerated.
        json!({
            "cmd": "mcp_call",
            "connection": CONNECTION,
            "tool": "note_search",
            "arguments": { "query": "alpha", "scope": [format!("{OUT_OF_SCOPE_FOLDER}/")] },
        }),
        // A missing required argument.
        json!({
            "cmd": "mcp_call",
            "connection": CONNECTION,
            "tool": "note_search",
            "arguments": {},
        }),
        // A verb this build does not implement, as `note_delete`: a name a newer shim
        // could plausibly send and neither the catalog nor the dispatch table carries.
        // This row used `note_set_field` while that verb was advertised and unserved,
        // which would now answer `invalid_request` for a missing argument and exercise
        // nothing about version skew — the one answer this row exists for.
        json!({
            "cmd": "mcp_call",
            "connection": CONNECTION,
            "tool": "note_delete",
            "arguments": { "note_id": "x" },
        }),
        // A WRITE verb this build does implement, missing its required fields:
        // malformed, not version skew. The two are different answers, and a test
        // that only carried the unimplemented verb could not tell them apart.
        json!({
            "cmd": "mcp_call",
            "connection": CONNECTION,
            "tool": "note_create",
            "arguments": { "body": "x" },
        }),
    ] {
        let body = serde_json::to_vec(&body).expect("request encodes");
        let reply = ask_door(&fixture.app_data, &body);
        assert_eq!(reply["ok"], false, "accepted {body:?}");
        assert_eq!(reply["error"]["kind"], "invalid_request", "reply: {reply}");
    }

    // And a frame with no `connection` at all never reaches a grant lookup.
    let reply = ask_door(
        &fixture.app_data,
        br#"{"cmd":"mcp_call","tool":"vault_state","arguments":{}}"#,
    );
    assert_eq!(reply["error"]["kind"], "invalid_request", "reply: {reply}");
}

#[test]
fn a_refused_call_still_costs_a_rate_limiter_token() {
    // The acceptance criterion that is easiest to lose: the limiter is checked
    // BEFORE dispatch, so a call the host then refuses has already been counted.
    // A one-token budget makes that observable: if the refusal had been free, the
    // second request would be served.
    let mut fixture = Fixture::new(&[OUT_OF_SCOPE_FOLDER]);
    fixture.open_door_with(Arc::new(SharedRateLimiter::new(1, Duration::from_secs(60))));

    let refused = ask_door(
        &fixture.app_data,
        br#"{"cmd":"mcp_call","connection":"never-approved","tool":"note_search","arguments":{"query":"alpha"}}"#,
    );
    assert_eq!(refused["error"]["kind"], "no_grant", "reply: {refused}");

    let throttled = ask_door(&fixture.app_data, br#"{"cmd":"list"}"#);
    assert_eq!(
        throttled["error"]["kind"], "rate_limited",
        "a refused call must consume the token it was let through on: {throttled}"
    );
    assert_eq!(throttled["error"]["retryAfterSeconds"], 60);
}

#[test]
fn a_full_search_round_trip_never_touches_the_auto_lock_idle_clock() {
    // The same invariant as the locked test, on the served path: a call that
    // succeeds must not look like user activity to the auto-lock timer either.
    // A background agent polling a tool would otherwise hold the vault open
    // forever, which is the A6 line the CLI door is careful not to cross.
    let mut fixture = Fixture::new(&[OUT_OF_SCOPE_FOLDER]);
    fixture.open_door();
    let idle_before = fixture.state.idle_millis(1_000_000);

    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));
    let reply = session.call(1, "note_search", json!({ "query": "alpha" }));
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");

    // See the locked test for why the second reading is LATER rather than
    // equal: an equal reading cannot fail once the origin is claimed.
    assert_eq!(
        fixture.state.idle_millis(2_000_000),
        idle_before + 1_000_000,
        "a served MCP call must never reset the auto-lock idle clock"
    );
}

#[test]
fn a_served_call_stamps_the_connections_last_use() {
    // The Settings row's "last used" is written on the door's own call path and
    // nowhere else, so this is the only place the end-to-end claim can be made.
    // Without it the row would report "not used since it was approved" about a
    // client that is working, which is the failure the stamp exists to prevent.
    let mut fixture = Fixture::new(&[OUT_OF_SCOPE_FOLDER]);
    fixture.open_door();
    assert_eq!(
        fixture.stamped_last_used(),
        Some(None),
        "an approved connection starts with no stamp"
    );

    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));
    let reply = session.call(1, "note_search", json!({ "query": "alpha" }));
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");

    // The reply is written after the arm returns, and the arm awaits the stamp,
    // so the value is on disk before this reads it.
    assert!(
        matches!(fixture.stamped_last_used(), Some(Some(_))),
        "a served call must stamp the connection's last use"
    );
}

// ── the write half: a real create, a real append, a real restore point ─────

/// The `.myn` bytes of one note, as they are on disk right now.
///
/// Reading the blob rather than the plaintext is deliberate: a snapshot is a copy
/// of THIS, so "the restore returned the prior bytes" is a claim about bytes and
/// only the file can answer it.
fn note_blob(fixture: &Fixture, note_id: &str) -> Vec<u8> {
    let root = myne_core::paths::vault_root_for_id_from_base(&fixture.app_data, test_vault_id());
    std::fs::read(root.join("notes").join(format!("{note_id}.myn"))).expect("read the note blob")
}

/// Every note id in the vault, so a test can assert that NOTHING was written
/// rather than only that one id is unchanged.
fn note_ids(fixture: &Fixture) -> Vec<String> {
    let root = myne_core::paths::vault_root_for_id_from_base(&fixture.app_data, test_vault_id());
    let mut ids: Vec<String> = std::fs::read_dir(root.join("notes"))
        .expect("list the notes dir")
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            let name = path.file_name()?.to_str()?.to_string();
            name.strip_suffix(".myn").map(str::to_string)
        })
        .collect();
    ids.sort();
    ids
}

/// The queued proposals in the stored prefs, as the review card reads them.
fn queued_writes(fixture: &Fixture) -> Vec<protocol::McpWriteRequest> {
    let root = myne_core::paths::vault_root_for_id_from_base(&fixture.app_data, test_vault_id());
    block_on(myne_core::plugins::prefs::commands::prefs_read_with_dir(
        &root,
        &fixture.state,
        &StdVaultIo,
    ))
    .expect("read the stored prefs")
    .mcp_write_requests
}

#[test]
fn a_real_client_creates_a_note_inside_the_write_grant_and_reads_it_back() {
    // The whole point of the write grant: a folder named for writing accepts a
    // note, and the caller gets the id back so it can read what it wrote.
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    fixture.open_door();
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    let reply = session.call(
        1,
        "note_create",
        json!({
            "folder": format!("{IN_SCOPE_FOLDER}/"),
            "title": "Written by a client",
            "body": "Paragraph one.",
        }),
    );
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");
    let note_id = reply["result"]["structuredContent"]["noteId"]
        .as_str()
        .expect("a create answers with the new note's id")
        .to_string();
    assert!(
        note_ids(&fixture).contains(&note_id),
        "the note must exist on disk: {note_id}"
    );
    // **Nothing indexes it, and that is the point.** This test used to hand-feed
    // `VaultIndicesState` with the note's record, on the stated belief that "the
    // notes plugin owns it and upserts on create". It does not: the WebView is the
    // only writer, through `vault_indices_apply`, so the hand-feed simulated
    // something the app never does — and it is exactly what hid the bug where a
    // created note was readable by nobody (myne-md/myne#1230). The fallback under
    // test reads the note's own bytes when the index has no record.
    assert!(
        !fixture.indices.snapshot().contains_key(&note_id),
        "premise: no record is written for a note the door created"
    );

    // Read it back through the door, which is the claim the caller cares about.
    let reply = session.call(2, "note_read", json!({ "note_id": note_id }));
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");
    let body = reply["result"]["structuredContent"]["body"]
        .as_str()
        .expect("a read answers with the body");
    assert!(body.contains("Written by a client"), "{body}");
    assert!(body.contains("Paragraph one."), "{body}");
    assert!(
        body.contains(&format!("folder: {IN_SCOPE_FOLDER}/")),
        "{body}"
    );

    // And the sequence continues: an append needs the note's current bytes, so it
    // needs the same lookup that the read did. A write surface whose verbs only
    // work on notes somebody had already opened is not a write surface.
    let appended = session.call(
        3,
        "note_append",
        json!({ "note_id": note_id, "markdown": "Paragraph two." }),
    );
    assert_eq!(appended["result"]["isError"], false, "reply: {appended}");
    let reply = session.call(4, "note_read", json!({ "note_id": note_id }));
    let body = reply["result"]["structuredContent"]["body"]
        .as_str()
        .expect("a read answers with the body");
    assert!(
        body.contains("Paragraph two."),
        "the append did not land: {body}"
    );
}

/// A note id, a view id and a field name are all `String`, so the compiler cannot
/// see a swap between them. The door drives the real adapter over a vault holding an
/// approved view and reads the value back off disk, which is the only shape that can
/// tell a swapped pair from a working write.
#[test]
fn a_real_client_writes_a_field_through_the_view_that_authorises_it() {
    const VIEW_ID: &str = "v-status-board";
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    save_and_approve_status_view(&fixture, VIEW_ID);

    fixture.open_door();
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    // A field the view declares is written, and the answer names the note, the field
    // and the folder.
    let reply = session.call(
        1,
        "note_set_field",
        json!({
            "note_id": fixture.in_scope.as_str(),
            "view_id": VIEW_ID,
            "field": "status",
            "value": "done",
        }),
    );
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");
    let structured = &reply["result"]["structuredContent"];
    assert_eq!(structured["noteId"], fixture.in_scope.as_str(), "{reply}");
    assert_eq!(structured["field"], "status", "{reply}");
    // The canonical (lower-cased) folder key: the answer names where the write
    // landed rather than echoing the caller's spelling.
    assert_eq!(
        structured["folder"],
        format!("{}/", IN_SCOPE_FOLDER.to_lowercase()),
        "{reply}"
    );

    // Off disk: `status: done`, not the `done: status` a swap would have written.
    let reply = session.call(
        2,
        "note_read",
        json!({ "note_id": fixture.in_scope.as_str() }),
    );
    let body = reply["result"]["structuredContent"]["body"]
        .as_str()
        .expect("the note reads back");
    assert!(
        body.contains("status: done"),
        "the field write did not land: {body}"
    );
    assert!(
        !body.contains("done: status"),
        "the field and the value were swapped: {body}"
    );

    // A field the view does not declare is refused, and the refusal is the one
    // the catalog names.
    let reply = session.call(
        3,
        "note_set_field",
        json!({
            "note_id": fixture.in_scope.as_str(),
            "view_id": VIEW_ID,
            "field": "rating",
            "value": "5",
        }),
    );
    assert_eq!(reply["result"]["isError"], true, "reply: {reply}");
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "field_not_writable",
        "reply: {reply}"
    );

    // Nothing was written by the refused call.
    let reply = session.call(
        4,
        "note_read",
        json!({ "note_id": fixture.in_scope.as_str() }),
    );
    let body = reply["result"]["structuredContent"]["body"]
        .as_str()
        .expect("the note reads back");
    assert!(
        !body.contains("rating"),
        "a refused write must not land: {body}"
    );
}

#[test]
fn a_create_outside_the_write_grant_is_queued_and_nothing_is_written() {
    // A folder the connection can READ but was not given for writing. The client
    // is told `write_queued_for_review`, the person gets a row, and the vault is
    // byte-identical afterwards.
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    fixture.open_door();
    let before = note_ids(&fixture);
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    let reply = session.call(
        1,
        "note_create",
        json!({
            "folder": "Elsewhere/",
            "title": "Not written",
            "body": "Nothing here.",
        }),
    );
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "write_queued_for_review",
        "reply: {reply}"
    );
    assert_eq!(
        note_ids(&fixture),
        before,
        "a queued proposal must not create a note"
    );
    let queued = queued_writes(&fixture);
    assert_eq!(queued.len(), 1, "{queued:?}");
    assert_eq!(queued[0].connection, CONNECTION);
    assert_eq!(queued[0].folder, "elsewhere/");
    assert_eq!(queued[0].verb, "note_create");
    // The summary is what the person reads to decide, so it carries the title.
    assert!(queued[0].summary.contains("Not written"), "{queued:?}");

    // And a SECOND attempt at the same verb in the same folder costs no extra row:
    // a retry loop is the case the card has to survive.
    let reply = session.call(
        2,
        "note_create",
        json!({ "folder": "Elsewhere/", "title": "Again", "body": "x" }),
    );
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "write_queued_for_review",
        "reply: {reply}"
    );
    assert_eq!(queued_writes(&fixture).len(), 1);
}

#[test]
fn a_search_into_a_folder_outside_the_grant_is_queued_as_a_read_request() {
    let mut fixture = Fixture::new(&[OUT_OF_SCOPE_FOLDER]);
    fixture.open_door();
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    let reply = session.call(
        1,
        "note_search",
        json!({ "query": "secret", "folder": OUT_OF_SCOPE_FOLDER }),
    );
    assert_eq!(reply["result"]["isError"], true, "reply: {reply}");
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "out_of_scope_folder",
        "reply: {reply}"
    );

    let queued = queued_writes(&fixture);
    assert_eq!(queued.len(), 1, "{queued:?}");
    assert_eq!(queued[0].connection, CONNECTION);
    assert_eq!(queued[0].folder, "private/");
    assert_eq!(queued[0].verb, "note_search");
    assert_eq!(queued[0].kind, protocol::McpRequestKind::Read);

    let reply = session.call(
        2,
        "note_create",
        json!({ "folder": OUT_OF_SCOPE_FOLDER, "title": "x", "body": "y" }),
    );
    assert_eq!(reply["result"]["isError"], true, "reply: {reply}");
    assert_eq!(
        queued_writes(&fixture).len(),
        1,
        "a refused write must not add a read card"
    );
}

#[test]
fn a_served_read_charges_the_process_budget() {
    let mut fixture = Fixture::new(&[OUT_OF_SCOPE_FOLDER]);
    fixture.open_door();
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    let reply = session.call(
        1,
        "note_read",
        json!({ "note_id": fixture.in_scope.as_str() }),
    );
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");

    let left = myne_core::plugins::mcp::budget::process_ledger()
        .lock()
        .expect("the budget ledger is not poisoned")
        .remaining(CONNECTION, 0);
    assert!(
        left < myne_core::plugins::mcp::budget::NOTES_PER_WINDOW,
        "a served note_read must charge the process ledger, got {left} of {0}",
        myne_core::plugins::mcp::budget::NOTES_PER_WINDOW
    );
}

#[test]
fn an_append_takes_a_restore_point_and_the_restore_returns_the_prior_bytes() {
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    fixture.open_door();
    // The PLAINTEXT is what a restore is compared against, not the ciphertext: the
    // restore re-encodes the snapshot under a fresh content nonce (the snapshot IS
    // the old sealed blob, and reusing its nonce would encrypt two plaintexts under
    // one key+nonce pair), so identical bytes would be a nonce reuse rather than a
    // correct restore.
    let before = block_on(myne_core::plugins::notes::commands::note_read_from_host(
        &*fixture.host,
        &fixture.state,
        fixture.in_scope.clone(),
        &StdVaultIo,
    ))
    .expect("read the note before the append");
    let blob_before = note_blob(&fixture, &fixture.in_scope);
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    let reply = session.call(
        1,
        "note_append",
        json!({
            "note_id": fixture.in_scope.as_str(),
            "markdown": "Appended by a client.",
        }),
    );
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");
    let appended = reply["result"]["structuredContent"]["appendedBytes"]
        .as_u64()
        .expect("an append reports the bytes it added");
    assert!(appended > 0, "reply: {reply}");
    assert_ne!(
        note_blob(&fixture, &fixture.in_scope),
        blob_before,
        "the append must have changed the blob"
    );

    // The restore point: exactly one snapshot for this note, and restoring it
    // returns the prior bytes byte for byte.
    let snapshots = block_on(
        myne_core::plugins::snapshots::commands::snapshot_list_from_host(
            &*fixture.host,
            &fixture.state,
            &StdVaultIo,
            fixture.in_scope.clone(),
        ),
    )
    .expect("list the note's snapshots");
    assert_eq!(
        snapshots.len(),
        1,
        "an external append must leave exactly one restore point"
    );
    block_on(
        myne_core::plugins::snapshots::commands::snapshot_restore_from_host(
            &*fixture.host,
            &fixture.state,
            &fixture.hooks,
            fixture.in_scope.clone(),
            snapshots[0].snapshot_uuid.clone(),
            &StdVaultIo,
            Some(&*fixture.registry),
        ),
    )
    .expect("restore the snapshot");
    let restored = block_on(myne_core::plugins::notes::commands::note_read_from_host(
        &*fixture.host,
        &fixture.state,
        fixture.in_scope.clone(),
        &StdVaultIo,
    ))
    .expect("read the note after the restore");
    assert_eq!(
        restored, before,
        "restore after an append must return the note to its prior text, byte for byte"
    );
}

#[test]
fn a_restore_point_that_cannot_be_taken_blocks_the_append() {
    // Injected the only way a snapshot can fail on a real disk: the `snapshots/`
    // path is a FILE, so the directory cannot be created and the capture reports
    // `Failed`. The append must then be refused and the note left alone, asserted
    // by reading the blob rather than only by trusting the reply.
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    let root = myne_core::paths::vault_root_for_id_from_base(&fixture.app_data, test_vault_id());
    std::fs::write(root.join("snapshots"), b"not a directory").expect("occupy the snapshots path");
    fixture.open_door();
    let before = note_blob(&fixture, &fixture.in_scope);
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    let reply = session.call(
        1,
        "note_append",
        json!({
            "note_id": fixture.in_scope.as_str(),
            "markdown": "This must not land.",
        }),
    );
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "restore_point_failed",
        "reply: {reply}"
    );
    assert_eq!(
        note_blob(&fixture, &fixture.in_scope),
        before,
        "a write whose restore point failed must not have changed a byte"
    );
}

#[test]
fn a_write_loop_is_throttled_by_the_same_limiter_as_a_read() {
    // Task 14's last criterion, and the one whose absence would be invisible: a
    // client that appends in a loop is a write amplifier, and the budget it spends
    // is the SAME one every other door request spends because the limiter is
    // checked before dispatch, not per verb. A one-token budget makes that
    // observable: the first write lands and the second answers `rate_limited`.
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    fixture.open_door_with(Arc::new(SharedRateLimiter::new(1, Duration::from_secs(60))));
    let note_id = fixture.in_scope.clone();

    let first = ask_door(
        &fixture.app_data,
        serde_json::to_vec(&json!({
            "cmd": "mcp_call",
            "connection": CONNECTION,
            "tool": "note_append",
            "arguments": { "note_id": note_id, "markdown": "First." },
        }))
        .expect("request encodes")
        .as_slice(),
    );
    assert_eq!(first["ok"], true, "reply: {first}");

    // The refusal comes from the door's own envelope, before the host is asked, so
    // it is the `rate_limited` kind rather than any MCP reason: the tool layer is
    // never reached, which is the whole point of counting there.
    let second = ask_door(
        &fixture.app_data,
        serde_json::to_vec(&json!({
            "cmd": "mcp_call",
            "connection": CONNECTION,
            "tool": "note_append",
            "arguments": { "note_id": fixture.in_scope.as_str(), "markdown": "Second." },
        }))
        .expect("request encodes")
        .as_slice(),
    );
    assert_eq!(second["ok"], false, "reply: {second}");
    assert_eq!(second["error"]["kind"], "rate_limited", "reply: {second}");
    assert_eq!(second["error"]["retryAfterSeconds"], 60);
}

// ── the five write verbs, each one proved from the vault ───────────────────
//
// myne-md/myne#86. Every applied case below is proved by READING THE NOTE BACK, not
// by the verb's own reply:
//
//   note_create     a_real_client_creates_a_note_inside_the_write_grant_and_reads_it_back
//                   refusal: a_create_outside_the_write_grant_is_queued_and_nothing_is_written
//   note_append     an_append_takes_a_restore_point_and_the_restore_returns_the_prior_bytes
//                   refusal: a_restore_point_that_cannot_be_taken_blocks_the_append
//   note_set_field  a_real_client_writes_a_field_through_the_view_that_authorises_it
//   note_edit       all_five_write_verbs_are_proved_by_reading_the_vault_back
//                   refusal: an_edit_outside_the_write_grant_is_queued_and_not_written
//   note_move       a_real_client_moves_a_note_into_a_granted_folder_and_reads_the_path_back
//                   refusal: a_move_the_grant_does_not_cover_is_queued_and_takes_no_restore_point
//
// The scope rules and the switch-off list have their own tests below.

/// A third folder: readable (the grant is a deny list), named for writing only by
/// the tests that want a move to land there. It never exists on disk: a move writes
/// the destination into the note's frontmatter, so the note is what creates it.
const ARCHIVE_FOLDER: &str = "Archive";

/// The note's plaintext, through the app's OWN read command.
///
/// Deliberately not `note_read`: that goes back through the tool layer that answered
/// the write, and a check sharing a code path with its subject can agree with a bug.
fn note_plaintext(fixture: &Fixture, note_id: &str) -> String {
    block_on(myne_core::plugins::notes::commands::note_read_from_host(
        &*fixture.host,
        &fixture.state,
        note_id.to_string(),
        &StdVaultIo,
    ))
    .expect("read the note out of the vault")
}

/// How many restore points the vault holds for one note right now.
fn snapshot_count(fixture: &Fixture, note_id: &str) -> usize {
    block_on(
        myne_core::plugins::snapshots::commands::snapshot_list_from_host(
            &*fixture.host,
            &fixture.state,
            &StdVaultIo,
            note_id.to_string(),
        ),
    )
    .expect("list the note's snapshots")
    .len()
}

/// Every file in the vault's `snapshots/` directory, by name and by bytes.
///
/// A refusal must leave the restore-point store EXACTLY as it found it, and a count
/// cannot say that: a snapshot written and then pruned, or a name reused, would pass
/// a count and still have changed the directory. This is the store the person's undo
/// list is built from, so it is the thing to compare.
fn snapshot_dir_bytes(fixture: &Fixture) -> Vec<(String, Vec<u8>)> {
    let root = myne_core::paths::vault_root_for_id_from_base(&fixture.app_data, test_vault_id());
    let Ok(entries) = std::fs::read_dir(root.join("snapshots")) else {
        // No directory is the state a vault with no restore points is in, which is
        // the shape every refusal below must leave behind.
        return Vec::new();
    };
    let mut files: Vec<(String, Vec<u8>)> = entries
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            if !path.is_file() {
                return None;
            }
            Some((
                path.file_name()?.to_str()?.to_string(),
                std::fs::read(&path).ok()?,
            ))
        })
        .collect();
    files.sort();
    files
}

/// One `mcp_call` through the door's own wire, for a test that needs no client.
///
/// A refusal's outcome is the door's `{"ok":false,"error":{"kind":...}}` envelope
/// ([`super::dispatch`]), so a test can read the closed reason without the shim. Used
/// by the refusals below because what they assert is the VAULT's state afterwards,
/// which no client can see: a test that cannot run without the sidecar binary is a
/// test that does not run.
fn call_door(fixture: &Fixture, tool: &str, arguments: Value) -> Value {
    let body = serde_json::to_vec(&json!({
        "cmd": "mcp_call",
        "connection": CONNECTION,
        "tool": tool,
        "arguments": arguments,
    }))
    .expect("request encodes");
    ask_door(&fixture.app_data, &body)
}

/// A note written by the app's own create path, for the tests that need one in a
/// folder the fixture does not seed.
fn create_note_in(fixture: &Fixture, folder: &str, body: &str) -> String {
    let notes_dir = myne_core::paths::notes_dir_under(
        &myne_core::paths::vault_root_for_id_from_base(&fixture.app_data, test_vault_id()),
    )
    .expect("notes dir");
    block_on(note_create_with_dir(
        notes_dir,
        &fixture.state,
        format!("---\nfolder: {folder}/\n---\n{body}"),
        &StdVaultIo,
        &*fixture.host,
    ))
    .expect("create the note")
}

/// Save and approve a table view declaring `status` writable, through the commands
/// the settings screen calls: the approval is what a field write checks.
fn save_and_approve_status_view(fixture: &Fixture, view_id: &str) {
    let view = SavedView {
        id: view_id.to_string(),
        name: "Status board".to_string(),
        view_type: ViewType::Table,
        filters: FilterNode::All,
        sort: None,
        group_by: None,
        columns: vec!["status".to_string()],
        card_size: None,
        image: None,
        image_aspect_ratio: None,
        version: Some(1),
        write_fields: vec!["status".to_string()],
        lanes: Vec::new(),
        template: None,
    };
    let hooks: myne_core::hooks::Hooks = fixture.hooks.clone();
    block_on(async {
        upsert_saved_view_from_host(
            &*fixture.host,
            &fixture.state,
            &hooks,
            view.clone(),
            &StdVaultIo,
        )
        .await
        .expect("save the view");
        set_view_approval_from_host(
            &*fixture.host,
            &fixture.state,
            &hooks,
            ViewApproval {
                view_id: view_id.to_string(),
                version: view.version,
                definition: None,
            },
            &StdVaultIo,
        )
        .await
        .expect("approve the view this device just saved");
    });
}

/// One row of the read-back table.
struct WriteRow {
    /// The verb, as a client sends it.
    tool: &'static str,
    /// Arguments, built from the note the earlier rows left behind. A row that
    /// CREATES ignores the id, because that row's answer is where the id comes from.
    arguments: fn(&str) -> Value,
    /// What the note's plaintext must contain once the row has run.
    expect: &'static [&'static str],
    /// What it must no longer contain.
    absent: &'static [&'static str],
}

#[test]
fn all_five_write_verbs_are_proved_by_reading_the_vault_back() {
    const VIEW_ID: &str = "v-read-back";
    let mut fixture =
        Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER, ARCHIVE_FOLDER]);
    save_and_approve_status_view(&fixture, VIEW_ID);
    fixture.open_door();
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    // One note, five writes, in the order a client would make them, so each read-back
    // checks the state the row before it left: an append-then-edit collision shows.
    let rows = [
        WriteRow {
            tool: "note_create",
            arguments: |_| {
                json!({
                    "folder": format!("{IN_SCOPE_FOLDER}/"),
                    "title": "Read back",
                    "body": "The original sentence.",
                })
            },
            expect: &["Read back", "The original sentence.", "folder: Projects/"],
            absent: &[],
        },
        WriteRow {
            tool: "note_append",
            arguments: |note_id| json!({ "note_id": note_id, "markdown": "An appended sentence." }),
            expect: &["An appended sentence."],
            absent: &[],
        },
        WriteRow {
            tool: "note_set_field",
            arguments: |note_id| json!({ "note_id": note_id, "view_id": VIEW_ID, "field": "status", "value": "done" }),
            expect: &["status: done"],
            absent: &["done: status"],
        },
        WriteRow {
            tool: "note_edit",
            arguments: |note_id| {
                json!({
                    "note_id": note_id,
                    "source": "The original sentence.",
                    "replacement": "The corrected sentence.",
                })
            },
            expect: &["The corrected sentence."],
            absent: &["The original sentence."],
        },
        WriteRow {
            tool: "note_move",
            arguments: |note_id| json!({ "note_id": note_id, "folder": format!("{ARCHIVE_FOLDER}/") }),
            expect: &["folder: Archive"],
            absent: &["folder: Projects"],
        },
    ];

    let mut note_id = String::new();
    for (index, row) in rows.iter().enumerate() {
        let reply = session.call(index as u64 + 1, row.tool, (row.arguments)(&note_id));
        assert_eq!(
            reply["result"]["isError"], false,
            "{} must be served: {reply}",
            row.tool
        );
        if note_id.is_empty() {
            note_id = reply["result"]["structuredContent"]["noteId"]
                .as_str()
                .unwrap_or_else(|| panic!("{} must answer with the note id: {reply}", row.tool))
                .to_string();
        }
        // The read-back, from the vault and not from the reply above.
        let text = note_plaintext(&fixture, &note_id);
        for needle in row.expect {
            assert!(
                text.contains(needle),
                "{} did not land: {needle:?} is not in {text:?}",
                row.tool
            );
        }
        for needle in row.absent {
            assert!(
                !text.contains(needle),
                "{} left {needle:?} in the note: {text:?}",
                row.tool
            );
        }
    }

    // Every verb that changed an EXISTING note took exactly ONE restore point, and
    // `note_create` is the one that could not: a create's prior state is the note's
    // absence, and a snapshot copies an existing blob. Four writes over one note, four
    // snapshots: the field write's own host-side snapshot coalesces into the forced one
    // the verb took, which is why the number is four and not five.
    assert_eq!(
        snapshot_count(&fixture, &note_id),
        4,
        "append, set_field, edit and move each owe this note exactly one restore point"
    );
}

#[test]
fn a_real_client_edits_one_passage_and_the_note_shows_it() {
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    fixture.open_door();
    let blob_before = note_blob(&fixture, &fixture.in_scope);
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    let replacement = "The corrected quarterly report.";
    let source = "The quarterly alpha report.";
    let reply = session.call(
        1,
        "note_edit",
        json!({
            "note_id": fixture.in_scope.as_str(),
            "source": source,
            "replacement": replacement,
        }),
    );
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");
    let structured = &reply["result"]["structuredContent"];
    assert_eq!(structured["noteId"], fixture.in_scope.as_str(), "{reply}");
    // The canonical folder key, as every write verb reports it.
    assert_eq!(structured["folder"], "projects/", "{reply}");
    assert_eq!(
        structured["addedBytes"].as_u64(),
        Some((replacement.len() - source.len()) as u64),
        "the answer must report what the replacement did to the note's size: {reply}"
    );
    assert_ne!(
        note_blob(&fixture, &fixture.in_scope),
        blob_before,
        "an applied edit must have changed the blob"
    );
    assert_eq!(
        snapshot_count(&fixture, &fixture.in_scope),
        1,
        "an applied edit must leave one restore point"
    );

    // Read back through the door this time: the client's own view of what it wrote.
    let reply = session.call(
        2,
        "note_read",
        json!({ "note_id": fixture.in_scope.as_str() }),
    );
    let body = reply["result"]["structuredContent"]["body"]
        .as_str()
        .expect("the note reads back");
    assert!(body.contains(replacement), "the edit did not land: {body}");
    assert!(!body.contains(source), "the source text survived: {body}");
    // An edit may not move the note, and the folder line is how that is checked.
    assert!(
        body.contains(&format!("folder: {IN_SCOPE_FOLDER}/")),
        "an edit must leave the note where it was: {body}"
    );
}

#[test]
fn an_edit_outside_the_write_grant_is_queued_and_not_written() {
    // The folder is readable and was not granted for writing, and the anchor is real,
    // so the grant is the only reason left for the refusal.
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    let archived = create_note_in(&fixture, ARCHIVE_FOLDER, "A sentence in the archive.");
    fixture.open_door();
    let blob_before = note_blob(&fixture, &archived);
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    let reply = session.call(
        1,
        "note_edit",
        json!({
            "note_id": archived.as_str(),
            "source": "A sentence in the archive.",
            "replacement": "A sentence that must not land.",
        }),
    );
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "write_queued_for_review",
        "reply: {reply}"
    );

    // The contract a queued write owes the client and the person: a proposal naming
    // the folder, the verb and one line of what it wanted, and no bytes changed.
    let queued = queued_writes(&fixture);
    assert_eq!(queued.len(), 1, "{queued:?}");
    assert_eq!(queued[0].connection, CONNECTION);
    assert_eq!(queued[0].verb, "note_edit");
    assert_eq!(queued[0].folder, "archive/");
    assert_eq!(queued[0].kind, protocol::McpRequestKind::Write);
    assert!(
        queued[0].summary.contains("must not land"),
        "the card must show what the client wanted to write: {queued:?}"
    );
    assert_eq!(
        note_blob(&fixture, &archived),
        blob_before,
        "a queued edit must not have changed a byte"
    );
    // The restore point sits AFTER the write route, so a queued write costs none.
    assert_eq!(snapshot_count(&fixture, &archived), 0);
}

#[test]
fn a_real_client_moves_a_note_into_a_granted_folder_and_reads_the_path_back() {
    let mut fixture =
        Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER, ARCHIVE_FOLDER]);
    fixture.open_door();
    let blob_before = note_blob(&fixture, &fixture.in_scope);
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    let reply = session.call(
        1,
        "note_move",
        json!({
            "note_id": fixture.in_scope.as_str(),
            "folder": format!("{ARCHIVE_FOLDER}/"),
        }),
    );
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");
    let structured = &reply["result"]["structuredContent"];
    // The note keeps its id: a move is a path change, not a new note.
    assert_eq!(structured["noteId"], fixture.in_scope.as_str(), "{reply}");
    assert_eq!(structured["from"], "projects/", "{reply}");
    assert_eq!(structured["to"], "archive/", "{reply}");

    assert_ne!(
        note_blob(&fixture, &fixture.in_scope),
        blob_before,
        "an applied move must have changed the blob"
    );
    assert_eq!(
        snapshot_count(&fixture, &fixture.in_scope),
        1,
        "an applied move must leave one restore point"
    );

    // The path, read back from the note: the folder is a frontmatter line, so this is
    // the on-disk answer rather than the reply's `to` echoed back.
    let reply = session.call(
        2,
        "note_read",
        json!({ "note_id": fixture.in_scope.as_str() }),
    );
    let body = reply["result"]["structuredContent"]["body"]
        .as_str()
        .expect("the note reads back");
    assert!(
        body.contains(&format!("folder: {ARCHIVE_FOLDER}")),
        "the move did not reach the note: {body}"
    );
    assert!(
        !body.contains(&format!("folder: {IN_SCOPE_FOLDER}")),
        "the note still claims its old folder: {body}"
    );
    // And its text came with it, which a move that rewrote the frontmatter alone
    // would fail.
    assert!(body.contains("The quarterly alpha report."), "{body}");
}

#[test]
fn a_move_the_grant_does_not_cover_is_queued_and_takes_no_restore_point() {
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    fixture.open_door();
    let blob_before = note_blob(&fixture, &fixture.in_scope);
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    // A readable destination the grant does not name: a proposal for a person.
    let reply = session.call(
        1,
        "note_move",
        json!({ "note_id": fixture.in_scope.as_str(), "folder": "Elsewhere/" }),
    );
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "write_queued_for_review",
        "reply: {reply}"
    );
    let queued = queued_writes(&fixture);
    assert_eq!(queued.len(), 1, "{queued:?}");
    assert_eq!(queued[0].verb, "note_move");
    // The DESTINATION is the folder a person decides about; the source is already
    // inside the grant.
    assert_eq!(queued[0].folder, "elsewhere/");
    assert!(
        queued[0].summary.contains("Elsewhere"),
        "the card must say where the note would go: {queued:?}"
    );
    assert_eq!(note_blob(&fixture, &fixture.in_scope), blob_before);
    // The restore point is taken after the destination settles, so a move the grant
    // does not cover costs no snapshot.
    assert_eq!(snapshot_count(&fixture, &fixture.in_scope), 0);

    // The OTHER half of the gate: a move takes the note OUT of a folder, so the
    // SOURCE has to be writable too. This note is readable and was never granted.
    let archived = create_note_in(&fixture, ARCHIVE_FOLDER, "A sentence in the archive.");
    let reply = session.call(
        2,
        "note_move",
        json!({ "note_id": archived.as_str(), "folder": format!("{IN_SCOPE_FOLDER}/") }),
    );
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "write_queued_for_review",
        "a move out of a folder the grant does not cover must be queued: {reply}"
    );
    let queued = queued_writes(&fixture);
    assert_eq!(queued.len(), 2, "{queued:?}");
    // The queue is sorted rather than appended to, so the row is found by what it
    // names and not by position.
    let leaving_archive = queued
        .iter()
        .find(|row| row.folder == "archive/")
        .unwrap_or_else(|| panic!("no proposal names the folder the note would leave: {queued:?}"));
    assert_eq!(leaving_archive.verb, "note_move");
    assert!(
        leaving_archive.summary.contains("Projects"),
        "the card says where the note would go: {leaving_archive:?}"
    );

    // A destination the connection cannot READ is refused outright rather than queued:
    // there is nothing to review about a place the client cannot see.
    let reply = session.call(
        3,
        "note_move",
        json!({ "note_id": fixture.in_scope.as_str(), "folder": OUT_OF_SCOPE_FOLDER }),
    );
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "out_of_scope_folder",
        "reply: {reply}"
    );
    assert_eq!(
        queued_writes(&fixture).len(),
        2,
        "a refused move must not add a proposal"
    );
}

#[test]
fn the_write_grant_is_one_exact_folder_and_not_a_subtree() {
    // The write grant is an ALLOW list compared by exact key, so naming `Projects/`
    // says nothing about `Projects/2026/`. Unit-tested in `write_scope_test.rs`; this
    // is the only place the rule is driven against a vault.
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    fixture.open_door();
    let before = note_ids(&fixture);
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    // The exact granted folder: applied, and the note is on disk.
    let reply = session.call(
        1,
        "note_create",
        json!({ "folder": format!("{IN_SCOPE_FOLDER}/"), "title": "Exact", "body": "Inside." }),
    );
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");
    assert_eq!(note_ids(&fixture).len(), before.len() + 1);

    // A SUBfolder of the granted one: readable, and not writable. Queued, and the
    // vault gains nothing.
    let reply = session.call(
        2,
        "note_create",
        json!({ "folder": format!("{IN_SCOPE_FOLDER}/2026/"), "title": "Nested", "body": "No." }),
    );
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "write_queued_for_review",
        "a subfolder of a granted folder must be queued, not applied: {reply}"
    );
    let queued = queued_writes(&fixture);
    assert_eq!(queued.len(), 1, "{queued:?}");
    assert_eq!(queued[0].folder, "projects/2026/");
    assert_eq!(
        note_ids(&fixture).len(),
        before.len() + 1,
        "only the note created in the exact granted folder exists"
    );
}

#[test]
fn a_disabled_verb_is_refused_before_it_touches_the_vault() {
    // Two verbs switched off in the stored grant, as the connection tab writes them.
    let mut fixture = Fixture::with_grant(
        &[OUT_OF_SCOPE_FOLDER],
        &[IN_SCOPE_FOLDER],
        &["note_append", "note_edit"],
    );
    fixture.open_door();
    let before_ids = note_ids(&fixture);
    let before_blob = note_blob(&fixture, &fixture.in_scope);
    let before_snapshots = snapshot_dir_bytes(&fixture);
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    // An argument that would otherwise be perfectly valid: the note exists, its
    // folder is writable, the markdown is not empty. Only the switch refuses it.
    let reply = session.call(
        1,
        "note_append",
        json!({
            "note_id": fixture.in_scope.as_str(),
            "markdown": "This must not land.",
        }),
    );
    assert_eq!(reply["result"]["isError"], true, "reply: {reply}");
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "verb_disabled",
        "reply: {reply}"
    );

    // Byte-identical, not merely "the same note ids": a write that rewrote the note
    // in place would pass an id check.
    assert_eq!(
        note_blob(&fixture, &fixture.in_scope),
        before_blob,
        "a disabled verb must not have changed a byte"
    );
    assert_eq!(note_ids(&fixture), before_ids);
    // Refused rather than queued: a proposal would ask the person to grant something
    // they just switched off, and a disabled verb owes no restore point.
    assert_eq!(queued_writes(&fixture).len(), 0);
    assert_eq!(snapshot_dir_bytes(&fixture), before_snapshots);

    // Before any argument is ACTED ON, not merely before a byte is written: this edit
    // names a passage the note does not contain, which would be `anchor_not_found` if
    // the verb ran at all.
    let reply = session.call(
        2,
        "note_edit",
        json!({
            "note_id": fixture.in_scope.as_str(),
            "source": "a passage this note does not contain",
            "replacement": "x",
        }),
    );
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "verb_disabled",
        "reply: {reply}"
    );
    assert_eq!(note_blob(&fixture, &fixture.in_scope), before_blob);

    // And the switch is in the bytes the door reads, not only in the fixture's
    // intention: `vault_state` reports the stored list back to the client.
    let reply = session.call(3, "vault_state", json!({}));
    assert_eq!(
        reply["result"]["structuredContent"]["disabledVerbs"],
        json!(["note_append", "note_edit"]),
        "reply: {reply}"
    );
}

#[test]
fn an_edit_that_cannot_place_its_anchor_leaves_no_restore_point() {
    // `note_edit` used to take its restore point BEFORE resolving the anchor, so an
    // edit refused for an anchor that does not match still left a snapshot of a note
    // nobody changed. That costs the restore-point budget and puts an undo entry in
    // the history for a write that never happened, which is the one thing an
    // external write may not do. Both refusal shapes are here: the source occurs
    // zero times, and it occurs twice.
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    let repeated = create_note_in(&fixture, IN_SCOPE_FOLDER, "alpha and alpha.");
    fixture.open_door();
    let blob_before = note_blob(&fixture, &fixture.in_scope);
    let repeated_before = note_blob(&fixture, &repeated);
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    let reply = session.call(
        1,
        "note_edit",
        json!({
            "note_id": fixture.in_scope.as_str(),
            "source": "a passage this note does not contain",
            "replacement": "x",
        }),
    );
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "anchor_not_found",
        "reply: {reply}"
    );
    assert_eq!(note_blob(&fixture, &fixture.in_scope), blob_before);
    assert_eq!(
        snapshot_count(&fixture, &fixture.in_scope),
        0,
        "an edit refused for a missing anchor must not leave a restore point"
    );

    let reply = session.call(
        2,
        "note_edit",
        json!({ "note_id": repeated.as_str(), "source": "alpha", "replacement": "x" }),
    );
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "anchor_not_unique",
        "reply: {reply}"
    );
    assert_eq!(note_blob(&fixture, &repeated), repeated_before);
    assert_eq!(
        snapshot_count(&fixture, &repeated),
        0,
        "an edit refused for an ambiguous anchor must not leave a restore point"
    );

    // And the verb still works on the same note afterwards: the refusal cost nothing
    // but the refusal.
    let reply = session.call(
        3,
        "note_edit",
        json!({
            "note_id": fixture.in_scope.as_str(),
            "source": "The quarterly alpha report.",
            "replacement": "The corrected quarterly report.",
        }),
    );
    assert_eq!(reply["result"]["isError"], false, "reply: {reply}");
    assert_eq!(snapshot_count(&fixture, &fixture.in_scope), 1);
}

#[test]
fn a_write_gate_follows_the_note_and_not_a_stale_index_row() {
    // The index is the WebView's cache of each note's title, folder and liveness; the
    // note's own frontmatter is where the folder actually lives. A stale row must
    // never decide a write, in either direction: one direction lets a client write a
    // note that sits in a folder no grant covers, the other refuses a note that is
    // inside the grant.
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    // Frontmatter says `Archive/` (readable, not granted for writing); the stale row
    // says `Projects/`, which IS granted. A gate reading the row would authorize this.
    let archived = create_note_in(&fixture, ARCHIVE_FOLDER, "A sentence in the archive.");
    fixture.indices.apply(
        &archived,
        NoteRecord {
            title: Some("Stale".into()),
            folder: Some(format!("{IN_SCOPE_FOLDER}/")),
            ..Default::default()
        },
    );
    // Frontmatter says `Projects/` (granted); the stale row says `Private/`, which the
    // connection may not read. A gate reading the row would refuse this.
    let in_grant = create_note_in(&fixture, IN_SCOPE_FOLDER, "A sentence in projects.");
    fixture.indices.apply(
        &in_grant,
        NoteRecord {
            title: Some("Stale too".into()),
            folder: Some(format!("{OUT_OF_SCOPE_FOLDER}/")),
            ..Default::default()
        },
    );
    fixture.open_door();
    let archived_before = note_blob(&fixture, &archived);
    let mut session = Session::spawn(fixture.home.path(), Some(CONNECTION));

    let reply = session.call(
        1,
        "note_edit",
        json!({
            "note_id": archived.as_str(),
            "source": "A sentence in the archive.",
            "replacement": "A sentence that must not land.",
        }),
    );
    assert_eq!(
        reply["result"]["structuredContent"]["reason"], "write_queued_for_review",
        "a stale row inside the grant must not authorize a write to a note outside it: \
         {reply}"
    );
    assert_eq!(
        note_blob(&fixture, &archived),
        archived_before,
        "the refused edit must not have changed a byte"
    );
    assert_eq!(queued_writes(&fixture)[0].folder, "archive/");

    let reply = session.call(
        2,
        "note_edit",
        json!({
            "note_id": in_grant.as_str(),
            "source": "A sentence in projects.",
            "replacement": "The corrected sentence.",
        }),
    );
    assert_eq!(
        reply["result"]["isError"], false,
        "a stale row naming an excluded folder must not refuse a note that is inside \
         the grant: {reply}"
    );
    let text = note_plaintext(&fixture, &in_grant);
    assert!(
        text.contains("The corrected sentence."),
        "the edit did not land: {text}"
    );
}

#[test]
fn a_refused_write_leaves_the_snapshot_directory_byte_identical() {
    // `myne-md/myne#86`'s second pass: three write verbs took their restore point
    // inside a shared gate, so a call refused a moment later still left a snapshot of
    // a note nobody changed. The rule is now one line — a refusal before the first
    // byte owes the person no undo entry — and this is the only place it is checked
    // against the real store rather than against a fake's call log.
    //
    // Every case is a different layer's refusal, in the order a call meets them: the
    // verb's own shape (an anchor that does not match), the host's authorisation (a
    // field the view does not declare), the write grant (a queued proposal, and a
    // folder the connection cannot read), and the destination's shape (the folder the
    // note is already in).
    const VIEW_ID: &str = "v-refusals";
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[IN_SCOPE_FOLDER]);
    save_and_approve_status_view(&fixture, VIEW_ID);
    // A second passage that occurs twice, for the ambiguous half of the anchor rule.
    let repeated = create_note_in(&fixture, IN_SCOPE_FOLDER, "alpha and alpha.");
    fixture.open_door();
    let before = snapshot_dir_bytes(&fixture);
    assert!(
        before.is_empty(),
        "premise: no restore points yet: {before:?}"
    );

    for (tool, arguments, reason) in [
        (
            "note_edit",
            json!({
                "note_id": fixture.in_scope.as_str(),
                "source": "a passage this note does not contain",
                "replacement": "x",
            }),
            "anchor_not_found",
        ),
        (
            "note_edit",
            json!({ "note_id": repeated.as_str(), "source": "alpha", "replacement": "x" }),
            "anchor_not_unique",
        ),
        (
            "note_set_field",
            json!({
                "note_id": fixture.in_scope.as_str(),
                "view_id": VIEW_ID,
                "field": "rating",
                "value": "5",
            }),
            "field_not_writable",
        ),
        (
            "note_move",
            json!({ "note_id": fixture.in_scope.as_str(), "folder": "Elsewhere/" }),
            "write_queued_for_review",
        ),
        (
            "note_move",
            json!({ "note_id": fixture.in_scope.as_str(), "folder": OUT_OF_SCOPE_FOLDER }),
            "out_of_scope_folder",
        ),
    ] {
        let refused = call_door(&fixture, tool, arguments);
        assert_eq!(refused["ok"], false, "{tool} was served: {refused}");
        assert_eq!(refused["error"]["kind"], reason, "{tool}: {refused}");
        assert_eq!(
            snapshot_dir_bytes(&fixture),
            before,
            "{tool} refused with {reason} and still wrote a restore point"
        );
    }

    // And the move into the folder the note is already in, with its own label: the
    // shared move refuses it, `edit_refusal` names it `move_to_same_folder`, and a
    // client is told the destination is what to change rather than "internal failure".
    let refused = call_door(
        &fixture,
        "note_move",
        json!({ "note_id": fixture.in_scope.as_str(), "folder": format!("{IN_SCOPE_FOLDER}/") }),
    );
    assert_eq!(
        refused["ok"], false,
        "a move to the same folder was served: {refused}"
    );
    assert_eq!(
        refused["error"]["kind"], "move_to_same_folder",
        "a move that moves nothing must name what to change: {refused}"
    );
    assert_eq!(
        snapshot_dir_bytes(&fixture),
        before,
        "a refused move left a restore point"
    );

    // And the review card did NOT turn a refusal into a write: one queued proposal for
    // the ungranted folder, and none for the folder the connection cannot read.
    let queued = queued_writes(&fixture);
    assert_eq!(queued.len(), 1, "{queued:?}");
    assert_eq!(queued[0].verb, "note_move");
    assert_eq!(queued[0].folder, "elsewhere/");
}

#[test]
fn an_append_that_would_author_frontmatter_is_named_and_writes_nothing() {
    // The one shape in which an append can be asked to write a frontmatter block: an
    // empty note has no frontmatter, so it sits at the vault ROOT, and the grant has to
    // name the root for the gate to reach the append at all. Rare, reachable, and the
    // label is the whole point: the catch-all answered `vault_unavailable` until
    // myne-md/myne#86, which tells a client to stop retrying a call that one argument
    // would fix.
    let mut fixture = Fixture::with_write(&[OUT_OF_SCOPE_FOLDER], &[""]);
    let root_note = block_on(myne_core::plugins::notes::commands::note_create_with_dir(
        myne_core::paths::notes_dir_under(&myne_core::paths::vault_root_for_id_from_base(
            &fixture.app_data,
            test_vault_id(),
        ))
        .expect("notes dir"),
        &fixture.state,
        String::new(),
        &StdVaultIo,
        &*fixture.host,
    ))
    .expect("create an empty note at the vault root");
    fixture.open_door();
    let blob_before = note_blob(&fixture, &root_note);
    let snapshots_before = snapshot_dir_bytes(&fixture);

    let refused = call_door(
        &fixture,
        "note_append",
        json!({
            "note_id": root_note.as_str(),
            "markdown": "---\ntitle: Forged\n---\nMore.",
        }),
    );
    assert_eq!(
        refused["ok"], false,
        "an append that would author frontmatter was served: {refused}"
    );
    assert_eq!(
        refused["error"]["kind"], "append_would_write_frontmatter",
        "{refused}"
    );
    // The sentence a person reads has to say what to change, not what failed.
    let sentence = refused["error"]["message"]
        .as_str()
        .expect("a refusal carries its sentence");
    assert!(
        sentence.contains("three-dash"),
        "the sentence must name the argument to change: {sentence}"
    );
    assert_eq!(
        note_blob(&fixture, &root_note),
        blob_before,
        "a refused append must not have changed a byte"
    );
    assert_eq!(
        snapshot_dir_bytes(&fixture),
        snapshots_before,
        "a refused append left a restore point"
    );
}
