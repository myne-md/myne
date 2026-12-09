// The phone's event sheet: the same six fields, whether the event is new or not
// (myne-md/myne#1037).
//
// # Two modes, one sheet
//
// `edit` absent means CREATE, through `createEventNote`, which builds the same bytes
// the desktop `createEvent` builds and calls the phone's own `note_create`. `edit`
// present means SAVE, through the shared `applyEventEdit` (`@myne/calendar-update`):
// the writer the desktop form uses, patching the same six frontmatter fields behind
// the same value anchor and base hash, so a concurrent pull turns into a named
// refusal instead of an overwrite.
//
// # What the segmented controls may not express
//
// Repeat and reminder are four short choices each rather than the desktop's rule
// builder. A file may legally carry a rule this sheet cannot draw (`repeat: 1w`), and
// saving must not delete it: `applyEventEdit` treats `undefined` as "leave the line
// alone", so an unrepresentable value arrives absent rather than null.

import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button, Icon, Sheet, SheetHeader, SHEET_HEADING, Switch, TextField } from "../../components";
import { ActionRow } from "./editor/sheets/ActionRow";
import { createEventNote, parseClock } from "../../lib/eventWrite";
import {
  formatEventInstant,
  parseEventInstant,
  type EventContext,
  type EventInstant,
} from "../../dialect/event";
import { calendarEventContextFromSettings } from "../../lib/prefs";
import { parseCivilDate } from "@myne/dialect-civil-date";
import type { CalendarRow } from "@myne/vault-indices";
import { applyEventEdit } from "@myne/calendar-update";
import { EventWriteRefused } from "@myne/calendar-drag-write";
import { noteRead, noteUpdate } from "../../lib/notes";

/**
 * `YYYY-MM-DD` plus an optional `HH:MM`, as the dialect's instant.
 *
 * `null` when the clock text is not a time: the caller marks the field rather than
 * writing a value no reader can parse. An all-day event is the ABSENCE of a time
 * half, which is how the dialect spells it, so `clock === null` is not an omission.
 */
function instantFor(date: string, clock: string | null): EventInstant | null {
  const civil = parseCivilDate(date);
  if (civil === null) return null;
  if (clock === null) return { date: civil, time: null };
  const parsed = parseClock(clock);
  if (parsed === null) return null;
  const hh = String(parsed.hours).padStart(2, "0");
  const mm = String(parsed.minutes).padStart(2, "0");
  return { date: civil, time: `${hh}:${mm}` };
}

/**
 * The dialect's canonical phrases, in the order the segments render.
 *
 * Hard-coded rather than built from `formatRecurrenceRule` because these four ARE
 * the phrases that function emits for those rules; a test pins the pair so the
 * spellings cannot drift apart silently.
 */
const REPEAT_VALUES: readonly string[] = ["", "every day", "every week", "every month"];

/** The reminder leads the phone offers, as the file spells them. */
const REMIND_VALUES: readonly string[] = ["", "10m", "1h", "1d"];

/** Labels and test-id suffixes per dropdown, in the value tables' order. */
const REPEAT_LABELS: readonly string[] = [
  "calendar.composer.repeatNever",
  "calendar.composer.repeatDaily",
  "calendar.composer.repeatWeekly",
  "calendar.composer.repeatMonthly",
];
const REMIND_LABELS: readonly string[] = [
  "calendar.composer.remindNone",
  "10m",
  "1h",
  "1d",
];
/** The ids the segmented rows used, so the specs that drive a choice keep doing so. */
const REPEAT_IDS: readonly string[] = ["never", "daily", "weekly", "monthly"];
const REMIND_IDS: readonly string[] = ["none", "10m", "1h", "1d"];

/**
 * One row of the composer: a LABEL column, then its control (owner, 2026-12-04).
 *
 * The row used to lead with a 36pt glyph tile at `border-radius: 12`, which is
 * twice the canon's rounded-medium and nothing else on this phone draws it: the
 * sheet read as nine unrelated boxes, each with its own picture, and every label
 * inside its own cell so the column had no left edge to follow. A label column
 * and one bordered group is the shape Settings already uses for a list of facts
 * about one thing, and an event IS a list of facts about one thing.
 *
 * **The bordered group is gone** (owner, 2026-12-07: "box içinde box gibi olmuş
 * ... daha şu desktop'taki stile yakın olmalı"): what is left is the desktop
 * form's own anatomy - a label column, the control, air between rows. Rows stay
 * 44 tall because they are touched, not clicked.
 */
function FieldRow({
  label,
  stacked = false,
  children,
}: {
  label: string;
  stacked?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: stacked ? "flex-start" : "center",
        gap: "var(--space-3)",
        minHeight: 44,
      }}
    >
      <span style={{ flex: "0 0 88px", fontSize: "var(--text-sm)", color: "var(--fg-2)", overflowWrap: "anywhere" }}>{label}</span>
      <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: "var(--space-2)" }}>{children}</div>
    </div>
  );
}

/** A refusal under the row it is about, indented to the control column so it
 *  continues that row rather than starting a new one at the sheet's edge. */
function AlertLine({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <p
      role="alert"
      data-testid={testId}
      style={{
        margin: 0,
        paddingInlineStart: "calc(88px + var(--space-3))",
        fontSize: "var(--text-sm)",
        color: "var(--danger)",
      }}
    >
      {children}
    </p>
  );
}

/** One dropdown: the current answer on the trigger, the choices in a sheet. */
function SelectRow({
  testId,
  value,
  onChange,
  options,
  optionIds,
  sheetTitle,
  unlisted,
}: {
  testId: string;
  value: number;
  onChange: (index: number) => void;
  options: readonly string[];
  /** The id suffix per option, in the same order as `options`. */
  optionIds: readonly string[];
  sheetTitle: string;
  /**
   * The stored phrase when `value` is the `-1` sentinel, meaning the file
   * carries a rule this sheet cannot draw. Shown as written so the trigger does
   * not claim the first option (which would read "Never" for a live rule).
   */
  unlisted?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const selected = value >= 0 && value < options.length ? options[value] : (unlisted ?? "—");
  return (
    <>
      <Button
        variant="secondary"
        full={false}
        data-testid={`${testId}-trigger`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        style={{ minHeight: 40, height: 40, padding: "0 10px", gap: 6, fontSize: 15 }}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{selected}</span>
        <Icon name="chevron-down" size={14} color="var(--fg-3)" />
      </Button>
      {open && (
        <Sheet onClose={() => setOpen(false)} padded>
          <SheetHeader title={sheetTitle} actionLabel={t("common.done")} onAction={() => setOpen(false)} />
          {options.map((label, index) => (
            <ActionRow
              key={label}
              icon={index === value ? "check" : "chevron-right"}
              label={label}
              testId={`${testId}-${optionIds[index] ?? String(index)}`}
              onClick={() => {
                onChange(index);
                setOpen(false);
              }}
            />
          ))}
        </Sheet>
      )}
    </>
  );
}

export function EventComposerSheet({
  date,
  startTime,
  endTime,
  edit,
  calendars = [],
  eventContext,
  onClose,
  onCreated,
}: {
  /** The day the composer was opened on, `YYYY-MM-DD`. */
  date: string;
  /** The clock a create-drag or a tap on the hour axis landed on, `HH:MM`. */
  startTime?: string;
  endTime?: string;
  /** The row being changed. Absent, the sheet creates. */
  edit?: CalendarRow;
  /** Every calendar name the vault knows (see `knownCalendars`): what the
   *  calendar picker offers. Empty is a real state - a vault with no events and
   *  no colour settings - and "New calendar…" is then the only way forward. */
  calendars?: readonly string[];
  /** The vault's registry-derived planner context: default calendar and zone. */
  eventContext?: EventContext;
  onClose: () => void;
  onCreated: () => void;
}) {
  const { t } = useTranslation();
  const existing = edit === undefined ? null : parseEventInstant(edit.start);
  const [title, setTitle] = useState(edit?.title ?? "");
  const [allDay, setAllDay] = useState(edit?.allDay ?? false);
  const [start, setStart] = useState(startTime ?? existing?.time ?? "09:00");
  const [end, setEnd] = useState(
    endTime ?? (edit?.end == null ? "" : (parseEventInstant(edit.end)?.time ?? "")),
  );
  // `-1` means "the file carries a rule this sheet cannot draw": held as absent so
  // the save leaves the line alone instead of replacing it with a simpler phrase.
  const [repeat, setRepeat] = useState(REPEAT_VALUES.indexOf(edit?.repeat ?? ""));
  const [remind, setRemind] = useState(REMIND_VALUES.indexOf(edit?.remind ?? ""));
  const [calendar, setCalendar] = useState(
    edit?.calendar ?? (edit === undefined ? (eventContext?.defaultCalendar ?? "") : ""),
  );
  /** The calendar list, open over the sheet. */
  const [calendarListOpen, setCalendarListOpen] = useState(false);
  /** The "New calendar…" entry was chosen, so the field takes a NAME instead of
   *  offering the list. Also the only shape available in a vault that has none. */
  const [newCalendar, setNewCalendar] = useState(false);
  // The DAY is editable too. Dragging a block is the fast way to move an event, and
  // this field is the way that does not need a pointer (WCAG 2.5.7): without it a
  // keyboard or switch user could change an event's clock but never its day.
  const [day, setDay] = useState(date);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const startInstant = allDay ? instantFor(day, null) : instantFor(day, start);
  const endInstant = allDay || end.trim() === "" ? null : instantFor(day, end);
  const startInvalid = startInstant === null;
  const dayInvalid = parseCivilDate(day) === null;
  const endInvalid = !allDay && end.trim() !== "" && endInstant === null;
  // The same refusal the desktop form makes: an end before the start produces a
  // row every reader reports as `end-before-start`, so the sheet must not write
  // one. Both instants carry the same day here, so the formatted strings sort.
  const endBeforeStart =
    startInstant !== null &&
    endInstant !== null &&
    formatEventInstant(endInstant) < formatEventInstant(startInstant);
  const canCreate =
    title.trim() !== "" && !dayInvalid && !startInvalid && !endInvalid && !endBeforeStart && !busy;

  async function create() {
    if (startInstant === null) return;
    setBusy(true);
    setError(null);
    try {
      if (edit !== undefined) {
        await applyEventEdit({
          noteId: edit.noteId,
          rendered: { start: edit.start, end: edit.end, allDay: edit.allDay },
          next: {
            title: title.trim(),
            start: formatEventInstant(startInstant),
            end: endInstant === null ? null : formatEventInstant(endInstant),
            calendar: calendar.trim() === "" ? null : calendar.trim(),
            // `-1` is unrepresentable, and `undefined` is how the writer is told to
            // leave that line exactly as the file has it.
            repeat: repeat < 0 ? undefined : (REPEAT_VALUES[repeat] ?? ""),
            remind: remind < 0 ? undefined : (REMIND_VALUES[remind] ?? ""),
          },
          eventContext,
          io: {
            readNote: noteRead,
            writeNote: (id: string, body: string, base: string) => noteUpdate(id, body, base),
          },
        });
      } else {
        await createEventNote(
          {
            title: title.trim(),
            start: startInstant,
            end: endInstant,
            // Empty means "the file carries no such field", which is the absence the
            // readers treat as "one-off" and "no reminder" rather than a value.
            repeat: repeat < 0 ? null : (REPEAT_VALUES[repeat] ?? ""),
            remind: remind < 0 ? null : (REMIND_VALUES[remind] ?? ""),
            calendar: calendar.trim() === "" ? null : calendar.trim(),
          },
          eventContext ?? calendarEventContextFromSettings({}),
        );
      }
      onCreated();
    } catch (err) {
      // A value-anchored refusal is not a bug in the sheet: the note moved under it.
      setError(
        // One failure line for both modes: the user's next move is the same either
        // way, and a second identical sentence is a string nobody can keep in step.
        err instanceof EventWriteRefused
          ? t("calendar.composer.refused")
          : t("calendar.composer.createFailed"),
      );
      setBusy(false);
    }
  }

  return (
    // The sheet is TALLER than a phone, and it used to be unbounded: nine fields,
    // two of them segmented rows, pushed Create and Cancel off the bottom edge — and
    // the part that fell off was under the tab bar besides (owner, 2026-11-10). So the
    // card caps its height, the FIELDS scroll inside it, and the two buttons stay
    // pinned at the bottom where a thumb expects them.
    <Sheet
      onClose={onClose}
      style={{ maxHeight: "88%", display: "flex", flexDirection: "column", overflow: "hidden" }}
    >
      {/* The header is the desktop dialog's: the title, and one exit on the far
          side. The two actions that used to sit here moved to the FOOTER, because
          that is where the desktop form puts them and where a thumb reaches
          (owner, 2026-12-07: "olabildiğine aynı dili kullan hem tasarım hem de
          yazı dili anlamında"). */}
      <div
        style={{
          flex: "none",
          display: "flex",
          alignItems: "center",
          gap: "var(--space-2)",
          paddingBottom: "var(--space-3)",
          borderBottom: "1px solid var(--line-1)",
        }}
      >
        <h2 style={{ ...SHEET_HEADING, flex: "1 1 auto", minWidth: 0 }}>
          {edit === undefined ? t("calendar.form.newEvent") : t("calendar.form.editTitle")}
        </h2>
        <Button
          variant="ghost"
          full={false}
          data-quiet="true"
          onClick={onClose}
          data-testid="calendar.composer.close"
          aria-label={t("common.cancel")}
          style={{ width: 36, minHeight: 36, height: 36, padding: 0 }}
        >
          <Icon name="x" size={18} />
        </Button>
      </div>
      <div
        style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)", overflowY: "auto", minHeight: 0, flex: "1 1 auto", paddingTop: "var(--space-3)" }}
        data-testid="calendar.composer"
      >
        <FieldRow label={t("calendar.form.eventTitle")}>
          <TextField
            label={t("calendar.form.eventTitle")}
            value={title}
            onChange={setTitle}
            testId="calendar.composer.title-field"
            autoCapitalize="sentences"
            style={{ flex: "1 1 auto" }}
          />
        </FieldRow>

        <FieldRow label={t("calendar.composer.date")}>
          <TextField
            label={t("calendar.composer.date")}
            value={day}
            onChange={setDay}
            testId="calendar.composer.date-field"
            // The native date picker, for the same reason the clock fields get theirs:
            // typing `2026-11-28` on a phone is a transcription exercise.
            type="date"
            style={{ flex: "1 1 auto" }}
          />
        </FieldRow>
        {dayInvalid && (
          <AlertLine testId="calendar.composer.badDate">{t("calendar.composer.badDate")}</AlertLine>
        )}

        {!allDay && (
          // Two fields, one row: each takes an equal share and is allowed to shrink.
          // `TextField`'s wrapper has no `flex`, so without this the pair claimed
          // their intrinsic ~20-character width in a row narrower than that and the
          // END field hung off the right edge (owner, 2026-11-10).
          <FieldRow label={t("calendar.composer.start")}>
            <div style={{ display: "flex", gap: "var(--space-2)", flex: "1 1 auto", minWidth: 0 }}>
              <TextField
                label={t("calendar.composer.start")}
                value={start}
                onChange={setStart}
                testId="calendar.composer.start-field"
                // `time`: the field carries a clock affordance and opens the platform
                // picker on focus, which is what makes it read as a time field rather
                // than as a mono text box that happens to contain digits.
                type="time"
                style={{ flex: "1 1 0", minWidth: 0 }}
              />
              <TextField
                label={t("calendar.composer.end")}
                value={end}
                onChange={setEnd}
                testId="calendar.composer.end-field"
                type="time"
                style={{ flex: "1 1 0", minWidth: 0 }}
              />
            </div>
          </FieldRow>
        )}

        <FieldRow label={t("calendar.allDay")}>
          <Switch
            on={allDay}
            onToggle={() => setAllDay((current) => !current)}
          />
        </FieldRow>

        {(startInvalid || endInvalid) && (
          <AlertLine testId="calendar.composer.invalid">{t("calendar.composer.badTime")}</AlertLine>
        )}
        {endBeforeStart && (
          <AlertLine testId="calendar.composer.endBeforeStart">{t("calendar.form.endBeforeStart")}</AlertLine>
        )}
        {error !== null && (
          <AlertLine testId="calendar.composer.error">{error}</AlertLine>
        )}

        {/* Four short choices each rather than the desktop's full rule builder, and
            two dropdowns rather than two rows of segments: a segment hyphenated "No
            reminder" onto two lines and made the form read as a settings page. */}
        <FieldRow label={t("calendar.form.repeat")}>
          <SelectRow
            testId="calendar.composer.repeat"
            value={repeat}
            onChange={setRepeat}
            sheetTitle={t("calendar.form.repeat")}
            options={REPEAT_LABELS.map((label) => t(label))}
            optionIds={REPEAT_IDS}
            unlisted={edit?.repeat ?? undefined}
          />
        </FieldRow>

        <FieldRow label={t("calendar.form.remindLabel")}>
          <SelectRow
            testId="calendar.composer.remind"
            value={remind}
            onChange={setRemind}
            sheetTitle={t("calendar.form.remindLabel")}
            options={REMIND_LABELS.map((label) => t(label))}
            optionIds={REMIND_IDS}
            unlisted={edit?.remind ?? undefined}
          />
        </FieldRow>

        {/* **The calendar is a CHOICE, like repeat and remind** (owner,
            2026-12-07: "orada dropdown olacak diğerleri gibi"). A free-text field
            asked the user to spell a name the vault already knows, and one letter
            wrong is a second calendar with no colour. `knownCalendars` is the same
            answer the desktop form uses. "New calendar" is the one entry that still
            takes typing, so a vault with none yet is not a dead end. */}
        <FieldRow label={t("calendar.form.calendarLabel")}>
          {newCalendar ? (
            <div style={{ display: "flex", gap: "var(--space-2)", flex: "1 1 auto", minWidth: 0 }}>
              <TextField
                label={t("calendar.form.calendarLabel")}
                value={calendar}
                onChange={setCalendar}
                testId="calendar.composer.calendar-field"
                autoCapitalize="words"
                style={{ flex: "1 1 0", minWidth: 0 }}
              />
              <Button
                variant="ghost"
                full={false}
                data-quiet="true"
                data-testid="calendar.composer.calendar-cancel-new"
                aria-label={t("common.cancel")}
                onClick={() => {
                  setCalendar(edit?.calendar ?? "");
                  setNewCalendar(false);
                }}
                style={{ width: 36, minHeight: 36, height: 36, padding: 0 }}
              >
                <Icon name="x" size={16} />
              </Button>
            </div>
          ) : (
            <Button
              variant="secondary"
              full={false}
              data-testid="calendar.composer.calendar-trigger"
              aria-haspopup="dialog"
              aria-expanded={calendarListOpen}
              onClick={() => setCalendarListOpen(true)}
              style={{ minHeight: 40, height: 40, padding: "0 10px", gap: 6, fontSize: 15 }}
            >
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {calendar === "" ? t("calendar.form.noCalendar") : calendar}
              </span>
              <Icon name="chevron-down" size={14} color="var(--fg-3)" />
            </Button>
          )}
        </FieldRow>
      </div>

      {/* The desktop dialog's footer: Cancel beside the primary, both on the
          trailing edge, one hairline above. The primary says SAVE EVENT, in the
          words the desktop uses (owner, 2026-12-07: "bu add butonu da add to the
          calendar değil save event olmalı"). */}
      <div
        style={{
          flex: "none",
          display: "flex",
          justifyContent: "flex-end",
          gap: "var(--space-2)",
          paddingTop: "var(--space-3)",
          borderTop: "1px solid var(--line-1)",
        }}
      >
        <Button variant="secondary" full={false} onClick={onClose} data-testid="calendar.composer.cancel">
          {t("common.cancel")}
        </Button>
        <Button full={false} disabled={!canCreate} onClick={() => void create()} data-testid="calendar.composer.create">
          {t("calendar.form.save")}
        </Button>
      </div>

      {calendarListOpen && (
        <Sheet onClose={() => setCalendarListOpen(false)} padded>
          <SheetHeader
            title={t("calendar.form.calendarLabel")}
            actionLabel={t("common.done")}
            onAction={() => setCalendarListOpen(false)}
          />
          {calendars.map((name) => (
            <ActionRow
              key={name}
              icon={name === calendar ? "check" : "chevron-right"}
              label={name}
              testId={`calendar.composer.calendar-${name}`}
              onClick={() => {
                setCalendar(name);
                setCalendarListOpen(false);
              }}
            />
          ))}
          {/* "No calendar" is a real answer on an event that already has none, and
              the default calendar is a legitimate target on any event: an event
              without the field belongs to it. */}
          <ActionRow
            icon={calendar === "" ? "check" : "chevron-right"}
            label={t("calendar.form.noCalendar")}
            testId="calendar.composer.calendar-none"
            onClick={() => {
              setCalendar("");
              setCalendarListOpen(false);
            }}
          />
          <ActionRow
            icon="plus"
            label={t("calendar.composer.calendarNew")}
            testId="calendar.composer.calendar-new"
            onClick={() => {
              setCalendar("");
              setNewCalendar(true);
              setCalendarListOpen(false);
            }}
          />
        </Sheet>
      )}
    </Sheet>
  );
}
