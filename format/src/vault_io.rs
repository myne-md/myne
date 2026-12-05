// SPDX-License-Identifier: AGPL-3.0-only
//! The vault filesystem seam, host-free half.
//!
//! Moved out of `myne-core` so the `format/` crate can carry the `VaultIo`
//! trait without dragging the `StdVaultIo` implementation, which needs
//! `myne-core`'s `task::run_blocking` and `atomic_write`. The trait and its
//! supporting types live here; the native and wasm implementations stay in
//! their host crates.
//!
//! The export walk in this crate does NOT take `&dyn VaultIo` — it is the
//! native-only `std::fs` path a decrypter can run with no host (see
//! `export_walk`'s own header). What takes the trait is `myne-core`'s export
//! command, which stages through the seam and delegates the tree build here.
//!
//! # Why it is async, which is forced rather than chosen
//!
//! OPFS handle acquisition is asynchronous and a Worker cannot block its event
//! loop on a promise, so there is no synchronous implementation to write. The
//! `#[async_trait]` attribute is required because Rust 1.96's native
//! async-fn-in-trait is not `dyn`-compatible, and core holds `&dyn VaultIo`.

use crate::io_failure_kind::IoFailureKind;
use std::path::Path;

/// `Result` with the seam's closed error type.
pub type IoResult<T> = Result<T, IoFailureKind>;

/// One entry from [`VaultIo::read_dir`].
///
/// Carries the **name**, not a full path. Two reasons: OPFS yields names from an
/// async iterator over a directory handle and has no path API at all, so a path
/// would have to be reassembled; and every caller already holds the parent it
/// passed in, so the reassembly is trivial and unambiguous on its side.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirEntry {
    /// The entry's file name, with no directory component.
    pub name: String,
    /// `true` for a directory.
    ///
    /// OPFS distinguishes only files from directories — there are no symlinks,
    /// no devices, no sockets. That is a strictly smaller vocabulary than a real
    /// filesystem's, and the seam exposes the intersection so a caller cannot
    /// write logic that only works on one target.
    pub is_dir: bool,
}

/// What a caller can learn about a file WITHOUT reading it.
///
/// A deliberately tiny pair, added for the quarantine listing. Both fields
/// exist on both arms: `std::fs::Metadata` on native, and OPFS's
/// `FileSystemFileHandle.getFile()` → `File.size` / `File.lastModified` in a
/// browser.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileStat {
    /// Size in bytes.
    pub size: u64,
    /// Last-modified time, epoch milliseconds. `None` when the platform will not
    /// say — treated as "unknown", never as "epoch".
    pub modified_epoch_ms: Option<u64>,
}

/// How a write should be performed.
///
/// One options struct rather than the three entry points `atomic_write` has
/// today, because the wasm arm implements **none** of the temp-file mechanics
/// that distinguish them and would otherwise carry three identical bodies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WriteOpts {
    /// Overwrite an existing file. When `false`, a write to an existing path
    /// fails rather than replacing it.
    pub replace: bool,
    /// Create with owner-only permissions (`0600` on Unix).
    ///
    /// **A no-op on the wasm arm, correctly:** OPFS is origin-scoped, so there
    /// is no other principal on the origin to exclude.
    pub private: bool,
    /// Use a randomized temp-file name that never clobbers a pre-existing file.
    ///
    /// For writes to a **user-owned destination** (the export commands), where a
    /// fixed `<path>.tmp` could silently truncate a user's own file.
    pub unclobbered: bool,
}

impl Default for WriteOpts {
    /// The vault-internal default: replace, owner-only, fixed temp name.
    fn default() -> Self {
        Self {
            replace: true,
            private: true,
            unclobbered: false,
        }
    }
}

impl WriteOpts {
    /// A write to a user-chosen export destination: no clobbering, no `0600`.
    pub fn export() -> Self {
        Self {
            replace: true,
            private: false,
            unclobbered: true,
        }
    }

    /// Create-new semantics: fail if the path already exists.
    pub fn create_new() -> Self {
        Self {
            replace: false,
            ..Self::default()
        }
    }
}

/// The filesystem, as `myne-core` uses it.
///
/// Ten methods, derived from a measured survey of the crate's production call
/// sites rather than from a guess at what a filesystem is. The long tail of
/// `std::fs` collapses because most of it is one operation in different
/// clothes: `read_to_string` is [`read`](VaultIo::read) plus a UTF-8 decode, and
/// `metadata`/`symlink_metadata` are, at every production site, existence checks.
///
/// The last two, [`append`](VaultIo::append) and [`truncate`](VaultIo::truncate),
/// arrived with the append-only search delta log (`protocol.md` §9.6.6,
/// myne-md/myne#87): a log is the one shape a whole-file [`write`](VaultIo::write)
/// cannot express at proportional cost, and both have correct whole-file
/// defaults so no implementation had to change to keep compiling.
///
/// **Deliberately not here:** streaming reads. The eight `File::open` sites are
/// attachment reads that stream to avoid holding a large file in memory twice,
/// and `read() -> Vec<u8>` does not preserve that.
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
pub trait VaultIo: Send + Sync {
    /// Read a whole file.
    async fn read(&self, path: &Path) -> IoResult<Vec<u8>>;

    /// Read at most `len` bytes from the start of a file.
    ///
    /// Returns fewer bytes than asked for at end-of-file; the caller checks the
    /// length rather than receiving an error, because "shorter than expected" is
    /// a normal answer for a truncated or foreign file.
    async fn read_prefix(&self, path: &Path, len: usize) -> IoResult<Vec<u8>>;

    /// Write a whole file.
    ///
    /// On the native arm this carries `atomic_write`'s durability contract
    /// verbatim: temp file → `fsync` → platform rename → parent-directory sync,
    /// so a crash leaves either the previous file or no file, never a
    /// half-written one.
    async fn write(&self, path: &Path, bytes: &[u8], opts: WriteOpts) -> IoResult<()>;

    /// Append `bytes` to the end of a file, creating it when it is absent.
    ///
    /// **The default is correct and whole-file.** It reads the current bytes,
    /// appends, and writes the result back through [`Self::write`], so an
    /// implementation that cannot seek stays correct and pays a rewrite. That is
    /// the fallback `protocol.md` §9.6.6 names for a store with neither
    /// primitive, and it is why adding this method broke no implementation.
    ///
    /// A store that CAN append MUST override it: `StdVaultIo` does, through
    /// `OpenOptions::append`. The browser arm inherits the default today and
    /// overrides it in the host slice, where OPFS reaches the same primitive
    /// through its synchronous access handle.
    ///
    /// Neither path is atomic, and the caller must not want it to be. A crash
    /// mid-append leaves a prefix of complete writes plus one torn tail; the
    /// append-only consumers in this vault frame every record and drop an
    /// incomplete tail (`protocol.md` §9.6.7), which is what makes an
    /// unatomic append safe here.
    async fn append(&self, path: &Path, bytes: &[u8]) -> IoResult<()> {
        let mut current = match self.read(path).await {
            Ok(existing) => existing,
            Err(IoFailureKind::NotFound) => Vec::new(),
            Err(e) => return Err(e),
        };
        current.extend_from_slice(bytes);
        self.write(path, &current, WriteOpts::default()).await
    }

    /// Set a file's length to `len` bytes.
    ///
    /// `len` shorter truncates; `len` longer zero-fills, which is the `set_len`
    /// contract both arms implement. A caller that appends to a log after a crash
    /// truncates to the end of the last complete record before it writes again
    /// (`protocol.md` §9.6.8, flush step 4), so it never extends.
    ///
    /// **The default is correct and whole-file**, for the same reason as
    /// [`Self::append`]: read, resize, write back. `StdVaultIo` overrides it
    /// with `File::set_len`.
    ///
    /// A missing file is [`IoFailureKind::NotFound`], not success: a caller that
    /// wants idempotence says so at the call site, the same rule
    /// [`Self::remove_file`] follows.
    async fn truncate(&self, path: &Path, len: u64) -> IoResult<()> {
        let current = match self.read(path).await {
            Ok(existing) => existing,
            Err(IoFailureKind::NotFound) => return Err(IoFailureKind::NotFound),
            Err(e) => return Err(e),
        };
        let len = usize::try_from(len).map_err(|_| IoFailureKind::Other)?;
        let mut next = current;
        next.resize(len, 0);
        self.write(path, &next, WriteOpts::default()).await
    }

    /// Whether a person credential written through [`Self::write`] survives the session.
    ///
    /// `true` for every filesystem, and the default states that. The browser's wrapper answers
    /// `false` because it holds `person-auth.json` and the sealed keypair in the Worker's memory
    /// and nowhere else (`web/wasm/src/person_io.rs`, myne-md/myne#911 task 13): every OTHER
    /// file it is handed does persist, which is why this is a question about one class of file
    /// rather than about the implementation.
    ///
    /// The one caller is the device-credential mint (`decisions/protocol/0784`), and the reason
    /// it asks the seam instead of the target arch is the seam's own rule: `myne-core` has no
    /// business knowing which host it runs on. A verifier minted where the secret cannot be kept
    /// is a verifier on the account that nobody can authenticate with.
    fn keeps_person_credential_at_rest(&self) -> bool {
        true
    }

    /// Every stored copy of a singleton file, **newest first**.
    ///
    /// An empty list means the file does not exist; an `Err` means the store
    /// could not be consulted. Those are different answers and callers already
    /// distinguish them.
    async fn read_candidates(&self, path: &Path) -> IoResult<Vec<Vec<u8>>> {
        match self.read(path).await {
            Ok(bytes) => Ok(vec![bytes]),
            Err(IoFailureKind::NotFound) => Ok(Vec::new()),
            Err(e) => Err(e),
        }
    }

    /// Remove one file. Absent is an error ([`IoFailureKind::NotFound`]), not
    /// success — callers that want idempotence say so at the call site, where
    /// the intent is visible.
    async fn remove_file(&self, path: &Path) -> IoResult<()>;

    /// Remove a directory and everything under it.
    async fn remove_dir_all(&self, path: &Path) -> IoResult<()>;

    /// Create a directory and any missing parents. Succeeds if it already exists.
    async fn create_dir_all(&self, path: &Path) -> IoResult<()>;

    /// List a directory's immediate children.
    ///
    /// Order is **unspecified** on both arms, matching `std::fs::read_dir`,
    /// which is also unordered. A caller that needs a stable order sorts.
    async fn read_dir(&self, path: &Path) -> IoResult<Vec<DirEntry>>;

    /// Whether a path exists.
    async fn exists(&self, path: &Path) -> IoResult<bool>;

    /// Whether a path exists **and is a directory**.
    async fn is_dir(&self, path: &Path) -> IoResult<bool>;

    /// Size + last-modified for one file, without reading it.
    ///
    /// Defaults to "unknown" rather than being required.
    async fn stat(&self, path: &Path) -> IoResult<Option<FileStat>> {
        let _ = path;
        Ok(None)
    }

    /// Move a file.
    async fn rename(&self, from: &Path, to: &Path) -> IoResult<()>;
}
