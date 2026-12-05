// SPDX-License-Identifier: AGPL-3.0-only
//! Android HTML→PDF renderer for note export (myne-md/myne#98).
//!
//! **The defect it answers.** `window.print()` is a no-op in the mobile WebView,
//! so "Export as PDF" has always been a native render: `pdf_export.rs` lays the
//! note's HTML out with `UIPrintPageRenderer` on iOS. Android has no equivalent
//! reachable from Rust, so its arm only logged `pdf_export_unsupported` and the
//! menu row was hidden on that platform. This crate is the missing renderer.
//!
//! **Why a plugin rather than JNI from `pdf_export.rs`.** The renderer needs a
//! `WebView` and a `PrintDocumentAdapter`, both UI-thread-only Kotlin objects with
//! a multi-callback lifecycle. Raw JNI cannot express that lifecycle, and the
//! same is true of the sibling bridges (`tauri-plugin-save-file`,
//! `tauri-plugin-share-intent`, `tauri-plugin-ime-inset`); the Activity has to
//! come from Tauri's plugin host.
//!
//! **Surface.** No WebView-facing command: the Kotlin `render` and `cancel`
//! `@Command`s are called by THIS crate from [`PdfExport::render`] and
//! [`PdfExport::cancel`], the same shape `tauri-plugin-save-file` uses for its
//! picker. So there is no permission file and no capability entry, and the
//! WebView cannot ask the OS to write a file into a path the app has not already
//! containment-checked.
//!
//! **Threading, the part that is easy to get wrong in the other direction.** The
//! Kotlin half needs the UI thread (a `WebView` is `@UiThread`-only) and answers
//! from a background thread once the PDF has been written, so the caller must
//! NOT wait for it on the main thread: awaiting `run_mobile_plugin` from the
//! main thread deadlocks, because the answer is delivered by the loop that would
//! be blocked. [`PdfExport::render`] is therefore async, and its only caller
//! (`pdf_export::present`) runs it in a background task. This is the opposite
//! contract from the iOS arm, which must be called ON the main thread; that is
//! why the dispatch lives in `pdf_export::present` rather than in the listeners.
//! [`PdfExport::cancel`] carries the same contract for the same reason: it is the
//! lock-teardown leg, and a caller that waited for it on the main thread would
//! deadlock the loop that has to deliver the answer.
//!
//! On every non-Android target [`init`] registers a no-op plugin, and
//! [`PdfExport`] does not exist, so `pdf_export.rs`'s Android arm is the only
//! thing that can reference it. Same shape as `tauri-plugin-ime-inset`.
//!
//! ## Verification status
//!
//! ⚠️ The Kotlin compiles in CI's `android` job (`pnpm tauri android build` builds
//! the generated gradle project that includes `android/`), and what it does on a
//! handset is owed to `mobile/docs/dev/device-matrix.md` §8 row 8.11. No lane in
//! this repo runs an Android device, so neither the render nor the file it writes
//! is verified here. The doc comment on the Kotlin states the same, and the tests
//! below hold the Rust↔Kotlin wire contract rather than pretending to hold the
//! renderer.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

/// Java package of the committed Kotlin plugin class (its `class_name` is
/// `PdfExportPlugin`, one directory over from the sibling plugins' packages).
/// Distinct from the app id `md.myne.mobile`.
#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "md.myne.pdfexport";

/// `run_mobile_plugin("render", …)` args. Exactly three strings: the note title
/// (the print job's name), the self-contained HTML document, and the destination
/// path the Rust side has already containment-checked.
///
/// Compiled on non-Android targets for `test` only, so the wire contract below
/// can be held on the host: the renderer itself cannot be tested there, but the
/// field names the Kotlin parses can, and a rename on one side of the bridge is
/// exactly the failure a green host build would not catch.
#[cfg(any(target_os = "android", test))]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RenderArgs {
    title: String,
    html: String,
    path: String,
}

/// What the Kotlin side reports once the PDF is on disk.
///
/// Public because it is [`PdfExport::render`]'s return type: `pdf_export.rs`
/// reads `rendered` to decide whether a save picker follows.
///
/// `rendered` is the load-bearing field: it decides whether the Rust side goes on
/// to present the Storage Access Framework picker. `pages` is diagnostic (a
/// zero-page document is a failure even when the call reported success). `error`
/// carries a reason CLASS or a short token from a closed set in Kotlin, never a
/// path and never a filename, so it stays safe for the diagnostic log — the same
/// discipline `tauri-plugin-save-file`'s `SaveOutcome` follows.
#[cfg(any(target_os = "android", test))]
#[derive(Debug, Clone, serde::Deserialize)]
pub struct RenderOutcome {
    pub rendered: bool,
    #[serde(default)]
    pub pages: u32,
    #[serde(default)]
    pub error: Option<String>,
}

/// `run_mobile_plugin("cancel", ())`'s answer. One field: whether a render was
/// in flight and has now been torn down. A lock with no export running answers
/// `false`, which is the ordinary case and not a fault.
///
/// Compiled on non-Android targets for `test` alone, for the same reason
/// [`RenderOutcome`] is: the key the Kotlin writes and this reads is the half a
/// Linux host can hold.
#[cfg(any(target_os = "android", test))]
#[derive(Debug, Clone, serde::Deserialize)]
pub struct CancelOutcome {
    pub cancelled: bool,
}

/// Managed handle to the Kotlin plugin, registered on Android so
/// `pdf_export::present` can reach it via `app.try_state::<PdfExport<R>>()`.
#[cfg(target_os = "android")]
pub struct PdfExport<R: Runtime>(tauri::plugin::PluginHandle<R>);

#[cfg(target_os = "android")]
impl<R: Runtime> Clone for PdfExport<R> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

#[cfg(target_os = "android")]
impl<R: Runtime> PdfExport<R> {
    /// Render `html` to a PDF at `path`, resolving once the file is complete.
    ///
    /// **Does not block the calling thread's runtime**: the write happens on the
    /// WebView's printing thread and the answer comes back through the Android
    /// main loop, so this is async on purpose and the caller must not hold the
    /// main thread while it runs (see the module docs).
    pub async fn render(
        &self,
        title: String,
        html: String,
        path: String,
    ) -> Result<RenderOutcome, String> {
        let args = RenderArgs { title, html, path };
        self.0
            .run_mobile_plugin_async::<RenderOutcome>("render", args)
            .await
            .map_err(|e| e.to_string())
    }

    /// Tear down the active render, if there is one, resolving once its WebView
    /// is gone.
    ///
    /// **The lock path, not the error path.** The note's HTML is decrypted
    /// plaintext in a second WebView, so it may not outlive the unlocked slot
    /// (threat-model §5 A6). Desktop's twin is
    /// `src-tauri/src/plugins/pdf_export/mod.rs::teardown_on_lock`, which destroys
    /// the hidden window at every lock site; on this client the caller is
    /// `pdf_export::teardown_on_lock`. A render can run for twenty seconds, so a
    /// lock during one is reachable rather than theoretical.
    ///
    /// Safe when nothing is rendering: the Kotlin resolves `cancelled: false` and
    /// does nothing. A render that IS in flight is answered as failed with the
    /// `cancelled` token, which is why no save picker follows a lock.
    ///
    /// **Does not block the calling thread's runtime**, same contract as
    /// [`PdfExport::render`] and for the same reason.
    pub async fn cancel(&self) -> Result<CancelOutcome, String> {
        self.0
            .run_mobile_plugin_async::<CancelOutcome>("cancel", ())
            .await
            .map_err(|e| e.to_string())
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("pdf-export")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Manager;
                let handle = _api.register_android_plugin(PLUGIN_IDENTIFIER, "PdfExportPlugin")?;
                _app.manage(PdfExport(handle));
            }
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The Kotlin half, read at test time. There is no Android target on a Linux
    /// runner, so the two things a host CAN hold are held here: the file the
    /// gradle module compiles, and the names on either side of the invoke.
    const KOTLIN: &str =
        include_str!("../android/src/main/java/md/myne/pdfexport/PdfExportPlugin.kt");

    /// A renamed Rust field, or a Kotlin argument renamed to match it, is a
    /// bridge that silently stops carrying what the caller sent. `serde` does not
    /// rename any of these three (`title`/`html`/`path` are already single
    /// lowercase words), so this pins the shape against a later
    /// `rename_all = "snake_case"` or a field added on one side only.
    #[test]
    fn the_render_args_carry_the_three_fields_the_kotlin_plugin_parses() {
        let args = RenderArgs {
            title: "Note".to_string(),
            html: "<html></html>".to_string(),
            path: "/data/user/0/md.myne.mobile/files/Documents/Note.pdf".to_string(),
        };
        let wire = serde_json::to_value(&args).unwrap();
        let mut keys: Vec<&str> = wire
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            ["html", "path", "title"],
            "the Kotlin `RenderArgs` declares exactly these three; a fourth field here is one Kotlin \
             never reads, and a renamed one is an argument that arrives empty"
        );

        for field in ["title", "html", "path"] {
            assert!(
                KOTLIN.contains(&format!("lateinit var {field}: String")),
                "the Kotlin `@InvokeArg class RenderArgs` no longer declares `{field}`"
            );
        }
    }

    /// The other direction of the same contract: the object Kotlin resolves.
    /// `rendered` decides whether a picker follows, so a Kotlin-side rename is an
    /// export that reports success and then offers nothing.
    #[test]
    fn the_outcome_reads_the_keys_the_kotlin_plugin_writes() {
        let written = serde_json::json!({ "rendered": true, "pages": 3 }).to_string();
        let outcome: RenderOutcome = serde_json::from_str(&written).unwrap();
        assert!(outcome.rendered);
        assert_eq!(outcome.pages, 3);
        assert_eq!(outcome.error, None, "a success carries no reason class");

        let failed = serde_json::json!({ "rendered": false, "pages": 0, "error": "write-failed" })
            .to_string();
        let outcome: RenderOutcome = serde_json::from_str(&failed).unwrap();
        assert!(!outcome.rendered);
        assert_eq!(outcome.error.as_deref(), Some("write-failed"));

        for key in ["rendered", "pages", "error"] {
            assert!(
                KOTLIN.contains(&format!("\"{key}\"")),
                "the Kotlin `outcome(…)` no longer resolves `{key}`"
            );
        }
    }

    /// The cancel leg of the same contract: the key the Kotlin's `cancelledOutcome`
    /// writes, and the command a lock arrives at. A rename here is a teardown that
    /// answers `Err` and leaves the WebView standing, which is why it is pinned on
    /// a host that builds neither side.
    #[test]
    fn the_cancel_outcome_reads_the_key_the_kotlin_plugin_writes() {
        let busy = serde_json::json!({ "cancelled": true }).to_string();
        assert!(
            serde_json::from_str::<CancelOutcome>(&busy)
                .unwrap()
                .cancelled
        );
        let idle = serde_json::json!({ "cancelled": false }).to_string();
        assert!(
            !serde_json::from_str::<CancelOutcome>(&idle)
                .unwrap()
                .cancelled
        );

        assert!(
            KOTLIN.contains("result.put(\"cancelled\", cancelled)"),
            "the Kotlin `cancelledOutcome(…)` no longer resolves `cancelled`"
        );
        assert!(
            KOTLIN.contains("fun cancel(invoke: Invoke)"),
            "`PdfExport::cancel` calls the Kotlin `cancel` @Command by name"
        );
    }

    /// The renderer's WebView is torn down on the two paths that can happen
    /// without a finished write: the timeout and the lock. Asserted as a TEXT
    /// property because there is no Android target here to run either; what it can
    /// catch is this shape being deleted, i.e. the lock leg resolving without
    /// destroying anything.
    #[test]
    fn the_lock_teardown_settles_the_render_as_cancelled() {
        assert!(
            KOTLIN.contains("const val CANCELLED = \"cancelled\""),
            "the cancelled token is the closed set's, not a literal at the call site"
        );
        let cancel_body = KOTLIN
            .split("fun cancel() {")
            .nth(1)
            .expect("the RenderJob cancel leg is gone: a lock would leave the WebView up");
        assert!(
            cancel_body.contains("error = CANCELLED"),
            "the lock leg must answer the pending invoke as failed, or a lock ends in a save \
             picker offering the note it just locked"
        );
        assert!(
            cancel_body.contains("settle("),
            "`settle` is what destroys the WebView, closes the descriptor and deletes the \
             partial file; the lock leg must not grow a release path of its own"
        );
    }

    /// The Kotlin lives at the path `android/`'s gradle module compiles
    /// (`namespace`/`package`/directory all agree). A moved file is a module that
    /// builds and a plugin the `PluginManager` cannot load by reflection, which is
    /// the failure mode `consumer-rules.pro` already exists to prevent on the R8
    /// side.
    #[test]
    fn the_kotlin_package_matches_the_plugin_identifier() {
        assert!(
            KOTLIN.contains("package md.myne.pdfexport"),
            "the Kotlin package must equal the directory it lives in and the identifier \
             `register_android_plugin` resolved"
        );
        assert!(
            KOTLIN.contains("class PdfExportPlugin"),
            "`register_android_plugin(…, \"PdfExportPlugin\")` loads the class by that name"
        );
    }
}
