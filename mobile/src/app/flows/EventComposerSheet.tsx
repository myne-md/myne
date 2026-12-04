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
import { Button, Icon, Sheet, SheetHeader, Switch, TextField, type IconName } from "../../components";
import { ActionRow } from "./editor/sheets/ActionRow";
import { createEventNote, parseClock } from "../../lib/eventWrite";
import { formatEventInstant, parseEventInstant, type EventInstant } from "../../dialect/event";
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
 * One row of the composer: a rounded glyph tile, then the field.
 *
 * The glyph column is the desktop event dialog's grammar (owner, 2026-12-04: the
 * mobile form read as nine unrelated boxes stacked, where the desktop's reads as
 * a list of facts about one event). `stacked` is for the two rows whose control
 * sits UNDER its label instead of beside it — a four-way segmented switch does
 * not fit in the 40pt that a label needs.
 */
function FieldRow({
  icon,
  label,
  stacked = false,
  children,
}: {
  icon: IconName;
  label: string;
  stacked?: boolean;
  children: ReactNode;
}) {
  return (
    <div style={{ display: "flex", alignItems: stacked ? "flex-start" : "center", gap: "var(--space-3)" }}>
      <div
        aria-hidden
        style={{
          width: 36,
          height: 36,
          flexShrink: 0,
          borderRadius: 12,
          background: "var(--bg-2)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon name={icon} size={18} color="var(--fg-3)" />
      </div>
      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: stacked ? "column" : "row", alignItems: stacked ? "stretch" : "center", justifyContent: stacked ? undefined : "space-between", gap: stacked ? "var(--space-1)" : "var(--space-2)" }}>
        {stacked && <span style={{ fontSize: "var(--text-xs)", color: "var(--fg-2)" }}>{label}</span>}
        {children}
      </div>
    </div>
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
  const [calendar, setCalendar] = useState(edit?.calendar ?? "");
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
          io: {
            readNote: noteRead,
            writeNote: (id: string, body: string, base: string) => noteUpdate(id, body, base),
          },
        });
      } else {
        await createEventNote({
          title: title.trim(),
          start: startInstant,
          end: endInstant,
          // Empty means "the file carries no such field", which is the absence the
          // readers treat as "one-off" and "no reminder" rather than a value.
          repeat: repeat < 0 ? null : (REPEAT_VALUES[repeat] ?? ""),
          remind: remind < 0 ? null : (REMIND_VALUES[remind] ?? ""),
          calendar: calendar.trim() === "" ? null : calendar.trim(),
        });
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
      {/* Actions at the TOP (owner, 2026-12-04): the desktop event dialog puts its
          Cancel and Save beside the title, and pinning them to the bottom cost a
          sticky footer over a nine-field form whose last field sat under it. The
          scrim still cancels, and the title is the sheet's own heading, so this
          row is the whole control surface. */}
      <div style={{ flex: "none", display: "flex", alignItems: "center", gap: "var(--space-2)", paddingBottom: "var(--space-3)" }}>
        <h2 style={{ margin: 0, flex: "1 1 auto", minWidth: 0, fontSize: "var(--text-lg)", fontWeight: "var(--weight-semibold, 600)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {edit === undefined ? t("calendar.composer.title") : t("common.edit")}
        </h2>
        <Button variant="ghost" full={false} onClick={onClose} data-testid="calendar.composer.cancel" style={{ minHeight: 40, padding: "0 var(--space-3)" }}>
          {t("common.cancel")}
        </Button>
        <Button full={false} disabled={!canCreate} onClick={() => void create()} data-testid="calendar.composer.create" style={{ minHeight: 40, padding: "0 var(--space-4)" }}>
          {edit === undefined ? t("calendar.composer.create") : t("calendar.form.save")}
        </Button>
      </div>
      <div
        style={{ display: "flex", flexDirection: "column", gap: "var(--space-4)", overflowY: "auto", minHeight: 0, flex: "1 1 auto" }}
        data-testid="calendar.composer"
      >
        <TextField
          label={t("calendar.composer.titleLabel")}
          value={title}
          onChange={setTitle}
          testId="calendar.composer.title-field"
          autoCapitalize="sentences"
        />

        <FieldRow icon="check" label={t("calendar.allDay")}>
          <Switch
            on={allDay}
            onToggle={() => setAllDay((current) => !current)}
          />
        </FieldRow>

        <FieldRow icon="file-text" label={t("calendar.composer.date")}>
          <TextField
            label={t("calendar.composer.date")}
            value={day}
            onChange={setDay}
            testId="calendar.composer.date-field"
            // The native date picker, for the same reason the clock fields get theirs:
            // typing `2026-11-28` on a phone is a transcription exercise.
            type="date"
          />
        </FieldRow>
        {dayInvalid && <p role="alert" style={{ margin: "var(--space-0)", fontSize: "var(--text-sm)", color: "var(--danger)" }} data-testid="calendar.composer.badDate">{t("calendar.composer.badDate")}</p>}

        {!allDay && (
          // Two fields, one row: each takes an equal share and is allowed to shrink.
          // `TextField`'s wrapper has no `flex`, so without this the pair claimed
          // their intrinsic ~20-character width in a row narrower than that and the
          // END field hung off the right edge (owner, 2026-11-10).
          <FieldRow icon="clock" label={t("calendar.composer.start")}>
          <div style={{ display: "flex", gap: "var(--space-3)" }}>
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

        {!allDay && (
          // Same affordance as the desktop form's Now button: "an event starting
          // now" is the common case, and the native picker is a wheel to spin.
          // Kept off the two-field row so neither time field loses width on a
          // phone (that was the hang-off-the-edge bug).
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <Button
              variant="ghost"
              data-testid="calendar.composer.now"
              onClick={() => {
                const d = new Date();
                const hh = String(d.getHours()).padStart(2, "0");
                const mm = String(d.getMinutes()).padStart(2, "0");
                setStart(`${hh}:${mm}`);
                // The end keeps the event an hour long on the same civil day.
                const later = new Date(d.getTime() + 60 * 60 * 1000);
                // After 23:00 the hour rolls into tomorrow, but the DAY field has
                // not moved: writing 00:30 on today's date puts the end before
                // the start, so clamp to the day's last minute instead (PR #59
                // review).
                setEnd(
                  later.getDate() === d.getDate()
                    ? `${String(later.getHours()).padStart(2, "0")}:${String(later.getMinutes()).padStart(2, "0")}`
                    : "23:59",
                );
              }}
            >
              {t("calendar.form.now")}
            </Button>
          </div>
        )}

        {(startInvalid || endInvalid) && (
          <p role="alert" style={{ margin: "var(--space-0)", fontSize: "var(--text-sm)", color: "var(--danger)" }} data-testid="calendar.composer.invalid">
            {t("calendar.composer.badTime")}
          </p>
        )}
        {endBeforeStart && (
          <p role="alert" style={{ margin: "var(--space-0)", fontSize: "var(--text-sm)", color: "var(--danger)" }} data-testid="calendar.composer.endBeforeStart">
            {t("calendar.form.endBeforeStart")}
          </p>
        )}
        {error !== null && (
          <p role="alert" style={{ margin: "var(--space-0)", fontSize: "var(--text-sm)", color: "var(--danger)" }} data-testid="calendar.composer.error">
            {error}
          </p>
        )}

        {/* Four short choices each rather than the desktop's full rule builder, and
            two dropdowns rather than two rows of segments: a segment hyphenated "No
            reminder" onto two lines and made the form read as a settings page. */}
        <FieldRow icon="rotate-ccw" label={t("calendar.form.repeat")}>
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

        <FieldRow icon="bookmark" label={t("calendar.composer.remindLabel")}>
          <SelectRow
            testId="calendar.composer.remind"
            value={remind}
            onChange={setRemind}
            sheetTitle={t("calendar.composer.remindLabel")}
            options={REMIND_LABELS.map((label) => t(label))}
            optionIds={REMIND_IDS}
            unlisted={edit?.remind ?? undefined}
          />
        </FieldRow>

        <FieldRow icon="tag" label={t("calendar.composer.calendarLabel")}>
          <TextField
            label={t("calendar.composer.calendarLabel")}
            value={calendar}
            onChange={setCalendar}
            testId="calendar.composer.calendar-field"
            autoCapitalize="words"
          />
        </FieldRow>

      </div>
    </Sheet>
  );
}
