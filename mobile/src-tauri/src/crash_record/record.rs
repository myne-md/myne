// SPDX-License-Identifier: AGPL-3.0-only
//! The one crash record the mobile host leaves behind (defect K03; the desktop
//! twin is `src-tauri/src/logging/crash.rs`).
//!
//! **This is a port, not a redesign.** The payload, the refusals, the file name
//! and the read/clear surface are the desktop's, deliberately, so a maintainer
//! can diff a record from a phone against one from a computer field by field.
//! The two places it is not a copy are named below and nowhere else.
//!
//! # Why mobile needs this while it has no log toggle
//!
//! The desktop's file sink is a toggle; the panic hook is not, and that is the
//! whole argument there and here. A phone installs a `tracing_subscriber` in
//! `lib.rs::run` that writes to stdout only, so a Rust panic used to reach the
//! user as a `SIGABRT` with no residue anywhere. One tester reported exactly
//! that shape: the app vanished during vault creation. The hook is **host code,
//! not a `tracing` call site**, so no emitted event can reach this file, and its
//! payload is a closed set of scalars. That is what makes the exception
//! checkable by reading one function instead of being an argument from value.
//!
//! # What is deliberately absent
//!
//! **No panic message and no payload.** A panic message is arbitrary text from
//! arbitrary code, so an `expect("failed to decode note {id}")` carries a note
//! id and an `unwrap` on a parse can carry the bytes that failed to parse. Both
//! are on the DENY list in the main repo's `src-tauri/AGENTS.md`, and the
//! surface this record reaches is one the user is invited to send on. The
//! location is a **compiled-in source path** (`core/src/...`), which cannot
//! contain the user's directory layout, and it is what a maintainer can act on.
//! Same reasoning, and the same shape, as `decisions/ops/0366`'s panic hook for
//! the web build and as the desktop port this file follows.
//!
//! # Bounded, visible, and cleared when its purpose is served
//!
//! One file maximum, truncated by the next crash rather than appended to, so it
//! never grows into a history. Privacy does not require deleting a no-consent
//! artefact whose content is a defect fingerprint, but it does require that its
//! existence is not hidden and that its lifetime is bounded, so the surface
//! always shows the record's date and offers Delete.
//!
//! # It must never panic
//!
//! A panic inside a panic hook is a loop. Every failure here is swallowed.
//!
//! # The two places this is not a copy of the desktop module
//!
//! 1. **There is no `logging::sink` to borrow `prepare_dir` from.** Mobile has no
//!    file sink, so the directory preparation lives here, with the same
//!    `0700`-at-create posture and the same reason for it.
//! 2. **The workspace root is `mobile/src-tauri/../..`, not
//!    `CARGO_MANIFEST_DIR/..`.** This crate is a member of the repo-root
//!    workspace, so the root it must strip is two levels up; the mobile
//!    directory itself is kept in the tail (`mobile/src-tauri/src/lib.rs:1`), so
//!    a phone's record is not mistaken for a desktop one. Both roots are tried
//!    and a path under neither falls through to the registry trim, exactly as
//!    the desktop module handles a dependency panic.

use std::path::{Path, PathBuf};
use std::sync::Once;
use std::time::{SystemTime, UNIX_EPOCH};

/// The crash record's file name inside the log directory.
pub const CRASH_FILE_NAME: &str = "crash.log";

/// The record as the surface reads it: when, and nothing else it can act on.
///
/// Field-for-field the desktop `CrashState`, including the `at_epoch_seconds`
/// spelling, because the two clients' surfaces parse the same shape.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct CrashState {
    /// When the record was written, in whole seconds since the Unix epoch.
    ///
    /// One timestamp per crash, not a usage series: the surface needs to say
    /// "a crash record from \<date\>", and nothing here is finer than a crash.
    pub at_epoch_seconds: u64,
}

/// The record's bytes, for a given panic location.
///
/// Pure, so a test can assert the payload discipline without staging a real
/// panic: this is the function that decides nothing sensitive is in the file.
pub fn record_bytes(location: &str) -> Vec<u8> {
    let at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!(
        "# myne crash record\n\
         # version: {}\n\
         # platform: {}\n\
         # at_epoch_seconds: {at}\n\
         # location: {location}\n",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
    )
    .into_bytes()
}

/// Install the panic hook, capturing the log directory.
///
/// Idempotent: a second call is a no-op, so a test harness or a host that
/// initialises the app twice cannot chain two hooks. The previous hook is
/// preserved and still runs, so a panic keeps printing its message to the
/// terminal (Xcode console / `adb logcat`) exactly as it did before.
pub fn install(log_dir: PathBuf) {
    static INSTALLED: Once = Once::new();
    INSTALLED.call_once(move || {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            // The location is `file:line:col`, a compiled-in source path. A
            // panic with no location still writes a record: "something crashed
            // and nothing could say where" is more useful than a silent disk.
            let location = match info.location() {
                Some(location) => workspace_relative(location.file(), location.line()),
                None => "unknown".to_string(),
            };
            let _ = write_record(&log_dir, &location);
            previous(info);
        }));
    });
}

/// `file:line`, cut back to the workspace-relative tail.
///
/// `Location::file()` is the path rustc recorded, which for a panic inside a
/// DEPENDENCY is the build machine's absolute registry path
/// (`/Users/<builder>/.cargo/registry/src/…`). That is not the user's own path,
/// so it is not the DENY list's "full filesystem path", but it is an at-rest
/// disclosure this record has no reason to make and the user is invited to
/// publish the file.
///
/// The roots are compiled in (`CARGO_MANIFEST_DIR` and its parent's parent), so
/// a first-party path strips to the shape a maintainer greps
/// (`mobile/src-tauri/src/lib.rs:1`, `core/src/plugins/notes/commands.rs:412`)
/// without any guess about where the repository sits on the build machine. A
/// path under neither root is a dependency, and the registry prefix is dropped
/// at `/.cargo/`.
fn workspace_relative(file: &str, line: u32) -> String {
    for root in workspace_roots() {
        let root = root.trim_end_matches(['/', '\\']);
        if root.is_empty() {
            continue;
        }
        // The separator is part of the prefix, so a path under a SIBLING
        // directory whose name begins with the root's name cannot strip to a
        // location that does not exist: `/Users/x/private-companion/…` against
        // root `/Users/x/myne` used to come back as `-agents/…`, and this
        // record's whole purpose is to name a greppable location
        // (myne#860 review, carried over from the desktop module).
        for separator in ['/', '\\'] {
            let prefix = format!("{root}{separator}");
            if let Some(tail) = file.strip_prefix(&prefix) {
                if !tail.is_empty() {
                    return format!("{tail}:{line}");
                }
            }
        }
    }
    let trimmed = file
        .rfind("/.cargo/")
        .map(|at| &file[at + "/.cargo/".len()..])
        .unwrap_or(file);
    format!("{trimmed}:{line}")
}

/// The repository root and the mobile tree, as compiled into this binary.
///
/// `<this crate's manifest dir>/../..` is the repo-root workspace this crate is
/// a member of, and `<manifest dir>/..` is `mobile/`, kept as a second candidate
/// so a first-party path still strips to a greppable tail if this crate is ever
/// built outside that workspace again (its `Cargo.toml` records that it once
/// was). Both are baked in at compile time, so stripping is deterministic rather
/// than a guess at where the user keeps things.
fn workspace_roots() -> &'static [String] {
    static ROOTS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    ROOTS.get_or_init(|| {
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut roots = Vec::new();
        if let Some(repo) = manifest.parent().and_then(|p| p.parent()) {
            roots.push(repo.to_string_lossy().into_owned());
        }
        if let Some(mobile) = manifest.parent() {
            roots.push(mobile.to_string_lossy().into_owned());
        }
        roots
    })
}

/// Create the log directory with the same posture the desktop sink gives it.
///
/// Desktop borrows `super::sink::prepare_dir`; mobile has no sink, so the body
/// lives here. A `0700` directory blocks other local users from traversing into
/// it at all and covers the crash record without a per-file rule. It does not
/// replace the file mode below, because the protection does not travel with the
/// file on a copy out of the directory. Non-unix has no file modes; the
/// directory sits under the app's own container and inherits its ACL.
#[cfg(unix)]
fn prepare_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
}

/// Create `dir` if needed.
#[cfg(not(unix))]
fn prepare_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)
}

/// Write the record, truncating the previous one. Best effort.
fn write_record(log_dir: &Path, location: &str) -> std::io::Result<()> {
    prepare_dir(log_dir)?;
    // `truncate(true)` is the "one file maximum" rule: the next crash replaces
    // this one rather than appending to it. The mode is set at CREATE for the
    // same reason the directory's is: `0600` carries no group or other bits for
    // umask to strip, and a chmod afterwards leaves a window.
    let mut options = std::fs::OpenOptions::new();
    options.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(log_dir.join(CRASH_FILE_NAME))?;
    std::io::Write::write_all(&mut file, &record_bytes(location))
}

/// The record's state, or `None` when there is no record.
///
/// A malformed record reads as present with an unknown date rather than as
/// absent: saying "there was a crash and the file is unreadable" is the honest
/// answer, and hiding it would make the surface lie about the residue.
pub fn read_state(log_dir: &Path) -> Option<CrashState> {
    let raw = match std::fs::read_to_string(log_dir.join(CRASH_FILE_NAME)) {
        Ok(raw) => raw,
        // ABSENT is the only "no record" answer. A present-but-unreadable file
        // is reported as present with an unknown date, which is the sentence
        // above taken literally and is why `at_epoch_seconds` may be `0`. Folding
        // it into `None` would hide a no-consent artefact from the surface, so
        // its lifetime would be unbounded, which is the one thing such a record
        // may not be.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(_) => {
            return Some(CrashState {
                at_epoch_seconds: 0,
            })
        }
    };
    let at_epoch_seconds = raw
        .lines()
        .find_map(|line| line.strip_prefix("# at_epoch_seconds: "))
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(0);
    Some(CrashState { at_epoch_seconds })
}

/// Delete the record. Absent is success: the caller's intent is "no record".
pub fn clear(log_dir: &Path) -> std::io::Result<()> {
    let path = log_dir.join(CRASH_FILE_NAME);
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use myne_core::test_support::ScopedTempDir;

    #[test]
    fn a_real_panic_writes_the_record() {
        // The hook is host code, so it writes with no subscriber involved at
        // all: this test never installs one. That is the parity claim the port
        // exists to keep, because the phone's subscriber is stdout-only and a
        // panic used to leave nothing behind anywhere.
        //
        // `install` is process-global and once-guarded, so this is the single
        // installer for the test binary; later tests in this module that panic
        // would land in the same directory, which is harmless.
        let dir = ScopedTempDir::new("crash-record-hook").expect("tempdir");
        install(dir.path().to_path_buf());

        let handle = std::thread::spawn(|| {
            panic!("a test panic whose message must not reach the record");
        });
        // The panic is expected; swallow it so the hook is what is under test.
        assert!(handle.join().is_err());

        let raw = std::fs::read_to_string(dir.path().join(CRASH_FILE_NAME))
            .expect("the hook wrote a record");
        assert!(
            raw.contains("# location: "),
            "a record names where the panic happened: {raw:?}"
        );
        assert!(
            !raw.contains("a test panic whose message must not reach the record"),
            "the panic MESSAGE must never be written: it is arbitrary text that can \
             carry a note id or a note body"
        );
    }

    #[test]
    fn a_dependency_panic_cannot_carry_the_build_machines_path_into_the_record() {
        // A panic inside a dependency records a REGISTRY path, and the surface
        // invites the user to attach this file to a public issue. The tail is
        // kept because it is what a maintainer acts on.
        let built = workspace_relative(
            "/Users/somebody/.cargo/registry/src/index.crates.io-6f17d22bba15001f/tokio-1.44.0/src/runtime/task.rs",
            91,
        );
        assert_eq!(
            built,
            "registry/src/index.crates.io-6f17d22bba15001f/tokio-1.44.0/src/runtime/task.rs:91"
        );
        assert!(!built.contains("/Users/somebody"));

        // A first-party panic keeps its workspace-relative shape, which is what
        // the module doc claims the payload holds. Built from the REAL
        // compiled-in root, so this exercises the stripping rather than a
        // fixture that happens to look like it. `core/` is the interesting case
        // here: it lives under the repo root and NOT under `mobile/`.
        let repo_root = workspace_roots()
            .first()
            .expect("the compiled-in repo root");
        let first_party = format!(
            "{}/core/src/plugins/notes/commands.rs",
            repo_root.trim_end_matches('/')
        );
        assert_eq!(
            workspace_relative(&first_party, 412),
            "core/src/plugins/notes/commands.rs:412"
        );
        // A path with neither marker is passed through rather than mangled.
        assert_eq!(workspace_relative("main.rs", 1), "main.rs:1");

        // **The case the boundary fix was written for.** A sibling directory
        // whose name merely STARTS WITH the root's name used to strip to
        // `-agents/...`, a location that does not exist (myne#860 review). A
        // revert to the bare `strip_prefix(root)` body now fails here.
        let sibling = format!(
            "{}-agents/src/lib.rs",
            repo_root.trim_end_matches(['/', '\\'])
        );
        assert_eq!(
            workspace_relative(&sibling, 1),
            format!("{sibling}:1"),
            "a sibling directory must NOT be stripped as if it were under the root"
        );
    }

    #[test]
    fn the_record_carries_the_location_the_version_and_the_platform_and_no_message() {
        let raw = String::from_utf8(record_bytes("core/src/plugins/notes/commands.rs:412"))
            .expect("utf8");
        assert!(raw.contains("# location: core/src/plugins/notes/commands.rs:412\n"));
        assert!(raw.contains(&format!("# version: {}\n", env!("CARGO_PKG_VERSION"))));
        assert!(raw.contains(&format!("# platform: {}\n", std::env::consts::OS)));
        // The payload discipline, asserted as an absence: no field here can
        // hold a panic message, so none is written.
        assert!(
            !raw.contains("message"),
            "a panic message can carry a note id or a note body; none is written"
        );
    }

    #[test]
    fn the_record_round_trips_and_reports_its_date() {
        let dir = ScopedTempDir::new("crash-record-roundtrip").expect("tempdir");
        assert!(read_state(dir.path()).is_none(), "no record yet");

        write_record(dir.path(), "mobile/src-tauri/src/lib.rs:1").expect("write");

        let state = read_state(dir.path()).expect("a record now exists");
        assert!(
            state.at_epoch_seconds > 1_600_000_000,
            "the date is a real wall-clock second, not a placeholder zero"
        );
    }

    #[test]
    fn a_second_crash_replaces_the_first_rather_than_appending() {
        let dir = ScopedTempDir::new("crash-record-bounded").expect("tempdir");
        write_record(dir.path(), "first.rs:1").expect("first");
        write_record(dir.path(), "second.rs:2").expect("second");

        let raw = std::fs::read_to_string(dir.path().join(CRASH_FILE_NAME)).expect("read");
        assert!(raw.contains("second.rs:2"));
        assert!(
            !raw.contains("first.rs:1"),
            "one file maximum: the next crash overwrites, it does not accumulate a history"
        );
        assert_eq!(raw.matches("# myne crash record").count(), 1);
    }

    #[test]
    fn clearing_is_idempotent() {
        let dir = ScopedTempDir::new("crash-record-clear").expect("tempdir");
        write_record(dir.path(), "a.rs:1").expect("write");
        clear(dir.path()).expect("clear");
        assert!(read_state(dir.path()).is_none());
        clear(dir.path()).expect("clearing an absent record is success, not an error");
    }

    #[test]
    fn a_malformed_record_reads_as_present_with_an_unknown_date() {
        // Hiding it would make the surface claim there is no residue when there
        // is one; a zero date says "present, unreadable".
        let dir = ScopedTempDir::new("crash-record-malformed").expect("tempdir");
        std::fs::write(dir.path().join(CRASH_FILE_NAME), b"not a record").expect("seed");

        let state = read_state(dir.path()).expect("present");
        assert_eq!(state.at_epoch_seconds, 0);
    }
}
