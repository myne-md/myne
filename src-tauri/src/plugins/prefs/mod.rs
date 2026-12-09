// SPDX-License-Identifier: AGPL-3.0-only
//! `prefs` Tauri plugin (MYND-160 Task 9).
//!
//! Owns the `prefs_read` + `set_screen_capture_protection` IPC
//! commands. Both Slot::Unlocked-gated; both consume the existing
//! `VaultRuntimeState` singleton (registered by `vault_unlock::init`)
//! via `tauri::State<...>` — this plugin holds NO plugin-private
//! state. The per-plugin write mutex lives inside `commands.rs` as a
//! `OnceLock<Mutex<()>>`, scoped to write-side serialization only.
//!
//! Sibling to `vault_unlock`, `vault_recover`, `vault_change_password`,
//! `vault_delete`, and `notes`. The plugin name in the ACL namespace
//! is `prefs` (hyphenless — single word, no need for kebab-case).
//!
//! ## Design history
//!
//! - PRD: `private-companion/features/vault-prefs-blob/prd.md`
//! - Grilling: `private-companion/sessions/grill/2026-05-27-mynd-160-encrypted-prefs-blob.md`
//!   Q1 (subkey source), Q3 (storage layer + fall-back-to-defaults),
//!   Q4 (file format + AAD), Q5 (runtime control flow), Q6 (loose ends)
//! - Tasks: `private-companion/features/vault-prefs-blob/tasks.md`
//! - decisions.md: 2026-05-27 entries — "Vault preferences blob
//!   (vault.prefs): root_key-derived prefs_key, MYP1 magic, JSON
//!   inner, account_number_hash AAD" + "Lock-on-default-ON" +
//!   "Forward commitment: prefs:write capability stays
//!   main-window-only"
//!
//! ## Critical ordering
//!
//! `set_screen_capture_protection` MUST commit the disk write
//! BEFORE invoking the `screen_capture::apply` native side-effect.
//! Reversed ordering would let a disk-write failure silently leave
//! the native state desynchronized from the persisted preference.
//! See grill Q5.2 — story 16.
//!
//! ## Capability ACL
//!
//! `prefs:default` bundles both `allow-prefs-read` +
//! `allow-set-screen-capture-protection`. Main-window-only invariant:
//! v0.2 multi-window sub-windows MAY receive `allow-prefs-read` but
//! MUST NOT receive `allow-set-screen-capture-protection` (or any
//! future `allow-set-*`) per `decisions.md` 2026-05-27 "Forward
//! commitment: prefs:write capability stays main-window-only".
//!
//! See: ../../AGENTS.md "Secret-handling logging discipline".

// The `prefs` command core (`vault.prefs` read + every per-field setter) and
// its `error` enum moved to `myne-core` (shared with the mobile client). The
// two commands with a desktop-only native side-effect (`screen_capture::apply`
// after `set_screen_capture_protection`; the `auto_lock` clamp on the cached
// idle-timer timeout) attach through the `hooks::VaultLifecycleHooks` seam.
// Re-exported so existing `crate::plugins::prefs::{commands,error}::…` paths
// keep resolving. The `init()` wiring stays desktop-side.
// `Manager` is what puts `try_state` on the app handle (myne-md/myne#81).
#[cfg(feature = "local-inference")]
use tauri::Manager;

pub use myne_core::plugins::prefs::{commands, error};

/// The automatic-tag switch, wrapped so that turning it OFF also releases the
/// model it would have used (myne-md/myne#81).
///
/// The preference write stays in the shared core, which this crate re-exports as
/// `commands`. What belongs HERE is the release, because the inference state is a
/// desktop-only, feature-gated object the prefs plugin must not know about. The
/// wrapper keeps the command NAME the frontend already invokes, so the wire shape
/// and every capability grant are unchanged.
#[tauri::command]
pub async fn set_auto_tag_enabled<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, myne_core::plugins::vault_unlock::state::VaultRuntimeState>,
    hooks: tauri::State<'_, myne_core::hooks::Hooks>,
    enabled: bool,
) -> Result<(), error::PrefsWriteError> {
    myne_core::plugins::prefs::commands::set_auto_tag_enabled_from_host(
        &myne_core::host::tauri_host::TauriHost::new(app.clone()),
        state.inner(),
        hooks.inner(),
        enabled,
        &myne_core::vault_io::StdVaultIo,
    )
    .await?;
    // Only a build WITH the on-device engine has models to release; the command
    // itself stays registered in every build, because the frontend calls the same
    // name either way.
    #[cfg(feature = "local-inference")]
    if !enabled {
        // **Off the command thread.** `invalidate_tag_model` takes the compute
        // lock, and a running generation or tag pass holds it for its whole run:
        // called inline, the switch that exists to stop such a pass would wait 30
        // to 80 seconds for it to finish. The pref write above has already landed,
        // so the caller sees the switch off; the model is released behind it.
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(inference) =
                app.try_state::<myne_core::inference::state::LocalInferenceState>()
            {
                // The tag model, not every model: the feature switched off is tagging.
                inference.invalidate_tag_model();
            }
        });
    }
    Ok(())
}

/// The manifest export command. It lives here rather than in `myne-core`
/// because it writes a FILE at a user-chosen path, and the core crate's
/// filesystem ratchet (`scripts/check-core-io-seam.mjs`) exists to keep native
/// IO on this side of the seam. The encode it performs is the shared
/// `protocol::canonical_encode_saved_view`, so it adds no second opinion about
/// the bytes.
mod export;

/// The manifest IMPORT reader. Same reasoning as `export`: it opens a file at a
/// user-chosen path, which belongs on this side of the core seam, and it validates
/// with the shared `protocol::parse_view_manifest` so the import path and the
/// `vault.prefs` path cannot disagree about the grammar.
mod import;

use tauri::plugin::{Builder, TauriPlugin};
use tauri::Runtime;

/// Construct the `prefs` plugin.
///
/// Binds the IPC commands declared in [`commands`]. Does NOT
/// register `VaultRuntimeState` — the unlock plugin owns the
/// runtime-state singleton; prefs borrows via `Tauri::State<...>`.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::<R>::new("prefs")
        .invoke_handler(tauri::generate_handler![
            commands::prefs_read,
            commands::set_screen_capture_protection,
            commands::set_deliberate_folders,
            commands::set_attachment_folders,
            commands::set_archived_folders,
            commands::set_auto_lock_timeout,
            commands::set_item_order,
            commands::set_hidden_bar_items,
            commands::set_bar_items_order,
            commands::set_favorites,
            commands::set_editor_layout,
            commands::set_theme,
            commands::set_custom_theme,
            commands::set_daily_date_format,
            commands::set_daily_folder,
            commands::set_daily_template,
            commands::set_periodic_note_setting,
            commands::set_calendar_setting,
            // myne-md/myne#699 left ribbon.
            commands::set_ribbon_items,
            commands::set_ribbon_visible,
            commands::set_home_cards,
            commands::set_home_open_on_start,
            commands::set_new_note_location,
            commands::set_startup_open,
            commands::set_editor_text_size,
            commands::set_editor_line_numbers,
            commands::set_editor_vim_mode,
            commands::set_archive_disabled,
            commands::set_show_task_marker,
            commands::set_folder_notes_enabled,
            commands::set_transcription_enabled,
            set_auto_tag_enabled,
            commands::set_ai_provider,
            commands::set_ai_provider_consent,
            commands::set_ai_provider_key,
            commands::set_ai_provider_model,
            commands::set_meeting_ai_prompt,
            commands::ai_provider_has_key,
            commands::set_reminders_enabled,
            commands::set_reminder_horizon_days,
            commands::set_reminder_show_text,
            commands::set_editor_line_spacing,
            commands::set_date_format,
            commands::set_time_format,
            commands::set_timezone,
            commands::set_editor_content_width,
            commands::set_editor_font_family,
            commands::set_active_workspace,
            commands::set_ai_enabled,
            commands::set_attachment_ocr_enabled,
            commands::set_attachment_compression_enabled,
            commands::set_chat_history_budget,
            commands::set_developer_mode,
            commands::set_ai_excluded_folders,
            commands::set_editor_default_view_mode,
            commands::set_editor_focus_dim_inactive,
            commands::set_editor_focus_typewriter,
            commands::set_item_colors,
            commands::set_folder_icons,
            // MYND-548 device naming. Each needs a matching `allow-` entry in
            // permissions/prefs/default.toml AND a name in build.rs's inlined
            // command list — see the security-regression note in build.rs.
            commands::set_device_name,
            commands::device_platform,
            commands::vault_set_label,
            commands::vault_set_icon,
            commands::set_spell_enabled,
            commands::set_spell_languages,
            commands::set_show_note_timestamps,
            commands::set_keymap_binding,
            commands::upsert_saved_view,
            commands::delete_saved_view,
            commands::set_view_order,
            commands::set_right_panel_active_tab,
            commands::set_right_panel_hidden_tabs,
            commands::set_right_panel_tab_order,
            // MYND-336 editor toolbar / slash-menu customization setters. Each
            // needs a matching capabilities/default.json permission — verify via
            // `pnpm tauri dev` (permission autogen).
            commands::set_editor_toolbar_order,
            commands::set_editor_toolbar_hidden,
            commands::set_editor_slash_order,
            commands::set_editor_slash_hidden,
            // myne-cli epic (MYND-490; cli-thin-client task 2). Each needs a
            // matching allow- entry in permissions/prefs/default.toml — see
            // the security-regression note above.
            commands::set_cli_enabled,
            commands::set_cli_excluded_folders,
            commands::set_cli_rate_limit_disabled,
            // graph-connection-ux-polish task 7: whole-list replace for the
            // color-group rule list — order is precedence, no separate
            // `*_order` field, same shape as `set_bar_items_order`.
            commands::set_color_groups,
            // view-manifests: this device's approval of one saved view, keyed by
            // view id and carrying the approved VERSION (device-local per
            // sync-protocol.md §10.2). Needs its own `allow-` entry in
            // permissions/prefs/default.toml, or it is a security regression.
            commands::set_view_approval,
            // view-manifests: export ONE saved view as a `.myneview` manifest to
            // a user-chosen path. Needs its own `allow-` entry in
            // permissions/prefs/default.toml like every command above.
            export::export_view_manifest,
            // view-manifests: read + strictly validate ONE `.myneview` file.
            // Needs its own `allow-` entry like every command above.
            import::read_view_manifest,
            // external-mcp-connection task 3: the external MCP connection grant
            // (device-local, §10.2) — approve/re-approve one named connection and
            // revoke one. Each needs a matching allow- entry in
            // permissions/prefs/default.toml and a name in build.rs's inlined
            // command list.
            commands::rewrite_mcp_folder_paths,
            commands::set_mcp_connection_grant,
            commands::revoke_mcp_connection,
            // external-mcp-connection task 13: the queued out-of-scope writes a
            // person accepts (which extends one grant by one folder) or dismisses.
            commands::accept_mcp_write_request,
            // The queue's READ kind: accepting it takes one folder OFF the read
            // scope's exclusion list, the mirror of the write accept above.
            commands::accept_mcp_read_request,
            commands::dismiss_mcp_write_request,
        ])
        .build()
}

/// Desktop-side prefs tests that exercise a core `_with_dir` command core but
/// depend on a desktop-only behavior — the `auto_lock` clamp wiring and the
/// browser-clipper `TokenRegistry`. Relocated here from the core `prefs`
/// command-module tests so the core stays free of desktop-only types.
#[cfg(test)]
mod desktop_tests {
    use myne_core::hooks::{BoxFuture, Hooks, VaultLifecycleHooks};
    use myne_core::plugins::prefs::commands::{
        persist_paired_extensions_with_dir, prefs_read_with_dir, set_auto_lock_timeout_with_dir,
    };
    use myne_core::plugins::vault_unlock::state::{
        fixture_unlocked_with_keys, test_vault_id, VaultRuntimeState,
    };
    use myne_core::test_support::{seed_real_vault_meta, ScopedTempDir};
    use std::path::Path;
    use std::sync::Arc;

    fn rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("current-thread runtime build")
    }

    async fn make_temp_vault_with_unlocked_state(
        seed_account_hash: u8,
    ) -> (ScopedTempDir, VaultRuntimeState) {
        let tmp = ScopedTempDir::new("prefs-desktop-it").expect("scoped tempdir");
        seed_real_vault_meta(tmp.path(), seed_account_hash);
        let state = VaultRuntimeState::default();
        let unlocked = fixture_unlocked_with_keys(0x42, 0x99, 1);
        state.set_unlocked(test_vault_id(), unlocked).await;
        (tmp, state)
    }

    /// A `Hooks` whose `effective_auto_lock_secs` delegates to the REAL desktop
    /// `auto_lock` clamp; everything else is a no-op. This is exactly what
    /// `DesktopHooks` does for `effective_auto_lock_secs`, without needing an
    /// `AppHandle` / `tauri::test` harness (TB9 Cargo.lock discipline).
    struct ClampHooks;
    impl VaultLifecycleHooks for ClampHooks {
        fn hydrate_attachment_refs<'a>(
            &'a self,
            _: &'a VaultRuntimeState,
        ) -> myne_core::hooks::BoxFuture<'a> {
            Box::pin(std::future::ready(()))
        }
        fn hydrate_search_index<'a>(&'a self, _: &'a VaultRuntimeState) -> BoxFuture<'a> {
            Box::pin(std::future::ready(()))
        }
        fn hydrate_spell<'a>(&'a self, _: &'a VaultRuntimeState) -> BoxFuture<'a> {
            Box::pin(std::future::ready(()))
        }
        fn reclaim_stray_attachment_blobs<'a>(&'a self, _: &'a VaultRuntimeState) -> BoxFuture<'a> {
            Box::pin(std::future::ready(()))
        }
        fn persist_search_index<'a>(&'a self, _: &'a VaultRuntimeState) -> BoxFuture<'a> {
            Box::pin(std::future::ready(()))
        }
        fn index_note_attachments<'a>(
            &'a self,
            _: &'a VaultRuntimeState,
            _: &'a str,
            _: &'a str,
            _: &'a str,
        ) -> BoxFuture<'a> {
            Box::pin(std::future::ready(()))
        }
        fn zeroize_search_index(&self) {}
        fn zeroize_spell(&self) {}
        fn zeroize_vault_indices(&self) {}
        fn zeroize_attachment_refs(&self) {}
        fn abort_active_recording(&self) {}
        fn pdf_export_teardown_on_lock(&self) {}
        fn agent_teardown_on_lock(&self) {}
        fn detached_windows_teardown_on_lock(&self) {}
        fn live_session_teardown_on_lock(&self) {}
        fn clear_staged_descriptor(&self) {}
        fn apply_screen_capture(&self, _: bool, _: &'static str) {}
        fn search_upsert(&self, _: &str, _: &str, _: &str) {}
        fn search_remove(&self, _: &str) {}
        fn bump_local_change(&self) {}
        fn emit_snapshot_write_failed(&self, _: &str) {}
        fn emit_notes_deleted(&self, _: &str) {}
        // `effective_auto_lock_secs` deliberately not overridden: the trait's
        // default clamps (myne-md/myne#479), and a test hook that restated the
        // delegation would be a fourth place the envelope is named.
        fn hydrate_clipper_pairing(&self, _: &[protocol::PairedExtension]) {}
        fn preempt_inflight_backup<'a>(&'a self, _: &'a VaultRuntimeState) -> BoxFuture<'a> {
            Box::pin(std::future::ready(()))
        }
        fn invalidate_quick_unlock(&self, _: &Path) {}
        fn capture_snapshot(&self, _: &Path, _: &str, _: &[u8], _: u64, _: bool) -> bool {
            false
        }
        fn purge_note_snapshots(&self, _: &Path, _: &str) -> std::io::Result<usize> {
            Ok(0)
        }
    }

    fn clamp_hooks() -> Hooks {
        Arc::new(ClampHooks)
    }

    #[test]
    fn set_auto_lock_timeout_stores_raw_but_caches_clamped() {
        rt().block_on(async {
            let (tmp, state) = make_temp_vault_with_unlocked_state(0x33).await;

            // A huge value is stored RAW on disk (replay-resistance lives in
            // the read-time clamp, not the write)...
            set_auto_lock_timeout_with_dir(
                tmp.path(),
                &state,
                &clamp_hooks(),
                u32::MAX,
                &myne_core::vault_io::StdVaultIo,
                &myne_core::host::NoopHost,
            )
            .await
            .expect("write must succeed");
            let view = prefs_read_with_dir(tmp.path(), &state, &myne_core::vault_io::StdVaultIo)
                .await
                .expect("read must succeed");
            assert_eq!(view.auto_lock_seconds, Some(u32::MAX));

            // ...but the cached effective timeout is clamped to the ceiling.
            assert_eq!(
                state.auto_lock_timeout_secs(),
                myne_core::AUTO_LOCK_CEILING_SECS
            );
        });
    }

    #[test]
    fn paired_extensions_persist_and_read_round_trip_valid_and_revoked() {
        // MYND-443 task 7 acceptance — the FULL persistence path through the
        // encrypted prefs blob: issue → snapshot → persist to vault.prefs →
        // re-read → hydrate a fresh registry → token still valid; revoke →
        // persist → re-read → hydrate → RegistryGate rejects it.
        use crate::clipper::token::{RegistryGate, TokenRegistry, TokenValidation};
        const EXT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        rt().block_on(async {
            let (tmp, state) = make_temp_vault_with_unlocked_state(0x4c).await;

            let mut reg = TokenRegistry::new();
            let token = reg.issue(EXT).unwrap();
            persist_paired_extensions_with_dir(
                tmp.path(),
                &state,
                &clamp_hooks(),
                reg.to_paired_extensions(),
                &myne_core::vault_io::StdVaultIo,
                &myne_core::host::NoopHost,
            )
            .await
            .expect("persist issued");

            let view = prefs_read_with_dir(tmp.path(), &state, &myne_core::vault_io::StdVaultIo)
                .await
                .expect("read");
            assert_eq!(view.paired_extensions.len(), 1);
            let restored = TokenRegistry::from_paired_extensions(&view.paired_extensions);
            assert_eq!(
                restored.validate(EXT, token.value()),
                TokenValidation::Valid
            );

            reg.revoke_extension(EXT);
            persist_paired_extensions_with_dir(
                tmp.path(),
                &state,
                &clamp_hooks(),
                reg.to_paired_extensions(),
                &myne_core::vault_io::StdVaultIo,
                &myne_core::host::NoopHost,
            )
            .await
            .expect("persist revoked");
            let view = prefs_read_with_dir(tmp.path(), &state, &myne_core::vault_io::StdVaultIo)
                .await
                .expect("read");
            let restored = TokenRegistry::from_paired_extensions(&view.paired_extensions);
            let gate = RegistryGate::new(&restored, EXT, token.value());
            assert_eq!(gate.validation(), TokenValidation::Revoked);
            assert_ne!(gate.validation(), TokenValidation::Valid);

            assert!(view.screen_capture_protection);
        });
    }

    #[test]
    fn paired_extensions_persist_rejects_when_slot_empty() {
        use crate::clipper::token::TokenRegistry;
        const EXT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        rt().block_on(async {
            let tmp = ScopedTempDir::new("prefs-paired-locked").expect("scoped tempdir");
            seed_real_vault_meta(tmp.path(), 0x4d);
            let state = VaultRuntimeState::default(); // never unlocked
            let mut reg = TokenRegistry::new();
            reg.issue(EXT).unwrap();
            let result = persist_paired_extensions_with_dir(
                tmp.path(),
                &state,
                &clamp_hooks(),
                reg.to_paired_extensions(),
                &myne_core::vault_io::StdVaultIo,
                &myne_core::host::NoopHost,
            )
            .await;
            assert!(matches!(
                result,
                Err(myne_core::plugins::prefs::error::PrefsWriteError::SlotNotUnlocked)
            ));
        });
    }
}

#[cfg(test)]
mod acl_registration_guard {
    /// **An ACL entry does not wire a command — and nothing checks that it
    /// does** (`src-tauri/AGENTS.md`). A prefs command with its
    /// `[[permission]]` block, its `[default]` bundle listing and a frontend
    /// caller, but missing from `generate_handler!`, compiles, passes clippy,
    /// renders its UI and is **dead at runtime**: the invoke rejects.
    ///
    /// This is the `prefs` twin of the three-way guard `local_inference`
    /// carries. It reads all three sources out of the files and compares them
    /// **both directions**, because a one-directional check would pass while a
    /// registered-but-unpermitted command sat there fail-closed.
    ///
    /// Note what it deliberately does NOT require: presence in `build.rs`. A
    /// hand-written `[[permission]]` block supplies what the autogenerated
    /// `allow-<cmd>` pair would, and 43 of this plugin's commands are wired
    /// without appearing there — so a `build.rs` cross-check would fail on
    /// correct code.
    #[test]
    fn every_permitted_prefs_command_is_registered_and_vice_versa() {
        let toml = include_str!("../../../permissions/prefs/default.toml");
        let shim = include_str!("mod.rs");

        // 1. The `[default]` bundle: which identifiers are actually granted.
        //    An identifier with a `[[permission]]` block but no bundle listing
        //    is refused at runtime — fail-closed, and invisible from the block.
        let bundle_start = toml
            .find("permissions = [")
            .expect("the [default] bundle must list its permissions");
        let bundle_end = bundle_start
            + toml[bundle_start..]
                .find(']')
                .expect("unterminated permissions list");
        let mut granted: Vec<String> = toml[bundle_start..bundle_end]
            .split('"')
            .filter_map(|t| t.strip_prefix("allow-"))
            .map(|t| t.replace('-', "_"))
            .collect();
        granted.sort();
        granted.dedup();

        // 2. Every `commands.allow = [...]` — what each block actually permits.
        let mut permitted: Vec<String> = toml
            .lines()
            .filter_map(|l| l.trim().strip_prefix("commands.allow = ["))
            .flat_map(|rest| {
                rest.split('"')
                    .filter(|t| {
                        !t.is_empty() && t.chars().all(|c| c.is_ascii_lowercase() || c == '_')
                    })
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .collect();
        permitted.sort();
        permitted.dedup();

        // 3. `generate_handler!` — the only thing that actually wires a command.
        let gh_start = shim
            .find("generate_handler![")
            .expect("the prefs plugin must register a handler list");
        let gh_end = gh_start
            + shim[gh_start..]
                .find(']')
                .expect("unterminated generate_handler!");
        let gh_body = &shim[gh_start + "generate_handler![".len()..gh_end];
        // The LAST path segment, not a `commands::` prefix. This extraction was
        // blind to any command that lives in another module of the same plugin:
        // it saw `commands::set_theme` and skipped `export::export_view_manifest`
        // entirely, so the "permitted but not registered" comparison could not
        // name the two commands that genuinely were registered. The prefix was
        // never the subject; the command NAME is, and `::` is just the path to it.
        let mut registered: Vec<String> = gh_body
            .lines()
            .filter_map(|l| {
                let line = l.trim().trim_end_matches(',').trim();
                // A comment is not an entry, and a bare name is one: this shim
                // wraps `set_auto_tag_enabled` itself, so requiring `::` dropped
                // a wired command and reported it as dead.
                if line.is_empty() || line.starts_with("//") {
                    return None;
                }
                Some(line.rsplit("::").next().unwrap_or(line).to_string())
            })
            .collect();
        registered.sort();
        registered.dedup();

        // Self-guard: if any extraction silently returned nothing, the
        // comparisons below would pass vacuously — the exact failure this
        // whole family of checks keeps producing.
        assert!(
            granted.len() >= 40 && permitted.len() >= 40 && registered.len() >= 40,
            "extraction returned too little to be real: granted={}, permitted={}, registered={}",
            granted.len(),
            permitted.len(),
            registered.len()
        );

        // The bundle and the blocks must describe the same set.
        assert_eq!(
            granted, permitted,
            "the [default] bundle and the [[permission]] blocks disagree; \
             an identifier in one and not the other is refused at runtime"
        );
        // BOTH directions against registration.
        for cmd in &permitted {
            assert!(
                registered.contains(cmd),
                "prefs command {cmd:?} is permitted but NOT in generate_handler! — \
                 it compiles, renders its UI, and its invoke rejects at runtime"
            );
        }
        for cmd in &registered {
            assert!(
                permitted.contains(cmd),
                "prefs command {cmd:?} is registered but has no permission — \
                 the ACL is fail-closed, so every call is refused"
            );
        }
    }
}
