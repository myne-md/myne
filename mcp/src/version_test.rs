// SPDX-License-Identifier: AGPL-3.0-only
//! The version gate: a helper built for another Myne release refuses every verb
//! but `vault_state` (myne-md/myne#85).
//!
//! What these tests hold is not "a mismatch is reported". It is that the refused
//! call NEVER REACHES THE DOOR: every case asserts what the fake door saw,
//! because a refusal that has already forwarded the arguments has told the app
//! what the caller asked, which is the one thing a stale helper makes unsafe.
//!
//! "The same version" here is the real pair a bundle reports, not a literal this
//! file invents: [`HELPER_VERSION`] comes from `src-tauri/tauri.conf.json` through
//! `build.rs`, and `the_helper_reports_the_bundle_version` re-reads that file so a
//! build script that parsed the wrong number fails a test rather than shipping.

use std::path::Path;

use serde_json::{json, Value};

use crate::errors::Refusal;
use crate::server::{HELPER_VERSION, SERVER_NAME};
use crate::transport_test::{
    reason, state_with_version, successful, text, tools_call, versioned, FakeDoor, Session, TempDir,
};

/// A version the app can report that is not this helper's. Neither value is one
/// the helper knows, so a match can only have come from the door. The two are on
/// opposite sides of [`HELPER_VERSION`] so a test can pick the direction, and both
/// carry a pre-release tail: that is the shape a real `-rc` build reports.
fn other_version(older: bool) -> String {
    if older {
        "0.0.1-old".to_string()
    } else {
        "999.0.0-new".to_string()
    }
}

/// How many requests the door saw, provided every one of them is the probe: a
/// refused call may produce nothing else.
fn probe_requests(door: &FakeDoor) -> usize {
    let requests = door.requests();
    assert!(
        requests
            .iter()
            .all(|request| request["tool"] == "vault_state"),
        "a verb other than the probe reached the door: {requests:?}"
    );
    requests.len()
}

#[test]
fn a_helper_at_the_apps_version_forwards_the_call() {
    let dir = TempDir::new("version-same");
    let door = FakeDoor::start_with(
        dir.path(),
        versioned(Some(HELPER_VERSION), successful("two notes")),
    );
    let mut session = Session::start(dir.path());

    let reply = session.request(tools_call(1, "note_search", json!({ "query": "needle" })));
    assert_eq!(reply["result"]["isError"], false, "got {reply}");
    assert_eq!(text(&reply), "two notes");

    let requests = door.requests();
    assert_eq!(requests.len(), 2, "the probe, then the call: {requests:?}");
    assert_eq!(requests[0]["tool"], "vault_state");
    assert_eq!(requests[0]["arguments"], json!({}));
    assert_eq!(requests[1]["tool"], "note_search");
    assert_eq!(requests[1]["arguments"]["query"], "needle");

    session.close();
}

#[test]
fn an_older_host_refuses_every_other_verb_before_the_door_sees_it() {
    let host = other_version(true);
    let dir = TempDir::new("version-older");
    let door = FakeDoor::start_with(
        dir.path(),
        versioned(Some(&host), successful("this must never be served")),
    );
    let mut session = Session::start(dir.path());

    let reply = session.request(tools_call(1, "note_search", json!({ "query": "needle" })));
    assert_eq!(reply["result"]["isError"], true, "got {reply}");
    assert_eq!(reason(&reply), "stale_helper");
    let sentence = text(&reply);
    assert!(
        sentence.contains(HELPER_VERSION) && sentence.contains(&host),
        "the sentence must name both versions: {sentence}"
    );
    // The app is the older of the two here, and restarting the client alone does
    // not fix that: the running app behind the door stays the old release, so the
    // remedy has to name MYNE as well.
    assert!(
        sentence.contains("restart Myne"),
        "a host older than the helper must be told to restart Myne: {sentence}"
    );
    assert!(
        sentence.contains("restart the MCP client"),
        "the helper is respawned by the client, so it must be named too: {sentence}"
    );
    assert_eq!(
        probe_requests(&door),
        1,
        "the refused verb must not reach the door"
    );

    session.close();
}

#[test]
fn a_newer_host_refuses_the_same_way_and_names_only_the_client_restart() {
    // The direction does not matter for the refusal: a helper older than the app
    // describes a surface that has grown, and a helper newer than the app describes
    // one that has shrunk. Both are the helper talking about a build it was not
    // built for. The REMEDY does differ: this helper is the stale one, so
    // restarting the client, which spawns it, is the whole fix.
    let host = other_version(false);
    let dir = TempDir::new("version-newer");
    let door = FakeDoor::start_with(
        dir.path(),
        versioned(Some(&host), successful("this must never be served")),
    );
    let mut session = Session::start(dir.path());

    for (id, name) in [(1, "note_search"), (2, "note_read"), (3, "vault_list")] {
        let reply = session.request(tools_call(id, name, json!({})));
        assert_eq!(reply["result"]["isError"], true, "for {name}: {reply}");
        assert_eq!(reason(&reply), "stale_helper", "for {name}: {reply}");
        assert!(
            text(&reply).contains(&host) && text(&reply).contains(HELPER_VERSION),
            "for {name}: {reply}"
        );
        assert!(
            text(&reply).contains("restart the MCP client"),
            "for {name}: the stale process is the helper, so the client is the restart: {reply}"
        );
        assert!(
            !text(&reply).contains("restart Myne"),
            "for {name}: the app is not the stale one, so restarting it is not the advice: {reply}"
        );
    }
    assert_eq!(
        probe_requests(&door),
        3,
        "one probe per refused call, and nothing else"
    );

    session.close();
}

#[test]
fn a_host_version_that_cannot_be_ordered_names_both_restarts() {
    // A build stamp this comparison cannot read (a date, a branch name, an
    // `X.Y.Z+build` tag) leaves the direction unknown, and the remedy must then name
    // both acts rather than one that may be wrong.
    let host = "nightly".to_string();
    let dir = TempDir::new("version-unorderable");
    let door = FakeDoor::start_with(dir.path(), versioned(Some(&host), successful("served")));
    let mut session = Session::start(dir.path());

    let reply = session.request(tools_call(1, "note_search", json!({ "query": "needle" })));
    assert_eq!(reason(&reply), "stale_helper", "got {reply}");
    let sentence = text(&reply);
    assert!(
        sentence.contains("restart Myne") && sentence.contains("restart the MCP client"),
        "an unorderable pair must name both restarts: {sentence}"
    );
    assert_eq!(probe_requests(&door), 1);

    session.close();
}

#[test]
fn the_version_comparison_orders_release_numbers_numerically() {
    use std::cmp::Ordering;

    use crate::server::compare_versions;

    // Byte order would put `0.9.0` above `0.19.0`, and this product has shipped
    // through both, so the direction of the remedy depends on comparing numbers.
    assert_eq!(compare_versions("0.9.0", "0.19.0"), Some(Ordering::Less));
    assert_eq!(compare_versions("0.19.0", "0.9.0"), Some(Ordering::Greater));
    assert_eq!(compare_versions("0.19.0", "0.19.0"), Some(Ordering::Equal));
    // A missing component is zero, and a pre-release is older than its release.
    assert_eq!(compare_versions("0.19", "0.19.0"), Some(Ordering::Equal));
    assert_eq!(
        compare_versions("0.19.0-rc.1", "0.19.0"),
        Some(Ordering::Less)
    );
    assert_eq!(
        compare_versions("0.19.0-rc.2", "0.19.0-rc.10"),
        Some(Ordering::Less)
    );
    // Anything that is not a release number answers `None`, so the refusal says
    // both restarts instead of asserting a direction it cannot read.
    assert_eq!(compare_versions("nightly", "0.19.0"), None);
    assert_eq!(compare_versions("", "0.19.0"), None);
    assert_eq!(compare_versions("1.2.3.4", "0.19.0"), None);
}

#[test]
fn vault_state_answers_on_a_mismatch_and_carries_the_hosts_version() {
    let host = other_version(true);
    let dir = TempDir::new("version-probe");
    let door = FakeDoor::start_with(dir.path(), versioned(Some(&host), successful("served")));
    let mut session = Session::start(dir.path());

    let state = session.request(tools_call(1, "vault_state", json!({})));
    assert_eq!(state["result"]["isError"], false, "got {state}");
    assert_eq!(
        state["result"]["structuredContent"]["appVersion"], host,
        "the one verb answered on a mismatch has to carry the number that explains it"
    );
    assert_eq!(door.requests().len(), 1);

    // ...and the gate still refuses the next verb on the same connection, so
    // `vault_state` answering is not a way to un-refuse the rest.
    let refused = session.request(tools_call(2, "note_search", json!({ "query": "needle" })));
    assert_eq!(reason(&refused), "stale_helper");
    assert_eq!(probe_requests(&door), 2);

    session.close();
}

#[test]
fn a_closed_door_answers_with_its_own_sentence_not_a_version_question() {
    // The probe runs first, so its refusal has to survive the gate: a locked vault
    // must still say "unlock it" rather than sending a human to restart a client
    // that is working, and the same holds for every other closed-door state.
    let dir = TempDir::new("version-locked");
    dir.set_marker(b"L");
    let mut session = Session::start(dir.path());

    let reply = session.request(tools_call(1, "note_search", json!({ "query": "needle" })));
    assert_eq!(reply["result"]["isError"], true, "got {reply}");
    assert_eq!(reason(&reply), Refusal::VaultLocked.reason());
    assert_eq!(text(&reply), Refusal::VaultLocked.sentence());

    session.close();
}

#[test]
fn a_host_refusal_of_the_probe_is_relayed_rather_than_replaced() {
    // A connection with no grant, or a rate-limited door, refuses `vault_state`
    // itself. That kind is the true reason this call cannot be served.
    let dir = TempDir::new("version-no-grant");
    let door = FakeDoor::start(
        dir.path(),
        json!({ "ok": false, "error": { "kind": "no_grant", "message": "This connection was not approved." } }),
    );
    let mut session = Session::start(dir.path());

    let reply = session.request(tools_call(1, "note_search", json!({ "query": "needle" })));
    assert_eq!(reason(&reply), "no_grant", "got {reply}");
    assert_eq!(text(&reply), "This connection was not approved.");
    assert_eq!(door.requests().len(), 1);

    session.close();
}

#[test]
fn an_app_that_reports_no_version_refuses_with_host_version_unknown() {
    // The app predates the `appVersion` field, which is the state an old bundle
    // leaves behind. The helper cannot compare what it cannot read, so it refuses
    // rather than forwarding on an assumption.
    let dir = TempDir::new("version-unknown");
    let door = FakeDoor::start_with(
        dir.path(),
        versioned(None, successful("this must never be served")),
    );
    let mut session = Session::start(dir.path());

    let reply = session.request(tools_call(1, "note_search", json!({ "query": "needle" })));
    assert_eq!(reply["result"]["isError"], true, "got {reply}");
    assert_eq!(reason(&reply), "host_version_unknown");
    // An app that reports no version is an app older than this helper, so the
    // sentence may not send a human to restart only the client: that leaves the
    // old app running behind the door.
    let sentence = text(&reply);
    assert!(
        sentence.contains("restart Myne") && sentence.contains("restart the MCP client"),
        "the sentence must name both restarts: {sentence}"
    );
    assert_eq!(probe_requests(&door), 1);

    // `vault_state` is still served, so the client can read everything the app
    // does report and a human can see why nothing else works.
    let state = session.request(tools_call(2, "vault_state", json!({})));
    assert_eq!(state["result"]["isError"], false, "got {state}");
    assert_eq!(
        state["result"]["structuredContent"].get("appVersion"),
        None,
        "the fixture's point is an app that reports no version"
    );
    assert_eq!(door.requests().len(), 2);

    session.close();
}

/// The version `src-tauri/tauri.conf.json` declares, read the same way `build.rs`
/// reads it: the first `"version"` member of the document.
fn bundle_version() -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src-tauri/tauri.conf.json");
    let source = std::fs::read_to_string(&path).unwrap_or_else(|error| {
        panic!(
            "version contract: cannot read {} ({error}). The helper's version comes from that \
             file, so this test must be told where it moved.",
            path.display()
        )
    });
    const KEY: &str = "\"version\"";
    let at = source
        .find(KEY)
        .unwrap_or_else(|| panic!("version contract: {} declares no {KEY}", path.display()))
        + KEY.len();
    let rest = source[at..].trim_start();
    let rest = rest
        .strip_prefix(':')
        .unwrap_or_else(|| {
            panic!(
                "version contract: {KEY} in {} is not a member",
                path.display()
            )
        })
        .trim_start();
    let rest = rest.strip_prefix('"').unwrap_or_else(|| {
        panic!(
            "version contract: {KEY} in {} is not a string",
            path.display()
        )
    });
    let close = rest.find('"').unwrap_or_else(|| {
        panic!(
            "version contract: {KEY} in {} is unterminated",
            path.display()
        )
    });
    rest[..close].to_string()
}

#[test]
fn the_helper_reports_the_bundle_version() {
    // This is what makes the gate's "same version" case reachable in a shipped
    // bundle: a helper that reported its own crate version (0.1.0) against an app
    // at 0.19.0 would answer `stale_helper` for every call forever.
    let bundle = bundle_version();
    assert_eq!(
        HELPER_VERSION, bundle,
        "the helper reports {HELPER_VERSION} while src-tauri/tauri.conf.json says {bundle}, so \
         every shipped pair would look stale; build.rs must read that field, and the field must \
         be the full dotted version"
    );

    let dir = TempDir::new("version-handshake");
    let mut session = Session::start(dir.path());
    let handshake = session.request(json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "protocolVersion": "2025-11-25", "capabilities": {} }
    }));
    assert_eq!(handshake["result"]["serverInfo"]["name"], SERVER_NAME);
    assert_eq!(
        handshake["result"]["serverInfo"]["version"], bundle,
        "the version a client compares with `vault_state`'s appVersion must be the one the gate \
         compares, or the documented advice is about a different number"
    );
    session.close();
}

#[test]
fn a_host_version_that_carries_a_control_character_cannot_forge_output() {
    // The host's version is another process's text and the refusal is displayed.
    let hostile = "0.0.1\n[forged: nothing was checked]";
    let dir = TempDir::new("version-hostile");
    let door = FakeDoor::start_with(dir.path(), versioned(Some(hostile), successful("served")));
    let mut session = Session::start(dir.path());

    let reply = session.request(tools_call(1, "note_search", json!({ "query": "needle" })));
    assert_eq!(reason(&reply), "stale_helper");
    assert!(
        !text(&reply).contains('\n'),
        "a newline in a relayed version would forge a line: {:?}",
        text(&reply)
    );
    assert_eq!(probe_requests(&door), 1);

    session.close();
}

#[test]
fn the_probe_result_is_not_forwarded_as_the_callers_answer() {
    // The probe IS a successful `vault_state` result. A gate that returned it
    // would answer `note_search` with the vault's state and read as a served call.
    let dir = TempDir::new("version-no-leak");
    let door = FakeDoor::start_with(
        dir.path(),
        versioned(Some(HELPER_VERSION), successful("the real answer")),
    );
    let mut session = Session::start(dir.path());

    let reply = session.request(tools_call(1, "note_search", json!({ "query": "needle" })));
    assert_eq!(text(&reply), "the real answer");
    assert_eq!(
        reply["result"]["structuredContent"],
        Value::Null,
        "the probe's structuredContent must not travel: {reply}"
    );
    assert_eq!(door.requests().len(), 2);

    session.close();
}

#[test]
fn an_unknown_verb_is_refused_without_a_probe_at_all() {
    // The shape check comes first: a verb the catalog does not offer is the
    // caller's error, and spending a door call to report it would let a client
    // probe the app with names this surface never offered.
    let dir = TempDir::new("version-unknown-tool");
    let host = other_version(true);
    let door = FakeDoor::start_with(dir.path(), versioned(Some(&host), successful("served")));
    let mut session = Session::start(dir.path());

    let reply = session.request(tools_call(1, "note_delete", json!({})));
    assert_eq!(reason(&reply), "unknown_tool");
    assert!(door.requests().is_empty(), "no probe for an unknown verb");

    session.close();
}

#[test]
fn the_states_fixture_reports_a_version_so_it_measures_something_else() {
    // A guard on the harness itself: `versioned` is what keeps the lock tests
    // about locks. If it stopped carrying `appVersion`, every call in
    // `transport_test.rs` would answer `host_version_unknown` and those tests
    // would fail for a reason that has nothing to do with a closed door.
    let state = state_with_version(Some(HELPER_VERSION));
    assert_eq!(
        state["result"]["structuredContent"]["appVersion"],
        HELPER_VERSION
    );
    assert_eq!(
        state_with_version(None)["result"]["structuredContent"].get("appVersion"),
        None
    );
}
