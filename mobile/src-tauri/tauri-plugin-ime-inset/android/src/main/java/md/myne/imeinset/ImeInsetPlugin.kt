// SPDX-License-Identifier: AGPL-3.0-only
//
// Android half of the mobile viewport's IME bridge (`myne-md/myne#123` H1).
//
// Under targetSdk 36 on Android 15+ the window is edge-to-edge, so the system
// does not resize it for the on-screen keyboard and the WebView keeps the full
// screen height while the keyboard covers the bottom of it. That is how the
// 2026-12-03 QA pilot came to measure an Undo bar at y 2283-2399 on a 2400 px
// screen with the keyboard starting at y 1490: laid out where nothing can see
// or tap it.
//
// This class reads the IME inset and hands it to Rust, which re-emits it as the
// app-global `ime-inset` event. It is loaded reflectively by the Tauri
// PluginManager (consumer-rules.pro keeps it through R8) and is reachable ONLY
// from the Rust backend — no WebView-facing command, no ACL surface.
//
// Nothing here touches FLAG_SECURE or the screen-guard plugin: the QA test
// build patches that class, not this one.

package md.myne.imeinset

import android.app.Activity
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class SetEventHandlerArgs {
    lateinit var handler: Channel
}

@TauriPlugin
class ImeInsetPlugin(private val activity: Activity) : Plugin(activity) {

    private var handler: Channel? = null

    // -1 is "nothing reported yet", so a keyboard that is already up when the
    // listener is installed still reports (0.0 would suppress the first event
    // for a closed keyboard, which is correct but indistinguishable from unset).
    private var lastInsetDp: Double = -1.0

    override fun load(webView: WebView) {
        super.load(webView)
        activity.runOnUiThread {
            val decor = activity.window.decorView
            // An OnApplyWindowInsetsListener REPLACES the one the activity would
            // otherwise run, so the read has to hand the insets back to the
            // decor's own dispatch: returning them unchanged only marks them
            // unconsumed and every view below the decor stops receiving them.
            ViewCompat.setOnApplyWindowInsetsListener(decor) { view, insets ->
                report(insets)
                ViewCompat.onApplyWindowInsets(view, insets)
            }
            // Insets are dispatched once at attach and again on every keyboard
            // transition, but the listener is installed after the first
            // dispatch, so ask for one now rather than waiting for a resize.
            ViewCompat.requestApplyInsets(decor)
        }
    }

    /** Emit the IME inset, in dp, when it CHANGED. */
    private fun report(insets: WindowInsetsCompat) {
        val imePx = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
        val density = activity.resources.displayMetrics.density
        if (density <= 0f) return
        val imeDp = imePx.toDouble() / density.toDouble()
        if (imeDp == lastInsetDp) return
        lastInsetDp = imeDp
        val payload = JSObject()
        payload.put("inset", imeDp)
        handler?.send(payload)
    }

    // Called once by the Rust half from `setup` with the channel it bridges to
    // the `ime-inset` event. Stores only; resolving here keeps setup non-blocking.
    @Command
    fun setEventHandler(invoke: Invoke) {
        handler = invoke.parseArgs(SetEventHandlerArgs::class.java).handler
        invoke.resolve()
    }
}
