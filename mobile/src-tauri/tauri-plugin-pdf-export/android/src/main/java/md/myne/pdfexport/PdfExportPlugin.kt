// SPDX-License-Identifier: AGPL-3.0-only
//
// ⚠️ DEVICE-VERIFY-PENDING. What this Kotlin does on a real handset is owed to
// `mobile/docs/dev/device-matrix.md` §8 row 8.11, NOT to the change that adds
// it. The module compiles in CI's `android` job (`pnpm tauri android build`
// builds the generated gradle project that includes `android/`); no lane in this
// repo runs an Android device.
//
// Android half of the note → PDF export (myne-md/myne#98). `window.print()` is a
// no-op in the mobile WebView, so the export has always been a native render:
// iOS uses `UIPrintPageRenderer` in `src-tauri/src/pdf_export.rs`, and Android
// had nothing, so its arm only logged `pdf_export_unsupported` and the menu row
// was hidden on that platform. This is the missing renderer.
//
// ROUTE, and why this one. `WebView.createPrintDocumentAdapter(jobName)` driven
// directly through the `PrintDocumentAdapter` lifecycle (onStart → onLayout →
// onWrite → onFinish) into a `ParcelFileDescriptor` opened at the destination
// path — the issue's first route. Not `PdfDocument` + `WebView.draw()` per page:
// a `View.draw()` capture renders the view's CURRENT viewport, so a note taller
// than one screen would need the renderer to scroll, measure and stitch pages
// itself, and the output would be a raster of the screen's layout scaled to A4
// rather than a paginated document. The print adapter is Chromium's own print
// pipeline: it re-lays the same document out at the page box, paginates between
// blocks, keeps text as vector (selectable, searchable) and honours background
// colours (`AwPdfExporter` sets `should_print_backgrounds(true)`). It also gets
// the whole layout from `PrintAttributes`, so no layout logic enters this file
// beyond the constants in the companion object at the bottom, and the HTML is
// used exactly as it arrives — nothing is re-rendered or rewritten.
//
// The adapter is not the `PrintManager` dialog: we own the lifecycle, so no
// system print UI appears, which is what keeps the flow identical to iOS (a file
// is produced, then the app presents it). The callbacks' constructors are
// package-private, so their concrete subclasses live in `android.print`
// (`PrintCallbacks.kt`); that is why this can still drive the Chromium print
// adapter without `PrintManager`'s UI and without `PrintedPdfDocument`'s viewport
// raster. `android.print.*` is API 19+; `WebView.createPrintDocumentAdapter` is
// API 21+; minSdk here is 24.
//
// THREADING. Every WebView call is UI-thread-only (`createPrintDocumentAdapter`
// is annotated @UiThread and checks it), so `render` hops to the UI thread and
// does all of its WebView work there. The write completes on the WebView's
// printing thread, and `AwPrintDocumentAdapter`'s callbacks are plain
// `PrintDocumentAdapter` subclasses with no message pump, so this code marshals
// back to the main thread before touching the WebView again or resolving the
// invoke. Nothing here blocks the UI thread waiting for anything: the Rust half
// awaits the invoke off the main thread (`pdf_export::present`), and awaiting it
// ON the main thread would deadlock, because the answer is delivered by the loop
// that would be blocked.
//
// EGRESS. The renderer is a second WebView that nothing else can reach, and it is
// closed down (JavaScript off, network loads blocked, file and content access
// off) BEFORE the document is loaded. `blockNetworkLoads` is the one that
// matters: the note HTML is the app's own rendered body, so a remote `<img src>`
// in it can only be content the user typed, and the app's main WebView would
// refuse it under the CSP (`tauri.conf.json`). Without this flag the print
// WebView would fetch it, which is an egress the CSP never agreed to. What the
// flag also costs, stated rather than hidden: an attachment image referenced as
// `attachment://<id>` (or `http://attachment.localhost/<id>`) is served by the
// APP's WebView scheme handler, which this instance does not have, so embedded
// images are not expected to resolve in the PDF. Text, headings, lists, tables
// and code blocks do. That is part of what row 8.11 has to observe.
//
// TEARDOWN, the debt a second WebView owes (threat-model §5 A6). The note HTML is
// decrypted plaintext and this instance is a copy of it nothing else can reach,
// so it may not outlive the unlocked slot. Desktop records the same surface
// CLASS rather than this instance: its hidden `pdf-export` window is destroyed at
// every lock site (DESKTOP's `src-tauri/src/plugins/pdf_export/mod.rs::
// teardown_on_lock`). The matching half here is `cancel`, called by this client's
// `src-tauri/src/pdf_export.rs::teardown_on_lock` from the mobile lock hook. The
// window it closes is real: one render may run for TIMEOUT_MS, and a user can
// lock or pocket the phone in the middle of it. `cancel` takes the same release
// path the timeout takes — the pending invoke is answered as failed with the
// `cancelled` token (so no picker follows), the adapter's `CancellationSignal` is
// cancelled, the WebView is destroyed, the descriptor closed and the partial file
// deleted.
//
// THE WINDOW `active` DID NOT COVER (review of myne-md/myne#98). `active` is
// assigned inside `render`'s UI-thread body, so a render command that has been
// dispatched but has not run that body yet is not active: a lock there found no
// job, answered `cancelled: false`, and the render then started AFTER the lock and
// loaded the decrypted HTML anyway. The generation closes it, and it crosses the
// bridge for that reason: `pdf_export::teardown_on_lock` bumps a process-wide
// generation BEFORE it spawns the cancel, `render` carries the generation it was
// dispatched in, and `cancel` carries the one the lock produced. `render` compares
// them at the very start of its UI-thread body — before the `WebView` exists and
// before the destination is opened — and settles as failed with the same `cancelled`
// token, so no HTML is loaded and no file is created. Comparisons rather than a
// sticky boolean because a boolean has to be cleared by the render it cancels, and a
// lock with nothing in flight would leave it set for the next export; a watermark
// only ever reaches renders older than the lock. The comparison also does not depend
// on which of the two commands arrives first, which is the half a flag cannot fix: a
// render dispatched before the lock may reach this plugin after the cancel did.
//
// Loaded reflectively by the Tauri PluginManager (consumer-rules.pro keeps it
// through R8) and reachable ONLY from the Rust backend: `render` and `cancel` are
// called via `run_mobile_plugin` from `src-tauri/src/pdf_export.rs`. There is no
// WebView-facing command and no ACL surface.

package md.myne.pdfexport

import android.app.Activity
import android.graphics.Color
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.print.LayoutResultCallbackBridge
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.WriteResultCallbackBridge
import android.webkit.WebView
import android.webkit.WebViewClient
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

@InvokeArg
class RenderArgs {
    // The print job's name (a note title), the self-contained HTML document, the
    // destination path, and the lock generation this render was dispatched in. All
    // four decided in Rust: the title is the note's, the path was containment-checked
    // there before it reached this side, and the generation is the lock's (see the
    // header's WINDOW note).
    lateinit var title: String
    lateinit var html: String
    lateinit var path: String
    // `lateinit` does not exist for a primitive, and 0 is the generation a process
    // starts in, so a render that arrived without one behaves as the first export.
    var generation: Long = 0
}

@InvokeArg
class CancelArgs {
    // The generation the lock produced: `pdf_export::teardown_on_lock` bumps it
    // BEFORE it spawns this call, so the number arrives even when the render that
    // has to be stopped has not reached this plugin yet.
    var generation: Long = 0
}

@TauriPlugin
class PdfExportPlugin(private val activity: Activity) : Plugin(activity) {

    // One render at a time. `AwPdfExporter` throws when a second export starts on
    // a WebView whose first one is still pending, and a user double-tapping the
    // row must not produce two renders racing for two files.
    private var active: RenderJob? = null

    // The lock-teardown window `active` cannot see (see the header's WINDOW note),
    // held as a watermark: a render carrying a generation below this one was
    // dispatched before a lock and must not start.
    //
    // A SHAPE THAT WAS TRIED AND REJECTED, recorded so it is not re-introduced: a
    // plain `cancelRequested` boolean, set by `cancel` and cleared by the next
    // `render`. A lock with nothing in flight leaves it set, and the only render that
    // would clear it is the next export, after an unlock, minutes later: every lock
    // would silently cancel the first export that followed it. A watermark can only
    // invalidate renders older than the lock, never one dispatched after it.
    //
    // UI thread only, like `active`: written by `cancel` and read by `render`, both
    // of which run on it.
    private var cancelledBelow = 0L

    // Internal-only (NOT in the plugin build.rs, never a WebView command): called
    // by the Rust backend via `run_mobile_plugin`.
    @Command
    fun render(invoke: Invoke) {
        val args = invoke.parseArgs(RenderArgs::class.java)
        // A WebView may only be touched on the UI thread, so the whole job lives
        // there. `runOnUiThread` is a direct call when it is already on the UI
        // thread, so this is not a hop that could reorder anything.
        activity.runOnUiThread {
            // Checked FIRST, before the destination is opened and before the WebView
            // exists. The verdict comes from the generation Rust stamped on the
            // render rather than from "has a cancel been seen here yet", because
            // `cancel` and this command are separate plugin calls on different
            // queues: a lock that landed between them found no `active` job to tear
            // down, and this render must still not start. Answered with the same
            // `cancelled` token the active-job teardown uses, which is what keeps a
            // picker from following the note that lock just closed.
            if (args.generation < cancelledBelow) {
                invoke.resolve(outcome(rendered = false, pages = 0, error = CANCELLED))
                return@runOnUiThread
            }
            if (active != null) {
                invoke.resolve(outcome(rendered = false, pages = 0, error = "busy"))
                return@runOnUiThread
            }
            val job = RenderJob(args, invoke)
            active = job
            job.start()
        }
    }

    // Lock-teardown leg (the header's TEARDOWN and WINDOW notes). Never called by
    // the WebView, and safe when no render is active — which is the ordinary case,
    // because a lock usually happens with no export in flight.
    @Command
    fun cancel(invoke: Invoke) {
        val args = invoke.parseArgs(CancelArgs::class.java)
        activity.runOnUiThread {
            // Set BEFORE the job check, and unconditional: every render dispatched in
            // an older generation is void, whether or not one of them is `active`
            // yet. The two halves below release the one that is and answer `cancelled`
            // for the ones still waiting for this thread, which would otherwise start
            // AFTER the lock and load the decrypted HTML.
            cancelledBelow = args.generation
            val job = active
            if (job == null) {
                // Nothing active is NOT the same as nothing to cancel (the header's
                // WINDOW note). `false` still describes this call: nothing was torn
                // down here, because nothing had started yet.
                invoke.resolve(cancelledOutcome(cancelled = false))
                return@runOnUiThread
            }
            job.cancel()
            invoke.resolve(cancelledOutcome(cancelled = true))
        }
    }

    // Whether this call found a render to tear down. `false` is not a failure: it
    // is the answer for a lock with nothing rendering, and the Rust side logs it
    // as such. One key and no error string, because there is nothing to report
    // beyond that.
    private fun cancelledOutcome(cancelled: Boolean): JSObject {
        val result = JSObject()
        result.put("cancelled", cancelled)
        return result
    }

    // The plugin answers with three keys, and nothing else: `rendered` decides
    // whether the Rust side goes on to present the save picker, `pages` is
    // diagnostic (zero pages is a failure even when the call reported success),
    // and `error` is a reason CLASS or a short token from the settings below. No
    // path and no filename ever leaves this process in it: this string reaches
    // the diagnostic log.
    private fun outcome(rendered: Boolean, pages: Int, error: String?): JSObject {
        val result = JSObject()
        result.put("rendered", rendered)
        result.put("pages", pages)
        if (error != null) result.put("error", error)
        return result
    }

    /**
     * One note's render, from the destination file to the invoke resolution.
     *
     * Every member is touched on the UI thread only: [start], [printDocument] and
     * [settle] are called there (directly, or through [mainHandler]), and the two
     * `PrintDocumentAdapter` callbacks are callbacks FROM the printing thread,
     * which is why each of them posts before doing anything else.
     */
    private inner class RenderJob(private val args: RenderArgs, private val invoke: Invoke) {

        // The guard that makes the timeout harmless: whichever path gets there
        // first (write finished, write failed, layout failed, timeout) resolves the
        // invoke, and every later one returns immediately.
        private val settled = AtomicBoolean(false)

        private val mainHandler = Handler(Looper.getMainLooper())
        private var webView: WebView? = null

        // Held so the lock teardown can abort a write that is already on the
        // printing thread (see `cancel` below). Null until `printDocument` starts one.
        private var cancellation: CancellationSignal? = null
        private var destination: ParcelFileDescriptor? = null
        private var file: File? = null

        fun start() {
            // The parent directory is created by `plugin:export-dir|export_path`
            // and the Rust side refused a destination inside the app's own data,
            // log or config tree before dispatching here. Nothing is created or
            // invented on this side: a missing parent fails the open, which is
            // reported rather than worked around.
            file = File(args.path)
            val pfd = try {
                ParcelFileDescriptor.open(
                    file,
                    ParcelFileDescriptor.MODE_CREATE or
                        ParcelFileDescriptor.MODE_TRUNCATE or
                        ParcelFileDescriptor.MODE_READ_WRITE,
                )
            } catch (e: Exception) {
                settle(rendered = false, pages = 0, error = e.javaClass.simpleName)
                return
            }
            destination = pfd

            val web = WebView(activity)
            webView = web
            // White paper, not the theme: this renderer is the print engine, and a
            // transparent page renders as black in some viewers.
            web.setBackgroundColor(Color.WHITE)
            web.settings.apply {
                // See the EGRESS note in this file's header.
                javaScriptEnabled = false
                blockNetworkLoads = true
                allowFileAccess = false
                allowContentAccess = false
                domStorageEnabled = false
                databaseEnabled = false
                setSupportZoom(false)
            }
            web.webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    // The adapter snapshots the document as it is when it is
                    // created: earlier and the PDF is empty, later and nothing
                    // triggers it. onPageFinished is the one signal this WebView
                    // gives that the document is laid out.
                    mainHandler.post { if (!settled.get()) printDocument(web, pfd) }
                }
            }
            // A load that never finishes (a broken document, a renderer killed by
            // the system) would otherwise leave the Rust side waiting forever, and
            // the export would hang with no file and no error. The budget is
            // generous on purpose: it is a liveness bound, not a performance one.
            mainHandler.postDelayed(
                Runnable { settle(rendered = false, pages = 0, error = "timeout") },
                TIMEOUT_MS,
            )

            // A null base URL is deliberate: the document is self-contained
            // (`EditorFlow.exportNotePdf` inlines its print stylesheet), and a base
            // URL is the one thing that could resolve a relative reference to
            // something real. The HTML arrives as-is; nothing is rewritten.
            web.loadDataWithBaseURL(null, args.html, "text/html", "utf-8", null)
        }

        private fun printDocument(web: WebView, pfd: ParcelFileDescriptor) {
            // MediaSize.ISO_A4 is 210 x 297 mm; the constants in this file's
            // companion object are the whole of the renderer's layout policy, and
            // they are the iOS arm's: A4 with 24 pt of margin on every side
            // (`pdf_export.rs`'s A4_W, A4_H and MARGIN). `AwPdfExporter` requires
            // all THREE of media size, resolution and margins, so all three are set
            // explicitly.
            val attributes = PrintAttributes.Builder()
                .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
                .setResolution(
                    PrintAttributes.Resolution(RESOLUTION_ID, RESOLUTION_ID, PRINT_DPI, PRINT_DPI),
                )
                // Margins are (left, top, right, bottom), all four the same because
                // the iOS arm's 24 pt inset is symmetric.
                .setMinMargins(PrintAttributes.Margins(MARGIN_MILS, MARGIN_MILS, MARGIN_MILS, MARGIN_MILS))
                .build()

            val adapter = try {
                // The job name is the note title. It reaches the document's own
                // metadata; the file on disk is at `args.path` regardless.
                web.createPrintDocumentAdapter(args.title)
            } catch (e: Exception) {
                settle(rendered = false, pages = 0, error = e.javaClass.simpleName)
                return
            }

            // A real CancellationSignal rather than null: the WebView adapter hands
            // it to the native exporter, and passing null would rely on an
            // implementation detail instead of the contract. `RenderJob.cancel` is what
            // signals it; nothing else does.
            val cancelSignal = CancellationSignal()
            cancellation = cancelSignal
            adapter.onStart()
            adapter.onLayout(
                null,
                attributes,
                cancelSignal,
                LayoutResultCallbackBridge(
                    onFinished = { _, _ ->
                        // `AwPrintDocumentAdapter.onLayout` only builds the
                        // PrintDocumentInfo; the page count is not known until the
                        // write, so it is read from the write result instead.
                        adapter.onWrite(
                            arrayOf(PageRange.ALL_PAGES),
                            pfd,
                            cancelSignal,
                            WriteResultCallbackBridge(
                                onFinished = { pages ->
                                    // The adapter answers ALL_PAGES with
                                    // `PageRange(0, pageCount - 1)`, and the range's
                                    // end is inclusive.
                                    val count = pages?.sumOf { it.end - it.start + 1 } ?: 0
                                    mainHandler.post { finish(adapter, count) }
                                },
                                onFailed = { error ->
                                    val reason = error?.toString()
                                    mainHandler.post {
                                        settle(
                                            rendered = false,
                                            pages = 0,
                                            error = if (reason.isNullOrEmpty()) "write-failed" else reason,
                                        )
                                    }
                                },
                                onCancelled = {
                                    mainHandler.post {
                                        settle(rendered = false, pages = 0, error = "write-cancelled")
                                    }
                                },
                            ),
                        )
                    },
                    onFailed = { _ ->
                        mainHandler.post {
                            settle(rendered = false, pages = 0, error = "layout-failed")
                        }
                    },
                    onCancelled = {
                        mainHandler.post {
                            settle(rendered = false, pages = 0, error = "layout-cancelled")
                        }
                    },
                ),
                null,
            )
        }

        /**
         * The lock-teardown leg: stop the write, then take the release path a
         * timeout takes. UI thread only, and only ever called on the job that is
         * still `active` — [settle] answers the pending invoke exactly once and
         * clears that field.
         */
        fun cancel() {
            // Ask the native exporter to stop BEFORE the WebView goes away: a
            // write already on the printing thread would otherwise keep reading a
            // view this call is about to destroy. `AwPdfExporter` answers with
            // `onWriteCancelled`, whose `settle` the once-guard then drops.
            try {
                cancellation?.cancel()
            } catch (e: Exception) {
                // Cancellation is advisory. The teardown below is not.
            }
            settle(rendered = false, pages = 0, error = CANCELLED)
        }

        /** The write completed: close the adapter's lifecycle, then settle. */
        private fun finish(adapter: PrintDocumentAdapter, pageCount: Int) {
            adapter.onFinish()
            if (pageCount <= 0) {
                // The native side reports 0 when the export produced nothing. A
                // "successful" call with no pages is a zero-page PDF, which is the
                // one outcome worth failing rather than presenting.
                settle(rendered = false, pages = 0, error = "no-pages")
                return
            }
            settle(rendered = true, pages = pageCount, error = null)
        }

        /**
         * Resolve exactly once and release everything. UI thread only.
         */
        private fun settle(rendered: Boolean, pages: Int, error: String?) {
            if (!settled.compareAndSet(false, true)) return
            mainHandler.removeCallbacksAndMessages(null)
            webView?.let { web ->
                // Drop this client before destroy so a load still in flight cannot
                // post a second printDocument into a destroyed WebView.
                web.webViewClient = WebViewClient()
                web.destroy()
            }
            webView = null
            cancellation = null
            // After a successful write this is a no-op: `AwPdfExporter` calls
            // `fd.detachFd()`, which marks this descriptor closed and hands the raw
            // fd to the native printing job, so `close()` returns without touching
            // a descriptor someone else now owns. On every earlier path it is what
            // stops a failed render leaving a file descriptor open per attempt.
            try {
                destination?.close()
            } catch (e: Exception) {
                // A close failure on an already-detached descriptor is expected and
                // costs nothing; the render's own verdict is already decided.
            }
            destination = null
            if (!rendered) {
                // A failure must not leave a partial (or zero-byte) .pdf where the
                // next reader expects a document: the picker would offer it and
                // every viewer would open it. The destination was created by this
                // job, so removing it takes nothing the user had.
                try {
                    file?.delete()
                } catch (e: Exception) {
                    // Nothing to recover from: the render's verdict is already set.
                }
            }
            file = null
            active = null
            invoke.resolve(outcome(rendered, pages, error))
        }
    }

    private companion object {
        /**
         * 24 pt of margin, matching `pdf_export.rs`'s iOS `MARGIN` (24 pt on an A4
         * page). `PrintAttributes` measures in mils — thousandths of an inch — so
         * this is 24/72 in = 333.33 mils, truncated to 333 (a third of a mil is
         * 0.35 um, four orders of magnitude below anything a page can show).
         */
        const val MARGIN_PT = 24
        const val MARGIN_MILS = MARGIN_PT * 1000 / 72

        /**
         * Print resolution. Text stays vector, so this decides the precision of
         * raster content and of sub-pixel positioning; 600 dpi is the lowest
         * common print-grade value and keeps a long note's PDF to a sensible size.
         */
        const val PRINT_DPI = 600
        const val RESOLUTION_ID = "myne-pdf"

        /**
         * Liveness bound for one render, not a performance target. A note is text;
         * a phone that cannot lay one out in this budget will not finish at all,
         * and the timeout is what guarantees the invoke is answered.
         */
        const val TIMEOUT_MS = 20_000L

        /**
         * One token from the closed set `outcome(…)` may carry: the vault locked
         * while this render was in flight, so the renderer is gone and there is no
         * document. Rust logs it as `pdf_export_failed reason=cancelled` and
         * presents nothing, which is the point — a lock must not end in a save
         * picker offering the note it just locked.
         */
        const val CANCELLED = "cancelled"
    }
}
