// SPDX-License-Identifier: AGPL-3.0-only
//! The command router: one IPC name in, one [`Outcome`] out.
//!
//! This is the wasm counterpart of `generate_handler!`. It exists as a `match`
//! rather than a registry map because the arms are not uniform — each command
//! deserializes its own argument struct, and a map of
//! `fn(serde_json::Value) -> Outcome` would erase exactly the type information
//! that makes the arguments checkable at compile time.
//!
//! # What lands here, task by task
//!
//! A command lands here when its plugin is ported, and until it does it answers
//! [`Class::Pending`] — that is the mechanism, and `capability.rs` records the
//! owning task per plugin, so the roster there is what says what is still
//! pending. No arm count is written here: this sentence said "three arms so far"
//! long after the router had grown past a hundred, which is why the number is the
//! roster's job and not a docblock's.

use crate::capability::{classify, Class};
use crate::outcome::Outcome;
use myne_core::host::HostCtx;
use myne_core::vault_io::VaultIo;

// ── the two seam implementations this crate dispatches through ───────────────
//
// Selected by target rather than by a `cfg` on each router arm, so the arms stay
// target-independent and the router is fully exercised by the host-run tests.
//
// The host arms are **not** a second client. `NoopHost` refuses to resolve a
// path, so a host-run command reaches a real `IoError` — which is the correct
// answer for "this crate is being compiled for a target it does not run on", and
// crucially is NOT `NotPorted`. That distinction is what the router-agreement
// test checks.

// `pub(crate)`, like `vault_io` below: the lifecycle hooks need the same answer
// to "which host does this build use", and a second copy there would be a way
// for the two to disagree.
#[cfg(target_arch = "wasm32")]
pub(crate) fn host_ctx() -> &'static dyn HostCtx {
    &crate::host::WebHost
}
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn host_ctx() -> &'static dyn HostCtx {
    &myne_core::host::NoopHost
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn vault_io() -> &'static dyn VaultIo {
    &crate::opfs::OpfsVaultIo
}
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn vault_io() -> &'static dyn VaultIo {
    &myne_core::vault_io::StdVaultIo
}

/// The io the PERSON commands use (myne-md/myne#911 task 13): the same store,
/// with the two person files held in the Worker's memory for the session.
///
/// A separate accessor rather than a change to [`vault_io`], because the split is
/// the whole decision: a browser must not keep a phrase-derived keypair or a
/// bearer token at rest (threat-model A15/TB11), while every other file the app
/// writes must keep persisting. See `crate::person_io` for the rules and the
/// allowlist.
pub(crate) fn person_vault_io() -> crate::person_io::SessionPersonIo<'static> {
    crate::person_io::SessionPersonIo::new(vault_io())
}

/// The same decorator as a `'static` reference, for the commands whose seam
/// demands one (`sync_status`, `sync_now`; the cycle's `io` argument is
/// `&'static dyn VaultIo` because it can outlive the call).
///
/// One leaked instance per thread, not one per call: the wrapper holds no
/// handles (its own docs say so, and that is why it is `Send + Sync`-free), so a
/// single instance is the whole state, and `Box::leak` on a per-call basis would
/// be an unbounded leak in a command a user can press all day.
pub(crate) fn person_vault_io_ref() -> &'static crate::person_io::SessionPersonIo<'static> {
    thread_local! {
        static IO: &'static crate::person_io::SessionPersonIo<'static> =
            Box::leak(Box::new(crate::person_io::SessionPersonIo::new(vault_io())));
    }
    IO.with(|io| *io)
}

/// Route one command.
///
/// `args` is the raw JSON payload as the page sent it, so a command that takes
/// no arguments simply ignores it — matching Tauri, which also permits an empty
/// or absent payload for a zero-argument command.
#[allow(unused_variables, reason = "not every arm reads the payload")]
pub async fn dispatch(cmd: &str, args: serde_json::Value) -> Outcome {
    match cmd {
        // ── prefs ───────────────────────────────────────────────────────────
        //
        // The one command with no host coupling of any kind: it reads
        // `std::env::consts::OS`, takes no state, does no IO, and is
        // deliberately not `Slot::Unlocked`-gated because the join flow needs it
        // before a vault exists (`core/src/plugins/prefs/commands.rs`).
        //
        // On `wasm32-unknown-unknown` that constant is the EMPTY STRING — not
        // `"unknown"`, which is the natural guess and is wrong (measured in a
        // real browser, task 11's probe run, not assumed). The consequence is
        // already handled rather than surprising: `src/lib/device-name.ts` looks
        // the token up as `sync.devices.platform.<token>` with
        // `sync.devices.platform.unknown` as its fallback key, and an empty
        // token misses the first and lands on the second — "This device".
        // Correct, if bland, and pinned by `tests/web/device-name-web.test.ts`
        // so it cannot silently become the literal key string.
        //
        // Introducing a `"web"` token would be a product change (a new i18n key
        // in 24 catalogues, which Weblate owns) and belongs to the task that
        // ships web enrolment, not here. Recorded so the next agent does not
        // read it as a bug.
        "plugin:prefs|device_platform" => {
            Outcome::ok(&myne_core::plugins::prefs::commands::device_platform_value())
        }

        // ── themes (task 45) ────────────────────────────────────────────────
        //
        // `MYT1` is vault CONTENT — encrypted, synced, backed up — so a web
        // user's themes follow them. Nothing about the blob changes: same
        // magic, same `custom-themes-key` subkey role, same
        // `custom-themes-blob` AAD role, same bytes a desktop wrote.
        //
        // Validation goes through the `theme-validator` crate compiled to wasm,
        // never a TypeScript reimplementation. That crate is the value-shape
        // allowlist and is the injection guard; a second implementation would be
        // a second security boundary to keep in step, and the one that drifts is
        // the one nobody is watching.
        // ── graph layout (task 46) ──────────────────────────────────────────
        //
        // `MYG1` is a REBUILDABLE device-local cache: §9.19.4 says any read
        // failure — absent, AEAD-fail, unsupported, non-UTF-8 — means "recompute
        // the layout", never "the vault is damaged". That property is what makes
        // it safe on a store the browser may evict (task 22): an evicted
        // `vault.graph` costs one force-layout pass, not data.
        //
        // Ported rather than omitted behind a capability flag, which was the
        // task's open question: the assessment marks it `needs-io-seam` with a
        // 2-command surface and no runtime seam, so the port is smaller than the
        // descriptor entry, the UI gating and the "why is my graph forgetting
        // itself" support answer that omitting it would have cost.
        "plugin:graph-layout|graph_layout_read" => {
            use myne_core::plugins::graph_layout::commands::graph_layout_read_from_host;
            match graph_layout_read_from_host(host_ctx(), vault_io(), crate::session::state()).await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:graph-layout|graph_layout_write" => {
            use myne_core::plugins::graph_layout::commands::graph_layout_write_from_host;
            #[derive(serde::Deserialize)]
            struct Args {
                payload: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match graph_layout_write_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                a.payload,
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── AI conversations (myne-md/myne#675) ─────────────────────────────
        //
        // The `MYM1` vault.chats catalog + `MYJ1` chats/<id-hex> per-file
        // store. Same storage pair as the other vault blobs (OPFS
        // double-buffered, unlocked-slot-gated). A browser tab is the client
        // that loses conversations most often (every reload), so the whole
        // six-command surface is ported.
        "plugin:chats|chats_create" => {
            use myne_core::plugins::chats::commands::chats_create_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                first_turn_payload: String,
                #[serde(default)]
                requested_id_hex: Option<String>,
                #[serde(default)]
                note_id: Option<String>,
                // The folder this conversation is scoped to, when it is
                // (myne-md/myne#848). `serde(default)` for the same reason the
                // two above carry it: a page on an older bundle omits it.
                #[serde(default)]
                folder: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match chats_create_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                crate::session::hooks(),
                &a.first_turn_payload,
                a.requested_id_hex.as_deref(),
                a.note_id.as_deref(),
                a.folder.as_deref(),
            )
            .await
            {
                Ok(id) => Outcome::ok(&id),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:chats|chats_append_turn" => {
            use myne_core::plugins::chats::commands::chats_append_turn_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                conversation_id_hex: String,
                turns_payload: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match chats_append_turn_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                crate::session::hooks(),
                &a.conversation_id_hex,
                &a.turns_payload,
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:chats|chats_read" => {
            use myne_core::plugins::chats::commands::chats_read_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                conversation_id_hex: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match chats_read_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                &a.conversation_id_hex,
            )
            .await
            {
                Ok(payload) => Outcome::ok(&payload),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:chats|chats_list" => {
            use myne_core::plugins::chats::commands::chats_list_from_host;
            match chats_list_from_host(host_ctx(), vault_io(), crate::session::state()).await {
                Ok(rows) => Outcome::ok(&rows),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:chats|chats_rename" => {
            use myne_core::plugins::chats::commands::chats_rename_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                conversation_id_hex: String,
                new_title: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match chats_rename_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                crate::session::hooks(),
                &a.conversation_id_hex,
                &a.new_title,
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:chats|chats_delete" => {
            use myne_core::plugins::chats::commands::chats_delete_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                conversation_id_hex: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match chats_delete_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                crate::session::hooks(),
                &a.conversation_id_hex,
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── workspace / pane layout (task 65) ───────────────────────────────
        //
        // `MYW1` carries the pane tree: which notes are open, in which split, at
        // which cursor offset. Ported rather than gated because a browser tab is
        // the client that needs it MOST — a desktop window survives a reload of
        // the page inside it, a tab does not, so without this every refresh
        // costs the user their whole layout.
        //
        // **The write cadence is the part to not get clever about.** The blob is
        // written on graceful exit only; staging is RAM. A browser tempts you to
        // "just write it on `visibilitychange`", which is every tab switch —
        // that turns `vault.workspace`'s mtime into a log of when the user was
        // reading, in plaintext metadata next to an encrypted vault. The rule
        // from the 2026-06-01 grill is unchanged here, and `workspace_stage` is
        // what makes keeping it cheap.
        "plugin:workspace|workspace_read" => {
            use myne_core::plugins::workspace::commands::workspace_read_from_host;
            match workspace_read_from_host(host_ctx(), vault_io(), crate::session::state()).await {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:workspace|workspace_write" => {
            use myne_core::plugins::workspace::commands::workspace_write_from_host;
            #[derive(serde::Deserialize)]
            struct Args {
                descriptor: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match workspace_write_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                a.descriptor,
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // RAM only, no slot gate, no IO — it is a string until the flush. The
        // desktop command is `async` because Tauri wants it so; here the core's
        // sync `stage_descriptor` is called directly.
        "plugin:workspace|workspace_stage" => {
            #[derive(serde::Deserialize)]
            struct Args {
                descriptor: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            myne_core::plugins::workspace::commands::stage_descriptor(a.descriptor);
            Outcome::ok(&())
        }

        // ── attachments (task 44) ───────────────────────────────────────────
        //
        // The plugin's command cores moved onto the storage seam and the host
        // clock, so they run here unchanged: same `MYA1` / `MYC1` bytes, same
        // `AttachmentsCatalogKey` subkey role, same content-addressed ids a
        // desktop wrote.
        //
        // `attachment_import`'s `{ kind: "path" }` source arm cannot arrive
        // here — the picker seam (task 76) hands a browser a `File`, and the web
        // host turns that into `{ kind: "bytes" }` — but the arm is not removed:
        // the payload shape is shared with desktop, and a narrowed enum would be
        // a second definition of the IPC contract. A path that did reach the
        // OPFS store simply reads as absent.
        "plugin:attachments|catalog_list" => {
            use myne_core::plugins::attachments::commands::catalog_list_from_host;
            match catalog_list_from_host(host_ctx(), vault_io(), crate::session::state()).await {
                Ok(rows) => Outcome::ok(&rows),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:attachments|attachment_import" => {
            use myne_core::plugins::attachments::commands::{
                attachment_import_from_host, scope_for_wire, ImportSource,
            };
            #[derive(serde::Deserialize)]
            struct Args {
                source: ImportSource,
                /// Where the file lands (myne-md/myne#913): `None` for the
                /// library, `Some("chat")` for a file pasted into a
                /// conversation. Declared here because the shared binding sends
                /// it on every import and Tauri/serde drops an unknown argument
                /// silently: without the field a web paste would import into
                /// the library and nothing would complain.
                #[serde(default)]
                scope: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match attachment_import_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                crate::session::hooks(),
                a.source,
                scope_for_wire(a.scope.as_deref()),
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:attachments|attachment_delete" => {
            use myne_core::plugins::attachments::commands::attachment_delete_from_host;
            #[derive(serde::Deserialize)]
            struct Args {
                id: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match attachment_delete_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                crate::session::hooks(),
                a.id,
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:attachments|attachment_rename" => {
            use myne_core::plugins::attachments::commands::attachment_rename_from_host;
            #[derive(serde::Deserialize)]
            struct Args {
                id: String,
                filename: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match attachment_rename_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                crate::session::hooks(),
                a.id,
                a.filename,
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:attachments|attachment_unused_list" => {
            use myne_core::plugins::attachments::commands::attachment_unused_list_from_host;
            match attachment_unused_list_from_host(host_ctx(), vault_io(), crate::session::state())
                .await
            {
                Ok(rows) => Outcome::ok(&rows),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:attachments|attachment_clean_unused" => {
            use myne_core::plugins::attachments::commands::attachment_clean_unused_from_host;
            #[derive(serde::Deserialize)]
            struct Args {
                ids: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match attachment_clean_unused_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                crate::session::hooks(),
                a.ids,
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        // The browser's counterpart of the desktop `attachment://` protocol
        // handler. It returns a `blob:` URL STRING, not bytes: the outcome
        // envelope is JSON, and a 64 MiB attachment would base64 to ~85 MiB of
        // string per render. The `Blob` is minted next to the plaintext that
        // produced it and cached by id, so a re-render reuses one object rather
        // than leaking one per paint; `plugin:vault-unlock|lock` revokes them
        // all.
        //
        // Not a Tauri command name — there is no desktop twin, because desktop
        // resolves the same need through a URI scheme. It is reached through
        // `web/src/platform/core.ts`'s `convertFileSrc`, which is the seam
        // member the shared `EditorHost.attachments.resolveRef` calls.
        "plugin:attachments|attachment_object_url" => {
            use myne_core::plugins::attachments::commands::attachment_serve_from_host;
            #[derive(serde::Deserialize)]
            struct Args {
                id: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            // The cache is consulted BEFORE the decrypt: a cache hit means this
            // session already holds a `Blob` for these exact bytes, so decrypting
            // again would produce a second copy of the same plaintext for nothing.
            if let Some(url) = crate::attachment_url::cached(&a.id) {
                // Same success SHAPE whether or not the cache hit — a payload
                // that changes shape between two paths is what `Outcome`'s
                // tagged envelope exists to avoid re-introducing at the value
                // level. The hit also promotes the entry's recency, which is why
                // it goes through `cached` rather than a map read.
                return Outcome::ok(&crate::attachment_url::Minted {
                    url,
                    evicted: Vec::new(),
                });
            }
            match attachment_serve_from_host(host_ctx(), vault_io(), crate::session::state(), &a.id)
                .await
            {
                Ok(served) => Outcome::ok(&crate::attachment_url::mint(
                    &a.id,
                    served.content_type,
                    &served.bytes,
                )),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:themes|themes_list" => {
            use myne_core::plugins::themes::commands::themes_list_from_host;
            match themes_list_from_host(host_ctx(), vault_io(), crate::session::state()).await {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:themes|themes_read" | "plugin:themes|themes_export" => {
            // One arm for both: `themes_export` IS the read core byte-for-byte
            // (`commands.rs` says so) — the separately-grantable permission is
            // what differs, and that lives at the desktop ACL, which a browser
            // does not have. Splitting them here would imply a second code path
            // that does not exist.
            use myne_core::plugins::themes::commands::themes_read_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                name: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match themes_read_from_host(host_ctx(), vault_io(), crate::session::state(), a.name)
                .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:themes|themes_import" => {
            use myne_core::plugins::themes::commands::themes_import_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                name: String,
                palette_json: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match themes_import_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                crate::session::hooks(),
                a.name,
                a.palette_json,
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:themes|themes_delete" => {
            use myne_core::plugins::themes::commands::themes_delete_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                name: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match themes_delete_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                crate::session::hooks(),
                a.name,
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── vault-unlock ────────────────────────────────────────────────────
        //
        // The first command that touches storage (task 17). Read-only, no keys,
        // no derivation, no unlock precondition — and it is what the shared UI
        // calls at boot (`src/lib/vault-status.ts`), so a browser reporting
        // `Exists` after a reload is a real end-to-end persistence proof rather
        // than a synthetic one.
        //
        // Both seams are constructed here rather than held in a global: they are
        // unit structs, so there is nothing to cache, and passing them per call
        // keeps the wasm entry surface stateless. State that must outlive a call
        // (the unlocked vault's keys) arrives with task 12, and it will be
        // explicit rather than ambient for exactly the reason `HostCtx` keeps
        // state out of itself (`core-hostctx-design.md`).
        //
        // The ARM is not cfg-gated; only its two implementations are. Gating the
        // arm would have made the host build fall through to `NotPorted`, and
        // `dispatched_names_match_the_router` — the test that keeps the
        // capability table honest — runs on the host. A wasm-only arm is a
        // routing decision no gate in `pre-push` can see.
        // A LOCAL well-formedness check of a typed account number
        // (phase3-web-client task 30). No IO, no state, no network — which is
        // the point: the web client's first-run identity step must reject a typo
        // without asking a server, and every other caller of
        // `parse_account_number` in this codebase sits inside a device-enrolment
        // round trip.
        //
        // One bit out, deliberately (`account-number.md` §5): the caller learns
        // "not valid", never which character failed.
        // Locking, and therefore ZEROIZING (task 43). Taking the slot drops the
        // `Zeroizing<[u8; 32]>` wrappers around `root_key` and `items_key`, so
        // the keys are wiped by the same code path desktop uses — there is no
        // web-specific zeroize to get wrong.
        //
        // Ported here rather than with the rest of `vault-unlock` because the
        // web idle timer (`useIdleAutoLock`) has nothing to call otherwise: a
        // lock that only routed the UI would leave the keys live in this Worker
        // while the page showed the unlock screen.
        "plugin:vault-unlock|lock" => {
            use myne_core::plugins::vault_unlock::commands::lock_from_host;
            let outcome =
                match lock_from_host(crate::session::state(), crate::session::hooks()).await {
                    Ok(()) => Outcome::ok(&()),
                    Err(e) => Outcome::error(&e),
                };
            // Revoke every attachment object URL this session minted (task 44).
            //
            // This is not tidy-up: an object URL is a GC ROOT for its `Blob`, so
            // an unrevoked one is decrypted plaintext pinned in memory for the
            // life of the page — precisely what locking exists to end. It runs
            // AFTER the slot drop and UNCONDITIONALLY, including on the error
            // arm: a lock that failed for some other reason must not leave the
            // decrypted bytes behind, and revocation cannot fail.
            crate::attachment_url::revoke_all();
            outcome
        }

        // Erase this browser's copy (task 72). The command name, its payload and
        // its error taxonomy are the desktop's, unchanged — what differs is what
        // it MEANS here, and that difference lives in the UI rather than in the
        // dispatcher: the web client's OPFS container is a cache of a sync-held
        // vault, so this is a sign-out that takes the local copy with it. The
        // account, and everything already synced, are on the server and are not
        // touched by anything below. There is no remote-wipe call here and there
        // must never be one added under this name.
        //
        // The attachment object URLs are revoked exactly as on `lock`, and for a
        // stronger reason: each one pins decrypted plaintext in the page, and the
        // vault they came from is about to stop existing locally.
        "plugin:vault-delete|vault_delete" => {
            use myne_core::plugins::vault_delete::commands::vault_delete_via_io_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                // Required since #250 — a missing id is a BadArgs refusal, not
                // a fallback to whichever vault a cache happens to name.
                vault_id: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            let outcome = match vault_delete_via_io_from_host(
                crate::session::state(),
                crate::session::hooks(),
                host_ctx(),
                vault_io(),
                a.vault_id,
                // An origin holds exactly one container and the browser has no
                // OS keychain, so the sealed label store (`MYL1`) is inert
                // here: this resolves to `vault_label::key::UnavailableKeychain`, the erase
                // finds nothing, and the picker the store exists for does not
                // render on web at all.
                myne_core::vault_label::key::platform_keychain(),
                // Same shape, same reason: no OS keychain, so the per-vault
                // quick-unlock / member-biometric item was never created here.
                // The UI copy for this client is the local-erase disclosure,
                // which makes no keychain claim.
                myne_core::plugins::quick_unlock::device_secret::quick_unlock_keychain(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            };
            crate::attachment_url::revoke_all();
            outcome
        }

        "plugin:vault-unlock|vault_status" => {
            use myne_core::plugins::vault_unlock::commands::vault_status_from_host;
            match vault_status_from_host(host_ctx(), vault_io()).await {
                Ok(status) => Outcome::ok(&status),
                Err(e) => Outcome::error(&e),
            }
        }

        // The Editor's mount-time reality check (`src/AGENTS.md`, the Q5β-1
        // belt-and-suspenders guard): React's Stage machine says `editor`, and
        // this asks the Rust side whether the slot is actually populated. It
        // has to be answered rather than left unported — the guard treats an
        // IPC REJECTION as "slot empty" and fail-closes, so an unported command
        // does not degrade the editor, it replaces it with "Unexpected state.
        // Please restart."
        //
        // That is exactly what shipped: a browser could enrol, be approved,
        // unlock (SCRAM 200, `sync/pull` 200, the SSE stream open — the whole
        // session working) and then land on the dead-end error screen, because
        // the LAST call in the chain had no arm here. Every automated check was
        // green: the command surface gate reads `capability.rs`, and this
        // command was missing from BOTH files, so the two agreed with each
        // other about a command neither knew existed. Found by signing in.
        "plugin:vault-unlock|vault_is_unlocked" => {
            use myne_core::plugins::vault_unlock::commands::vault_is_unlocked_from_host;
            match vault_is_unlocked_from_host(crate::session::state()).await {
                Ok(unlocked) => Outcome::ok(&unlocked),
                Err(e) => Outcome::error(&e),
            }
        }

        // The BOOT probe's runtime half (myne-md/myne#535), and the same failure
        // shape as `vault_is_unlocked` directly above, one layer earlier and
        // one layer quieter.
        //
        // `probeSlotKind()` catches an IPC rejection and answers `"Empty"`
        // (`src/lib/vault-slot-kind.ts`), so an unported arm here does not fail:
        // it makes boot routing structurally unable to observe an unlocked slot.
        // `sync_join_account` leaves the vault UNLOCKED, so the reprobe that
        // follows a completed join fell through to the disk arm and offered the
        // unlock form, where the correct password then returns
        // `VaultAlreadyUnlocked`, which the screen renders as a banner with no
        // way forward. Signing in on the web client could not reach the editor
        // at all, and every automated check was green: `capability.rs` had no
        // entry, so `classify` answered from the `("vault-unlock", Pending)`
        // plugin default and `check-web-command-coverage.mjs` reported the
        // command classified.
        "plugin:vault-unlock|vault_slot_kind" => {
            use myne_core::plugins::vault_unlock::commands::vault_slot_kind_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                // Optional TARGETING param, matching the desktop command: `None`
                // probes the active/sole vault, which is the only shape this
                // client sends (one container per origin).
                #[serde(default)]
                vault_id: Option<String>,
            }
            // A null payload is the SAME call as `{}` here, and saying so is not
            // tidiness. Every argument of the desktop command is optional, so
            // `invoke("plugin:vault-unlock|vault_slot_kind")` with no payload is
            // a legal call there; it arrives as `Value::Null`, which
            // `from_value::<Args>` rejects. That would make this router stricter
            // than the thing it replaces, which the rule below
            // `zero_argument_commands_accept_any_payload_shape` states outright,
            // and it would do so on the one command whose caller LAUNDERS a
            // rejection: `probeSlotKind()` catches and answers `"Empty"`. A
            // future call site that dropped the argument object would therefore
            // reproduce myne-md/myne#535 in full, silently, on the arm added to
            // fix it.
            let args: Args = if args.is_null() {
                Args { vault_id: None }
            } else {
                match serde_json::from_value(args) {
                    Ok(a) => a,
                    Err(e) => {
                        return Outcome::BadArgs {
                            command: cmd.to_string(),
                            detail: e.to_string(),
                        }
                    }
                }
            };
            match vault_slot_kind_from_host(args.vault_id, crate::session::state()).await {
                Ok(kind) => Outcome::ok(&kind),
                Err(e) => Outcome::error(&e),
            }
        }

        // #250: the authoritative "which vault is open" answer, read from the
        // runtime slot map. Ported rather than declared absent because the
        // shared tree asks this question on every client — the web container is
        // still a vault with an id, and the delete this feeds is just as
        // irreversible here.
        "plugin:vault-unlock|vault_active_id" => {
            use myne_core::plugins::vault_unlock::commands::vault_active_id_from_host;
            Outcome::ok(&vault_active_id_from_host(crate::session::state()).await)
        }

        // Task 22. The BOOT probe above cannot express the condition this client
        // exists to survive: the browser evicting the origin's storage while a
        // session is live. Whole-body shared — nothing here is browser-specific
        // (a desktop directory can vanish too); what differs is the remedy, and
        // this reports the condition without naming one.
        "plugin:vault-unlock|vault_storage_health" => {
            use myne_core::plugins::vault_unlock::storage_health::probe_storage_health;
            Outcome::ok(
                &probe_storage_health(host_ctx(), vault_io(), crate::session::state()).await,
            )
        }

        // The first command that produces state outliving the call — the
        // unwrapped `root_key` and `items_key`, held in `crate::session`.
        //
        // Argon2id at `m=256 MiB, t=3, p=2` runs here, which is the whole reason
        // the Worker exists: measured at 464 ms (Chrome) / 558 (Safari) / 680
        // (Firefox) against 412 ms native (`protocol.md` §4.1). On the main
        // thread that would freeze the unlock screen for half a second; here the
        // page keeps painting.
        //
        // Parameters come from `vault.meta` and are AAD-bound (§4.3), so they
        // are neither hardcoded nor lowerable for a browser — a downgrade
        // invalidates the tag on both wrapped root-key copies.
        "plugin:vault-unlock|unlock" => {
            use myne_core::plugins::vault_unlock::commands::unlock_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                // Optional, matching the desktop command: `None` is the
                // sole-vault fallback.
                #[serde(default)]
                vault_id: Option<String>,
                password: String,
            }
            // `BadArgs` rather than a panic: a malformed payload is a caller
            // bug, and a panic here would trap the instance permanently.
            let args: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match unlock_from_host(
                args.vault_id,
                args.password,
                crate::session::state(),
                crate::session::hooks(),
                host_ctx(),
                vault_io(),
                // Inert on web, as on the delete route above: no OS keychain,
                // one container per origin, and no locked picker to serve.
                myne_core::vault_label::key::platform_keychain(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // The identity-phrase door on a person-born vault (myne-md/myne#911
        // task 13). Both halves existed in core as `*_from_host` already; what
        // was missing was this wiring, which is why a browser could CREATE a
        // person-wrapped vault and then have no in-page way back in with the
        // phrase after forgetting the password.
        //
        // `vault_is_person_wrapped` is the probe the Unlock screen makes to
        // decide whether to offer that door at all. It answers `false` for a
        // missing or unreadable file rather than erroring, so a refusal here
        // would be indistinguishable from "not a person vault", which is why
        // it is on `capability::BOOT_PATH`'s roster.
        "plugin:vault-unlock|vault_is_person_wrapped" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                #[serde(default)]
                vault_id: Option<String>,
            }
            let args: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::vault_unlock::commands::vault_is_person_wrapped_from_host(
                args.vault_id,
                host_ctx(),
                crate::session::state(),
                vault_io(),
            )
            .await
            {
                Ok(flag) => Outcome::ok(&flag),
                Err(e) => Outcome::error(&e),
            }
        }

        // The phrase itself. Normalized HERE rather than trusted from the
        // caller: `protocol::normalize_user_phrase` is the one normalization all
        // three clients share, and a caller that skipped it would derive a
        // different person with no error anywhere. The desktop wrapper does the
        // same, immediately above its `*_from_host` call.
        "plugin:vault-unlock|unlock_with_person_phrase" => {
            use myne_core::plugins::vault_unlock::commands::unlock_with_person_phrase_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                #[serde(default)]
                vault_id: Option<String>,
                phrase: String,
            }
            let args: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            // Wrapped before it is read, for the reason the desktop wrapper states:
            // every early return past this line drops a zeroed buffer instead of
            // the IPC copy (myne-md/myne#911 review).
            let phrase = zeroize::Zeroizing::new(args.phrase);
            let normalized = protocol::normalize_user_phrase(&phrase);
            match unlock_with_person_phrase_from_host(
                args.vault_id,
                (*normalized).clone(),
                crate::session::state(),
                crate::session::hooks(),
                host_ctx(),
                vault_io(),
                myne_core::vault_label::key::platform_keychain(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── notes: the read path (task 13) ──────────────────────────────────
        //
        // Read-only, so no `atomic_write` and no `note_txn` WAL — the write path
        // is a separate unit, for the reason recorded on the task: the seam's
        // closed 4-variant error vocabulary cannot express `AlreadyExists`,
        // which `note_create` uses as its UUIDv7-collision canary.
        //
        // All three hold the slot read guard across their IO, exactly as on
        // desktop, so a concurrent lock waits for an in-flight decrypt rather
        // than racing it.
        "plugin:notes|note_list" => {
            use myne_core::plugins::notes::commands::note_list_from_host;
            match note_list_from_host(host_ctx(), crate::session::state(), vault_io()).await {
                Ok(ids) => Outcome::ok(
                    &ids.iter()
                        .map(|i| i.as_uuid().to_string())
                        .collect::<Vec<_>>(),
                ),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:notes|note_read" => {
            use myne_core::plugins::notes::commands::note_read_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                note_id: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match note_read_from_host(host_ctx(), crate::session::state(), a.note_id, vault_io())
                .await
            {
                Ok(plaintext) => Outcome::ok(&plaintext),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:notes|note_titles_batch" => {
            use myne_core::plugins::notes::commands::note_titles_batch_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                ids: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match note_titles_batch_from_host(
                host_ctx(),
                crate::session::state(),
                a.ids,
                vault_io(),
            )
            .await
            {
                // Per-item `Result`s cross verbatim — the shared UI already
                // renders a failed row differently from a failed batch, and
                // collapsing them here would lose that.
                Ok(slices) => Outcome::ok(&slices),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── notes: the write path (task 13) ─────────────────────────────────
        //
        // This block once carried a note saying `note_update` and
        // `note_write_batch_transactional` were held back — the first for a wall
        // clock inside its blocking closure, the second because `note_txn.rs`'s
        // rename WAL rests on `File::open(parent).sync_all()`, which OPFS has no
        // counterpart for. **Both questions have since been answered elsewhere,
        // and the note outlived them**, which is its own small lesson: a comment
        // recording a blocker has to be deleted by whoever unblocks it, and the
        // person who unblocks it is usually working in a different file.
        //
        // The clock became `HostCtx::now_unix_millis` in task 12 — a WALL clock
        // deliberately, since the snapshot-coalescing gate compares against a
        // timestamp persisted in a previous session, which no per-process
        // monotonic reading can be compared to.
        //
        // The WAL is durable on OPFS **without** a parent fsync, because task 86
        // changed what it relies on. Publish is write-then-remove rather than
        // rename, so a crash mid-publish leaves the temp AND a destination that
        // is either old or new — which the roll-forward marker already covers,
        // idempotently. The marker itself is a content-free PRESENCE signal: the
        // weakest thing a store can get wrong, whose only failure mode is "not
        // there", which recovery treats as roll-BACK, and at that point every
        // live `.myn` is still the pre-transaction one. On the web store the
        // destination is a `SingleLive` container, so each publish also lands in
        // the non-live slot and retires the old one — the per-blob crash
        // property comes free on top of the journal's.
        "plugin:notes|note_create" => {
            use myne_core::plugins::notes::commands::note_create_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                plaintext: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match note_create_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.plaintext,
                vault_io(),
            )
            .await
            {
                Ok(id) => Outcome::ok(&id),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:notes|note_update" => {
            use myne_core::plugins::notes::commands::note_update_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                note_id: String,
                plaintext: String,
                // The §11.3 expected-base guard. `None` is legacy
                // last-write-wins; `Some` rejects the write when a sync
                // pull-apply advanced the note under the editor. Optional here
                // exactly as in the desktop command — the shared UI decides.
                #[serde(default)]
                expected_base_hash_hex: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match note_update_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.note_id,
                a.plaintext,
                a.expected_base_hash_hex,
                vault_io(),
                crate::session::live_sessions(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // view-manifests: the host-owned, view-scoped field write. Same core
        // function as the desktop command; the approval check reads the
        // device-local map out of `vault.prefs`, so the only authority is the
        // one in core and the web client cannot drift into a second opinion.
        "plugin:notes|note_set_field" => {
            use myne_core::plugins::notes::commands::note_set_field_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                note_id: String,
                view_id: String,
                field: String,
                // `None` means "the field is expected to be absent".
                #[serde(default)]
                expected_value: Option<String>,
                new_value: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match note_set_field_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.note_id,
                a.view_id,
                a.field,
                a.expected_value,
                a.new_value,
                vault_io(),
                crate::session::live_sessions(),
            )
            .await
            {
                // The IPC answer is the snapshot id (or null), exactly as on
                // desktop: the grouping layer needs to know which notes it can
                // restore, not what the note now holds.
                Ok(outcome) => Outcome::ok(&outcome.snapshot_id),
                Err(e) => Outcome::error(&e),
            }
        }

        // live-collab (`collab-editor-bridge` task 3): the collaborative-editor
        // live-session commands. Single-user multi-device presence ships on web
        // (SYNC-31), so these dispatch here.
        "plugin:live|live_session_open" => {
            use myne_core::plugins::live::commands::live_session_open_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                note_id: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match live_session_open_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::live_sessions(),
                vault_io(),
                a.note_id,
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:live|live_session_apply_splices" => {
            use myne_core::plugins::live::apply_local::LocalSplice;
            use myne_core::plugins::live::commands::live_session_apply_splices_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                note_id: String,
                splices: Vec<LocalSplice>,
                #[serde(default)]
                expected_base_hash_hex: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match live_session_apply_splices_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::live_sessions(),
                a.note_id,
                a.splices,
                a.expected_base_hash_hex,
            )
            .await
            {
                Ok(text) => Outcome::ok(&text),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:live|live_session_patch_frontmatter" => {
            use myne_core::plugins::live::commands::live_session_patch_frontmatter_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                note_id: String,
                markdown: String,
                #[serde(default)]
                expected_base_hash_hex: Option<String>,
                #[serde(default)]
                base: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match live_session_patch_frontmatter_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::live_sessions(),
                crate::session::hooks(),
                vault_io(),
                a.note_id,
                a.markdown,
                a.expected_base_hash_hex,
                a.base,
            )
            .await
            {
                Ok(markdown) => Outcome::ok(&markdown),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:live|live_session_close" => {
            use myne_core::plugins::live::commands::live_session_close_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                note_id: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match live_session_close_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::live_sessions(),
                crate::session::hooks(),
                vault_io(),
                a.note_id,
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:live|live_session_take_remote_splices" => {
            use myne_core::plugins::live::commands::live_session_take_remote_splices_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                note_id: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match live_session_take_remote_splices_from_host(
                crate::session::live_sessions(),
                a.note_id,
            ) {
                Ok(splices) => Outcome::ok(&splices),
                Err(e) => Outcome::error(&e),
            }
        }

        // myne-md/myne#849: the open session's whole current markdown, which runs
        // ahead of the stored note while a live peer edits. Reads the in-RAM
        // registry only, which every vault-leaving hook empties, so a locked vault
        // answers `NotOpen`.
        "plugin:live|live_session_read" => {
            use myne_core::plugins::live::commands::live_session_read_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                note_id: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match live_session_read_from_host(crate::session::live_sessions(), a.note_id) {
                Ok(markdown) => Outcome::ok(&markdown),
                Err(e) => Outcome::error(&e),
            }
        }

        // §8.3 / WL-7: a title rename rewrites the renamed note's own body PLUS
        // every inbound `[[…]]`-bearing note, and the whole set must land
        // together — a partial commit leaves an un-rewritten `[[Old Title]]`
        // resolving to no note, which is a broken link rather than a stale one.
        // The query door for the index tasks 14 + 83 populate. Gated on
        // `Slot::Unlocked` inside the core and answering an EMPTY list when it is
        // not — a locked vault has nothing to say about its contents, and an
        // index not yet zeroized must not answer through this door.
        //
        // `attachment_id` is always `None` here, structurally: this client's
        // index carries no `att:` documents because the `MYE1` producer that
        // builds them does not exist on `wasm32`.
        "plugin:notes|note_search" => {
            use myne_core::plugins::notes::search_sync_core::{
                note_search_core, note_search_pass_core, SearchPass,
            };
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                query: String,
                #[serde(default)]
                pass: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            let state = crate::session::state();
            let search = crate::session::search();
            let hits = match a.pass.as_deref() {
                Some("exact") => {
                    note_search_pass_core(state, search, &a.query, SearchPass::Exact).await
                }
                Some("folded") => {
                    note_search_pass_core(state, search, &a.query, SearchPass::Folded).await
                }
                _ => note_search_core(state, search, &a.query).await,
            };
            Outcome::ok(&hits)
        }

        "plugin:notes|note_write_batch_transactional" => {
            use myne_core::plugins::notes::commands::{
                note_write_batch_transactional_from_host, NoteBatchUpdate,
            };
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                notes: Vec<NoteBatchUpdate>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match note_write_batch_transactional_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                crate::session::hooks(),
                crate::session::live_sessions(),
                a.notes,
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:notes|note_delete" => {
            use myne_core::plugins::notes::commands::note_delete_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                note_id: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match note_delete_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.note_id,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── vault-indices (task 14) ─────────────────────────────────────────
        //
        // Twelve of the fourteen commands are pure in-RAM queries over
        // `VaultIndicesState` — no host, no IO, no clock — so they port by being
        // dispatched. `persist` and `hydrate` are the two that touch storage and
        // take the seam.
        "plugin:vault-indices|vault_indices_calendar_range" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                window_start: String,
                window_end: String,
                bounded: bool,
                #[serde(default)]
                zone: Option<String>,
                #[serde(default)]
                legacy_zone: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::vault_indices::commands::vault_indices_calendar_range_from_host(
                crate::session::state(),
                crate::session::indices(),
                a.window_start,
                a.window_end,
                a.bounded,
                a.zone,
                a.legacy_zone,
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:vault-indices|vault_indices_calendar_series" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                window_start: String,
                window_end: String,
                #[serde(default)]
                zone: Option<String>,
                #[serde(default)]
                legacy_zone: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::vault_indices::commands::vault_indices_calendar_series_from_host(
                crate::session::state(),
                crate::session::indices(),
                a.window_start,
                a.window_end,
                a.zone,
                a.legacy_zone,
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:vault-indices|vault_indices_calendar_names" => {
            use myne_core::plugins::vault_indices::commands::vault_indices_calendar_names_from_host;
            match vault_indices_calendar_names_from_host(
                crate::session::state(),
                crate::session::indices(),
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:vault-indices|vault_indices_all_edges" => {
            use myne_core::plugins::vault_indices::commands::vault_indices_all_edges_from_host;
            match vault_indices_all_edges_from_host(
                crate::session::state(),
                crate::session::indices(),
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        // myne#216. Dispatched rather than left to the plugin default, because
        // the `[[##` picker ALREADY works on this client — it was fed by
        // `note_read` over every note, which is dispatched. Routing the headings
        // through the index without porting this arm would not defer a feature,
        // it would REMOVE one.
        "plugin:vault-indices|vault_indices_headings" => {
            use myne_core::plugins::vault_indices::commands::vault_indices_headings_from_host;
            match vault_indices_headings_from_host(
                crate::session::state(),
                crate::session::indices(),
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        // myne-md/myne#81: the index WRITE paths. The web client already
        // hydrates, persists and queries this index; without these two the list
        // froze after a create or a rename, which is a wrong list rather than a
        // slow one. The wire shape is the desktop's, field for field, because the
        // shared tree builds one `vaultIndicesApply` call for every client.
        "plugin:vault-indices|vault_indices_apply" => {
            use myne_core::plugins::vault_indices::commands::vault_indices_apply_from_host;
            use myne_core::plugins::vault_indices::state::{
                BlockAnchor, HeadingEntry, NoteDisplayFlags, PropertyEntry, TagEntry, TaskRecord,
                WikilinkEdge,
            };
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                note_id: String,
                title: Option<String>,
                folder: Option<String>,
                title_key: Option<String>,
                #[serde(default)]
                wikilinks: Vec<WikilinkEdge>,
                #[serde(default)]
                tags: Vec<TagEntry>,
                #[serde(default)]
                properties: Vec<PropertyEntry>,
                #[serde(default)]
                block_anchors: Option<Vec<BlockAnchor>>,
                #[serde(default)]
                tasks: Option<Vec<TaskRecord>>,
                #[serde(default)]
                headings: Option<Vec<HeadingEntry>>,
                live: bool,
                #[serde(default)]
                flags: Option<NoteDisplayFlags>,
                grantable: bool,
                template: bool,
            }
            let args: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match vault_indices_apply_from_host(
                args.note_id,
                args.title,
                args.folder,
                args.title_key,
                args.wikilinks,
                args.tags,
                args.properties,
                args.block_anchors,
                args.tasks,
                args.headings,
                args.live,
                args.flags,
                args.grantable,
                args.template,
                crate::session::state(),
                crate::session::indices(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:vault-indices|vault_indices_remove" => {
            use myne_core::plugins::vault_indices::commands::vault_indices_remove_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                note_id: String,
            }
            let args: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match vault_indices_remove_from_host(
                args.note_id,
                crate::session::state(),
                crate::session::indices(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:vault-indices|vault_indices_notes" => {
            use myne_core::plugins::vault_indices::commands::vault_indices_notes_from_host;
            // myne-md/myne#81: per-note metadata for the whole vault, the read
            // every surface that lists titles or folders goes through. The web
            // client reads the same index it already hydrates and persists, so
            // this is the same answer the desktop gets, not a browser shim.
            match vault_indices_notes_from_host(crate::session::state(), crate::session::indices())
                .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:vault-indices|vault_indices_orphans" => {
            use myne_core::plugins::vault_indices::commands::vault_indices_orphans_from_host;
            match vault_indices_orphans_from_host(
                crate::session::state(),
                crate::session::indices(),
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:vault-indices|vault_indices_tag_tree" => {
            use myne_core::plugins::vault_indices::commands::vault_indices_tag_tree_from_host;
            // myne-md/myne#908 item 8: the folder scope is OPTIONAL, and the
            // web client passes none (the auto-tag pass is desktop-only, so it
            // has nothing to scope). `None` is the whole-vault answer, which is
            // exactly what the tag browser here reads.
            match vault_indices_tag_tree_from_host(
                None,
                crate::session::state(),
                crate::session::indices(),
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:vault-indices|vault_indices_property_keys" => {
            use myne_core::plugins::vault_indices::commands::vault_indices_property_keys_from_host;
            match vault_indices_property_keys_from_host(
                crate::session::state(),
                crate::session::indices(),
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:vault-indices|vault_indices_persist" => {
            use myne_core::plugins::vault_indices::commands::vault_indices_persist_from_host;
            match vault_indices_persist_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::indices(),
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:vault-indices|vault_indices_hydrate" => {
            use myne_core::plugins::vault_indices::commands::vault_indices_hydrate_from_host;
            match vault_indices_hydrate_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::indices(),
                vault_io(),
            )
            .await
            {
                Ok(stale) => Outcome::ok(&stale),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── prefs (task 14) ─────────────────────────────────────────────────
        //
        // `prefs_read` and two representative setters. The remaining ~43 setters
        // are the same three-line shape over a different field; they land with
        // the settings UI that calls them rather than being pre-wired blind.
        //
        // The write path is the one that mattered: its §10.2 last-write-wins
        // field clock was `SystemTime::now()`, which PANICS on wasm32 — so the
        // entire `set_*` surface would have aborted the instance the first time
        // a user changed a setting. It reads `HostCtx::now_unix_millis` now.
        // ── sync: the endpoint config ───────────────────────────────────────
        //
        // The first two sync commands the browser can answer (task 84). They are
        // the whole data plane's precondition — nothing else in the plugin has
        // anywhere to talk to until an endpoint is configured — and they are the
        // two whose cores had no target-independent home until this pass moved
        // them out of the host-gated `commands.rs` into `config.rs`.
        //
        // This build does not verify certificates itself: the browser's `fetch`
        // does, against the platform trust store, and a page has no rustls arm
        // to ask (`threat-model.md` qualifies A4 per client for exactly that
        // reason). So this client reports `PinSource::PlatformTrustStore`:
        // "verified, by the browser", because the alternative answer (`None`,
        // meaning no TLS at all) renders in the shared UI as "connected to a
        // local server", which would be a false statement about a real
        // `https://` endpoint.
        "plugin:sync|sync_get_endpoint" => {
            match myne_core::plugins::sync::config::get_endpoint_view(host_ctx(), vault_io()).await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:sync|sync_set_endpoint" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                endpoint_url: Option<String>,
                #[serde(default)]
                invite_code: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            // `cert_pin_hex: None`, the retired wire field and not a
            // placeholder: certificate pinning is gone (decisions/sync/0620), so
            // no client passes a value here and the core reports who verified.
            match myne_core::plugins::sync::config::set_endpoint(
                host_ctx(),
                vault_io(),
                a.endpoint_url,
                None,
                a.invite_code,
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        // The status indicator. Read-only, no transport, no keys — it derives
        // from the endpoint config, the device-local token, the persisted
        // identity and the conflict staging dir, all of which this client can
        // already read.
        //
        // `live: None` is not a stub with a shrug: the overlay's producer is the
        // background loop, and the browser has no loop yet (the tick driver
        // waits on the cycle). What the user sees until then is the honest base
        // state — `Disabled` / `NotEnrolled` / `Pending` / `Idle` — never a
        // fabricated "Syncing".
        "plugin:sync|sync_status" => {
            // The `'static` reference, because this seam's `io` parameter is
            // `&'static dyn VaultIo` and a local binding is not.
            let person_io = person_vault_io_ref();
            // `person_vault_io()`, not `vault_io()`: the status reads the person
            // session's own two files (`person-auth.json`, the sealed keypair),
            // which live in the Worker's memory and exist nowhere in OPFS. With
            // the vault io the `person` half of the read answered `NotFound`,
            // `sync_status` derived "not enrolled" and the panel hid its only
            // manual trigger (myne-md/myne#911 review).
            match myne_core::plugins::sync::status::read_status(
                host_ctx(),
                person_io,
                crate::session::state(),
                None,
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        // Task 39. The readout that makes a multi-second first sync legible.
        // Whole-body shared and host-independent — three atomic loads — which is
        // why it can be polled on a short beat while thousands of notes land.
        "plugin:sync|sync_materialisation_progress" => {
            Outcome::ok(&myne_core::plugins::sync::progress::read())
        }

        // Tasks 41 + 88. The one credential-management action that stays on web,
        // because the password is already typed into the page at every unlock and
        // adds no new exposure.
        //
        // **Gated on a server acknowledgement, and that gate is the task.** The
        // local rewrite is the same shared core desktop runs; what differs is what
        // counts as done. On desktop a best-effort push that fails leaves a
        // `vault.meta-dirty` marker and a later cycle carries it — durable storage,
        // legitimate deferral. On web that marker and `meta_baseline_hex` both
        // live in the evictable OPFS container, so losing them turns a deferred
        // push into a SILENT REVERT: the meta phase adopts the server's older copy
        // and the new password stops working (task 88's whole argument; the
        // refusal side of it is `MetaPhaseOutcome::CredentialAmbiguous`).
        //
        // So: rewrite, then push, and report `ServerAckPending` when the push does
        // not land. Deliberately NOT an `Err` that implies the change failed —
        // the new password works on this device right now, and copy that said
        // otherwise would send the user to change it again.
        "plugin:vault-change-password|change_password" => {
            use myne_core::plugins::vault_change_password::commands::change_password_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                current_password: String,
                new_password: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(v) => v,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match change_password_from_host(
                a.current_password,
                a.new_password,
                crate::session::state(),
                crate::session::hooks(),
                host_ctx(),
            )
            .await
            {
                Ok(()) => {
                    // The push is a SEPARATE step here, not folded into the core:
                    // the core's own post-change push is host-gated precisely so
                    // this arm can decide what an unacknowledged push means,
                    // rather than the core silently skipping it.
                    let acked = myne_core::plugins::sync::cycle::push_vault_meta_now_via_io(
                        host_ctx(),
                        vault_io(),
                        crate::session::state(),
                    )
                    .await;
                    if acked {
                        Outcome::ok(&serde_json::Value::Null)
                    } else {
                        Outcome::error(
                            &myne_core::plugins::vault_change_password::error::VaultChangePasswordError::ServerAckPending,
                        )
                    }
                }
                Err(e) => Outcome::error(&e),
            }
        }

        // myne-md/myne#1003. The five facts, read in the browser from the same builder the
        // cycle uses. `person_vault_io()` rather than `vault_io()` for the reason the arm
        // above gives: the session's own two files live in the Worker's memory, so the
        // vault io answers `NotFound` for them and every session fact would read closed.
        "plugin:sync|sync_vault_doctor" => {
            let person_io = person_vault_io_ref();
            let report = myne_core::plugins::sync::doctor::read(
                host_ctx(),
                person_io,
                crate::session::state(),
            )
            .await;
            Outcome::ok(&report)
        }

        // Task 23. Whole-body shared, because unlike `sync_status` it has no
        // host-shaped input to leave behind — no live-status cell, no
        // `Manager::try_state`. The browser is the client that needs it most:
        // its local copy is an OPFS cache the browser may evict without asking,
        // so an edit the server has not acknowledged is the one thing between
        // the user and real loss.
        "plugin:sync|sync_unsynced_edits" => {
            match myne_core::plugins::sync::unsynced::read_unsynced(
                host_ctx(),
                vault_io(),
                crate::session::state(),
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── sync: the device roster + account projection ────────────────────
        //
        // Four commands that share one precondition and no `root_key`: device
        // management is TOKEN-authed, so `authed_transport_from_host` is the
        // whole of what they needed from the host, and porting it ported them as
        // a group. This is also task 33's client half — a browser can now see the
        // roster it must appear in, and approve from a desktop shows up here.
        //
        // The blocking request goes through `crate::task::run_blocking`, which
        // is `spawn_blocking` natively and INLINE on wasm. Inline is correct
        // here rather than a compromise: the browser transport is synchronous
        // XHR in a dedicated Worker by decision (task 35), so blocking this
        // thread is the design, not an accident.
        "plugin:sync|sync_list_devices" => {
            match myne_core::plugins::sync::devices::list_devices_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:sync|sync_approve_device" | "plugin:sync|sync_remove_device" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                device_id_hex: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            // One arm, two commands, and the branch is on the NAME rather than
            // the two arms being written out: their argument shape and error
            // type are identical, so a split would duplicate the deserialize and
            // invite the two copies to drift.
            let approve = cmd.ends_with("approve_device");
            let host = host_ctx();
            let io = vault_io();
            let state = crate::session::state();
            let r = if approve {
                myne_core::plugins::sync::devices::approve_device_from_host(
                    host,
                    io,
                    state,
                    &a.device_id_hex,
                )
                .await
            } else {
                myne_core::plugins::sync::devices::remove_device_from_host(
                    host,
                    io,
                    state,
                    &a.device_id_hex,
                )
                .await
            };
            match r {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:sync|sync_account_status" => {
            match myne_core::plugins::sync::devices::account_status_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── sync: one cycle, on demand ──────────────────────────────────────
        //
        // The data plane itself. Everything before this pass was a precondition
        // for it — the endpoint, the token, the status — and this is the command
        // that actually pulls and pushes ciphertext.
        //
        // It looks small here because the whole gather, the process-wide
        // serializer and the four event emits are shared: see
        // `myne_core::plugins::sync::cycle`. The one genuinely per-target thing
        // is HOW the cycle is driven, and that lives behind
        // `task::run_blocking_future` — `spawn_blocking` + `block_on` natively so
        // a tokio worker is not parked on a 60 s round trip, and a plain `await`
        // here, where blocking this Worker is the design.
        //
        // No background loop yet, so this is the browser's only way to sync —
        // which makes the honest `NotEnrolled`-not-`Idle` mapping in the core
        // matter more, not less: a user clicking "Sync now" on an unenrolled
        // browser must not see the dot go green.
        "plugin:sync|sync_now" => {
            let person_io = person_vault_io_ref();
            // Same seam as `sync_status` above, and the same failure: a person
            // session's token is only visible through the person io.
            let status = myne_core::plugins::sync::cycle::sync_now_from_host(
                host_ctx(),
                person_io,
                crate::session::state(),
                crate::session::hooks(),
                crate::session::live_sessions(),
            )
            .await;
            Outcome::ok(&status)
        }

        "plugin:sync|resolve_identity" => {
            use myne_core::plugins::sync::identity_resolver::resolve_identity_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                actor_hex: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match resolve_identity_from_host(
                host_ctx(),
                crate::session::state(),
                vault_io(),
                a.actor_hex,
            )
            .await
            {
                Ok(id) => Outcome::ok(&id),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── the pending-approval wait's two halves (MYND-635) ────────────────
        //
        // Both are called by `AccountBootstrap`, the WEB-ONLY entry screen, and
        // neither was dispatched — so the screen that exists to hold a browser
        // until an existing device approves it could not detect the approval and
        // could not abort. Ported together because they are one flow: the poll
        // and the way out of it.
        //
        // `head_fingerprint_from_host` reads the device-local sync state's last
        // head observation. `None` means "no head adopted yet", which is the
        // normal answer for the whole time the device is pending — the caller
        // treats the transition to `Some` as the signal, so an honest `None` is
        // load-bearing rather than a stub.
        "plugin:sync|sync_head_fingerprint" => {
            match myne_core::plugins::sync::devices::head_fingerprint_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }

        // The SYNC-40 eye-compare's push hold (myne#462). A browser runs this
        // ceremony on BOTH sides — `AccountBootstrap` is the web joiner, and
        // `SyncPanel` is "ported", so a tab can be the approving device too — so
        // these are not a native-only affordance.
        //
        // In-RAM flag only: no vault access, no IO, no server call, and no
        // `session::state()` read, which is why they answer the same before and
        // after unlock. The lease and its ceiling live in the core, so a tab that
        // is closed mid-compare releases by lapsing rather than by cleanup — the
        // property that matters most here, because a browser tab has no reliable
        // "I am going away" signal.
        "plugin:sync|sync_verify_hold_begin" => {
            myne_core::plugins::sync::verify_hold::verify_hold()
                .begin(myne_core::host::HostCtx::now_unix_millis(host_ctx()));
            Outcome::ok(&())
        }
        "plugin:sync|sync_verify_hold_end" => {
            myne_core::plugins::sync::verify_hold::verify_hold().end();
            Outcome::ok(&())
        }

        // The abort. Clears this device's token and sync baseline; touches no
        // note, no attachment and no `vault.meta`, and never calls the server.
        // Its failure must SURFACE — the caller's whole reason to press it is
        // that it no longer trusts what this device adopted, and a swallowed
        // error there reads as success.
        "plugin:sync|sync_reset_local" => {
            match myne_core::plugins::sync::devices::reset_local_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── sync: enrolment ─────────────────────────────────────────────────
        //
        // What puts this browser INTO the device roster — task 33's remaining
        // half, and the first extracted core that carries KEY MATERIAL across
        // the seam. The discipline is inherited rather than re-derived: the
        // credential is `Zeroizing`-wrapped on the core's first statement and
        // dies with the blocking closure; `root_key` and the derived `ServerAuth`
        // secret never leave that closure. What crosses back is an identity and
        // a revocable token, never a key.
        //
        // On approval the desktop bumps a `Manager::try_state` counter so the
        // loop's next tick runs a bootstrap push. The browser's equivalent is its
        // own scheduler, so the signal is fired here — the same one-shot
        // coalesced-push trigger, not an edit-timing disclosure.
        "plugin:sync|sync_enroll" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                account_number: String,
                credential: String,
                credential_kind: myne_core::plugins::sync::enroll::EnrollCredential,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            // **The recovery credential kind is REFUSED here, structurally**
            // (task 92). The UI cannot offer it — the phrase grid is substituted
            // out of the web bundle and the credential-kind control does not
            // render — but a caller reaching this command through the seam's
            // `invoke` from a devtools console bypasses every one of those.
            //
            // Two things would go wrong if it did not: the 24-word phrase would
            // have been typed into served code, which `decisions.md` 2026-07-26
            // forbids permanently and `protocol.md` §7 makes irreversible (the
            // phrase survives every password change and there is no rotation
            // command, so one exposure has no in-app remedy); and per
            // `server-protocol.md` §3.1 the recovery path **self-approves**, so
            // it would also walk straight past the device-approval gate task 33
            // exists to honour. A refusal at the last door is the one that
            // cannot be routed around.
            if matches!(
                a.credential_kind,
                myne_core::plugins::sync::enroll::EnrollCredential::Recovery
            ) {
                return Outcome::Unsupported {
                    operation: "plugin:sync|sync_enroll?credential=recovery".to_string(),
                };
            }
            match myne_core::plugins::sync::enroll::enroll_device_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                a.account_number,
                a.credential,
                a.credential_kind,
            )
            .await
            {
                Ok(out) => {
                    if out.approved {
                        crate::sync_loop::signal_local_change();
                    }
                    Outcome::ok(&out)
                }
                Err(e) => Outcome::error(&e),
            }
        }

        // ── phrase recovery (`decisions.md` 2026-08-15) ─────────────────────
        //
        // The other half of the reversal, and the half that costs something:
        // this is where 24 words are TYPED into served code. `threat-model.md`
        // A18 is the price, named rather than mitigated, and the containment is
        // that this is the ONLY situation in which this client asks — the
        // enrolment credential stays refused a few arms below.
        //
        // Nothing about the cryptography changes. Same Argon2id salt domain,
        // same AAD, same `enc_root_key_recovery` slot, same non-distinguishing
        // failure. What the core gained is the IO seam on its read and write
        // paths, threaded through as ONE implementation rather than a wasm
        // twin, so the desktop keeps calling the same code it always did.
        "plugin:vault-recover|recover_with_phrase" => {
            use myne_core::plugins::vault_recover::commands::recover_with_phrase_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                #[serde(default)]
                vault_id: Option<String>,
                phrase: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match recover_with_phrase_from_host(
                a.vault_id,
                a.phrase,
                crate::session::state(),
                host_ctx(),
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // The mandatory chained step (`recovery-flow.md` §4.1). Not optional and
        // not skippable: a recovered vault whose password was never reset would
        // leave the user with no way in next time, which is the trap the spec
        // wrote this step to close.
        "plugin:vault-recover|complete_recovery" => {
            use myne_core::plugins::vault_recover::commands::complete_recovery_from_host;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                #[serde(default)]
                vault_id: Option<String>,
                new_password: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match complete_recovery_from_host(
                a.vault_id,
                a.new_password,
                crate::session::state(),
                crate::session::hooks(),
                host_ctx(),
                vault_io(),
                // Inert here, as on every other route through this dispatcher:
                // no OS keychain, one container per origin, and no locked picker
                // for a sealed label to serve.
                myne_core::vault_label::key::platform_keychain(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── vault creation (`decisions.md` 2026-08-15) ──────────────────────
        //
        // The reversal that puts account creation in a browser. What arrives
        // here is the SAME core the desktop calls: same Argon2id parameters,
        // same `MYV1` layout, same subkey roles, same AAD. Two things differ and
        // both are recorded on the core functions themselves.
        //
        // 1. **The vault id is a constant, not a mint.** `begin_from_host` scans
        //    `vaults/` for a collision-free UUIDv7, which is meaningless where
        //    an origin holds exactly one container — and worse than meaningless,
        //    since that scan fails on wasm32 and would hand back a random id the
        //    rest of this client cannot find. `begin_with_vault_id` takes
        //    `paths::web_single_vault_id()`, the same constant
        //    `sync_join_account` uses, which is what keeps a re-run idempotent.
        //
        // 2. **Writes go through the IO seam.** The native commit path reaches
        //    `atomic_write`; `commit_from_host_io` reaches
        //    `VaultIo::write(.., WriteOpts::create_new())`, which carries the
        //    same "never overwrite an existing vault.meta" guarantee that keeps
        //    a fresh creation from destroying an existing vault's key wraps.
        //
        // The phrase crosses back to the page in `begin`'s result, which is the
        // whole point of the reversal and the whole cost of it
        // (`threat-model.md` A18/A19).
        "plugin:vault-creation|begin" => {
            use myne_core::plugins::vault_creation::commands::begin_with_vault_id;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                password: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            // The target id: the FIRST container keeps the fixed id every
            // pre-unlock path resolves against, and each later one mints its own
            // (myne-md/myne#911 task 13). Two vaults under one origin is what this
            // makes possible, and the fixed id for the first is what keeps
            // `sole_vault_id` and every sole-vault fallback meaning what they
            // meant before. Existing installs already live at
            // `vaults/<fixed-id>/`, which the discovery below finds, so nothing
            // had to migrate.
            let base = match host_ctx().app_data_dir() {
                Ok(base) => base,
                Err(_) => {
                    return Outcome::error(
                        &myne_core::plugins::vault_creation::error::AppError::Protocol(
                            protocol::ProtocolError::InvalidVaultMeta,
                        ),
                    )
                }
            };
            let existing =
                myne_core::vault_registry::discover_vaults_via_io(vault_io(), &base).await;
            let target_id = if existing.is_empty() {
                myne_core::paths::web_single_vault_id()
            } else {
                myne_core::vault_id::VaultId::mint()
            };
            match begin_with_vault_id(
                // The browser's creation is the person path when an identity is
                // unlocked, and the pre-change birth when there is none
                // (myne-md/myne#911 tasks 5 and 13): the same rule the native
                // clients follow, resolved from this client's own session.
                myne_core::plugins::vault_creation::commands::creation_person_from_host(
                    host_ctx(),
                    &person_vault_io(),
                    crate::session::state(),
                )
                .await,
                a.password,
                target_id,
                crate::session::creation(),
                host_ctx(),
            )
            .await
            {
                Ok(out) => Outcome::ok(&out),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:vault-creation|commit" => {
            use myne_core::plugins::vault_creation::commands::commit_from_host_io;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                // Matches the desktop command's optional override. The web
                // caller does not send one; `None` falls through to the
                // session's own id, which `begin` set to the constant.
                #[serde(default)]
                vault_id: Option<String>,
                session_token: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match commit_from_host_io(
                a.vault_id,
                a.session_token,
                crate::session::creation(),
                host_ctx(),
                vault_io(),
                myne_core::vault_label::key::platform_keychain(),
            )
            .await
            {
                Ok(id) => Outcome::ok(&id),
                Err(e) => Outcome::error(&e),
            }
        }

        // Pure state removal — no IO, no clock, so the native core is reached
        // unchanged. It matters more than it looks: this is what drops the
        // in-flight session's `Zeroizing` phrase and keys when the user backs
        // out of the flow, and the web client has no background TTL evictor to
        // do it later (see `session::creation`).
        "plugin:vault-creation|cancel" => {
            use myne_core::plugins::vault_creation::commands::cancel_from_state;
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                session_token: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match cancel_from_state(a.session_token, crate::session::creation()) {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }
        "plugin:sync|sync_list_quarantine" => {
            let state = crate::session::state();
            match myne_core::paths::active_vault_root_io_from_host(
                host_ctx(),
                state.active_vault_id().await,
            ) {
                Ok(dir) => {
                    let rows = myne_core::plugins::sync::conflict::list_quarantine_entries(
                        vault_io(),
                        &dir,
                    )
                    .await;
                    Outcome::ok(&rows)
                }
                // No active vault: an EMPTY listing, not an error. The panel
                // renders "nothing recovered", which is true, rather than a
                // failure banner about a vault the user has not opened.
                Err(_) => {
                    Outcome::ok(&Vec::<myne_core::plugins::sync::conflict::QuarantineEntry>::new())
                }
            }
        }

        "plugin:sync|sync_read_quarantine" | "plugin:sync|sync_delete_quarantine" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                file_name: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            let state = crate::session::state();
            let Ok(dir) = myne_core::paths::active_vault_root_io_from_host(
                host_ctx(),
                state.active_vault_id().await,
            ) else {
                return Outcome::error(
                    &myne_core::plugins::sync::devices::SyncDeviceError::Internal,
                );
            };
            // One arm, two commands: identical argument shape and error type,
            // and both are name-validated before they touch anything.
            if cmd.ends_with("read_quarantine") {
                match myne_core::plugins::sync::conflict::read_quarantine_with_dir(
                    vault_io(),
                    &dir,
                    state,
                    &a.file_name,
                )
                .await
                {
                    Ok(body) => Outcome::ok(&body),
                    Err(e) => Outcome::error(&e),
                }
            } else {
                match myne_core::plugins::sync::conflict::delete_quarantine_in(
                    vault_io(),
                    &dir,
                    state,
                    &a.file_name,
                )
                .await
                {
                    Ok(()) => Outcome::ok(&()),
                    Err(e) => Outcome::error(&e),
                }
            }
        }

        // Restore: the quarantine door's other side. Dispatched separately from
        // list/read/delete because it MINTS A NOTE — `note_create_with_dir` —
        // so it could only land once the notes write path did (task 13). It has.
        //
        // The post-write side effects are the ones `note_create`'s own wrapper
        // owns, reproduced here because this calls the core directly: search
        // indexing so the restored note is findable in-session, and the
        // local-change signal so it pushes on the next cycle. On web the second
        // one goes to the scheduler rather than to a `Manager::try_state`
        // counter — `NoopHooks::bump_local_change` is a no-op, so relying on it
        // would leave a restored note sitting unpushed until something else
        // happened to dirty the vault.
        "plugin:sync|sync_restore_quarantine" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                file_name: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            let state = crate::session::state();
            let Ok(dir) = myne_core::paths::active_vault_root_io_from_host(
                host_ctx(),
                state.active_vault_id().await,
            ) else {
                return Outcome::error(
                    &myne_core::plugins::sync::devices::SyncDeviceError::Internal,
                );
            };
            // `notes_dir_under_io`, not `notes_dir_under` (myne#303): the
            // latter's root check is a `std::fs` `Path::is_dir`, which is the
            // unsupported-platform stub here and answers `false` for every
            // path — so this arm returned `Internal` unconditionally and
            // quarantine restore was dead on the web client. It compiled.
            let Ok(notes_dir) = myne_core::paths::notes_dir_under_io(vault_io(), &dir).await else {
                return Outcome::error(
                    &myne_core::plugins::sync::devices::SyncDeviceError::Internal,
                );
            };
            match myne_core::plugins::sync::conflict::restore_quarantine_with_dirs(
                vault_io(),
                &dir,
                notes_dir,
                state,
                &a.file_name,
                host_ctx(),
            )
            .await
            {
                Ok((new_id, _body)) => {
                    crate::sync_loop::signal_local_change();
                    Outcome::ok(&new_id)
                }
                Err(e) => Outcome::error(&e),
            }
        }

        // The vault roster (task 85's remaining half). ONE summary, from the
        // constant vault id — `resolveActiveVaultId()` is how several shared
        // modules learn which vault they operate on, and a command declared
        // unsupported would return `null` and leave every one of them silently
        // no-opping forever. That is the failure this arm exists to prevent.
        //
        // The id it reports is stable across reloads and carries no account
        // number, no hash bytes and no path — the DENY list `src/lib/vault-list.ts`
        // documents — because it is a constant chosen for exactly that.
        "plugin:vault-unlock|vault_list" => {
            // Real discovery, not a fixed id (myne-md/myne#911 task 13): the
            // browser walks `vaults/` through the io seam, so two vaults under one
            // origin both appear and the boot probe routes to the picker. The
            // single-container installs this replaces already live at
            // `vaults/<fixed-id>/`, which is exactly what the walk finds, so
            // nothing had to migrate.
            let rows = myne_core::plugins::vault_unlock::commands::vault_list_via_io_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
            )
            .await;
            Outcome::ok(&rows)
        }

        // ── the person plane (myne-md/myne#911 task 13) ─────────────────────
        //
        // The identity is created, registered and held in the Worker's session,
        // and every command here reads and writes through `person_vault_io()`
        // rather than `vault_io()`: the two person files live in the Worker's
        // MEMORY, never in OPFS (`crate::person_io`), because an origin's storage
        // is readable by any script on that origin and a phrase-derived keypair
        // at rest there is an offline cracking target no password change rotates
        // (threat-model A15/TB11, A18). Everything else, including
        // `sync-config.json` and `legal-consent.json` in the same directory, keeps
        // persisting.
        //
        // The MEMBER half of this plugin stays refused (`memberSharing`, absent on
        // web): invites, the roster, member names and the device-binding map all
        // need a group key and a signed roster this client does not carry. Its
        // command cores are `#[cfg(not(target_arch = "wasm32"))]` inside
        // `person_account` for exactly that reason.
        "plugin:sync|sync_person_status" => {
            match myne_core::plugins::sync::person_account::person_status_from_host(
                host_ctx(),
                &person_vault_io(),
                crate::session::state(),
            )
            .await
            {
                Ok(view) => Outcome::ok(&view),
                Err(e) => Outcome::error(&e),
            }
        }
        "plugin:sync|sync_person_setup" => {
            let phrase = args
                .get("phrase")
                .and_then(|v| v.as_str())
                .map(str::to_owned);
            match myne_core::plugins::sync::person_account::person_setup_from_host(
                host_ctx(),
                &person_vault_io(),
                crate::session::state(),
                phrase,
            )
            .await
            {
                Ok(view) => Outcome::ok(&view),
                Err(e) => Outcome::error(&e),
            }
        }
        "plugin:sync|sync_person_account_number" => {
            match myne_core::plugins::sync::person_account::person_account_number_from_host(
                host_ctx(),
                &person_vault_io(),
                crate::session::state(),
            )
            .await
            {
                Some(number) => Outcome::ok(&number),
                None => Outcome::ok(&None::<String>),
            }
        }
        "plugin:sync|sync_person_register" => {
            let phrase = args
                .get("phrase")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_owned();
            match myne_core::plugins::sync::person_account::person_register_from_host(
                host_ctx(),
                &person_vault_io(),
                crate::session::state(),
                phrase,
            )
            .await
            {
                Ok(view) => Outcome::ok(&view),
                Err(e) => Outcome::error(&e),
            }
        }
        "plugin:sync|sync_person_join_device" => {
            let person_id = args
                .get("personIdHex")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_owned();
            let endpoint = args
                .get("endpointUrl")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_owned();
            let phrase = args
                .get("phrase")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_owned();
            let invite_code = args
                .get("inviteCode")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            match myne_core::plugins::sync::person_account::person_join_device_from_host(
                host_ctx(),
                &person_vault_io(),
                crate::session::state(),
                person_id,
                endpoint,
                phrase,
                invite_code,
            )
            .await
            {
                Ok(view) => Outcome::ok(&view),
                Err(e) => Outcome::error(&e),
            }
        }
        "plugin:sync|sync_person_claim_device" => {
            match myne_core::plugins::sync::person_account::person_claim_device_from_host(
                host_ctx(),
                &person_vault_io(),
                crate::session::state(),
            )
            .await
            {
                Ok(view) => Outcome::ok(&view),
                Err(e) => Outcome::error(&e),
            }
        }
        "plugin:sync|sync_person_list_vaults" => {
            match myne_core::plugins::sync::person_discovery::list_person_vaults(
                host_ctx(),
                &person_vault_io(),
            )
            .await
            {
                Ok(rows) => Outcome::ok(&rows),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── sync: keep-both conflict staging ────────────────────────────────
        //
        // `conflicts/<id>.myn` is where `sync-protocol.md` §10.1's keep-both
        // puts the REMOTE revision when two devices edited one note; the local
        // edit is never touched. These four are how the notes layer finishes
        // that resolution — list what is staged, decrypt one to a body,
        // adopt-and-clear, and queue the tombstone. A browser without them would
        // STAGE conflicts it could not resolve, which is the same dead end
        // quarantine had before its own pass.
        //
        // No vault open resolves to `Internal` for the three that need a root,
        // matching the desktop wrappers exactly (they map the same failure the
        // same way). `pending_conflicts` answers an EMPTY list instead, because
        // "nothing is staged" is true and a panel does not need an error to say
        // it.
        "plugin:sync|sync_pending_conflicts" => {
            let state = crate::session::state();
            match myne_core::paths::active_vault_root_io_from_host(
                host_ctx(),
                state.active_vault_id().await,
            ) {
                Ok(dir) => Outcome::ok(
                    &myne_core::plugins::sync::conflict::pending_conflicts(vault_io(), &dir).await,
                ),
                Err(_) => Outcome::ok(&Vec::<String>::new()),
            }
        }

        "plugin:sync|sync_take_conflict"
        | "plugin:sync|sync_resolve_conflict"
        | "plugin:sync|sync_mark_tombstone" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                // `take`/`resolve` name the ORIGINAL note; `mark_tombstone`
                // names the note being deleted. One optional field each rather
                // than three arms, because the shapes are otherwise identical.
                original_id_hex: Option<String>,
                note_id_hex: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            let state = crate::session::state();
            let Ok(dir) = myne_core::paths::active_vault_root_io_from_host(
                host_ctx(),
                state.active_vault_id().await,
            ) else {
                return Outcome::error(
                    &myne_core::plugins::sync::devices::SyncDeviceError::Internal,
                );
            };
            let io = vault_io();
            if cmd.ends_with("mark_tombstone") {
                let Some(id) = a.note_id_hex else {
                    return Outcome::error(
                        &myne_core::plugins::sync::devices::SyncDeviceError::BadRequest,
                    );
                };
                match myne_core::plugins::sync::conflict::mark_tombstone(io, &dir, &id).await {
                    Ok(()) => Outcome::ok(&()),
                    Err(e) => Outcome::error(&e),
                }
            } else {
                let Some(id) = a.original_id_hex else {
                    return Outcome::error(
                        &myne_core::plugins::sync::devices::SyncDeviceError::BadRequest,
                    );
                };
                if cmd.ends_with("take_conflict") {
                    match myne_core::plugins::sync::conflict::take_conflict(io, &dir, state, &id)
                        .await
                    {
                        Ok(body) => Outcome::ok(&body),
                        Err(e) => Outcome::error(&e),
                    }
                } else {
                    match myne_core::plugins::sync::conflict::resolve_conflict(io, &dir, &id).await
                    {
                        Ok(()) => Outcome::ok(&()),
                        Err(e) => Outcome::error(&e),
                    }
                }
            }
        }

        "plugin:prefs|prefs_read" => {
            use myne_core::plugins::prefs::commands::prefs_read_from_host;
            match prefs_read_from_host(host_ctx(), crate::session::state(), vault_io()).await {
                Ok(view) => Outcome::ok(&view),
                Err(e) => Outcome::error(&e),
            }
        }

        // ── prefs setters (phase3-web-client task 14) ───────────────────────
        //
        // Forty-five arms of one shape, because `myne-core` already has forty-five
        // `*_from_host` setters of one shape — the port is the dispatch, not the
        // logic.
        //
        // **`set_screen_capture_protection` is deliberately NOT here**: it is
        // `Class::Unsupported` by decision (a page cannot ask the compositor to
        // exclude it from a capture), so it must answer the typed refusal rather
        // than write a pref the client cannot honour.
        //
        // **Everything else IS here, including the settings whose FEATURE is
        // absent** — spell, AI, attachment OCR, auto-lock timeout. The
        // distinction is the one `capability.rs` already draws for
        // `set_auto_lock_timeout`: the *pref* is vault content that syncs to
        // every client, and it is the native runtime that has no browser
        // equivalent. Refusing the write would corrupt a setting the user's
        // desktop depends on — a browser session would silently drop their spell
        // languages the first time they opened Settings.
        "plugin:prefs|set_spell_enabled" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                enabled: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_spell_enabled_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.enabled,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_line_numbers" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                enabled: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_line_numbers_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.enabled,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_vim_mode" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                enabled: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_vim_mode_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.enabled,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_active_workspace" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                value: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_active_workspace_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.value,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_default_view_mode" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                value: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_default_view_mode_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.value,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_focus_dim_inactive" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                enabled: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_focus_dim_inactive_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.enabled,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_focus_typewriter" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                enabled: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_focus_typewriter_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.enabled,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_show_note_timestamps" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                enabled: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_show_note_timestamps_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.enabled,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_spell_languages" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                // myne#613: verbs, not a whole set. A whole-set write
                // let a stale caller claim a deletion it never made.
                mutation: myne_core::plugins::prefs::set_mutation::SetMutation,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_spell_languages_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.mutation,
                vault_io(),
            )
            .await
            {
                // The count of additions the byte budget refused (myne-md/myne#613).
                // Answering `null` here would make every web write read as a
                // clean success and put the budget notice out of reach.
                Ok(refused) => Outcome::ok(&refused),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_keymap_binding" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                command_id: String,
                chords: Option<Vec<String>>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_keymap_binding_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.command_id,
                a.chords,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_deliberate_folders" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                // myne#613: verbs, not a whole set. A whole-set write
                // let a stale caller claim a deletion it never made.
                mutation: myne_core::plugins::prefs::set_mutation::SetMutation,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_deliberate_folders_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.mutation,
                vault_io(),
            )
            .await
            {
                // The count of additions the byte budget refused (myne-md/myne#613).
                // Answering `null` here would make every web write read as a
                // clean success and put the budget notice out of reach.
                Ok(refused) => Outcome::ok(&refused),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_archived_folders" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                // myne#613: verbs, not a whole set. A whole-set write
                // let a stale caller claim a deletion it never made.
                mutation: myne_core::plugins::prefs::set_mutation::SetMutation,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_archived_folders_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.mutation,
                vault_io(),
            )
            .await
            {
                // The count of additions the byte budget refused (myne-md/myne#613).
                // Answering `null` here would make every web write read as a
                // clean success and put the budget notice out of reach.
                Ok(refused) => Outcome::ok(&refused),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_ai_enabled" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                enabled: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_ai_enabled_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.enabled,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_attachment_folders" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                mutation: myne_core::plugins::prefs::set_mutation::SetMutation,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_attachment_folders_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.mutation,
                vault_io(),
            )
            .await
            {
                // Same answer as desktop: the count the byte budget refused.
                Ok(refused) => Outcome::ok(&refused),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_attachment_compression_enabled" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                enabled: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_attachment_compression_enabled_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.enabled,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_attachment_ocr_enabled" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                enabled: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_attachment_ocr_enabled_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.enabled,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_developer_mode" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                enabled: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_developer_mode_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.enabled,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_ai_excluded_folders" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                // myne#613: verbs, not a whole set. A whole-set write
                // let a stale caller claim a deletion it never made.
                mutation: myne_core::plugins::prefs::set_mutation::SetMutation,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_ai_excluded_folders_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.mutation,
                vault_io(),
            )
            .await
            {
                // The count of additions the byte budget refused (myne-md/myne#613).
                // Answering `null` here would make every web write read as a
                // clean success and put the budget notice out of reach.
                Ok(refused) => Outcome::ok(&refused),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_item_order" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                // MYND-596: container-keyed map (container path → child sequence),
                // not a flat list.
                order: std::collections::BTreeMap<String, Vec<String>>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_item_order_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.order,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_hidden_bar_items" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                items: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_hidden_bar_items_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.items,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|upsert_saved_view" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                view: protocol::SavedView,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::upsert_saved_view_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.view,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_view_approval" => {
            // view-manifests: this device's approval of one saved view. Device-local
            // per sync-protocol.md §10.2, and it round-trips on every client because
            // the map lives in `vault.prefs`; the browser simply has no manifest UI
            // yet, so the command is reachable but unrendered rather than absent.
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                view_id: String,
                version: Option<u32>,
                definition: Option<protocol::SavedView>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_view_approval_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                myne_core::plugins::prefs::commands::ViewApproval {
                    view_id: a.view_id,
                    version: a.version,
                    definition: a.definition,
                },
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|delete_saved_view" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                id: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::delete_saved_view_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.id,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_view_order" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                order: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_view_order_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.order,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_bar_items_order" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                order: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_bar_items_order_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.order,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_color_groups" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                groups: Vec<protocol::ColorGroup>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_color_groups_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.groups,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_right_panel_active_tab" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                value: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_right_panel_active_tab_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.value,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_right_panel_hidden_tabs" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                items: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_right_panel_hidden_tabs_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.items,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_right_panel_tab_order" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                order: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_right_panel_tab_order_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.order,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_toolbar_order" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                order: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_toolbar_order_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.order,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_toolbar_hidden" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                items: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_toolbar_hidden_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.items,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_slash_order" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                order: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_slash_order_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.order,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_slash_hidden" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                items: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_slash_hidden_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.items,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_daily_date_format" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                format: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_daily_date_format_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.format,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_daily_folder" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                folder: String,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_daily_folder_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.folder,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_daily_template" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                template_id: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_daily_template_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.template_id,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_periodic_note_setting" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                period: String,
                setting: String,
                value: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_periodic_note_setting_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.period,
                a.setting,
                a.value,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_calendar_setting" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                setting: String,
                value: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_calendar_setting_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.setting,
                a.value,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_ribbon_items" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                items: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_ribbon_items_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.items,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_ribbon_visible" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                visible: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_ribbon_visible_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.visible,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_new_note_location" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                location: Option<String>,
                folder: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_new_note_location_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.location,
                a.folder,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_text_size" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                value: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_text_size_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.value,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_line_spacing" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                value: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_line_spacing_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.value,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_date_format" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                value: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_date_format_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.value,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_time_format" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                value: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_time_format_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.value,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_timezone" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                value: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_timezone_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.value,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_content_width" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                value: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_content_width_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.value,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_font_family" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                value: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_font_family_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.value,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_startup_open" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                mode: Option<String>,
                note: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_startup_open_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.mode,
                a.note,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_home_cards" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                cards: Vec<myne_core::plugins::prefs::HomeCard>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_home_cards_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.cards,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_home_open_on_start" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                enabled: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_home_open_on_start_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.enabled,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_favorites" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                order: Vec<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_favorites_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.order,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_auto_lock_timeout" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                seconds: u32,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_auto_lock_timeout_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.seconds,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_editor_layout" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                layout: protocol::EditorLayout,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_editor_layout_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.layout,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_custom_theme" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                custom_theme: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_custom_theme_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.custom_theme,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_item_colors" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                colors: std::collections::BTreeMap<String, String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_item_colors_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.colors,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_folder_icons" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                icons: std::collections::BTreeMap<String, String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::set_folder_icons_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.icons,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_device_name" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                device_id_hex: String,
                name: String,
                /// The unattended self-naming write (myne-md/myne#973). Absent on
                /// every manual rename, which is the same thing as `false`.
                #[serde(default)]
                self_name: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            // Bound once and passed to whichever write path runs. The guard that
            // asks who reads a device identity counts occurrences of the argument
            // text, so two branches reading it inline read as two readers.
            let device_id_hex = a.device_id_hex;
            let wrote = if a.self_name {
                myne_core::plugins::prefs::commands::self_name_device_from_host(
                    host_ctx(),
                    crate::session::state(),
                    crate::session::hooks(),
                    device_id_hex,
                    a.name,
                    vault_io(),
                )
                .await
            } else {
                myne_core::plugins::prefs::commands::set_device_name_from_host(
                    host_ctx(),
                    crate::session::state(),
                    crate::session::hooks(),
                    device_id_hex,
                    a.name,
                    vault_io(),
                )
                .await
            };
            match wrote {
                Ok(wrote) => Outcome::ok(&serde_json::Value::Bool(wrote)),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|vault_set_icon" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                icon: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match myne_core::plugins::prefs::commands::vault_set_icon_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.icon,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&serde_json::Value::Null),
                Err(e) => Outcome::error(&e),
            }
        }

        "plugin:prefs|set_theme" => {
            use myne_core::plugins::prefs::commands::set_theme_from_host;
            #[derive(serde::Deserialize)]
            struct Args {
                // `ThemeChoice` lives in the protocol crate (it is a stored prefs
                // field), re-exported through the commands module only as a `use`.
                theme: Option<protocol::ThemeChoice>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match set_theme_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.theme,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // A SHARED (`ScalarLww`) field, dispatched alongside the device-local
        // `set_theme` on purpose: only shared fields carry a §10.2 field clock,
        // so this is the one that actually exercises the wall-clock port. A probe
        // against `set_theme` alone would have "passed" while proving nothing
        // about the clock — device-local fields are never stamped, by design.
        "plugin:prefs|set_archive_disabled" => {
            use myne_core::plugins::prefs::commands::set_archive_disabled_from_host;
            #[derive(serde::Deserialize)]
            struct Args {
                enabled: bool,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            match set_archive_disabled_from_host(
                host_ctx(),
                crate::session::state(),
                crate::session::hooks(),
                a.enabled,
                vault_io(),
            )
            .await
            {
                Ok(()) => Outcome::ok(&()),
                Err(e) => Outcome::error(&e),
            }
        }

        // Everything else is classified, not guessed.
        other => match classify(other) {
            // Unreachable in practice — a `Dispatched` name with no arm is
            // caught by `dispatched_names_match_the_router` below at test time.
            // Reported as `NotPorted` rather than `unreachable!()` because a
            // panic here traps the instance permanently (`panic = "abort"`),
            // turning a table/router mismatch into a dead vault.
            Class::Dispatched => Outcome::NotPorted {
                command: other.to_string(),
            },
            Class::Unsupported => Outcome::Unsupported {
                operation: other.to_string(),
            },
            Class::Pending => Outcome::NotPorted {
                command: other.to_string(),
            },
        },
    }
}

/// Route one command that arrives with a bulk BYTE payload beside its JSON.
///
/// See [`crate::entry::invoke_with_bytes`] for why the bytes travel outside the
/// JSON at all. This function is the narrow half of that decision: **one command
/// accepts a byte payload, and every other name is refused by name** rather than
/// falling through to [`dispatch`]. Falling through would be worse than an
/// error — it would silently DISCARD the payload, so an import would appear to
/// succeed with the wrong (or empty) content, which is the one failure mode a
/// content-addressed store cannot detect for you.
pub async fn dispatch_with_bytes(cmd: &str, args: serde_json::Value, bytes: Vec<u8>) -> Outcome {
    match cmd {
        "plugin:attachments|attachment_import" => {
            use myne_core::plugins::attachments::commands::{
                attachment_import_from_host, ImportSource,
            };
            /// Only the filename rides in the JSON; the content is the payload.
            #[derive(serde::Deserialize, Default)]
            #[serde(default)]
            struct Args {
                filename: Option<String>,
            }
            let a: Args = match serde_json::from_value(args) {
                Ok(a) => a,
                Err(e) => {
                    return Outcome::BadArgs {
                        command: cmd.to_string(),
                        detail: e.to_string(),
                    }
                }
            };
            // Identical to the `{ kind: "bytes" }` source the JSON path builds —
            // same core, same cap, same re-sniff, same content-addressed id. The
            // only difference is how the bytes got into this process, which is
            // exactly as much as should differ.
            match attachment_import_from_host(
                host_ctx(),
                vault_io(),
                crate::session::state(),
                crate::session::hooks(),
                ImportSource::Bytes {
                    bytes,
                    filename: a.filename,
                },
                // This arm carries raw bytes and is built for the clip/share
                // path, which imports into the library by definition: the JSON
                // arm is the one a composer's paste goes through.
                myne_core::plugins::attachments::commands::scope_for_wire(None),
            )
            .await
            {
                Ok(v) => Outcome::ok(&v),
                Err(e) => Outcome::error(&e),
            }
        }
        other => Outcome::BadArgs {
            command: other.to_string(),
            detail: "this command does not take a byte payload".to_string(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capability::DISPATCHED;

    /// Block on a future without a runtime.
    ///
    /// The router's arms are `async` but none of them is meant to await
    /// anything that suspends — they are `async` because the ported commands
    /// will be. Shared with the sync-loop tests, and it re-polls rather than
    /// panicking on the first `Pending`: the arms read the same process-wide
    /// slot `RwLock` this module's own `vault_lock` arm writes, so a parallel
    /// test can make a reader pend briefly. See `crate::test_support`.
    fn block_on<F: std::future::Future>(fut: F) -> F::Output {
        crate::test_support::block_on(fut, "dispatch")
    }

    #[test]
    fn note_search_honours_the_pass_argument() {
        use myne_core::plugins::vault_unlock::commands::lock_from_host;
        use myne_core::plugins::vault_unlock::state::{fixture_unlocked_with_keys, test_vault_id};

        let _session = crate::test_support::SESSION
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let state = crate::session::state();
        block_on(state.set_unlocked(test_vault_id(), fixture_unlocked_with_keys(1, 2, 3)));
        let search = crate::session::search();
        search.upsert("literal", "Literal", "the sirket report");
        search.upsert("accented", "Accented", "şirketin yıllık geliri");

        let ids = |args: serde_json::Value| -> Vec<String> {
            match block_on(dispatch("plugin:notes|note_search", args)) {
                Outcome::Ok { value } => value
                    .as_array()
                    .expect("search returns an array")
                    .iter()
                    .map(|row| row["note_id"].as_str().expect("note_id").to_string())
                    .collect(),
                other => panic!("unexpected outcome: {other:?}"),
            }
        };

        assert_eq!(
            ids(serde_json::json!({ "query": "sirket", "pass": "exact" })),
            vec!["literal"]
        );
        // No document holds `yillik` as a raw or stemmed key, so the exact ARM
        // must answer nothing. The default two-pass rule answers the accented note
        // here, which is what makes this line pin the arm rather than the rule.
        assert!(ids(serde_json::json!({ "query": "yillik", "pass": "exact" })).is_empty());
        assert_eq!(
            ids(serde_json::json!({ "query": "yillik", "pass": "folded" })),
            vec!["accented"]
        );

        block_on(lock_from_host(state, crate::session::hooks())).expect("lock the fixture vault");
    }

    #[test]
    fn dispatched_names_match_the_router() {
        let _session = crate::test_support::SESSION
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        // The invariant: every name in `DISPATCHED` has a real arm. Without this
        // the two could drift, and the drift would surface at runtime as a
        // `NotPorted` for a command the table claims is implemented.
        for name in DISPATCHED {
            let outcome = block_on(dispatch(name, serde_json::Value::Null));
            assert!(
                !matches!(outcome, Outcome::NotPorted { .. }),
                "{name} is in DISPATCHED but the router has no arm for it"
            );
        }
    }

    /// Commands the router answers that are **web-only**, and therefore must NOT
    /// be in [`DISPATCHED`].
    ///
    /// The two rosters look like they should agree and deliberately do not.
    /// `DISPATCHED` is cross-checked by `scripts/check-web-command-coverage.mjs`
    /// against the SHARED command surface, and it rejects a name the shared tree
    /// never mentions — "a classification that outlives its command is a decision
    /// nobody can find the subject of". A web-only command has no such subject:
    /// `attachment_object_url` exists because desktop solves the same need with
    /// the `attachment://` URI scheme instead, so there is nothing to be
    /// classified against.
    ///
    /// So the exemption is here, narrow and named, rather than the roster being
    /// widened — which would have made the two guards contradict each other.
    const WEB_ONLY_ARMS: &[&str] = &["plugin:attachments|attachment_object_url"];

    /// The OTHER direction: every arm in the router is named in `DISPATCHED`.
    ///
    /// **This half was missing, and it was missing while `DISPATCHED`'s own doc
    /// comment claimed both directions were covered** — the exact shape this
    /// project has been bitten by twice (a guard whose comment promises more
    /// than its code checks). It was found the honest way: task 84 added two
    /// sync arms, forgot the roster entries, and every test still passed. It
    /// then immediately found a pre-existing case as well.
    ///
    /// What the gap costs is not a broken command — the arm is reached either
    /// way — but a LYING TABLE: `classify` keeps reporting the command as
    /// `Pending`, the coverage guard keeps counting it as unported, and any UI
    /// gate reading the capability answer hides a feature that works.
    ///
    /// Reads its own source rather than deriving from the `match`, because a
    /// `match` is not introspectable at runtime. Narrowly greppy: only a line
    /// whose first character is a quote and which contains `=>` counts, which is
    /// exactly the shape of an arm head here. Note that splitting such a line on
    /// `|` would split INSIDE a name (`plugin:x|y`), so the literals are read by
    /// scanning quote pairs instead.
    #[test]
    fn every_router_arm_is_named_in_the_dispatched_roster() {
        let src = include_str!("dispatch.rs");
        let roster: std::collections::HashSet<&str> = DISPATCHED
            .iter()
            .copied()
            .chain(WEB_ONLY_ARMS.iter().copied())
            .collect();
        let mut missing: Vec<String> = Vec::new();
        for line in src.lines() {
            let t = line.trim_start();
            if !t.starts_with('"') || !t.contains("=>") {
                continue;
            }
            let mut rest = t.split("=>").next().unwrap_or("");
            while let Some(open) = rest.find('"') {
                let after = &rest[open + 1..];
                let Some(close) = after.find('"') else { break };
                let name = &after[..close];
                if name.starts_with("plugin:") && !roster.contains(name) {
                    missing.push(name.to_string());
                }
                rest = &after[close + 1..];
            }
        }
        assert!(
            missing.is_empty(),
            "the router answers these commands but neither `capability::DISPATCHED` nor \
             `WEB_ONLY_ARMS` lists them, so `classify` still reports them unported: {missing:?}"
        );
    }

    /// The claim `attachment_url.rs`'s host arm rests on: `js_mint` / `js_revoke`
    /// are unreachable natively because the SERVE fails first. Asserted rather
    /// than asserted-in-a-comment — that comment has named this test since it
    /// was written, with nothing behind it (myne#387's shape, one file over).
    ///
    /// `the_web_only_exemptions_are_real_arms` does not cover it: that passes
    /// `Value::Null` and stops at `BadArgs`, never reaching the serve.
    #[test]
    fn attachment_object_url_is_an_io_failure_on_a_host_build() {
        let json = block_on(dispatch(
            "plugin:attachments|attachment_object_url",
            serde_json::json!({ "id": "00".repeat(32) }),
        ))
        .to_json();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["outcome"], "error");
        // `attachment_serve_from_host` resolves its vault directory through
        // `NoopHost`, which refuses — mapped to `AttachmentServeError::Io`.
        assert_eq!(parsed["error"]["kind"], "Io");
    }

    /// Every web-only exemption is really an arm — the exemption list cannot rot.
    #[test]
    fn the_web_only_exemptions_are_real_arms() {
        for name in WEB_ONLY_ARMS {
            let outcome = block_on(dispatch(name, serde_json::Value::Null));
            assert!(
                !matches!(outcome, Outcome::NotPorted { .. }),
                "{name} is exempted as web-only but the router has no arm for it"
            );
        }
    }

    #[test]
    fn device_platform_round_trips_the_target_token() {
        let json = block_on(dispatch(
            "plugin:prefs|device_platform",
            serde_json::Value::Null,
        ))
        .to_json();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["outcome"], "ok");
        // Asserted against the same constant the command reads rather than a
        // hardcoded token, so this test says the same thing on every target
        // (including the `"unknown"` the wasm build produces).
        assert_eq!(parsed["value"], std::env::consts::OS);
    }

    #[test]
    fn a_decided_absent_command_resolves_to_unsupported_not_an_error() {
        let json = block_on(dispatch(
            "plugin:backup|vault_export_backup",
            serde_json::Value::Null,
        ))
        .to_json();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["outcome"], "unsupported");
        assert_eq!(parsed["operation"], "plugin:backup|vault_export_backup");
    }

    #[test]
    fn an_unported_command_is_loud_and_names_itself() {
        // The example is CHECKED against the capability table rather than
        // trusted. It was `plugin:notes|note_read` until task 13 ported that
        // command and `plugin:themes|themes_list` until task 45 ported this
        // one — each time the assertion below failed for the right reason and
        // named its own fix, which is the whole point: the test is about the
        // property (Pending is loud), not about a name that keeps moving.
        let pending = "plugin:vault-indices|indices_persist";
        assert_eq!(
            classify(pending),
            Class::Pending,
            "pick a still-Pending command for this test; {pending} has moved"
        );

        let json = block_on(dispatch(pending, serde_json::Value::Null)).to_json();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["outcome"], "notported");
        assert_eq!(parsed["command"], pending);
    }

    #[test]
    fn zero_argument_commands_accept_any_payload_shape() {
        // Tauri permits an absent, empty, or populated payload for a
        // zero-argument command; the router must not be stricter than the thing
        // it replaces, or a call site that works on desktop fails on web.
        for args in [
            serde_json::Value::Null,
            serde_json::json!({}),
            serde_json::json!({ "unexpected": 1 }),
        ] {
            let json = block_on(dispatch("plugin:prefs|device_platform", args)).to_json();
            let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
            assert_eq!(parsed["outcome"], "ok", "{json}");
        }
    }

    #[test]
    fn vault_slot_kind_accepts_an_absent_payload_like_desktop() {
        // The same rule one step along, for a command that HAS arguments and no
        // required ones (myne-md/myne#535). `vault_slot_kind`'s `vault_id` is
        // optional on desktop, so a payload-less invoke is legal there and
        // arrives here as `Value::Null`, which `serde_json::from_value` refuses
        // for a struct unless the arm treats null as empty.
        //
        // Worth its own test rather than folding into the case above, because
        // the test above would pass on a broken arm: it drives a command with no
        // `Args` struct at all, so nothing there exercises deserialisation.
        //
        // **Named for the one command it drives, not for the class.** Four other
        // arms take all-optional arguments and would reject a bare `null` the
        // same way this one did: `sync_set_endpoint`, the
        // `sync_take_conflict`/`sync_resolve_conflict`/`sync_mark_tombstone`
        // trio, `set_active_workspace` and `set_editor_default_view_mode`. None
        // is reachable in that shape today, because every one of their TS
        // bindings passes an object (`{ value }` with a null INSIDE it, which
        // deserialises fine) rather than omitting the payload; `probeSlotKind()`
        // was the sole call site invoking with no second argument at all. A test
        // name asserting the whole class while pinning one member would read as
        // coverage that does not exist, so if a binding ever starts omitting a
        // payload for one of those four, this arm's `args.is_null()` branch is
        // the shape to copy and this test is the shape to widen.
        for args in [
            serde_json::Value::Null,
            serde_json::json!({}),
            serde_json::json!({ "vaultId": null }),
        ] {
            let json = block_on(dispatch("plugin:vault-unlock|vault_slot_kind", args)).to_json();
            let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
            assert_eq!(parsed["outcome"], "ok", "{json}");
        }
    }
}
