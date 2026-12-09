// The reminder scheduling decision core (MYND-618, task 3).
//
// A **pure** function from (task list, clock, horizon) to the set of reminders
// that should currently be registered, plus the diff against what is registered.
// The OS notifier is injected, following the existing scheduler-dependencies
// shape, so this is fully testable without any platform at all.
//
// That matters more here than usual: **delivery itself cannot be driven by the
// test harness.** Whether the operating system actually fires a registration
// while Myne is closed is a manual measurement, so every property that CAN be
// tested has to be tested here, or it is not tested anywhere.
//
// IDEMPOTENT BY CONSTRUCTION. The pass computes the target set and reconciles;
// running it twice produces no second-time change, because the second run's
// diff against the now-current state is empty. A rebuilt or missing index
// therefore cannot orphan platform state: the next pass cancels whatever is
// registered and no longer wanted, whatever put it there.
//
// THE HORIZON IS SHORT ON PURPOSE. Pending reminder times leave the AEAD
// envelope and sit in OS-owned plaintext (`threat-model.md` §7), so the fewer
// that are registered at a time, the less is exposed. It is a privacy bound
// first and a resource bound second.

import { parseReminderLead } from "@myne/dialect/event";
import { displayTaskText } from "../notes/taskDisplayText";
import type { VaultTask } from "../notes/taskIndex";

// Re-exported so a consumer of this module needs only this module. Mobile
// reaches it through the `@myne/reminder-schedule` alias (MYND-619 task 5) and
// would otherwise have to name a relative path out of its own repository to
// spell the input type of the functions below.
export type { VaultTask };

/** How far ahead reminders are registered with the OS. */
export const REMINDER_HORIZON_DAYS = 7;

/**
 * The horizons a user may choose between, shortest first (myne#508).
 *
 * Lives here rather than in either settings panel for the reason myne#52
 * recorded against this exact feature: the two clients derived the horizon's
 * end date apart and drifted, so the same vault told two devices two different
 * dates. An option SET is the same hazard one step earlier. A picker offering
 * 1/7/14/30 on one client and 1/7/30 on the other is a preference whose meaning
 * depends on which device last wrote it, and because the horizon is
 * device-local (`prefs_classification.rs`, `PrefClass::DeviceLocal`) nothing
 * ever reconciles the disagreement.
 *
 * **Days, not labels.** An earlier draft paired each day with an i18n key,
 * which put presentation in a module whose header calls it a pure decision core
 * and cost five catalog keys in each of 32 locales to say "7d". Both clients
 * render these through `Intl.NumberFormat`'s `unit` style instead, which is one
 * line each and cannot drift between them, because the shared implementation is
 * the platform's rather than ours.
 *
 * **Four, not five.** `docs/design/README.md` ("Which picker") puts `Segmented`
 * at 2-4 options and `Select` at 5-12, so a fifth entry would have forced the
 * desktop into a dropdown while mobile kept a segmented control: two shapes for
 * one setting, decided by an option nobody asked for.
 *
 * **The default is the CEILING, and every other choice is shorter.** The issue
 * asked for a way to TIGHTEN this bound, and `threat-model.md` §7 accepts the
 * reminder leak on four axes of which the first is "the horizon is short (only
 * reminders within it are ever registered)". A draft of this offered 14 and 30,
 * which would have quadrupled the window whose shortness is the mitigation, in
 * a change whose whole purpose was the opposite direction, and would have made
 * that sentence describe a bound the code no longer enforced. Offering only
 * shorter horizons keeps §7 true as written. Whether Myne should ever offer a
 * LONGER one is a threat-model amendment and a decision the owner makes, not
 * something a bug fix decides on the way past.
 *
 * {@link REMINDER_HORIZON_DAYS} is a member, and `reminderSchedule.test.ts`
 * holds it to that: a default absent from the picker leaves a never-set vault
 * rendering no selected segment at all.
 */
export const REMINDER_HORIZON_CHOICES = [1, 3, 5, 7] as const;

/**
 * The horizon actually in force: the stored value clamped, or the default.
 *
 * **The clamp is the bound, and before myne#508 nothing needed one.**
 * `runReminderPass`'s `horizonDays: number = REMINDER_HORIZON_DAYS` default
 * pinned the horizon at seven whatever `vault.prefs` held, because no caller
 * ever passed one. That default was the only thing enforcing §7's "short
 * horizon" axis, and threading the preference through removes it. The offered
 * SET bounds the picker; it does not bound the preference, which
 * `core/src/plugins/prefs/commands.rs` stores verbatim and deliberately does
 * not clamp (clamping there would disagree with whatever the settings UI had
 * shown).
 *
 * So the bound lives here, and `horizonEndDate` applies it rather than trusting
 * its caller to have done so. That matters because every horizon-taking
 * function below still carries `horizonDays: number = REMINDER_HORIZON_DAYS`,
 * which is an opt-in bound: a caller passing a raw stored value opts out by
 * omission, and mobile's pass is documented as the next thing to pass one.
 * Clamping at the derivation both the date line and the cutoff go through is
 * what makes it a bound rather than a convention. Two values it has to survive, neither of them hypothetical: a
 * stored `0`, which `??` passes through unchanged and which would render
 * "registered through yesterday" while registering nothing at all, and a value
 * from a future build or a hand-edited blob that is larger than anything this
 * one offers.
 *
 * `null` is not one of them. It is a legitimate persisted state meaning "never
 * chosen", and it resolves to the default.
 *
 * **It clamps into the RANGE, not onto the offered SET.** A stored `4` stays
 * `4`: the scheduler has to honour the horizon actually in force, and snapping
 * it onto a neighbouring choice would make the pass register a window the user
 * never asked for. What that costs is a picker with no segment selected, which
 * is what both clients show for a value they do not offer, and it is the honest
 * readout rather than a rounded one. Only a hand-edited blob or a build with a
 * different choice set can produce one, since the two pickers are the only
 * writers.
 */
export function resolveHorizonDays(stored: number | null): number {
  // `Number.isFinite` first, because the clamp cannot catch `NaN`:
  // `Math.max(NaN, 1)` and `Math.min(NaN, 7)` are both `NaN`, and a `NaN`
  // horizon builds the cutoff string `"NaN-NaN-NaNT23:59"`, which every real
  // instant sorts BELOW. The bound would then disappear in the widest possible
  // direction, on a function whose whole job is to survive a hand-edited blob.
  if (stored === null || !Number.isFinite(stored)) return REMINDER_HORIZON_DAYS;
  return Math.min(Math.max(Math.trunc(stored), 1), REMINDER_HORIZON_DAYS);
}

/** One reminder as the OS holds it. */
export type PendingReminder = {
  /**
   * Stable identity, derived from the task's location rather than its text, so
   * editing a task's wording does not orphan its registration.
   */
  readonly id: string;
  /** Local wall-clock instant, or `""` when the host did not echo one (see `unchanged`). */
  readonly at: string;
  /** The notification text, or `""` for none. Bounded by {@link REMINDER_LABEL_MAX_CHARS}. */
  readonly label: string;
};

// An empty `pending.at` means the host did not echo the instant, so it is not compared;
// the label always is, so the tolerance is for an ABSENT answer and never a stale one.
function unchanged(pending: PendingReminder, target: PendingReminder): boolean {
  return pending.label === target.label && (pending.at === "" || pending.at === target.at);
}

/**
 * What the OS is asked to show. The label is vault content in OS-owned plaintext
 * (`threat-model.md` §7), so it never outruns {@link REMINDER_LABEL_MAX_CHARS} and the
 * `reminder_show_text` pref empties it.
 */
export type ReminderPayload = {
  readonly id: string;
  readonly at: string;
  readonly label: string;
};

/** The injected OS surface. Every method may fail; none may throw upward. */
export type ReminderNotifier = {
  /** Currently registered reminders, as the OS reports them. */
  listPending: () => Promise<readonly PendingReminder[]>;
  schedule: (payload: ReminderPayload) => Promise<void>;
  cancel: (id: string) => Promise<void>;
};

/** Injected clock. This module never reads the wall clock itself. */
export type ReminderClock = () => Date;

/**
 * The label stored in OS plaintext, bounded like the horizon is.
 *
 * Whitespace runs collapse to one space and the result is cut at the bound. No
 * ellipsis is appended: the bound is a silent cut, not a new character in the
 * OS store.
 */
export const REMINDER_LABEL_MAX_CHARS = 120;

/** Collapse whitespace, trim, and clamp to {@link REMINDER_LABEL_MAX_CHARS}. */
export function clampReminderLabel(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim().slice(0, REMINDER_LABEL_MAX_CHARS);
}

/** Identity of a task's reminder: its note plus its line, never its text. */
export function reminderId(task: VaultTask): string {
  return `myne.reminder.${task.noteId}.${task.lineIndex ?? "note"}`;
}

/** `YYYY-MM-DDTHH:MM` from a stored instant, defaulting a missing time to 09:00. */
function instantOf(raw: string): string {
  const [date, time] = raw.split(/[ T]/);
  // A date with no time means "that day"; 09:00 local is the only defensible
  // default — midnight would fire while the user is asleep, and a
  // notification nobody sees is the same as no notification.
  return `${date}T${(time ?? "09:00").slice(0, 5)}`;
}

/** `Date` → the same `YYYY-MM-DDTHH:MM` local shape, for comparison. */
function localStamp(at: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}T${p(at.getHours())}:${p(at.getMinutes())}`;
}

/**
 * `YYYY-MM-DDTHH:MM` → a `Date` in the **local** zone.
 *
 * Local is the only reading that agrees with how the reminder was written: a
 * stored instant is a wall-clock time carrying no offset (`markdown-dialect.md`
 * §3.8 — an offset-bearing value does not type at all), so 09:00 means 09:00
 * where the user is. Built from explicit fields rather than `new Date(string)`,
 * whose treatment of a bare `T`-form has changed across engines and versions.
 *
 * Exported because both consumers that need it — the scheduler's sleep
 * computation and the in-app notifier's timer — would otherwise each carry
 * their own copy, and two parsers that disagree by an hour is a bug nobody
 * would look for.
 */
export function parseLocalInstant(at: string): Date {
  const [date, time] = at.split("T");
  const [y, m, d] = (date ?? "").split("-").map(Number);
  const [hh, mm] = (time ?? "").split(":").map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1, hh ?? 0, mm ?? 0);
}

/**
 * An event note as the reminder pass sees it.
 *
 * The pass reads events through the SAME range query the calendar pane, the mobile
 * screen and the agent tool use (`vault_indices_calendar_range`), so an event's
 * reminder cannot disagree with the event. This type is that row's shape, narrowed
 * to the four fields a registration needs: a row with no `remind` registers
 * nothing, which is what makes the field the switch.
 */
export type EventReminderSource = {
  readonly noteId: string;
  /** The occurrence's start in the emitted form (`§3.10.2`). */
  readonly start: string;
  /**
   * The absolute start instant in epoch milliseconds, or `null` on an all-day row
   * and on a row from an older host. A timed reminder counts back from THIS, so it
   * does not depend on which device reads the wall-clock string.
   */
  readonly startUtc?: number | null;
  readonly allDay: boolean;
  /** `YYYY-MM-DD` of this occurrence, so each appearance has its own identity. */
  readonly occurrenceDate?: string | null;
  /** The raw lead (`30m`, `2h`, `1d`), as the file holds it. */
  readonly remind?: string | null;
  /** The event's title, or `null`. The core decides whether to put it in a label. */
  readonly title: string | null;
};

/** Everything the pass schedules, in one value, so a caller cannot forget a source. */
export type ReminderSources = {
  readonly tasks: readonly VaultTask[];
  readonly events: readonly EventReminderSource[];
  /** The device-local `reminder_show_text` pref; `false` empties every label. */
  readonly showText: boolean;
  /**
   * The wall-clock anchor an ALL-DAY event's reminder uses
   * (`calendar.day_reminder_anchor`, default 09:00).
   *
   * Read as a preference rather than as a constant: an all-day event has no hour
   * in the file, so somebody has to choose one, and midnight would fire while the
   * user is asleep.
   */
  readonly dayAnchor?: string;
};

/** Identity of an occurrence's reminder: its series note plus the occurrence's date. */
export function eventReminderId(event: EventReminderSource): string {
  const day = event.occurrenceDate ?? event.start.slice(0, 10);
  return `myne.reminder.event.${event.noteId}.${day}`;
}

/** `at` minus `minutes`, through the module's one local-stamp parser. */
function minusMinutes(at: string, minutes: number): string {
  return localStamp(new Date(parseLocalInstant(at).getTime() - minutes * 60_000));
}

/**
 * The reminders event notes should have registered right now.
 *
 * The lead is subtracted from the occurrence's start, so a moved event carries its
 * reminder with it: the id is stable per occurrence and `diffReminders` cancels and
 * re-registers an id whose `at` moved.
 *
 * **A lead beyond the horizon registers nothing**, and that falls out of the window
 * rather than needing a rule: 30 days before an event that is two hours away is 30
 * days in the past, and the past is not scheduled. The authoring surface is where
 * the refusal is stated (`CalendarEventForm`'s horizon line), because a scheduler
 * that silently declined a reminder the user typed would be the worse failure.
 */
export function targetEventReminders(
  events: readonly EventReminderSource[],
  now: Date,
  showText: boolean,
  horizonDays: number = REMINDER_HORIZON_DAYS,
  dayAnchor: string = CALENDAR_DAY_ANCHOR_DEFAULT,
): PendingReminder[] {
  const from = localStamp(now);
  const to = `${horizonEndDate(now, horizonDays)}T23:59`;
  const out: PendingReminder[] = [];
  // `?? []`: a caller that omits the source must not take the whole pass down with
  // it. The TYPE makes it required; this keeps a JavaScript caller from arming
  // nothing at all instead of arming the tasks.
  for (const event of events ?? []) {
    const lead = event.remind ?? null;
    if (lead === null || lead === "") continue;
    const parsed = parseReminderLead(lead);
    if (parsed === null) continue;
    let at: string;
    if (
      !event.allDay &&
      event.startUtc !== undefined &&
      event.startUtc !== null &&
      Number.isFinite(event.startUtc)
    ) {
      // The host already resolved the event's own zone, including the legacy shape.
      // Convert the absolute instant to this device's wall clock for the OS payload;
      // inventing a zone here would be a second answer to the same question.
      at = localStamp(new Date(event.startUtc - parsed.minutes * 60_000));
    } else {
      const base = event.allDay
        ? `${event.occurrenceDate ?? event.start.slice(0, 10)}T${dayAnchor.slice(0, 5)}`
        : instantOf(event.start);
      at = minusMinutes(base, parsed.minutes);
    }
    if (!withinWindow(at, from, to)) continue;
    out.push({ id: eventReminderId(event), at, label: showText ? clampReminderLabel(event.title) : "" });
  }
  out.sort((a, b) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1));
  return out;
}

/** The task's display text: a line task through the reader's view, a note task by its title. */
function taskLabel(task: VaultTask): string {
  return task.lineIndex === null ? (task.noteTitle ?? "") : displayTaskText(task.rawLine);
}

/** The anchor an all-day event's reminder uses when the user never chose one. */
export const CALENDAR_DAY_ANCHOR_DEFAULT = "09:00";

/**
 * Whether an instant is inside the registration window.
 *
 * One implementation for both sources: `at == from` is INSIDE (a stamp is
 * minute-resolution, so an instant equal to now is due this minute), and the
 * reasoning for that boundary is in `targetReminders`'s comment.
 */
function withinWindow(at: string, from: string, to: string): boolean {
  return !(at < from || at > to);
}

/**
 * Every reminder the vault should hold right now: line-tasks and event notes.
 *
 * Tasks and events are separate SOURCES with separate identities rather than one
 * merged list, because they are separate record kinds: a task's reminder belongs to
 * a line, an event's to an occurrence. What they share is everything that matters
 * here: the window, the horizon and one label rule.
 */
export function targetRemindersFor(
  sources: ReminderSources,
  now: Date,
  horizonDays: number = REMINDER_HORIZON_DAYS,
): PendingReminder[] {
  const tasks = targetReminders(sources.tasks, now, sources.showText, horizonDays);
  const events = targetEventReminders(
    sources.events,
    now,
    sources.showText,
    horizonDays,
    sources.dayAnchor,
  );
  if (events.length === 0) return tasks;
  const out = [...tasks, ...events];
  out.sort((a, b) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1));
  return out;
}

/**
 * The reminders that SHOULD be registered right now.
 *
 * Excluded, each for its own reason:
 *   - **completed tasks** — the work is done; a reminder would be noise;
 *   - **tasks with no `remind`** — a due date is not a request to be nudged,
 *     and treating it as one would notify a user who never asked. Tested
 *     `== null`, not `=== undefined`: the `MYI1` row serializes `Option<String>`
 *     as `null`, and this module is reached by clients that hand their fetch's
 *     rows straight in, so a strict-undefined check lets a `null` through to
 *     `instantOf`'s `raw.split(…)` — a throw inside a background pass, which
 *     surfaces as an unhandled rejection rather than as anything a user sees;
 *   - **instants in the past** — the moment has gone; firing late is worse
 *     than not firing, because it reads as the reminder being wrong;
 *   - **instants beyond the horizon** — see the privacy bound above.
 */
/**
 * The LAST local calendar day the horizon covers, as `YYYY-MM-DD` (#52).
 *
 * Lives next to {@link REMINDER_HORIZON_DAYS} and next to the cutoff it
 * describes, because the two drifted the moment they lived apart: this client
 * rendered `today + (N - 1)` and the mobile one rendered `today + N`, so the
 * same vault told two devices two different dates and one of them was a day
 * later than any reminder the scheduler would actually register.
 *
 * `N - 1` because the horizon is INCLUSIVE of today: a 7-day horizon covers
 * today plus the next six days. `targetReminders` cuts off at the END of this
 * day, so the sentence this produces and the set the pass registers are the
 * same claim. They were not until myne#508: the cutoff was a rolling
 * `now + N × 86_400_000`, which admits instants up to N×24h out, so at N=1 the
 * line said "today" while the pass registered into tomorrow. Nothing caught it
 * because the parity tests pinned the two clients' DISPLAY derivations against
 * each other and never the display against the registration set.
 *
 * Local calendar arithmetic on purpose — a UTC-based shift would name the wrong
 * day for anyone far enough east or west, on a line whose entire job is being
 * checkable against a calendar.
 */
export function horizonEndDate(
  today: Date,
  horizonDays: number = REMINDER_HORIZON_DAYS,
): string {
  const end = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() + resolveHorizonDays(horizonDays) - 1,
  );
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${end.getFullYear()}-${p(end.getMonth() + 1)}-${p(end.getDate())}`;
}

export function targetReminders(
  tasks: readonly VaultTask[],
  now: Date,
  showText: boolean,
  horizonDays: number = REMINDER_HORIZON_DAYS,
): PendingReminder[] {
  const from = localStamp(now);
  // The END of the last day the horizon covers, which is the day
  // `horizonEndDate` names, and which clamps through `resolveHorizonDays` on
  // the way. A rolling `now + N × 86_400_000` cutoff is what this used to be,
  // and it admitted instants a day past the date the settings line stated
  // (myne#508). `23:59` rather than the next midnight because the comparison is
  // on the `YYYY-MM-DDTHH:MM` string and a reminder is stored to the minute.
  const to = `${horizonEndDate(now, horizonDays)}T23:59`;
  // At horizon 1, during the final minute of a local day, `from` and `to` are
  // the same string. The window is one minute wide rather than empty, and that
  // is load-bearing rather than a detail.
  //
  // **The lower bound is `at < from`, not `at <= from`, and the `<=` form lost a
  // reminder outright.** At horizon 1 an instant at exactly midnight is excluded
  // by `at > to` on the previous day (`to` is that day's `23:59`) and, one pass
  // later, by `at <= from` on the day it belongs to, because a pass re-runs
  // within 60 s so the first pass of the new day sees `from` equal to the
  // instant. It was in the target set on neither side of midnight and no timer
  // was ever armed for it. Horizons of 2 and up recover, because the window
  // rolls a full day before the instant arrives; horizon 1 has no recovery day,
  // and horizon 1 is both the shortest offered value and the one
  // `threat-model.md` § 7's short-horizon axis steers a privacy-motivated
  // user toward.
  //
  // Admitting `at == from` is also the right behaviour on its own terms: the
  // stamp is minute-resolution, so an instant equal to `from` is due THIS
  // minute, and registering it fires it now rather than dropping it. An instant
  // strictly before `from` is past and still skipped.
  //
  // What remains at the boundary is one minute of churn rather than a loss: the
  // pass cancels what it holds and re-registers after midnight. Harmless on the
  // in-app tier, where the notifier's own timers are already armed, and worth
  // knowing on the OS tier both clients are one wiring change from. Pinned in
  // `reminderSchedule.test.ts`, including the midnight instant, whose earlier
  // pinned case used 09:00 and so sidestepped the boundary exactly.

  const out: PendingReminder[] = [];
  for (const task of tasks) {
    if (task.completed) continue;
    if (task.remind == null) continue;
    const at = instantOf(task.remind);
    if (at < from || at > to) continue;
    out.push({ id: reminderId(task), at, label: showText ? clampReminderLabel(taskLabel(task)) : "" });
  }
  // Sorted so two runs over the same input produce byte-identical output — a
  // diff that depended on iteration order would report spurious churn.
  out.sort((a, b) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1));
  return out;
}

/** What a reconcile pass would do. Computed, so it can be asserted directly. */
export type ReminderDiff = {
  readonly schedule: readonly PendingReminder[];
  readonly cancel: readonly string[];
};

/**
 * The diff from `current` to `target`.
 *
 * A reminder whose **time or label changed** appears in both halves, cancel
 * then reschedule, because no OS surface here offers an atomic move and
 * pretending otherwise would leave the old time or the old name registered.
 */
export function diffReminders(
  current: readonly PendingReminder[],
  target: readonly PendingReminder[],
): ReminderDiff {
  const currentById = new Map(current.map((r) => [r.id, r]));
  const targetById = new Map(target.map((r) => [r.id, r]));

  const schedule = target.filter((r) => {
    const held = currentById.get(r.id);
    return held === undefined || !unchanged(held, r);
  });
  const cancel = current
    .filter((r) => {
      const wanted = targetById.get(r.id);
      return wanted === undefined || !unchanged(r, wanted);
    })
    .map((r) => r.id);
  return { schedule, cancel };
}

/** The outcome of a pass. Failures are counted, never thrown. */
export type ReminderPassResult = {
  readonly scheduled: number;
  readonly cancelled: number;
  /** Operations the notifier refused. A pass with failures is still a pass. */
  readonly failed: number;
};

/**
 * Reconcile the OS registration set against the task list.
 *
 * **Never throws.** A notifier that fails — permission revoked, platform
 * unavailable, a transient error — must not take down the caller, because this
 * runs from an unlock hook and a periodic tick where an exception would surface
 * as a crash for a feature the user may not even have enabled. Failures are
 * counted and the pass continues; the next pass retries by construction, since
 * the target set is recomputed from scratch every time.
 */
export async function runReminderPass(
  tasks: readonly VaultTask[],
  notifier: ReminderNotifier,
  clock: ReminderClock,
  showText: boolean,
  horizonDays: number = REMINDER_HORIZON_DAYS,
): Promise<ReminderPassResult> {
  return await runReminderPassFor({ tasks, events: [], showText }, notifier, clock, horizonDays);
}

/**
 * The pass over BOTH sources.
 *
 * One pass rather than two, because two passes would each compute a diff against
 * the same OS-held set and cancel each other's registrations.
 */
export async function runReminderPassFor(
  sources: ReminderSources,
  notifier: ReminderNotifier,
  clock: ReminderClock,
  horizonDays: number = REMINDER_HORIZON_DAYS,
): Promise<ReminderPassResult> {
  let current: readonly PendingReminder[] = [];
  try {
    current = await notifier.listPending();
  } catch {
    // An unreadable current set is treated as empty: re-registering something
    // already registered is harmless (the OS replaces by id), while giving up
    // would leave the user with no reminders at all.
    current = [];
  }

  const target = targetRemindersFor(sources, clock(), horizonDays);
  const { schedule, cancel } = diffReminders(current, target);

  let scheduled = 0;
  let cancelled = 0;
  let failed = 0;

  // Cancel first. Scheduling first would briefly hold both the old and the new
  // time for a moved reminder, and a duplicate notification is the failure a
  // user actually notices.
  for (const id of cancel) {
    try {
      await notifier.cancel(id);
      cancelled++;
    } catch {
      failed++;
    }
  }
  for (const reminder of schedule) {
    try {
      await notifier.schedule({ id: reminder.id, at: reminder.at, label: reminder.label });
      scheduled++;
    } catch {
      failed++;
    }
  }

  return { scheduled, cancelled, failed };
}
