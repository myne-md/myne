// SPDX-License-Identifier: AGPL-3.0-only
//
// ⚠️ DEVICE-VERIFY-PENDING — see `RemindersPlugin.kt`.
//
// The record of what is currently registered (MYND-619, task 3).
//
// ── Why this file has to exist ──────────────────────────────────────────────
//
// **`AlarmManager` has no enumeration API.** There is no Android equivalent of
// `getPendingNotificationRequests`: an app cannot ask the platform what alarms
// it currently holds. The PRD said so in advance — "boot-restore and
// pending-listing become ours to write" — and this is the pending-listing half.
// Task 4 replays the same record after a restart, since alarms do not survive
// one.
//
// ── What it may contain ────────────────────────────────────────────────────
//
// `{ id → {at, label} }`, the same three fields that cross the seam. **No note
// identifier**: the id is opaque by construction above this layer. The label
// is the task or event name by default and an empty string when
// `reminder_show_text` is off; it is bounded by the scheduling core before it
// gets here.
//
// This is app-private plaintext (`SharedPreferences`), outside the encrypted
// vault. It is the same class of exposure `threat-model.md` §7 already records
// for pending reminders: pending **times**, their **count**, and now the
// notification text, with one honest difference worth naming in the mobile
// clause (task 9): on iOS that exposure is entirely in the OS's own store,
// whereas on Android part of it is a file Myne itself writes. The content is
// identical; the holder is not.
//
// It is **not** a new §10.3 blob family: no magic, no AEAD, no key. SYNC-6's
// promise was that reminders would not add an encrypted device-local blob
// family, and that promise is intact.

package md.myne.reminders

import android.content.Context
import org.json.JSONObject

/**
 * The device-local record of registered reminders.
 *
 * Deliberately not a cache with its own lifetime: it is written in the same
 * breath as the alarm and cleared in the same breath as the cancel, so
 * [entries] can be answered without asking the platform anything.
 */
internal class ReminderStore(context: Context) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    /** One registration: the instant and the text shown with it. */
    internal data class Entry(val at: String, val label: String)

    /** Every registration, as `{ id → {at, label} }`. */
    fun entries(): Map<String, Entry> {
        val out = HashMap<String, Entry>()
        for ((key, value) in prefs.all) {
            // Anything that is not a string pair is not something this wrote —
            // skip rather than crash, so one bad row cannot take out the listing
            // that the whole reconciliation pass depends on.
            if (value !is String) continue
            out[key] = decode(value)
        }
        return out
    }

    /** `commit()`, not `apply()`: the alarm is registered immediately after, and
     *  a process death between the two would leave an alarm nothing knows how to
     *  cancel — an orphan notification with no way to withdraw it. */
    @Suppress("ApplySharedPref")
    fun put(id: String, at: String, label: String) {
        prefs.edit().putString(id, encode(at, label)).commit()
    }

    @Suppress("ApplySharedPref")
    fun remove(id: String) {
        prefs.edit().remove(id).commit()
    }

    @Suppress("ApplySharedPref")
    fun clear() {
        prefs.edit().clear().commit()
    }

    /**
     * A bare instant written by the previous version still reads as
     * `{at, label:""}`.
     *
     * Without this an update mid-window would read every existing record as
     * unreadable, drop it, and leave the alarms registered with nothing able to
     * cancel them.
     */
    private fun decode(raw: String): Entry {
        if (!raw.trimStart().startsWith("{")) return Entry(raw, "")
        return try {
            val objectValue = JSONObject(raw)
            Entry(objectValue.getString("at"), objectValue.optString("label", ""))
        } catch (_: Exception) {
            // A row this version cannot read is reported as no text rather than
            // dropped, which is the safer of the two failures.
            Entry(raw, "")
        }
    }

    private fun encode(at: String, label: String): String =
        JSONObject().put("at", at).put("label", label).toString()

    private companion object {
        // Distinct from every other device-local prefs file (the share-import
        // wrap key lives in `md.myne.shareimport`) so the two can never collide.
        const val PREFS_NAME = "md.myne.reminders"
    }
}
