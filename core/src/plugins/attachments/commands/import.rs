// SPDX-License-Identifier: AGPL-3.0-only
//! `commands` submodule: the import pipeline and its ingest policy (audit 8.1 #35).
//!
//! Wired from `commands/mod.rs`, which owns the shared catalog layer and the
//! re-export surface every caller imports through.

use super::super::extract_types;
// Only the native arm of the text-cache write below reaches this module: the
// web build passes `no_op_extract`, so its cache branch is cfg'd out entirely.
#[cfg(not(target_arch = "wasm32"))]
use super::super::text_cache;
use super::*;

/// The `source` argument to [`attachment_import`].
///
/// `Bytes` is the paste / drop path: the WebView hands the raw file
/// bytes inline (as a JSON array of numbers, one per byte — see
/// [`ImportSource::BytesB64`] for why that is the slow arm and which one to
/// reach for) plus the caller-claimed `filename` (for the catalog display
/// name; the actual content-type is always re-sniffed, never trusted from
/// here). `Path` is the picker / OS-drop path: the host reads the file itself.
///
/// Serde is internally tagged (`{"kind":"bytes","bytes":[..],"filename":".."}`
/// / `{"kind":"path","path":".."}`) so the TS side is a discriminated
/// union. Hand-mirrored by the insert UX (sub-feature 5).
#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ImportSource {
    /// Inline bytes (paste / in-WebView drop). `filename` is the
    /// caller-supplied display name; if `None`, a name is auto-generated
    /// from the sniffed content-type.
    ///
    /// Reaches Rust as a JSON array with one number per byte, so the WebView
    /// must materialize that array before anything is sent. Reach for
    /// [`ImportSource::BytesB64`] instead for anything the user could have
    /// picked at size.
    Bytes {
        bytes: Vec<u8>,
        filename: Option<String>,
    },
    /// Inline bytes, base64-encoded. The same payload as
    /// [`ImportSource::Bytes`] and the arm the mobile file picker uses.
    ///
    /// # Why base64 rather than the number array above
    ///
    /// `Bytes` costs the WebView one JS number per byte before the request
    /// exists: a 5 MiB file becomes roughly 40 MiB of transient heap, and a file
    /// at the 64 MiB cap reaches into the hundreds of MB — in a WebView that iOS
    /// kills rather than warns about. Base64 costs one string of ~1.34 bytes per
    /// input byte *after* the source buffer, which is a rounding error beside it.
    ///
    /// # Why not Tauri's raw request body instead
    ///
    /// It is faster still, and it is what `tauri::ipc::InvokeBody::Raw` exists
    /// for — but Tauri's own documentation for that enum states the limit
    /// plainly: **on Android `InvokeBody::Raw` is not supported and the enum
    /// always contains `Json`**. A command that read a raw body would therefore
    /// refuse every import on Android, the one mobile platform with no automated
    /// UI coverage in this repository, while working on iOS. The same
    /// documentation recommends base64 for exactly this case, and this arm is
    /// that recommendation.
    ///
    /// # The encoding is `STANDARD`, and a bad payload is refused
    ///
    /// `STANDARD` is what the WebView's `btoa` produces. An undecodable payload
    /// is an error rather than an empty import: a zero-byte attachment would be a
    /// silent success at the wrong size.
    #[serde(rename = "bytes_b64")]
    BytesB64 {
        bytes_b64: String,
        filename: Option<String>,
    },
    /// A filesystem path (native picker / OS drag-drop). The host reads
    /// the bytes; the display filename is derived from the path's final
    /// component.
    Path { path: String },
}

/// The success payload of [`attachment_import`] — the stored id (hex)
/// plus its catalog metadata, so the caller can render the attachment
/// immediately without a follow-up `catalog_list`.
///
/// Hand-mirrored on the TS side by the insert / library consumers.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ImportedAttachment {
    /// The content-addressed attachment-id, lowercase hex (64 chars).
    /// This is the on-disk filename and the `attachment://<id>` path.
    pub id: String,
    /// The re-sniffed allowlisted MIME (authoritative, not the
    /// caller-claimed type).
    pub content_type: String,
    /// The display filename stored in the catalog.
    pub filename: String,
    /// The file size in bytes.
    pub size: u64,
    /// Creation timestamp (UNIX seconds) recorded in the catalog. For a
    /// dedup hit this is the ORIGINAL import's timestamp (the existing
    /// entry is returned verbatim, not overwritten).
    pub created_at: u64,
    /// `true` when this id already existed (dedup hit — no new blob was
    /// written); `false` when a fresh blob + catalog entry were created.
    pub deduplicated: bool,
    /// The byte length before ingest-time compression
    /// (`ingest-image-compression`), present only on a fresh (non-dedup)
    /// import where the transform actually reduced the stored bytes.
    /// `None` on a dedup hit, an unchanged transform, an ineligible source,
    /// or the preference being off — every one of those cases must leave
    /// the insert-time notice silent (PRD story 4). Not persisted anywhere;
    /// this is a one-shot IPC-response signal, not a catalog field.
    pub original_size: Option<u64>,
    /// `true` only when `original_size` is `Some` and the re-encode also
    /// changed the stored container (e.g. PNG → lossless WebP); otherwise
    /// `false`. Lets the insert-time notice mention a container swap
    /// without knowing the pre-compression content-type.
    pub container_changed: bool,
}

/// Stored `content_type` for an import whose bytes the sniffer does not
/// recognize (MYND-173). It is a catalog hint only — it is NOT a member
/// of [`sniff::ALLOWLISTED_CONTENT_TYPES`], so the `attachment://` handler
/// never emits it (it re-sniffs and only serves allowlisted types). An
/// octet-stream attachment renders in the editor as an export-only
/// file-card and is never served inline.
const OCTET_STREAM: &str = "application/octet-stream";

/// The file extension conventionally implied by an allowlisted content-type
/// (falls back to `"bin"` for anything else, e.g. `application/octet-stream`).
/// Shared by [`auto_filename`] and [`rename_extension_for_content_type`], the
/// two places that need to turn a content-type back into a display name.
fn extension_for_content_type(content_type: &str) -> &'static str {
    match content_type {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "application/pdf" => "pdf",
        _ => "bin",
    }
}

/// Derive a display filename for a byte-source import when the caller
/// did not supply one: a fixed stem plus the extension implied by the
/// sniffed content-type. (For path imports the final path component is
/// used instead — see [`attachment_import_with_dir`].)
pub(super) fn auto_filename(content_type: &str) -> String {
    format!("attachment.{}", extension_for_content_type(content_type))
}

/// Swap `filename`'s extension to match `content_type` after ingest-time
/// compression changed the stored container (PRD story 17: an exported
/// `screenshot.png` that is actually WebP bytes is a lie the filename tells).
/// Replaces a trailing `.ext` when one exists, else appends the new extension.
pub(super) fn rename_extension_for_content_type(filename: &str, content_type: &str) -> String {
    let ext = extension_for_content_type(content_type);
    // `rfind` with an `i > 0` guard rather than `rsplit_once`: a LEADING dot is
    // not an extension separator. `rsplit_once` splits `.hidden` into an empty
    // stem plus `hidden`, so the rename would drop the user's whole filename
    // and store the attachment as `.webp`. A dotfile-shaped name has no
    // extension to replace — its stem is the entire string, and it gains the
    // new suffix like any other extensionless name.
    match filename.rfind('.') {
        Some(i) if i > 0 => format!("{}.{ext}", &filename[..i]),
        _ => format!("{filename}.{ext}"),
    }
}

// ---- attachment_import --------------------------------------------------

/// `Slot::Unlocked`-gated attachment import. See module-level docs for
/// the full pipeline narration. The Tauri wrapper resolves
/// `app_data_dir` then delegates to [`attachment_import_with_dir`] so
/// tests exercise the core against a `ScopedTempDir` without a Tauri
/// runtime.
pub async fn attachment_import_from_host(
    host: &dyn HostCtx,
    io: &dyn VaultIo,
    state: &VaultRuntimeState,
    hooks: &crate::hooks::Hooks,
    source: ImportSource,
    // Where the file lands (myne-md/myne#913). `Library` for every caller that
    // is not pasting into a conversation.
    scope: AttachmentScope,
) -> Result<ImportedAttachment, AttachmentImportError> {
    let dir = vault_dir_from_host(host, state.active_vault_id().await)
        .map_err(AttachmentImportError::from)?;
    let result = attachment_import_with_dir(io, host, &dir, state, source, scope).await;
    // MYND-468: a fresh import (not a dedup hit) is a local sync change — the
    // blob + catalog must push on the next coalesced cycle.
    if matches!(&result, Ok(imported) if !imported.deduplicated) {
        hooks.bump_local_change();
    }
    result
}

/// IPC wrapper. Delegates; the command name and payload the frontend
/// sends are unchanged because this IS the registered command.
#[cfg(all(feature = "tauri-ipc", not(target_arch = "wasm32")))]
#[tauri::command]
pub async fn attachment_import<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, VaultRuntimeState>,
    hooks: State<'_, crate::hooks::Hooks>,
    source: ImportSource,
    // Where the file lands (myne-md/myne#913): `None` is the attachment library,
    // `Some("chat")` a conversation's own file. A string rather than the enum so
    // the wire shape is stable if a third placement ever appears; an unknown
    // value is refused by mapping to the library, which is the placement that
    // lists the file rather than one that hides it from the user who imported it.
    scope: Option<String>,
) -> Result<ImportedAttachment, AttachmentImportError> {
    attachment_import_from_host(
        &TauriHost::new(app),
        &crate::vault_io::StdVaultIo,
        state.inner(),
        hooks.inner(),
        source,
        scope_for_wire(scope.as_deref()),
    )
    .await
}

/// Map the wire's scope string to the enum. Anything unrecognised is the
/// library: a file the user imported must never become invisible because a
/// client sent a word this build does not know.
pub fn scope_for_wire(raw: Option<&str>) -> AttachmentScope {
    match raw {
        Some("chat") => AttachmentScope::Chat,
        _ => AttachmentScope::Library,
    }
}

/// Testable core of [`attachment_import`] — the **extraction-free** import
/// (the mobile + core-command path). Desktop uses
/// [`attachment_import_with_dir_ext`] with its real text extractor so the eager
/// `MYE1` cache is populated for search parity; this wrapper injects a no-op
/// extractor, so no cache blob is written.
///
/// Steps: read the source bytes (first-line `Zeroizing`-wrapped),
/// enforce the cap, sniff the type (unrecognized ⇒ `octet-stream`,
/// MYND-173), peek the slot
/// for `(items_key, items_key_id, root_key)`, read the catalog, dedup on
/// the computed id, else encode + `atomic_write` the `MYA1` blob and
/// upsert + `atomic_write` the `MYC1` catalog. Returns the id + metadata.
pub async fn attachment_import_with_dir(
    io: &dyn VaultIo,
    host: &dyn HostCtx,
    vault_dir: &Path,
    state: &VaultRuntimeState,
    source: ImportSource,
    scope: AttachmentScope,
) -> Result<ImportedAttachment, AttachmentImportError> {
    attachment_import_with_dir_ext(
        io,
        host,
        vault_dir,
        state,
        source,
        IngestPolicy {
            scope,
            ..IngestPolicy::fresh()
        },
        no_op_extract,
    )
    .await
}

/// No-op text extractor: reports every input as `Unsupported`, so the eager
/// `MYE1` cache write in [`attachment_import_with_dir_ext`] is skipped. This is
/// the extractor the core `attachment_import` command + the mobile client use
/// (no extraction step); desktop injects the real `lopdf`/`zip`/`quick-xml` one.
fn no_op_extract(_content_type: &str, _filename: &str, _bytes: &[u8]) -> ExtractedText {
    ExtractedText::negative(
        extract_types::ExtractStatus::Unsupported,
        extract_types::SourceFormat::Other,
    )
}

/// Whether the ingest path may re-encode an eligible image on the way in.
///
/// An enum rather than a `bool` because a bare `true`/`false` at a call site
/// says nothing about WHY, and the two reasons are not symmetric. The ordinary
/// paste / drop / file-pick path is [`Self::Apply`]: the bytes are arriving from
/// outside the vault for the first time and the compression preference is the
/// user's answer about them. [`Self::SkipAlreadyCanonical`] exists for exactly
/// one caller, the vault-import re-seal (myne-md/myne#464), where the bytes are
/// already a Myne vault's stored bytes and have been through this gate once
/// under their own vault's preference. Re-encoding them there is generation
/// loss on a copy the user did not ask to have re-processed.
///
/// It disables a lossy TRANSFORM and nothing else. The MIME allowlist re-sniff,
/// the 64 MiB cap and every AEAD step are unaffected by it, which is the
/// distinction that makes this parameter acceptable where a flag switching off
/// the sniff would not be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngestCompression {
    /// Honour `attachment_compression_enabled` and compress an eligible image.
    Apply,
    /// Store the bytes verbatim. The caller is copying bytes that are already
    /// canonical inside some Myne vault.
    SkipAlreadyCanonical,
}

/// The two ingest knobs that are not the bytes themselves, bundled.
///
/// Bundled rather than passed as two more parameters because they belong to one
/// question: what this caller knows about where the bytes came from. The
/// ordinary paste / drop / file-pick path knows nothing (they are new, stamp
/// now, honour the compression preference); the vault-import re-seal knows both
/// (they carry their own creation time, and they are already some Myne vault's
/// canonical bytes). Keeping them together is what stops a future caller from
/// answering one and forgetting the other.
#[derive(Debug, Clone, Copy)]
pub struct IngestPolicy {
    /// Override for the fresh entry's `created_at` (UNIX seconds). `None` stamps
    /// the current time, the ordinary path. A caller re-materializing a file
    /// with its own original timestamp (a backup restore, a vault import)
    /// passes `Some`, which also governs the unused-cleanup grace window
    /// (`UNUSED_CLEANUP_GRACE_SECS`): a restored file whose original creation
    /// predates the window is not withheld as "recently added". Ignored on a
    /// dedup hit, where the existing entry's `created_at` wins, and ignored
    /// again when the import REVIVES a tombstone: the revival's whole
    /// correctness rests on its timestamp postdating the tombstone's
    /// `deleted_at`, so a historical one would lose the merge and the file
    /// would be deleted again on the next sync.
    pub created_at_override: Option<u64>,
    pub compression: IngestCompression,
    /// Which surface the new entry belongs to (myne-md/myne#913).
    ///
    /// `Library` for every ordinary import: file picker, drop, the attachment
    /// library's own "add". `Chat` only for a file pasted into a conversation,
    /// which stores it encrypted and keeps it out of the library listing. It
    /// lives on the policy rather than in the function signature because an
    /// import has exactly one placement and every caller already builds one of
    /// these.
    pub scope: AttachmentScope,
}

impl IngestPolicy {
    /// Bytes arriving from outside any vault for the first time: stamp now,
    /// honour the user's compression preference.
    pub fn fresh() -> Self {
        Self {
            created_at_override: None,
            compression: IngestCompression::Apply,
            scope: AttachmentScope::Library,
        }
    }
}

/// Testable core of [`attachment_import`], with the text-extraction *producer*
/// injected as `extract` so this module (in `myne-core`) never depends on the
/// desktop-only `lopdf`/`zip`/`quick-xml` extractor. Desktop passes its real
/// extractor (eager `MYE1` cache — search parity); mobile / the core command
/// pass [`no_op_extract`] (no extraction step).
pub async fn attachment_import_with_dir_ext<F>(
    io: &dyn VaultIo,
    host: &dyn HostCtx,
    vault_dir: &Path,
    state: &VaultRuntimeState,
    source: ImportSource,
    policy: IngestPolicy,
    extract: F,
) -> Result<ImportedAttachment, AttachmentImportError>
where
    F: Fn(&str, &str, &[u8]) -> ExtractedText + Send + 'static,
{
    // (1) Materialize the source bytes + the display filename. For the
    //     path arm, the host reads the file. The bytes are wrapped in a
    //     `Zeroizing` on the first non-doc statement of their lifetime so
    //     every early-return drops + wipes them (Plaintext-IPC pattern —
    //     attachment bytes are AS-sensitive plaintext until encrypted).
    let (file_bytes, claimed_filename): (Zeroizing<Vec<u8>>, Option<String>) = match source {
        ImportSource::Bytes { bytes, filename } => (Zeroizing::new(bytes), filename),
        ImportSource::BytesB64 {
            bytes_b64,
            filename,
        } => (
            Zeroizing::new(
                // `STANDARD` is what the WebView's `btoa` produces. A payload that
                // will not decode is refused rather than imported empty: an
                // attachment at zero bytes is a silent success at the wrong size.
                // The tag is the contract's retained one — see
                // `AttachmentImportError::UnsupportedType` — so no new wire variant
                // is owed for it.
                B64.decode(bytes_b64.as_bytes())
                    .map_err(|_| AttachmentImportError::UnsupportedType)?,
            ),
            filename,
        ),
        ImportSource::Path { path } => {
            let p = PathBuf::from(path);
            // Bound the allocation BEFORE reading the whole file: a huge picked /
            // drag-dropped file (e.g. a multi-GB video) would otherwise be pulled
            // into RAM in full and OOM the host before the `len()` cap check
            // below could fire. The Bytes arm is already materialized by the
            // WebView, so only the Path arm (the host reads the file) needs this.
            //
            // A **prefix read of cap+1** rather than a `metadata()` size probe
            // (task 44): it needs no seam method beyond the two the storage seam
            // already has, it costs one syscall instead of two, and it closes a
            // TOCTOU the size probe left open — a file that grows between the
            // `stat` and the read used to be read in full anyway. `cap+1` bytes
            // arriving means "at least cap+1", which is over.
            let bytes = io
                .read_prefix(&p, MAX_ATTACHMENT_IMPORT_LEN + 1)
                .await
                .map_err(AttachmentImportError::from)?;
            if bytes.len() > MAX_ATTACHMENT_IMPORT_LEN {
                return Err(AttachmentImportError::Oversize {
                    cap_bytes: MAX_ATTACHMENT_IMPORT_LEN,
                });
            }
            // Derive the display name from the final path component; the
            // raw path itself is DENY-listed and never logged.
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .map(|s| s.to_string());
            (Zeroizing::new(bytes), name)
        }
    };

    // (2) Cap enforcement BEFORE any allocation-heavy work. The codec
    //     also enforces this, but rejecting here yields the distinct
    //     `Oversize` UX surface instead of a generic encode failure.
    if file_bytes.len() > MAX_ATTACHMENT_IMPORT_LEN {
        tracing::debug!(
            stage = "cap_check",
            error_kind = "Oversize",
            "attachment_import rejected: file exceeds 64 MiB cap"
        );
        return Err(AttachmentImportError::Oversize {
            cap_bytes: MAX_ATTACHMENT_IMPORT_LEN,
        });
    }

    // (3) Content-type sniff. The sniffer recognizes ONLY the render
    //     allowlist (image/* + svg + pdf); anything else is stored as an
    //     opaque attachment with `application/octet-stream` (MYND-173).
    //     Accepting arbitrary bytes is safe because a non-allowlisted type
    //     is never served inline by the `attachment://` handler nor
    //     rendered — it surfaces in the editor as an export-only file-card,
    //     so a `.png`-renamed binary cannot become a scriptable served
    //     resource; the user only gets its bytes back verbatim via Export.
    let content_type = sniff_content_type(&file_bytes).unwrap_or(OCTET_STREAM);
    tracing::debug!(stage = "sniff", content_type = content_type);

    // (3b) Ingest-time compression gate (ingest-image-compression). Sits
    // BEFORE the slot-holding guard below, on purpose, for two reasons: the
    // transform itself is a pure function over bytes that needs no key
    // material, and the preference read below takes its own momentary slot
    // peek (`prefs_read_with_dir`) — re-entering the slots `RwLock`'s read
    // side while a `SlotReadGuard` from `hold_unlocked_attachment_material`
    // is already held is the reentrant-lock hazard `vault_unlock/state.rs`
    // documents (a writer queued in between the two reads can starve the
    // second one). Running the gate here needs no guard at all.
    //
    // The eligibility question is asked FIRST and answered by `compress`
    // itself: a PDF, a zip or a voice clip can never be compressed, and must
    // not pay a `vault.prefs` decrypt and a full-size buffer copy to be told
    // so. The prefs read is short-circuited away for them.
    //
    // The preference read diverges deliberately from `attachment_ocr_enabled`'s
    // fail-OPEN default (`src-tauri/src/plugins/attachments/ocr_queue.rs`): an
    // unreadable prefs blob here means DO NOT compress — fail toward the
    // reversible outcome, because a lost compression pass discards pixels
    // permanently, where a lost OCR pass is just a missing search result the
    // next successful drain repairs.
    //
    // That divergence needs the ORIGIN, not just the value, and this is the
    // reason `prefs_read_with_dir_reporting_origin` exists. § 9.5.5 degrades an
    // absent or undecodable `vault.prefs` to defaults — and the default here is
    // `true` — so reading the plain value would have this gate compress on a
    // corrupt blob while looking, at the call site, exactly like a user who
    // left the switch on. `Degraded` is the only outcome that must not be
    // trusted; `Absent` genuinely means "never changed the default", which is
    // an answer, and is the normal state of every vault that has not opened
    // Settings.
    let compress_this = policy.compression == IngestCompression::Apply
        && compress::is_eligible(content_type)
        && matches!(
            crate::plugins::prefs::commands::prefs_read_with_dir_reporting_origin(
                vault_dir, state, io,
            )
            .await,
            Ok((prefs, origin))
                if origin != crate::plugins::prefs::commands::PrefsOrigin::Degraded
                    && prefs.attachment_compression_enabled
        );

    let mut file_bytes = file_bytes;
    let mut content_type = content_type;
    let mut container_changed = false;
    // `Some` only once the transform actually fires below — this is the
    // insert-time-notice signal (task 8), captured BEFORE `file_bytes` is
    // overwritten so it reads the true pre-compression length.
    let mut original_size: Option<u64> = None;
    if compress_this {
        // The decode+resize+encode is real CPU work (task 1's own framing:
        // "compression makes every imported image an untrusted decode") so it
        // runs on the blocking pool like the AEAD seal below, not inline on
        // the async task. `run_blocking` needs a `'static` closure, so the
        // bytes go in behind an `Arc` rather than being moved or copied: a
        // worker panic (`JoinFailure`) must still leave the ORIGINAL bytes
        // available to fall back to — compression is best-effort and must
        // never turn a successful import into a failed one — and the worker's
        // `Arc` is dropped on the unwind path just as on the success path, so
        // `try_unwrap` reclaims the sole owner either way. A 12 MP photo would
        // otherwise be memcpy'd in full for a transform that may not fire.
        let source = std::sync::Arc::new(file_bytes);
        let bytes_for_compress = std::sync::Arc::clone(&source);
        let content_type_for_compress = content_type;
        let outcome = crate::task::run_blocking(move || {
            compress::compress_for_import(bytes_for_compress.as_slice(), content_type_for_compress)
        })
        .await
        .unwrap_or(CompressOutcome::Unchanged);
        file_bytes = std::sync::Arc::try_unwrap(source)
            .unwrap_or_else(|shared| Zeroizing::new(shared.as_slice().to_vec()));
        if let CompressOutcome::Compressed {
            bytes,
            content_type: new_content_type,
        } = outcome
        {
            tracing::debug!(
                stage = "compress",
                from_bytes = file_bytes.len(),
                to_bytes = bytes.len(),
                content_type = new_content_type,
            );
            original_size = Some(file_bytes.len() as u64);
            container_changed = new_content_type != content_type;
            file_bytes = Zeroizing::new(bytes);
            content_type = new_content_type;
        }
    }

    // (4) Slot gate — clone `(items_key, items_key_id, root_key)` out of
    //     the Unlocked slot. `root_key` is needed for BOTH the id-HMAC
    //     subkey (compute_attachment_id) and the catalog KEK
    //     (AttachmentsCatalogKey); `items_key` wraps the per-attachment
    //     key. All three are dropped at function exit (Zeroizing).
    // SYNC-6 writer-guard (MYND-32): guard bound across the blob +
    // catalog atomic_writes below.
    let (slots_guard, items_key, items_key_id, shared) = state
        .hold_unlocked_attachment_material()
        .await
        .ok_or(AttachmentImportError::Locked)?;
    tracing::debug!(stage = "slot_check", outcome = "vault_unlocked");

    // (5) Read vault.meta → account_number_hash (catalog AAD identity).
    let (meta_version, account_number_hash) =
        match read_account_number_hash(io, &vault_dir.join("vault.meta")).await? {
            Ok((v, h)) => (v, h),
            Err(MetaParseFailed) => return Err(AttachmentImportError::InvalidVaultMeta),
        };

    // (6) Content-addressed id. The id-HMAC is OWNER-root-keyed and stays so
    //     across a B2B migration (spec §9.9): an id that moved with the group
    //     tier would orphan every existing blob and duplicate every re-import.
    //     A member session has no root key, so it refuses here rather than
    //     minting an id nothing else can match.
    let owner_root = match &*slots_guard {
        crate::plugins::vault_unlock::state::Slot::Unlocked(uv) => {
            uv.owner_root_key().map(|k| zeroize::Zeroizing::new(**k))
        }
        _ => None,
    };
    let attachment_id = compute_attachment_id(
        owner_root
            .as_deref()
            .ok_or(AttachmentImportError::NotOwner)?,
        &file_bytes,
    );
    let id_hex = hex_encode(&attachment_id);

    // (7) Serialize the catalog read-modify-write under the per-plugin
    //     mutex so a concurrent import/delete cannot lose an update.
    // (8) Dedup: read the catalog; if the id already exists, return the
    //     EXISTING entry verbatim (no re-store, no timestamp churn).
    let CatalogWriteSession {
        _write_guard,
        _quiesce,
        catalog_key,
        catalog_path,
        mut catalog,
    } = begin_catalog_write(
        io,
        vault_dir,
        &shared,
        meta_version,
        &account_number_hash,
        |e| match e {
            CatalogWriteRefusal::Io(io_error_kind) => AttachmentImportError::Io { io_error_kind },
            CatalogWriteRefusal::Undecodable => AttachmentImportError::CatalogUndecodable,
        },
    )
    .await?;

    // A TOMBSTONED entry (deleted, awaiting sync propagation — MYND-468) is
    // treated as absent: re-importing the same file is the deliberate re-add
    // of `sync-protocol.md` §11.4 rule 4 — the fresh live entry's `created_at`
    // postdates the tombstone's `deleted_at`, so the revival wins the merge.
    //
    // That last clause is a PRECONDITION, not a description, and step (9) below
    // is where it is kept.
    let reviving_tombstone = catalog
        .entries
        .get(&id_hex)
        .is_some_and(|e| e.is_tombstone());
    if let Some(existing) = catalog.entries.get(&id_hex).filter(|e| !e.is_tombstone()) {
        tracing::debug!(stage = "dedup", outcome = "hit");
        return Ok(ImportedAttachment {
            id: id_hex,
            content_type: existing.content_type.clone(),
            filename: existing.filename.clone(),
            size: existing.size,
            created_at: existing.created_at,
            deduplicated: true,
            // A dedup hit never fires the insert-time notice (PRD story 4) —
            // whatever compression happened, happened on the ORIGINAL import.
            original_size: None,
            container_changed: false,
        });
    }

    // (9) Fresh import. Resolve the display filename (caller-supplied,
    //     else auto from the sniffed type) and the size + timestamp. A
    //     caller-supplied name survives a container change (PNG re-encoded to
    //     WebP) with its extension swapped — `auto_filename` already derives
    //     from the (possibly post-compression) `content_type`, so only the
    //     caller-supplied branch needs the explicit fix-up.
    let filename = claimed_filename
        .filter(|f| !f.trim().is_empty())
        .map(|f| {
            if container_changed {
                rename_extension_for_content_type(&f, content_type)
            } else {
                f
            }
        })
        .unwrap_or_else(|| auto_filename(content_type));
    let size = file_bytes.len() as u64;
    // NOW when this is a revival, whatever the caller asked for, and the
    // override otherwise.
    //
    // The dedup filter above treats a tombstone as absent, and the comment
    // there rests that on the revival winning the merge because its
    // `created_at` postdates the tombstone's `deleted_at`. A caller supplying a
    // HISTORICAL timestamp breaks exactly that, and one does: the vault-import
    // re-seal (myne-md/myne#464) passes the SOURCE catalog row's `created_at`,
    // which can predate the target's deletion by any amount. The revival then
    // loses the merge, the attachment is re-deleted on the next sync
    // convergence, and the imported note's embed points at a tombstoned id.
    //
    // Overriding here rather than asking every caller to notice is deliberate:
    // the caller cannot see the target's catalog, so "is this a revival" is not
    // a question it is able to answer. The cost is one restored file showing
    // today's date instead of its original, on a path where the alternative is
    // the file disappearing again.
    let created_at = if reviving_tombstone {
        host.now_unix_secs()
    } else {
        policy
            .created_at_override
            .unwrap_or_else(|| host.now_unix_secs())
    };

    // (10) Encode the MYA1 blob on a blocking thread (random key + nonces
    //      from getrandom; AEAD seal under items_key → attachment_key).
    //      Move the Zeroizing bytes + the key material into the closure so
    //      they wipe on closure exit.
    let attachments_dir = vault_dir.join("attachments");
    let blob_path = attachments_dir.join(&id_hex);
    let content_type_owned = content_type.to_string();
    // MYND-328: eager text extraction → MYE1 cache, done on the same blocking
    // thread (extraction is CPU work) right after the source blob lands.
    //
    // **v0.1 context on purpose, even on a v0.2 vault, and the neighbouring
    // catalog KEK above is versioned for a reason that does not apply here.**
    // `attachments-text/` is a device-local, never-synced, rebuildable cache, so
    // it takes the treatment `protocol.md` §10.4.1 point 2 gives that family:
    // the KEK re-derives through the v0.1 `derive_subkey` context on the v0.2
    // root, which is self-consistent because a cache never crosses a generation
    // boundary. The catalog is the opposite case — it is synced content, so it
    // must follow the vault's own generation (#420).
    //
    // This used to call `derive_subkey_versioned`, and the comment here said the
    // KEK had "exactly one consumer". It has six: `read_text`, two in
    // `local_inference`, two in `search_sync` and two in `ocr_queue`, and every
    // one of them derives v0.1. On a v0.2 vault the writer and the readers
    // therefore produced DIFFERENT keys, so the cache was write-only: an OCR'd
    // image never reached search, a voice transcript never rendered, and the
    // miss is indistinguishable from "there is nothing cached" because both are
    // the same `None`. A vault created today is v0.2 throughout, so this was
    // every current vault. `scripts/check-version-routing.mjs` records those six
    // as legitimate v0.1 sites, which is the intent this line now matches;
    // `image-ocr-search`'s io1 is what measured it from the outside.
    //
    // **Blobs already written under the wrong key are NOT purged here, and that
    // is a decision rather than an omission** (myne#531 review). They are
    // ciphertext nobody holds a key for, not plaintext, and their lifetime is
    // already bounded three ways: `write_extracted` writes BY PATH, so the next
    // successful extraction for that attachment overwrites the dead blob; both
    // delete paths (`attachment_delete` and `attachment_clean_unused`) unlink
    // the cache by path with no decryption involved, so an attachment's cache
    // never outlives the attachment; and the search rebuild's
    // `backfill_note_attachment_text` re-extracts for every embedded
    // attachment. What is left is disk held by a cache for an attachment no
    // rebuild reaches, until that attachment is deleted.
    //
    // Purging on a read miss instead — which is the obvious alternative — would
    // make `read_extracted` DESTRUCTIVE, and a decrypt miss is also what a torn
    // write and a partial read look like. Trading unreadable bytes on disk for
    // a delete on a read path is the wrong direction on a data path.
    #[cfg(not(target_arch = "wasm32"))]
    let attachment_text_key = shared.derive(meta_version, SubkeyRole::AttachmentTextKey);
    let filename_for_extract = filename.clone();
    // Only the CPU work stays inside `run_blocking` (task 44): the AEAD seal and
    // the text extraction. Every byte that reaches storage now goes through the
    // seam below, whose native arm dispatches its own blocking — so a browser,
    // where `run_blocking` runs its closure inline, no longer has `std::fs`
    // inside it.
    let join = crate::task::run_blocking(
        move || -> Result<(Vec<u8>, Option<ExtractedText>), AttachmentImportError> {
            // Under the vault's OWN generation: a migrated vault takes `MYA5`.
            // The v0.1 encoder does not fail here — `decode_attachment_blob` is
            // magic-detecting, so an `MYA1` blob written into a v0.2 vault reads
            // back perfectly and the hybrid is invisible from every direction
            // (§10.4.1 point 2; myne-md/myne#442 follow-up).
            let blob = protocol::encode_attachment_blob_versioned(
                meta_version,
                &items_key,
                &items_key_id,
                &attachment_id,
                content_type_owned.as_bytes(),
                &file_bytes,
            )
            .map_err(|_| AttachmentImportError::EncodeFailed)?;

            // MYND-328: extract text from the (still-in-scope) plaintext for the
            // MYE1 cache. Unsupported formats (e.g. images) are NOT cached —
            // their O(1) dispatch is cheap to repeat and a cache blob per image
            // is waste — so an unsupported result is dropped here rather than
            // carried out to a write that would skip it anyway.
            let extracted = extract(&content_type_owned, &filename_for_extract, &file_bytes);
            let cacheable = (extracted.status != extract_types::ExtractStatus::Unsupported)
                .then_some(extracted);
            Ok((blob, cacheable))
        },
    )
    .await;
    let (blob, cacheable) = match join {
        Err(_join) => {
            tracing::error!(
                stage = "spawn_blocking_join",
                error_kind = "JoinFailure",
                "attachment_import encode worker panicked or runtime shutdown"
            );
            return Err(AttachmentImportError::JoinFailure);
        }
        Ok(Err(e)) => {
            tracing::error!(
                stage = "blob_encode",
                error_kind = attachment_import_error_kind(&e),
                "attachment_import blob encode failed"
            );
            return Err(e);
        }
        Ok(Ok(pair)) => pair,
    };

    // Ensure `attachments/` exists, then create-only write. The id is
    // content-addressed, so a pre-existing blob means the catalog dedup missed
    // and the bytes on disk are the SAME bytes — benign already-stored, not an
    // error.
    //
    // "Already exists" is recovered by ASKING rather than by widening the seam's
    // closed `IoFailureKind` (the `note_create` discipline): the enum crosses
    // the IPC boundary and is matched exhaustively in TypeScript, so a fifth
    // variant would be a two-language change to express one cheaply-observable
    // condition. The catalog write mutex is held across this, so the
    // check-after-failure is not a same-process TOCTOU; a lost cross-process
    // race fails loudly rather than replacing a blob, which is the safe
    // direction for a create-only write.
    if let Err(io_error_kind) = io.create_dir_all(&attachments_dir).await {
        tracing::error!(
            stage = "attachments_dir",
            error_kind = "Io",
            io_failure_kind = ?io_error_kind,
            "attachment_import could not create the attachments directory"
        );
        return Err(AttachmentImportError::Io { io_error_kind });
    }
    if let Err(io_error_kind) = io.write(&blob_path, &blob, WriteOpts::create_new()).await {
        if !io.exists(&blob_path).await.unwrap_or(false) {
            tracing::error!(
                stage = "blob_write",
                error_kind = "Io",
                io_failure_kind = ?io_error_kind,
                "attachment_import blob write failed"
            );
            return Err(AttachmentImportError::Io { io_error_kind });
        }
    }

    // Best-effort + non-fatal MYE1 cache write — a failed cache write must never
    // fail the import; the lazy backfill (search rebuild) retries.
    //
    // Native-only, and the `cfg` is the point (task 90): attachment-content
    // search is absent on web, so `text_cache`'s producers do not compile for
    // wasm32 at all. Dropping `cacheable` here rather than gating the extractor
    // call keeps the closure above target-independent — the web build passes
    // `no_op_extract`, so `cacheable` is already `None` and the drop is a no-op
    // in practice; the `cfg` is what stops a future caller from making it one in
    // theory and a written `MYE1` blob in fact.
    #[cfg(target_arch = "wasm32")]
    drop(cacheable);
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(extracted) = cacheable {
        // NOT through the seam, and that is the boundary this task drew: the
        // MYE1 producers stay on `std::fs`, which is sound because they are now
        // compiled out of the one target that has no `std::fs` (see the
        // "Why the producers stop at wasm32" note in `text_cache.rs`).
        if text_cache::write_extracted(
            vault_dir,
            &attachment_text_key,
            &account_number_hash,
            &attachment_id,
            &extracted,
        )
        .is_err()
        {
            tracing::debug!(
                stage = "text_cache_write",
                "MYE1 cache write failed (non-fatal; lazy backfill retries)"
            );
        }
    }

    // (11) Upsert the catalog entry + atomic-write the catalog. The blob
    //      is already durably on disk; if the catalog write fails the blob
    //      is an orphan (recoverable — a re-import recomputes the same id,
    //      dedup-misses on the absent catalog entry, and the create-only
    //      blob write folds AlreadyExists to Ok, re-adding the entry).
    // Causal version bump (myne-md/myne#405): at this point the entry is
    // absent (new id) or a tombstone (a deliberate re-add) — dedup on a live
    // entry already returned earlier. `max(prior version) + 1` makes a re-add
    // outrank the tombstone it clears, so the merge keeps the revival.
    let version = catalog.entries.get(&id_hex).map_or(0, |e| e.version) + 1;
    let mut meta =
        AttachmentMeta::live(content_type.to_string(), created_at, filename.clone(), size);
    meta.version = version;
    // **The placement is the importer's, not the file's** (myne-md/myne#913).
    // A dedup hit returned earlier, so this is a new id (or a revived tombstone),
    // and the only question left is which surface asked for it. A file already in
    // the library that gets pasted into a conversation dedups to that existing
    // library entry: it was theirs before the paste, and quietly re-filing it
    // would hide a file the user had curated.
    meta.scope = policy.scope;
    catalog.entries.insert(id_hex.clone(), meta);
    let catalog_bytes = encode_attachments_catalog_versioned(
        meta_version,
        &catalog_key,
        &account_number_hash,
        &catalog,
    )
    .map_err(|_| AttachmentImportError::EncodeFailed)?;
    io.write(&catalog_path, &catalog_bytes, WriteOpts::default())
        .await
        .map_err(|io_error_kind| AttachmentImportError::Io { io_error_kind })?;

    tracing::info!(stage = "success", event = "attachment_imported");
    Ok(ImportedAttachment {
        id: id_hex,
        content_type: content_type.to_string(),
        filename,
        size,
        created_at,
        deduplicated: false,
        original_size,
        container_changed,
    })
}

/// Static-string label for [`AttachmentImportError`] variants — emitted
/// via `tracing` without crossing the IPC boundary or dragging
/// DENY-listed payloads. A new variant compile-fails this match.
pub(super) fn attachment_import_error_kind(e: &AttachmentImportError) -> &'static str {
    match e {
        AttachmentImportError::Locked => "Locked",
        AttachmentImportError::NotOwner => "NotOwner",
        AttachmentImportError::Oversize { .. } => "Oversize",
        AttachmentImportError::UnsupportedType => "UnsupportedType",
        AttachmentImportError::Io { .. } => "Io",
        AttachmentImportError::InvalidVaultMeta => "InvalidVaultMeta",
        AttachmentImportError::EncodeFailed => "EncodeFailed",
        AttachmentImportError::CatalogUndecodable => "CatalogUndecodable",
        AttachmentImportError::JoinFailure => "JoinFailure",
    }
}

// ---- catalog_list -------------------------------------------------------
