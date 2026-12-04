// SPDX-License-Identifier: AGPL-3.0-only
//! Android IME (on-screen keyboard) inset bridge for the mobile viewport
//! (`myne-md/myne#123` H1).
//!
//! **The defect it answers.** Under `targetSdk` 36 on Android 15+ the window is
//! edge-to-edge, so the system does not resize it for the IME. The WebView's
//! layout height therefore stays the FULL screen while the keyboard is up: the
//! 2026-12-03 QA pilot measured the Undo bar at `y 2283-2399` on a 2400 px
//! screen with the keyboard starting at `y 1490`, and a tag-completion popup the
//! same way. `visualViewport.height` does not answer it either — that is the
//! observation to verify on the next walk, with this bridge in place.
//!
//! **Why a plugin rather than a manifest attribute.** `adjustResize` is inert
//! under edge-to-edge, and leaving edge-to-edge contradicts a design decision.
//! The inset is only readable through `WindowInsetsCompat.Type.ime()`, which
//! exists in Kotlin and nowhere the WebView can reach.
//!
//! **Surface.** No WebView-facing commands: the Kotlin `@Command`
//! (`setEventHandler`) is called by THIS crate from `setup`, the same shape
//! `tauri-plugin-share-intent` uses for its delivery channel. So there is no
//! permission file and no capability entry, and the WebView cannot ask the OS
//! anything it could not ask before. The value leaves as the app-global
//! `ime-inset` event, which the JS half (`mobile/src/App.tsx` `useViewport`)
//! listens for through the already-granted `core:event:default`.
//!
//! On every non-Android target `init` registers a no-op plugin, which keeps
//! `lib.rs` free of per-target cfg.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

/// Java package of the committed Kotlin plugin class (its `class_name` is
/// `ImeInsetPlugin`). Distinct from the app id `md.myne.mobile`.
#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "md.myne.imeinset";

/// `run_mobile_plugin("setEventHandler", …)` arg — hands the Kotlin plugin the
/// delivery channel (share-intent's `EventHandler` shape).
#[cfg(target_os = "android")]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SetEventHandlerArgs {
    handler: tauri::ipc::Channel,
}

/// One IME inset reading as delivered by the Kotlin channel. `inset` is DENSITY
/// INDEPENDENT pixels, converted in Kotlin from the physical inset, because the
/// CSS length the WebView consumes is in CSS px and dp is that unit on Android.
#[cfg(target_os = "android")]
#[derive(serde::Serialize, serde::Deserialize, Clone, Copy)]
struct ImeInsetPayload {
    inset: f64,
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("ime-inset")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                use tauri::{
                    ipc::{Channel, InvokeResponseBody},
                    Emitter,
                };

                let handle = _api.register_android_plugin(PLUGIN_IDENTIFIER, "ImeInsetPlugin")?;

                // Bridge the Kotlin delivery channel to a global Tauri event
                // (share-intent's `Channel::new(|event| app.emit(…))` pattern).
                // `setEventHandler` only stores the channel and resolves, so it
                // is safe to call from setup — the inset listener it is attached
                // to then fires on the UI thread as the keyboard moves.
                let app_handle = _app.clone();
                handle.run_mobile_plugin::<()>(
                    "setEventHandler",
                    SetEventHandlerArgs {
                        handler: Channel::new(move |event| {
                            if let InvokeResponseBody::Json(payload) = event {
                                if let Ok(p) = serde_json::from_str::<ImeInsetPayload>(&payload) {
                                    let _ = app_handle.emit("ime-inset", p.inset);
                                }
                            }
                            Ok(())
                        }),
                    },
                )?;
            }
            Ok(())
        })
        .build()
}
