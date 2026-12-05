// SPDX-License-Identifier: AGPL-3.0-only
//! The dispatcher: one inbound line in, at most one outbound message out.
//!
//! It is a pure function of `(frame, session revision)` and one IO edge, the
//! [`Transport`]. That split is what lets both revision paths, the locked case
//! and the three-state refusal taxonomy be tested against a fake door over a
//! real socket, with no vault and no app.
//!
//! `tools/list` and `server/discover` both answer from [`crate::tools::catalog`],
//! a compiled-in constant, so discovery does not depend on the vault being
//! unlocked, on external access being enabled, or on Myne running at all. They
//! read the SAME function rather than two copies of the list, because a client
//! that discovers by one method and calls by the other must not see two
//! different surfaces.
//!
//! ## What `tools/call` is allowed to do here
//!
//! It forwards, and it answers for a closed door and for a helper built beside a
//! different release than the app behind the door. It does not enforce scope, does
//! not know what a folder is, and does not decide what a verb means: those live
//! host-side, behind the same door the CLI uses, so that one implementation is
//! the authority for both front-ends. What this file owns is request validation
//! and the refusal a caller gets when there is no door to ask, because a shim
//! that answered a closed door with a protocol error would read to a client as a
//! broken server and the session would be re-established rather than resumed.
//! The envelope and the connection name live in [`crate::dispatch`].

use std::cmp::Ordering;

use serde_json::{json, Value};

use crate::dispatch;
use crate::errors;
use crate::protocol::{self, Incoming, Revision};
use crate::tools;
use crate::transport::Transport;

/// Reported as `serverInfo.name`. A client shows this, so it is the product
/// name rather than the binary name.
pub const SERVER_NAME: &str = "myne-mcp";

/// The version this helper reports, and the one it holds the host to: the APP's,
/// injected by `build.rs` from `src-tauri/tauri.conf.json`. The sidecar ships
/// inside that bundle, while the crate's own `CARGO_PKG_VERSION` is bumped by
/// nobody, so comparing against it would refuse every shipped pair (`build.rs`).
pub const HELPER_VERSION: &str = env!("MYNE_APP_VERSION");

/// The one verb answered before this session knows which app is behind the door,
/// and the only one served on a version mismatch.
///
/// It is also the one verb the user cannot switch off
/// (`core::plugins::mcp::tools::UNSWITCHABLE_VERBS`): a probe that one Settings
/// switch could take away would refuse every OTHER enabled verb on the
/// connection, which is the failure the switches exist not to be.
const HOST_VERSION_PROBE: &str = "vault_state";

/// The field of `vault_state`'s `structuredContent` the probe reads.
pub const HOST_VERSION_FIELD: &str = "appVersion";

/// One MCP session. The state is the revision the first frame selected and the
/// name the client declared, both of which are fixed by the first frame that
/// carries them.
#[derive(Debug, Default)]
pub struct Server {
    revision: Option<Revision>,
    transport: Transport,
    /// `MYNE_MCP_CONNECTION`, read once: a process cannot change its own config
    /// mid-session, and reading it per call would let a test's environment leak
    /// into an unrelated assertion.
    configured_name: Option<String>,
    /// `clientInfo.name` from the handshake, when the client sent one.
    declared_name: Option<String>,
}

impl Server {
    /// A session over an explicit door client. Production uses [`Default`]; a
    /// test passes a [`Transport`] bound to a temp app-data dir, and only
    /// `Transport::at` (itself test-gated) can point at anything else.
    pub fn with_transport(transport: Transport) -> Self {
        Self {
            revision: None,
            transport,
            configured_name: std::env::var(dispatch::CONNECTION_ENV).ok(),
            declared_name: None,
        }
    }

    /// A session with the connection name pinned, bypassing the environment.
    ///
    /// The test seam for the name, the same shape as `Transport::at`: a test that
    /// asserted the handshake name while `MYNE_MCP_CONNECTION` happened to be set
    /// in the developer's shell would pass or fail by environment, which is the
    /// flaky shape this avoids.
    #[cfg(test)]
    pub fn with_transport_named(transport: Transport, declared: Option<&str>) -> Self {
        Self {
            revision: None,
            transport,
            configured_name: None,
            declared_name: declared.map(str::to_string),
        }
    }

    /// The revision this session speaks, or `None` before the first frame.
    pub fn revision(&self) -> Option<Revision> {
        self.revision
    }

    /// The name this session's calls travel under.
    fn connection(&self) -> String {
        dispatch::resolve(
            self.configured_name.as_deref(),
            self.declared_name.as_deref(),
        )
    }

    /// Handle one newline-delimited frame.
    ///
    /// `None` means "say nothing", which is the correct answer to a
    /// notification and to a blank line. A malformed frame still gets a reply,
    /// because a JSON-RPC peer is entitled to be told its frame did not parse.
    pub fn handle(&mut self, frame: &str) -> Option<Value> {
        let parsed: Value = match serde_json::from_str(frame) {
            Ok(parsed) => parsed,
            Err(_) => {
                return Some(protocol::error_response(
                    Value::Null,
                    protocol::PARSE_ERROR,
                    "Parse error",
                ))
            }
        };

        // The sniff happens on the raw frame, before the envelope check: the
        // revision is a property of what the client sent first, and a frame
        // that fails validation a moment later does not un-send it.
        let revision = *self
            .revision
            .get_or_insert_with(|| protocol::revision_for_first_frame(&parsed));

        match protocol::classify(parsed) {
            Ok(Incoming::Notification) => None,
            Ok(Incoming::Request { id, method, params }) => {
                Some(self.answer(id, &method, params.as_ref(), revision))
            }
            Err(error) => Some(protocol::error_response(
                Value::Null,
                error.code,
                error.message,
            )),
        }
    }

    fn answer(
        &mut self,
        id: Value,
        method: &str,
        params: Option<&Value>,
        revision: Revision,
    ) -> Value {
        match method {
            // Answered in BOTH revisions, deliberately. A stateless client
            // never needs it, and a client that probed with `tools/list` first
            // (the sniff's other branch) may still send it; refusing would
            // dead-end a client that is merely old-fashioned, and the cost of
            // answering is that `protocolVersion` becomes the observable proof
            // of which revision the first frame selected.
            "initialize" => {
                // The one piece of the handshake this session keeps. The FIRST
                // declared name wins: a second `initialize` cannot rename a
                // session into a different grant mid-stream.
                if self.declared_name.is_none() {
                    self.declared_name = params
                        .and_then(|params| params.get("clientInfo"))
                        .and_then(|info| info.get("name"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                }
                protocol::response(id, self.handshake(revision))
            }
            // The stateless revision's discovery method. A strict client of that
            // revision asks ONLY this, so leaving it at `-32601` was a hole in
            // the revision rather than a missing nicety: the payload is the
            // handshake plus the tool list, so a client can skip the handshake
            // and still learn everything `tools/list` would have told it.
            "server/discover" => protocol::response(id, self.discovery(revision)),
            "ping" => protocol::response(id, json!({})),
            "tools/list" => protocol::response(id, json!({ "tools": tools::catalog() })),
            "tools/call" => self.tool_call(id, params),
            _ => protocol::error_response(id, protocol::METHOD_NOT_FOUND, "Method not found"),
        }
    }

    /// What `initialize` returns: which revision, what this server offers, who
    /// it is. Not the tool list, which the handshake leaves to `tools/list`.
    fn handshake(&self, revision: Revision) -> Value {
        json!({
            "protocolVersion": revision.protocol_version(),
            "capabilities": { "tools": {} },
            "serverInfo": server_info(),
        })
    }

    /// What `server/discover` returns: the handshake PLUS the tool list, from the
    /// same compiled catalog `tools/list` serves.
    fn discovery(&self, revision: Revision) -> Value {
        let mut payload = self.handshake(revision);
        payload["tools"] = json!(tools::catalog());
        payload
    }

    /// Validate one tool call, then forward it to the door through
    /// [`dispatch::execute`], or answer for a closed door.
    fn tool_call(&self, id: Value, params: Option<&Value>) -> Value {
        let Some(params) = params else {
            return protocol::error_response(id, protocol::INVALID_PARAMS, "Invalid params");
        };
        let Some(name) = params.get("name").and_then(Value::as_str) else {
            return protocol::error_response(id, protocol::INVALID_PARAMS, "Invalid params");
        };
        // An unknown verb is refused as a tool error rather than a protocol
        // error, so the caller is told what happened instead of seeing a broken
        // server. The exclusion classes the PRD names (delete, rename, whole-body
        // replace) arrive through this same arm, because they are verbs this
        // server does not offer, not verbs it partially honours.
        if !tools::offers(name) {
            return protocol::response(
                id,
                errors::local_refusal(
                    "unknown_tool",
                    "No tool by that name: call tools/list to see the tools this server offers, \
                     and call one of those. Nothing was changed.",
                ),
            );
        }
        let arguments = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        if !arguments.is_object() {
            return protocol::error_response(id, protocol::INVALID_PARAMS, "Invalid params");
        }

        // Every verb but the probe sits behind the version gate. A helper is
        // spawned by the CLIENT and outlives a bundle swap, while its catalog is
        // compiled in and the authority is in the app, so a helper from another
        // release describes a surface the app may not have (myne-md/myne#85). The
        // gate is before the arguments travel, so a refused call reaches nothing.
        if name != HOST_VERSION_PROBE {
            match self.host_app_version() {
                HostVersion::Reported(host) if host == HELPER_VERSION => {}
                HostVersion::Reported(host) => {
                    return protocol::response(id, stale_helper_refusal(&host));
                }
                HostVersion::Unserved(result) => return protocol::response(id, result),
                HostVersion::Missing => {
                    return protocol::response(
                        id,
                        errors::local_refusal(
                            "host_version_unknown",
                            "The MCP helper could not read the running Myne app's version, so it \
                             cannot prove the two releases agree. Quit and restart Myne, then \
                             restart the MCP client, so both come from the same release, then \
                             call this tool again.",
                        ),
                    )
                }
            }
        }

        let result = dispatch::execute(&self.transport, name, arguments, &self.connection());
        protocol::response(id, result)
    }

    /// The version of the running app, read from `vault_state` — the one verb
    /// answered on a mismatch, and therefore the only way to learn which app is
    /// behind the door.
    fn host_app_version(&self) -> HostVersion {
        let result = dispatch::execute(
            &self.transport,
            HOST_VERSION_PROBE,
            json!({}),
            &self.connection(),
        );
        // A probe that was NOT served is relayed rather than counted as an
        // unknown version. A locked vault, a connection with no grant and a
        // rate-limited door all answer here, and each of those sentences names the
        // action that fixes it; replacing one with "restart your client" would be
        // true about nothing.
        if result.get("isError") == Some(&Value::Bool(true)) {
            return HostVersion::Unserved(result);
        }
        match result
            .get("structuredContent")
            .and_then(|content| content.get(HOST_VERSION_FIELD))
            .and_then(Value::as_str)
        {
            Some(version) => HostVersion::Reported(version.to_string()),
            None => HostVersion::Missing,
        }
    }
}

/// What the version probe learned about the app behind the door.
enum HostVersion {
    /// The app said which version it is.
    Reported(String),
    /// The app answered and reported no version this helper can read, so it
    /// cannot prove it speaks the running surface. The app predates the field.
    Missing,
    /// The probe itself was not served, so this result is the caller's answer as
    /// it stands: a closed door's sentence, or the host's own refusal.
    Unserved(Value),
}

/// Which of the two processes is the older one, as far as their versions say.
///
/// It decides the remediation, because the two directions are not fixed by the
/// same act. A helper older than the app is replaced by restarting the CLIENT,
/// which spawns it. An app older than the helper is only fixed by restarting
/// MYNE: the helper came from the bundle on disk and the app behind the door is
/// the running, older process, so restarting the client alone would spawn the
/// same helper again and change nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Skew {
    /// The running app is older than this helper.
    HostOlder,
    /// This helper is older than the running app.
    HelperOlder,
    /// The two cannot be ordered, or are equal. Answered with both restarts:
    /// naming one act that may be the wrong one is the defect this fixes.
    Unknown,
}

/// The direction of the skew between `host` and this helper.
fn skew(host: &str) -> Skew {
    match compare_versions(host, HELPER_VERSION) {
        Some(Ordering::Less) => Skew::HostOlder,
        Some(Ordering::Greater) => Skew::HelperOlder,
        // `Equal` is unreachable through the gate above, which serves on an equal
        // string; it is folded in here rather than asserted because a version pair
        // that compares equal and differs as text has no older side to name.
        Some(Ordering::Equal) | None => Skew::Unknown,
    }
}

/// The `stale_helper` refusal, naming both versions literally and the restart
/// that actually fixes the skew.
///
/// The host's version is another process's text and this sentence is DISPLAYED,
/// so it is bounded and flattened like a relayed message: a newline in it would
/// forge a line of output a human reads.
fn stale_helper_refusal(host: &str) -> Value {
    let host = errors::bounded_relayed_message(host);
    let remedy = match skew(&host) {
        Skew::HostOlder => {
            "The app is the older of the two, so quit and restart Myne so it runs the release \
             that shipped this helper, then restart the MCP client so it starts the helper from \
             that bundle, then call this tool again."
        }
        Skew::HelperOlder => {
            "The helper is the older of the two, so restart the MCP client so it starts the \
             helper from the current app bundle, then call this tool again."
        }
        Skew::Unknown => {
            "Quit and restart Myne, then restart the MCP client, so both come from the same \
             release, then call this tool again."
        }
    };
    errors::local_refusal(
        "stale_helper",
        &format!(
            "This MCP helper was built for Myne {HELPER_VERSION} and the running Myne app is \
             {host}. {remedy}"
        ),
    )
}

/// Order two release versions the way semver does, or `None` when either is not a
/// version this code reads.
///
/// The smallest comparison that answers the one question the refusal asks: which
/// process is older. Numeric components compare as NUMBERS, so `0.9.0` is older
/// than `0.19.0` — byte order puts those the other way round, and this product has
/// shipped through both. A pre-release tail makes a version older than its own
/// release (`0.19.0-rc.1` before `0.19.0`). Anything else — an empty string, a
/// fourth component, a component that is not a number — answers `None`, and the
/// refusal then names both restarts rather than guessing a direction.
pub(crate) fn compare_versions(left: &str, right: &str) -> Option<Ordering> {
    let (left_core, left_pre) = split_version(left)?;
    let (right_core, right_pre) = split_version(right)?;
    match left_core.cmp(&right_core) {
        Ordering::Equal => Some(compare_pre_release(left_pre, right_pre)),
        ordered => Some(ordered),
    }
}

/// `major.minor.patch` as numbers, plus the pre-release tail when there is one. A
/// missing trailing component reads as zero, so `0.19` and `0.19.0` are one version.
fn split_version(version: &str) -> Option<([u64; 3], Option<&str>)> {
    let (core, pre) = match version.trim().split_once('-') {
        Some((core, pre)) if !pre.is_empty() => (core, Some(pre)),
        Some(_) => return None,
        None => (version.trim(), None),
    };
    let mut parts = [0u64; 3];
    let mut filled = 0;
    for part in core.split('.') {
        if filled == parts.len() {
            return None;
        }
        parts[filled] = part.parse().ok()?;
        filled += 1;
    }
    Some((parts, pre))
}

/// Compare two pre-release tails: absent beats present, and identifiers compare
/// left to right as semver orders them.
fn compare_pre_release(left: Option<&str>, right: Option<&str>) -> Ordering {
    let (left, right) = match (left, right) {
        (None, None) => return Ordering::Equal,
        (Some(_), None) => return Ordering::Less,
        (None, Some(_)) => return Ordering::Greater,
        (Some(left), Some(right)) => (left, right),
    };
    let mut left = left.split('.');
    let mut right = right.split('.');
    loop {
        match (left.next(), right.next()) {
            (None, None) => return Ordering::Equal,
            // Fewer identifiers is lower once the shared ones are equal.
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(left), Some(right)) => match compare_identifier(left, right) {
                Ordering::Equal => {}
                ordered => return ordered,
            },
        }
    }
}

/// One pre-release identifier each. A numeric one compares as a number and sorts
/// below an alphanumeric one; two alphanumeric ones compare as bytes.
fn compare_identifier(left: &str, right: &str) -> Ordering {
    match (left.parse::<u64>(), right.parse::<u64>()) {
        (Ok(left), Ok(right)) => left.cmp(&right),
        (Ok(_), Err(_)) => Ordering::Less,
        (Err(_), Ok(_)) => Ordering::Greater,
        (Err(_), Err(_)) => left.as_bytes().cmp(right.as_bytes()),
    }
}

/// The `serverInfo` block, shared by every discovery answer.
fn server_info() -> Value {
    json!({
        "name": SERVER_NAME,
        "version": HELPER_VERSION
    })
}
