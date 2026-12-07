// SPDX-License-Identifier: AGPL-3.0-only
//! Native note → PDF export (mobile). `window.print()` is a no-op in the mobile
//! WebView (WKWebView doesn't implement it without a native hook), so the old
//! "Export as PDF" action did nothing. The frontend emits [`EXPORT_PDF_EVENT`]
//! with the note title, its rendered HTML, and a destination `path`; the setup
//! hook (`lib.rs`) listens and, on the main thread, renders the HTML to a PDF
//! FILE at `path` and then presents the same native **share sheet** the other
//! export flows use (`share_file`) — so "Export as PDF" ends in Save to Files /
//! AirDrop / etc., NOT the iOS print dialog (MYND-475).
//!
//! ## iOS
//!
//! `UIPrintPageRenderer` + `UIMarkupTextPrintFormatter` lay the note HTML out to
//! an A4 page grid, drawn into a PDF file via the `UIGraphics*PDF*` context (no
//! print controller, no print/preview sheet). The finished file is handed to
//! [`crate::share_file::present_on_main_thread`] for the
//! `UIActivityViewController` share sheet.
//! Geometry crosses `msg_send!` + the C ABI via `objc2-core-foundation`'s
//! `CGRect` (correct `Encode`), otherwise this stays on the `objc2` +
//! raw-`msg_send!` idiom of `ios_chrome`/`screen_guard`.
//!
//! ## Android
//!
//! `WebView.createPrintDocumentAdapter` driven through the `PrintDocumentAdapter`
//! lifecycle into a `ParcelFileDescriptor` opened at `path`, in the committed
//! Kotlin of `tauri-plugin-pdf-export` (myne-md/myne#98). The renderer's own
//! header says why that route rather than `PdfDocument` + `WebView.draw`, and
//! where its layout constants come from: A4 with 24 pt margins, the same page
//! geometry as the iOS arm above. The file is then handed to the same
//! `share_file::present` the other export flows use, which on Android is the
//! Storage Access Framework picker (myne-md/myne#505).
//!
//! **Threading is the opposite of the iOS arm**, which is why [`present`] owns the
//! dispatch instead of the listener: iOS must render ON the main thread, while the
//! Android plugin call must never start there (the Kotlin side needs the UI thread
//! and answers from the printing thread, so a main-thread wait deadlocks).
//!
//! ## Verification status
//!
//! The iOS body compiles against `aarch64-apple-ios-sim` but is device-verified
//! via `dev-notes/device-matrix.md` §8, not in this change. It follows the
//! `ios_chrome.rs` raw-`msg_send!` idiom and is defensively null-guarded (each
//! failed lookup early-returns to a no-op, never a panic).
//!
//! The Android body is further from verified: CI's `android` job compiles the
//! Kotlin and nothing in this repo runs an Android device, so the render itself is
//! owed to `mobile/docs/dev/device-matrix.md` §8 row 8.11. A green `cargo check` on
//! a Linux host compiles neither arm.

/// Frontend → host event carrying a note to export. Payload: [`ExportPayload`].
pub const EXPORT_PDF_EVENT: &str = "export-note-pdf";

/// The note to render, as emitted by the frontend's "Export as PDF" action.
#[derive(serde::Deserialize)]
pub struct ExportPayload {
    /// Note title — used as the print job / suggested PDF file name.
    pub title: String,
    /// Self-contained HTML document (the rendered note body) to lay out.
    pub html: String,
    /// Absolute destination path for the rendered `.pdf` (under Documents, so it
    /// lands reachably even if the share sheet is cancelled — additive, like the
    /// other MYND-475 export flows).
    pub path: String,
}

/// The verdict for a destination against a resolved roster.
///
/// Split from [`guard_destination`] so a test can hold the decision without a
/// Tauri app: this crate has no mock-app harness by convention, and the roster
/// resolution is three `app.path()` calls with nothing to decide.
pub(crate) fn destination_refusal(
    path: &std::path::Path,
    guarded_roots: &[Result<std::path::PathBuf, ()>],
) -> Result<(), myne_core::paths::ContainmentRefusal> {
    myne_core::paths::containment_refused(path, guarded_roots)
}

/// Refuse a rendered PDF whose destination resolves inside the app's own data,
/// log or config tree.
///
/// **Why the payload needs this at all.** `path` arrives in a `core:event`
/// payload, and `threat-model.md` TB3 records this writer as the one that reached
/// the host with no containment check: a page with window authority could point
/// it at the vault it was rendering from. The roster is the same three stores
/// desktop's export writers guard, resolved here rather than shared, because this
/// crate cannot reach the desktop helper. The next reader of this rule should
/// move the roster into `myne_core`; two copies is one too many, and the reason
/// it was not done in the change that added this one is that it would have had to
/// touch four working desktop writers at the same time.
pub(crate) fn guard_destination<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    path: &str,
) -> Result<(), myne_core::paths::ContainmentRefusal> {
    use tauri::Manager;
    let guarded_roots = [
        app.path().app_data_dir(),
        app.path().app_log_dir(),
        app.path().app_config_dir(),
    ]
    .into_iter()
    .map(|resolved| resolved.map_err(|_| ()))
    .collect::<Vec<_>>();
    destination_refusal(std::path::Path::new(path), &guarded_roots)
}

/// The platform this build was compiled for. A `&'static str` rather than an
/// enum: the table in [`route`] is the only place these names mean anything, and
/// an enum whose two foreign variants this host never constructs is dead code the
/// compiler rightly warns about.
#[cfg(target_os = "ios")]
pub(crate) const HOST: &str = "ios";
#[cfg(target_os = "android")]
pub(crate) const HOST: &str = "android";
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(crate) const HOST: &str = "other";

/// Which arm [`present`] takes for a platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Route {
    /// iOS: `UIPrintPageRenderer` on the main thread, then the share sheet.
    MainThreadRender,
    /// Android: the Kotlin renderer off the main thread, then the save picker.
    AndroidPlugin,
    /// Every platform with neither: nothing at all.
    Noop,
}

/// The dispatch table, split from [`present`] for the reason
/// [`destination_refusal`] is split from [`guard_destination`]: a test can hold the
/// decision on a host with no Tauri app and no renderer. An unrecognised name
/// answers [`Route::Noop`] rather than panicking, because the no-op is the correct
/// arm for every platform nobody has written a renderer for.
pub(crate) fn route(platform: &str) -> Route {
    match platform {
        "ios" => Route::MainThreadRender,
        "android" => Route::AndroidPlugin,
        _ => Route::Noop,
    }
}

/// Render `html` (titled `title`) to a PDF at `path`, then present the platform
/// save/share UI for it.
///
/// Platform-dispatched because the two halves have OPPOSITE threading contracts
/// and the caller should not have to know: iOS renders and presents from the main
/// thread, Android's plugin round trip must not start there (see the module docs).
pub fn present<R: tauri::Runtime>(app: &tauri::AppHandle<R>, title: &str, html: &str, path: &str) {
    match route(HOST) {
        Route::MainThreadRender => present_ios(app, title, html, path),
        Route::AndroidPlugin => present_android(app, title, html, path),
        Route::Noop => present_nothing(app, title, html, path),
    }
}

/// iOS: render on the main thread, then present the shared share sheet. A real
/// function on every target (empty off iOS) so [`present`] stays one match with
/// three arms that a reader can follow.
fn present_ios<R: tauri::Runtime>(app: &tauri::AppHandle<R>, title: &str, html: &str, path: &str) {
    #[cfg(target_os = "ios")]
    {
        let (title, html, path) = (title.to_owned(), html.to_owned(), path.to_owned());
        let _ = app.run_on_main_thread(move || {
            // SAFETY: main thread (see the module docs); every ObjC lookup is
            // null-guarded.
            if unsafe { ios::render_pdf(&title, &html, &path) } {
                // Reuse the shared share-sheet bridge (also main-thread) for the
                // result.
                crate::share_file::present_on_main_thread(&path);
            }
        });
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, title, html, path);
    }
}

/// Android: the Kotlin renderer, from a background task, then the save picker.
fn present_android<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    title: &str,
    html: &str,
    path: &str,
) {
    #[cfg(target_os = "android")]
    {
        android::render_and_share(app.clone(), title, html, path);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, title, html, path);
    }
}

/// Neither renderer exists. This arm exists on every target and is the host's own
/// arm, so the no-op is a called function rather than an absent symbol.
fn present_nothing<R: tauri::Runtime>(
    _app: &tauri::AppHandle<R>,
    _title: &str,
    _html: &str,
    _path: &str,
) {
}

/// Bumped by [`teardown_on_lock`], sampled by a render before it dispatches.
#[cfg(any(target_os = "android", test))]
static LOCK_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// The generation this process is in. Every slot drop advances it.
#[cfg(any(target_os = "android", test))]
fn lock_generation() -> u64 {
    LOCK_GENERATION.load(std::sync::atomic::Ordering::SeqCst)
}

/// Advance the generation: from here on, no render dispatched earlier may present.
#[cfg(any(target_os = "android", test))]
fn bump_lock_generation() -> u64 {
    LOCK_GENERATION.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1
}

/// Whether a render that has RESOLVED must not present the file it produced: the
/// slot dropped while it was in flight.
///
/// Split from its caller for the reason [`destination_refusal`] is split from
/// [`guard_destination`] — a host that builds no renderer can still hold the
/// decision. `rendered` is a parameter rather than an assumption about the call
/// site so the "a failed render presents nothing" rule is a line a test can hold.
#[cfg(any(target_os = "android", test))]
pub(crate) fn presentation_superseded(captured: u64, current: u64, rendered: bool) -> bool {
    rendered && current != captured
}

/// Lock teardown for the Android renderer's second WebView (threat-model §5 A6),
/// called from [`crate::hooks::MobileHooks::pdf_export_teardown_on_lock`].
///
/// Desktop's twin has the same name, caller and timing, because `myne-core` fires
/// the hook at every slot-drop site there is. This client needs one difference:
/// desktop destroys a window synchronously, while the Android leg is a plugin round
/// trip that must not hold the lock, so it spawns and returns. Without it a lock
/// during a render leaves decrypted note HTML in a live WebView for up to the
/// render's twenty-second timeout.
///
/// **The cancellation is a round trip, so it is not the guarantee.** It reaches the
/// Kotlin on another loop, and the Kotlin's teardown only finds a render that is
/// already `active`; one dispatched but not yet started is neither. Hence the
/// synchronous bump first, which [`presentation_superseded`] reads.
pub fn teardown_on_lock<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    #[cfg(target_os = "android")]
    {
        // Before the spawn: the generation is what the Kotlin compares a queued
        // render against, so it has to exist before the cancel can arrive.
        let generation = bump_lock_generation();
        android::cancel_active_render(app, generation);
    }
    #[cfg(not(target_os = "android"))]
    {
        // iOS renders with `UIPrintPageRenderer` on the main thread, which the lock
        // hook cannot interleave with, and holds no second WebView.
        let _ = app;
    }
}

/// Android: the renderer, through the committed Kotlin in
/// `tauri-plugin-pdf-export`.
#[cfg(target_os = "android")]
mod android {
    use super::{lock_generation, presentation_superseded};
    use tauri::Manager;

    /// Render off the main thread and, once the file exists, hand it to the same
    /// share path the other exports use.
    ///
    /// The Kotlin side needs the UI thread for its `WebView` and resolves from the
    /// printing thread, so this must NOT run on the main thread: awaiting the
    /// plugin from the main loop deadlocks (`tauri-plugin-save-file`'s note, and
    /// `share_file::present` does the same thing here for the same reason).
    ///
    /// **The lock guard is here, not only in the teardown.** The generation travels
    /// with the render command, so the Kotlin drops a render that has not started,
    /// and a render that resolved anyway is dropped below rather than presenting the
    /// note the vault has just locked. The file it wrote stays in the export
    /// directory, which is where a completed export lands anyway.
    pub fn render_and_share<R: tauri::Runtime>(
        app: tauri::AppHandle<R>,
        title: &str,
        html: &str,
        path: &str,
    ) {
        // Before the dispatch below, which is the earliest moment this render can be
        // said to be in flight.
        let generation = lock_generation();
        let Some(bridge) = app
            .try_state::<tauri_plugin_pdf_export::PdfExport<R>>()
            .map(|s| s.inner().clone())
        else {
            // Registration happens in `setup` before any export can run, so this
            // is a wiring fault rather than a user-facing state.
            tracing::warn!(
                event = "pdf_export_failed",
                stage = "plugin",
                platform = "android",
                "the pdf-export plugin is not registered; no PDF was produced"
            );
            return;
        };
        let (title, html, path) = (title.to_owned(), html.to_owned(), path.to_owned());
        tauri::async_runtime::spawn(async move {
            // Neither branch logs the path or the filename: these are diagnostic
            // lines, and an export's name can be a note title.
            match bridge.render(title, html, path.clone(), generation).await {
                Ok(outcome) if outcome.rendered => {
                    if presentation_superseded(generation, lock_generation(), outcome.rendered) {
                        // The note was rendered and the VAULT closed: no picker, and
                        // the reason in the log is the lock, not a render failure.
                        tracing::info!(
                            event = "pdf_export_lock_race",
                            platform = "android",
                            pages = outcome.pages,
                            "the vault locked while the render was in flight; no save picker was presented"
                        );
                        return;
                    }
                    tracing::info!(
                        event = "pdf_export_rendered",
                        platform = "android",
                        pages = outcome.pages,
                        "note rendered to PDF; presenting the save picker"
                    );
                    // Same present path as the iOS arm, one platform over: the
                    // file is already inside the export directory, and
                    // `share_file` refuses anything that is not a direct child of
                    // it, so a renderer bug cannot turn this into a way to offer
                    // an arbitrary app file to the picker.
                    crate::share_file::present(&app, path);
                }
                Ok(outcome) => tracing::warn!(
                    event = "pdf_export_failed",
                    stage = "render",
                    platform = "android",
                    reason = outcome.error.as_deref().unwrap_or("unspecified"),
                    "the note could not be rendered to a PDF"
                ),
                Err(_) => tracing::warn!(
                    event = "pdf_export_failed",
                    stage = "plugin",
                    platform = "android",
                    "the pdf-export plugin could not be reached"
                ),
            }
        });
    }

    /// Cancel the active render, if there is one, without waiting for it, and void
    /// every render dispatched in the generation before `generation`.
    ///
    /// `PdfExport::cancel` is async for the reason `render` is, so awaiting it
    /// here would park the lock thread on the loop that has to deliver the answer.
    /// A missing plugin is a wiring fault, logged rather than returned because the
    /// hook is infallible.
    pub fn cancel_active_render<R: tauri::Runtime>(app: &tauri::AppHandle<R>, generation: u64) {
        let Some(bridge) = app
            .try_state::<tauri_plugin_pdf_export::PdfExport<R>>()
            .map(|s| s.inner().clone())
        else {
            tracing::warn!(
                event = "pdf_export_teardown_failed",
                stage = "plugin",
                platform = "android",
                "the pdf-export plugin is not registered; no renderer was torn down"
            );
            return;
        };
        tauri::async_runtime::spawn(async move {
            match bridge.cancel(generation).await {
                // Info only when there was something to tear down: most locks happen
                // with no export in flight, and a line per lock is log noise.
                Ok(outcome) if outcome.cancelled => tracing::info!(
                    event = "pdf_export_teardown",
                    platform = "android",
                    "lock teardown destroyed an in-flight renderer WebView"
                ),
                Ok(_) => tracing::debug!(
                    event = "pdf_export_teardown",
                    platform = "android",
                    "no render in flight at lock"
                ),
                Err(_) => tracing::warn!(
                    event = "pdf_export_teardown_failed",
                    stage = "plugin",
                    platform = "android",
                    "the pdf-export plugin could not be reached"
                ),
            }
        });
    }
}

#[cfg(target_os = "ios")]
mod ios {
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};

    // A4 at 72 dpi (points) + a 24 pt margin. Matches the print-formatter's
    // legible defaults; the renderer insets content to `printableRect`.
    const A4_W: f64 = 595.28;
    const A4_H: f64 = 841.89;
    const MARGIN: f64 = 24.0;

    // UIKit PDF-context C functions. Resolved from the UIKit framework already
    // linked into the app bundle (project.yml lists UIKit.framework).
    #[link(name = "UIKit", kind = "framework")]
    extern "C" {
        fn UIGraphicsBeginPDFContextToFile(
            path: *mut AnyObject,
            bounds: CGRect,
            document_info: *mut AnyObject,
        ) -> bool;
        fn UIGraphicsBeginPDFPage();
        fn UIGraphicsGetPDFContextBounds() -> CGRect;
        fn UIGraphicsEndPDFContext();
    }

    /// Build an autoreleased `NSString` from a Rust `&str` via
    /// `+[NSString stringWithUTF8String:]`. Returns null on an interior-NUL string.
    unsafe fn ns_string(s: &str) -> *mut AnyObject {
        let Some(cls) = AnyClass::get(c"NSString") else {
            return core::ptr::null_mut();
        };
        let Ok(cstr) = std::ffi::CString::new(s) else {
            return core::ptr::null_mut();
        };
        msg_send![cls, stringWithUTF8String: cstr.as_ptr()]
    }

    /// Wrap a `CGRect` in an autoreleased `NSValue` for KVC assignment of the
    /// renderer's paper/printable rects (`+[NSValue valueWithCGRect:]`).
    unsafe fn ns_value_rect(rect: CGRect) -> *mut AnyObject {
        let Some(cls) = AnyClass::get(c"NSValue") else {
            return core::ptr::null_mut();
        };
        msg_send![cls, valueWithCGRect: rect]
    }

    /// Render `html` to a PDF file at `path` (A4, 24 pt margins). Returns true on
    /// success; false (no-op, nothing written) on any failed lookup — never panics.
    pub unsafe fn render_pdf(_title: &str, html: &str, path: &str) -> bool {
        let paper = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(A4_W, A4_H));
        let printable = CGRect::new(
            CGPoint::new(MARGIN, MARGIN),
            CGSize::new(A4_W - 2.0 * MARGIN, A4_H - 2.0 * MARGIN),
        );

        // Markup formatter for the note's HTML.
        let Some(fmt_cls) = AnyClass::get(c"UIMarkupTextPrintFormatter") else {
            return false;
        };
        let markup = ns_string(html);
        if markup.is_null() {
            return false;
        }
        let fmt_alloc: *mut AnyObject = msg_send![fmt_cls, alloc];
        let fmt: *mut AnyObject = msg_send![fmt_alloc, initWithMarkupText: markup];
        if fmt.is_null() {
            return false;
        }

        // Page renderer; attach the formatter starting at page 0.
        let Some(rend_cls) = AnyClass::get(c"UIPrintPageRenderer") else {
            return false;
        };
        let rend_alloc: *mut AnyObject = msg_send![rend_cls, alloc];
        let renderer: *mut AnyObject = msg_send![rend_alloc, init];
        if renderer.is_null() {
            return false;
        }
        let _: () = msg_send![renderer, addPrintFormatter: fmt, startingAtPageAtIndex: 0i64];

        // The renderer paginates from paperRect/printableRect (KVC-only props).
        let paper_val = ns_value_rect(paper);
        let printable_val = ns_value_rect(printable);
        let paper_key = ns_string("paperRect");
        let printable_key = ns_string("printableRect");
        if paper_val.is_null()
            || printable_val.is_null()
            || paper_key.is_null()
            || printable_key.is_null()
        {
            return false;
        }
        let _: () = msg_send![renderer, setValue: paper_val, forKey: paper_key];
        let _: () = msg_send![renderer, setValue: printable_val, forKey: printable_key];

        // Open the PDF file context, draw every page, close it.
        let ns_path = ns_string(path);
        if ns_path.is_null() {
            return false;
        }
        let null_info: *mut AnyObject = core::ptr::null_mut();
        if !UIGraphicsBeginPDFContextToFile(ns_path, paper, null_info) {
            return false;
        }
        let pages: i64 = msg_send![renderer, numberOfPages];
        for i in 0..pages {
            UIGraphicsBeginPDFPage();
            let bounds = UIGraphicsGetPDFContextBounds();
            let _: () = msg_send![renderer, drawPageAtIndex: i, inRect: bounds];
        }
        UIGraphicsEndPDFContext();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use myne_core::test_support::ScopedTempDir;

    /// The non-Android (and non-iOS) no-op, at the decision level: this host
    /// builds neither renderer, so `present` routes to `present_nothing` and a
    /// tap produces no file and no "unsupported" log line — which is the
    /// behaviour myne-md/myne#98 removed from Android and never had here.
    ///
    /// The two arms that DO render are asserted beside it, because the failure
    /// this guards is not "the no-op runs" but "a platform with a renderer is
    /// quietly routed to the no-op": that tap looks identical to success from the
    /// WebView, which is exactly the defect the issue closed.
    #[test]
    fn a_platform_without_a_renderer_is_routed_to_the_no_op() {
        assert_eq!(route("android"), Route::AndroidPlugin);
        assert_eq!(route("ios"), Route::MainThreadRender);
        assert_eq!(route("other"), Route::Noop);
        assert_eq!(
            route("windows"),
            Route::Noop,
            "an unknown platform is the no-op, not a panic and not a guess"
        );

        // The host's own answer, asserted only where it is this one: on an Apple
        // or Android target the renderer arms are the compiled ones, and their
        // proof is `dev-notes/device-matrix.md` rows 8.4 and 8.11 rather than a
        // test in a lane that builds neither.
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        assert_eq!(
            HOST, "other",
            "a host with neither renderer must take the no-op arm"
        );
    }

    /// TB3's row for this writer, at the decision level: an app-data destination
    /// is refused, a Documents one is accepted. The two paths are the two arms of
    /// the defect rather than a synthetic pair — the payload is emitted from the
    /// WebView, so both were reachable.
    #[test]
    fn a_pdf_destination_inside_the_app_tree_is_refused_and_documents_is_not() {
        let app_data = ScopedTempDir::new("pdf-app-data").unwrap();
        let documents = ScopedTempDir::new("pdf-documents").unwrap();
        let roots: Vec<Result<std::path::PathBuf, ()>> = vec![Ok(app_data.path().to_path_buf())];

        let inside = app_data.path().join("vaults").join("v").join("vault.meta");
        std::fs::create_dir_all(inside.parent().unwrap()).unwrap();
        assert_eq!(
            destination_refusal(&inside, &roots),
            Err(myne_core::paths::ContainmentRefusal::InsideRoot),
            "a page must not be able to point the renderer at the vault it renders from"
        );

        let exported = documents.path().join("note.pdf");
        assert_eq!(destination_refusal(&exported, &roots), Ok(()));
    }

    /// The presentation half of myne-md/myne#98's lock race, at the decision level: a
    /// render that finished BEFORE the lock presents, the same render once the
    /// generation moved does not, and one that produced nothing never presents.
    ///
    /// This is the half the Kotlin cancel cannot cover, since its teardown only sees a
    /// render that is already `active`. The Kotlin side of the same window is held as
    /// a text property in `tauri-plugin-pdf-export`, because neither can run on a
    /// host.
    #[test]
    fn a_render_that_resolved_after_a_lock_does_not_present() {
        let captured = lock_generation();
        assert!(
            !presentation_superseded(captured, lock_generation(), true),
            "with no lock in between, a finished render presents its picker"
        );
        assert!(
            !presentation_superseded(captured, lock_generation(), false),
            "a failed render presents nothing, lock or no lock"
        );

        let after_lock = bump_lock_generation();
        assert_eq!(
            after_lock,
            captured + 1,
            "a lock advances the generation once"
        );
        assert!(
            presentation_superseded(captured, lock_generation(), true),
            "the vault locked while this render was in flight: the picker must not open \
             on the note it just locked"
        );
        assert!(
            !presentation_superseded(lock_generation(), lock_generation(), true),
            "a render dispatched AFTER the lock is a different generation and is not \
             suppressed by it"
        );
    }
}
