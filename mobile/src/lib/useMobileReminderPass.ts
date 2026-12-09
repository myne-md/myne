// The phone's reminder pass, actually running (myne-md/myne#1037).
//
// Until this hook existed, `reminderPass.ts` was written, tested and called by
// nothing: on a phone no reminder fired, for a task or for an event. The file said so
// in its own comments, and so did the settings sheet.
//
// What the pass needs is a CALLER and four triggers, and that is the whole of this
// module:
//
// 1. **on unlock** — the vault just became readable, so the schedule can be rebuilt;
// 2. **on resume** — a phone is backgrounded for days, and the OS may have dropped
//    registrations it no longer wants to hold;
// 3. **on a change** — a task ticked or an event moved must move its reminder too;
// 4. **on a slow tick** — while the app is open, so a reminder that falls inside the
//    window during a long session is still registered.
//
// One rule keeps the OS honest across all four: the pass is RECONCILING, not additive.
// Running it twice is a no-op, and running it after a deletion withdraws what was
// registered, which is why there is no `cancel` call anywhere in this file.
//
// What crosses into the OS is `{ id, at, label }`: the label is the task or event
// name by default and empty when this device turned `reminder_show_text` off. The
// notification body stays owned by the native side (`threat-model.md` §7).

import { useEffect, useRef, useState } from "react";
import type { CalendarRow } from "@myne/vault-indices";
import { resolveDayAnchor } from "@myne/dialect/event";
import { formatLocalDate } from "./localDateTime";
import { REMINDER_MAX_PENDING, hasPendingReminders, runBoundedReminderPass } from "./reminderPass";
import { createReminderNotifier, createReminderPermissionApi, remindersReachTheOs } from "./reminders";
import { vaultIndicesCalendarRange } from "./calendar";
import { usePrefs } from "./use-prefs";
import { resolveDefaultZone } from "./prefs";
import { deviceZone } from "@myne/time-zones";
import { TASK_WRITE_EVENT, useVaultTasks } from "./tasks";

/** How long the app may sit open before the schedule is rebuilt once more. */
const TICK_MINUTES = 15;

/**
 * Whether this app run has already asked for the notification permission.
 *
 * Module scope, not a ref: the editor remounts on every lock and unlock, and a
 * per-mount flag asks again each time, which is the shape that turns a prompt into
 * noise the user dismisses without reading. The comment said "once per app run" while
 * the code did once per mount, and the test that was supposed to catch it asserted a
 * range wide enough to admit both (`toBeLessThanOrEqual(2)`).
 *
 * The ask is NOT part of opening the app: it fires when a pass finds a reminder it
 * is about to register, never on the mount pass. It used to fire at the top of the
 * first pass — the unlock — so the platform dialog met the user the second the
 * vault opened, about reminders the device did not have yet (`reminders_enabled`
 * defaults on, so that pass always ran). HIG: avoid requesting permission at launch.
 */
let askedForPermission = false;

/**
 * Forget that the permission was asked, for a test that mounts the hook more than
 * once in one process.
 *
 * Exported rather than reached through `vi.resetModules`, which would re-import the
 * notifier and the scheduler too and make the test's mocks a second thing under test.
 */
export function resetPermissionAsk(): void {
  askedForPermission = false;
}

/** The window the pass needs: today, plus the horizon it schedules within. */
function windowFor(now: Date, horizonDays: number): { start: string; end: string } {
  const end = new Date(now.getTime() + horizonDays * 86_400_000);
  return { start: formatLocalDate(now), end: formatLocalDate(end) };
}

/** The reminders the calendar contributes, in the shape the pass consumes. */
function eventSourcesFrom(rows: readonly CalendarRow[]): {
  noteId: string;
  start: string;
  startUtc: number | null;
  allDay: boolean;
  occurrenceDate: string | null;
  remind: string | null;
  title: string | null;
}[] {
  return rows
    .filter((row) => row.remind !== null && row.remind !== "")
    .map((row) => ({
      noteId: row.noteId,
      start: row.start,
      startUtc: row.startUtc ?? null,
      allDay: row.allDay,
      occurrenceDate: row.occurrenceDate ?? row.start.slice(0, 10),
      remind: row.remind,
      title: row.title ?? null,
    }));
}

/**
 * Run the reminder pass from the app's own lifecycle.
 *
 * Returns the last result so a diagnostics screen can say what happened; the app does
 * not need it to function, and nothing here throws, because a reminder that fails to
 * register must not stop a vault from opening.
 */
export function useMobileReminderPass(): { scheduled: number; cancelled: number; failed: number } | null {
  const { prefs } = usePrefs();
  const enabled = prefs.reminders_enabled;
  const horizonDays = prefs.reminder_horizon_days ?? 7;
  const showText = prefs.reminder_show_text;
  const windowZone = prefs.timezone ?? (deviceZone() || "UTC");
  const legacyZone = resolveDefaultZone(prefs.calendar_settings ?? {});
  const { tasks } = useVaultTasks();
  const [result, setResult] = useState<{ scheduled: number; cancelled: number; failed: number } | null>(null);

  // The task list is a NEW array on every render, so it cannot be an effect
  // dependency: doing that re-ran the whole pass (two IPC reads and up to sixty-four
  // registrations) on every keystroke-driven render of the editor. The effect keys on
  // the SETTINGS instead, and a change to the data arrives through the write event
  // below, which is the signal that actually means "a task moved".
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  useEffect(() => {
    if (!enabled || !remindersReachTheOs()) return;
    let cancelled = false;
    const notifier = createReminderNotifier();

    const run = async (reason: "mount" | "resume" | "write" | "tick") => {
      const now = new Date();
      const { start, end } = windowFor(now, horizonDays);
      let rows: readonly CalendarRow[] = [];
      try {
        const answer = await vaultIndicesCalendarRange(start, end, true, windowZone, legacyZone);
        // An answer that carries no `rows` array is a host that did not answer the
        // question, and it is NOT an empty window: an empty list is what cancels
        // every registered event reminder, which is the failure the catch below
        // exists to prevent. So it takes the same path as a refused read.
        if (!Array.isArray(answer?.rows)) throw new Error("calendar range answered without rows");
        rows = answer.rows;
      } catch {
        // A failed read means the EVENT half of this pass is SKIPPED, not empty. The
        // pass is reconciling, so an empty list cancels every registered event
        // reminder, and a vault that was momentarily locked would then withdraw
        // reminders that were correct. The task half still runs, because the two
        // sources fail independently.
        if (!cancelled) setResult({ scheduled: 0, cancelled: 0, failed: 0 });
        return;
      }
      if (cancelled) return;

      const eventSources = eventSourcesFrom(rows);
      const dayAnchor = resolveDayAnchor(prefs.calendar_settings?.day_reminder_anchor);

      // The permission, asked only where it can explain itself (see
      // `askedForPermission`): on a pass that has a reminder to register, and never
      // on the mount pass, which is the unlock. A device with no reminder is never
      // asked at all. A refusal leaves the pass running and simply achieves nothing,
      // which is the same outcome as scheduling into a denied permission, minus the
      // lie.
      if (!askedForPermission && reason !== "mount") {
        let worthAsking = false;
        try {
          worthAsking = hasPendingReminders(
            { tasks: tasksRef.current, events: eventSources, dayAnchor, showText },
            () => new Date(),
            horizonDays,
          );
        } catch {
          // A source that cannot be read has nothing to ask about.
        }
        if (worthAsking) {
          askedForPermission = true;
          try {
            const api = createReminderPermissionApi();
            const status = await api.status();
            // `not-determined` is iOS/Android's "never asked"; a granted or denied
            // state is a decision the user already made, and re-asking is how a prompt
            // becomes noise. `unavailable` means the platform has no notification model
            // at all.
            if (status === "not-determined") await api.request();
          } catch {
            // A platform with no permission model needs no prompt.
          }
        }
      }

      const outcome = await runBoundedReminderPass({
        tasks: tasksRef.current,
        events: eventSources,
        // Through the shared resolver, not the raw value: `calendar_settings` is a
        // SHARED pref, so a device can receive a value its own setter never validated,
        // and `targetEventReminders` interpolates whatever it is given. A bad value
        // used to produce `Invalid Date` and silently drop every all-day reminder.
        dayAnchor,
        notifier,
        clock: () => new Date(),
        horizonDays,
        showText,
        max: REMINDER_MAX_PENDING,
      });
      if (!cancelled) setResult(outcome);
    };

    void run("mount");

    // Resume is the trigger that matters on a phone: the app can sit in the background
    // for a week, and the platform may have pruned registrations in the meantime.
    const onVisible = () => {
      if (document.visibilityState === "visible") void run("resume");
    };
    document.addEventListener("visibilitychange", onVisible);
    // A ticked task or an edited event is the change that must move a reminder, and
    // every write funnels through this one event on both clients.
    const onTaskWrite = () => void run("write");
    window.addEventListener(TASK_WRITE_EVENT, onTaskWrite);
    const tick = setInterval(() => {
      if (document.visibilityState === "visible") void run("tick");
    }, TICK_MINUTES * 60_000);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(TASK_WRITE_EVENT, onTaskWrite);
      clearInterval(tick);
    };
  }, [enabled, horizonDays, showText, prefs.calendar_settings?.day_reminder_anchor, windowZone, legacyZone]);

  return result;
}
