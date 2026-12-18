// SPDX-License-Identifier: AGPL-3.0-only
//
// The `PrintDocumentAdapter` result callbacks are abstract classes whose
// constructors are package-private (`@hide`) in `android.print`, so a subclass
// compiled from any other package is refused at compile time. These bridges sit
// in that package on purpose: a source-level placement, not reflection, and the
// same shape a shipped Tauri PDF plugin uses. They are the only thing here that
// needs the package; the plugin drives them from `md.myne.pdfexport`.

package android.print

class LayoutResultCallbackBridge(
    private val onFinished: (PrintDocumentInfo?, Boolean) -> Unit,
    private val onFailed: (CharSequence?) -> Unit,
    private val onCancelled: () -> Unit,
) : PrintDocumentAdapter.LayoutResultCallback() {
    override fun onLayoutFinished(info: PrintDocumentInfo?, changed: Boolean) = onFinished(info, changed)
    override fun onLayoutFailed(error: CharSequence?) = onFailed(error)
    override fun onLayoutCancelled() = onCancelled()
}

class WriteResultCallbackBridge(
    private val onFinished: (Array<out PageRange>?) -> Unit,
    private val onFailed: (CharSequence?) -> Unit,
    private val onCancelled: () -> Unit,
) : PrintDocumentAdapter.WriteResultCallback() {
    override fun onWriteFinished(pages: Array<out PageRange>?) = onFinished(pages)
    override fun onWriteFailed(error: CharSequence?) = onFailed(error)
    override fun onWriteCancelled() = onCancelled()
}
