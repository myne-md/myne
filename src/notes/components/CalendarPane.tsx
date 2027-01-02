// `<CalendarPane>` - the calendar's centre-pane surface (myne-md/myne#1037).
//
// Four views over ONE range read (`vaultIndicesCalendarRange`): month, week, day
// and agenda. Every row comes from the host query, which is the same query the
// mobile screen, the reminder pass and the fifth agent tool call, so "what is on
// Thursday" has one answer in this product. What this file owns is presentation,
// the zoom, paging and the write gestures.
//
// **The grid math is not here.** `calendar/grid.ts` owns what day an event falls on
// and how a month lays out; this file draws what those functions say, which is why
// a cell and an agenda line cannot disagree about a multi-day span.
//
// **One way to make an event: the form.** A cell click, an hour click and the `+`
// beside a date all open `CalendarEventForm`, seeded with the day and hour that
// were pointed at. There is no inline title field (owner, 2026-11-11: "isim sadece
// dialog olarak acilmali"): a one-line box in a cell had nowhere to say which
// calendar, and inside an hour slot its own height clipped it. A press-and-drag
// still draws its range and then opens the form in it.
//
// **Locked shows a shell with no data.** The query is slot-gated host-side, so a
// locked vault gets a refusal rather than content; the pane says so instead of
// rendering an empty grid that reads as "nothing scheduled".

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/primitives/Button";
import { Icon } from "../../components/primitives/Icon";
import { IconButton } from "../../components/primitives/IconButton";
import { SearchableSelect } from "../../components/primitives/SearchableSelect";
import { Segmented } from "../../components/primitives/Segmented";
import {
  vaultIndicesCalendarRange,
  type CalendarRange,
  type CalendarRow,
} from "../vaultIndices";
import { useIndexNonce } from "../indexNonce";
import { useLocalToday } from "../useLocalToday";
import { useDateTimeDisplay } from "../../lib/useDateTimeDisplay";
import { ModalShell } from "../../components/primitives/ModalShell";
import { formatWallClockTime } from "../../lib/datetimeFormat";
import { usePrefs } from "../../hooks/usePrefs";
import { createEvent } from "../createEvent";
import { importIcsIntoVault } from "../calendar/icsImport";
import { TimeField } from "../calendar/fields";
import { applyEventEdit, editFromPlan } from "../calendar/updateEvent";
import { reindexNote } from "../vaultIndices";
import { canImportIcs, exportIcsFile } from "../../lib/calendarIcs";
import { toast } from "../../components/toast/toastStore";
import { noteRead } from "../readNote";
import { noteUpdate } from "../updateNote";
import {
  EventWriteRefused,
  applyEventMove,
  planDrag,
  planResize,
  type EventSpan,
  type EventWriteRefusal,
} from "../calendar/dragWrite";
import { useWorkspace } from "../workspaceContext";
import {
  addDays,
  daysBetween,
  formatCivilDate,
  parseCivilDate,
  todayCivilDate,
  weekdayOf,
  type CivilDate,
} from "@myne/dialect/civilDate";
import {
  calendarViewOf,
  type CalendarView,
  type PaneId,
  type WorkspaceItem,
} from "../workspaceState";
import { WEEKDAY_HEADERS, dayCells, monthGrid, shiftAnchor, weekRow, windowForView } from "../calendar/grid";
import {
  DAY_MINUTES,
  MIN_BLOCK_MINUTES,
  clockOf,
  layoutDay,
  minuteOfDay,
  rowHour,
  type PlacedSpan,
} from "../calendar/layout";
import {
  CalendarEventForm,
  emptyEventForm,
  formFromRow,
  planEventForm,
  type EventFormValues,
} from "./CalendarEventForm";
import { beginCreateGesture, beginMoveGesture, beginResizeGesture } from "../calendar/gesture";
import {
  hiddenSettingFor,
  isCalendarVisible,
  knownCalendars,
  visibleRows,
} from "../calendar/visibility";
import { CALENDAR_COLOUR_SETTING_PREFIX } from "../calendar/colour";
import {
  calendarEventContextFromSettings,
  resolveCalendarZone,
  resolveDefaultCalendar,
  resolveDefaultZone,
  setCalendarSetting,
} from "../../lib/prefs";
import { calendarColour } from "../calendar/colour";
import {
  isProjected,
  occurrenceDate,
  occurrenceRefusal,
  oneOffSeed,
  seriesNoteId,
  type OccurrenceRefusal,
} from "../calendar/occurrence";
import { dayLabel, monthLabel, shortDayLabel } from "../calendar/format";
import { useLiveVaultTasks, type VaultTask } from "../taskIndex";
import { skipOccurrence } from "../calendar/skipWrite";
import { overrideOccurrence } from "../calendar/overrideWrite";
import { axisDeviceClocks, cityOf, deviceZone, nowMinutesIn } from "../../lib/timeZones";
import { rowZone, spanOf, toDisplaySpan, toRecordSpan } from "../calendar/displayZone";

/** A row the pane draws: an event's occurrence, or a due-bearing task. */
type DisplayRow = CalendarRow & {
  readonly task?: VaultTask;
  /**
   * The span the NOTE carries, in the event's own zone: the anchor every write is
   * checked against, and what the form and the card print as the record.
   *
   * Absent on a task row, whose date is a `due:` field on a line and is never
   * converted anywhere.
   */
  readonly stored?: EventSpan;
  /** The zone `stored` is read in; `null` on an all-day row. */
  readonly storedZone?: string | null;
};

/** How many days the agenda covers. A month of "what is coming" is what a person
 *  opens a calendar to answer. */
const AGENDA_DAYS = 30;

/** The hour a bare day click seeds the form with: the all-day reminder anchor's
 *  own, which is when a person's day starts. */
const NEW_EVENT_HOUR = "09:00";

/** Under this span a block has one line of height, so it spends it on the title
 *  rather than on the clock (see the stylesheet's compact rule). */
const COMPACT_BLOCK_MINUTES = 60;

/** How many chips a month cell shows before it counts the rest. */
const CELL_CHIPS = 3;

/** The hours a day column draws: a fixed axis, so two days' 14:00 sit level. */
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

/** Where a day column starts when the day holds nothing: a working morning. */
const FIRST_VISIBLE_HOUR = 8;

function hourValue(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

/**
 * The NOTE's own span on a row this pane draws.
 *
 * Every write is value-anchored to the bytes the note carries (#208): the row on
 * screen is a projection, so the anchor, the form's seed and the card's record line
 * all come from here rather than from the projected clock.
 */
function storedSpan(row: DisplayRow): EventSpan {
  return row.stored ?? spanOf(row);
}

export function CalendarPane({
  paneId,
  item,
  initialAnchor,
}: {
  paneId: PaneId;
  item: Extract<WorkspaceItem, { kind: "calendar" }>;
  /** The day the pane opens on. Defaults to today; a specimen and a future
   *  deep link both need to name it. */
  initialAnchor?: CivilDate;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const ws = useWorkspace();
  const nonce = useIndexNonce();
  const { timeZone: zone } = useDateTimeDisplay();
  const display = useDateTimeDisplay();
  const today = useLocalToday(zone);
  const { prefs } = usePrefs();
  const settings = prefs.calendar_settings ?? {};
  const windowZone = zone ?? (deviceZone() || "UTC");
  const legacyZone = resolveDefaultZone(settings);

  const [anchor, setAnchor] = useState<CivilDate>(
    () => initialAnchor ?? parseCivilDate(today) ?? todayCivilDate(),
  );
  const [range, setRange] = useState<CalendarRange | null>(null);
  const [error, setError] = useState<"locked" | "failed" | null>(null);
  // The gesture in flight: which row, and whether the user is moving or resizing it.
  const [drag, setDrag] = useState<{
    row: DisplayRow;
    mode: "move" | "resize";
    rendered: EventSpan;
  } | null>(null);
  /** Set when a gesture landed on an occurrence, which has no note to move. */
  const [occurrence, setOccurrence] = useState<{ refusal: OccurrenceRefusal; row: DisplayRow } | null>(
    null,
  );
  /** The clock typed for a retimed occurrence, seeded from the row on open. */
  const [retime, setRetime] = useState<string>("");
  // Optimistic spans keyed by note id, so the row lands where it was dropped and
  // is put back by the reload when the write is refused.
  const [optimistic, setOptimistic] = useState<Record<string, EventSpan>>({});
  const io = useMemo(
    () => ({
      readNote: noteRead,
      writeNote: (id: string, body: string, base: string) => noteUpdate(id, body, base),
      flushDirtyPanes: ws.flushAll,
    }),
    [ws],
  );
  /** A projected occurrence has no note: name the series instead. */
  const refuseOccurrence = useCallback((row: DisplayRow) => {
    // Built by the module that owns the vocabulary, so the shape cannot drift.
    const refusal = occurrenceRefusal(row);
    if (refusal === null) return;
    // A fresh dialog carries no refusal: otherwise a reason left by an earlier
    // gesture surfaces inside a dialog that never attempted that write.
    setFailure(null);
    setOccurrence({ refusal, row });
    // The field is seeded from the NOTE's clock, because the override it writes is
    // the series' own wall clock: a display-zone seed would retime the series to a
    // time the reader saw in a zone the series does not use.
    const stored = storedSpan(row);
    setRetime(row.allDay ? "" : stored.start.slice(11, 16));
  }, []);
  const [failure, setFailure] = useState<EventWriteRefusal | null>(null);
  /**
   * The form's seed values, or `null` when it is closed. One dialog for the fast
   * gesture and the deliberate one: they differ only in what they seed it with.
   */
  const [composing, setComposing] = useState<EventFormValues | null>(null);
  /** The range a create-drag is drawing, or `null`. */
  const [creating, setCreating] = useState<{ date: string; from: number; to: number } | null>(null);
  /** Set while a create-drag ran, so its release does not also open the form. */
  const draggedRef = useRef(false);
  /** The event whose form is open for EDITING, or `null`. A chip opens this rather
   *  than the markdown note, which the owner wants visible only on export. */
  const [editing, setEditing] = useState<DisplayRow | null>(null);
  /** The event being LOOKED at. A click lands here, and Edit is the only way on. */
  const [viewing, setViewing] = useState<DisplayRow | null>(null);
  const [reload, setReload] = useState(0);

  const view = calendarViewOf(item);
  const window = useMemo(() => windowForView(view, anchor, AGENDA_DAYS), [view, anchor]);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    void vaultIndicesCalendarRange(window.start, window.end, false, windowZone, legacyZone)
      .then((answer) => {
        if (cancelled) return;
        // Shape-coerced at the boundary: a caller that mocks the seam (the story
        // catalogue does) can resolve nothing, and a pane that threw on that
        // would be a specimen nobody could render.
        setRange({
          rows: Array.isArray(answer?.rows) ? answer.rows : [],
          unreadable: Array.isArray(answer?.unreadable) ? answer.unreadable : [],
        });
      })
      .catch(() => {
        if (cancelled) return;
        // The host refuses the query when no vault is unlocked, which is the
        // ordinary locked state rather than a failure.
        setRange(null);
        setError("locked");
      });
    return () => {
      cancelled = true;
    };
  }, [window.start, window.end, nonce, reload, windowZone, legacyZone]);

  /**
   * A due-bearing task drawn as a row.
   *
   * A task is a note with a date and an event is a note with a date, so a calendar
   * that shows only one of them answers half of "what is on this week". The task
   * carries `task` so the chip can be told apart and, more importantly, so no drag
   * path can treat it as an event: patching `start` on a task's line would rewrite a
   * line-task into something no reader agrees about.
   *
   * Completed tasks are left out. A calendar is a forward view, and a finished item
   * keeps its own surface, which is the notes list and the done marker in the file.
   */
  const taskRows: DisplayRow[] = useLiveVaultTasks()
    .filter((task) => task.due !== undefined && !task.completed)
    .map((task) => {
      const start = (task.due ?? "").replace("T", " ");
      return {
        noteId: task.noteId,
        title: task.noteTitle ?? task.rawLine.replace(/^[-*+] \[[ xX]\] /, "").slice(0, 120),
        folder: task.noteFolder,
        calendar: null,
        start,
        end: null,
        // A due date with no time is an all-day item, exactly as a `start` with no
        // time is an all-day event (§3.10.2 uses one rule for both).
        allDay: !start.includes(" "),
        occurrenceOf: null,
        occurrenceDate: null,
        conflicts: false,
        repeat: task.repeat ?? null,
        repeatUnrecognized: false,
        task,
      } as DisplayRow;
    })
    .filter((row) => row.start !== "");

  // Harvest once, over the rows as the host returned them: a calendar switched off
  // must not reach the month grid, the axis or the agenda, and it must not count as a
  // conflict either.
  //
  // **This is where a row becomes a thing the DISPLAY zone can draw** (#208). The
  // host answers in the event's own zone, which is the record; the axis below counts
  // the display zone's hours, so a 19:30 Istanbul event would otherwise sit two
  // hours below where it happens. The conversion is one call per row rather than one
  // per view, and the note's own span rides along as `stored` so no write has to
  // convert back from a display clock it never held. An identity row - the common
  // case, the event's zone is the display zone - is the same strings it always was.
  const allRows: DisplayRow[] = [
    ...(range?.rows ?? []).map((row) => {
      const storedZone = rowZone(row, legacyZone);
      const stored = spanOf(row);
      // The optimistic overlay is in DISPLAY coordinates already: a block lands
      // where the user dropped it and the reload puts it back on the record.
      const span = optimistic[row.noteId] ?? toDisplaySpan(stored, storedZone, windowZone, row);
      return { ...row, ...span, stored, storedZone } as DisplayRow;
    }),
    ...taskRows,
  ];
  const rows: DisplayRow[] = visibleRows(settings, allRows);
  const calendars = knownCalendars(settings, allRows, CALENDAR_COLOUR_SETTING_PREFIX);
  const defaultCalendar = resolveDefaultCalendar(settings);
  const defaultZone = resolveCalendarZone(settings, defaultCalendar);
  const eventContext = calendarEventContextFromSettings(settings, prefs.timezone ?? null);
  const unreadable = range?.unreadable ?? [];

  /**
   * Drop a dragged row onto `date`.
   *
   * The write is a frontmatter edit on the note (`dragWrite.ts`), anchored to the
   * span the row was DRAWN from. A refusal is not swallowed: the optimistic span
   * is dropped and the host is re-read, so the row returns to where the note says
   * it is and the reason is on screen. A surface that kept the row where the user
   * dropped it would be claiming a write that never landed.
   */
  /**
   * Cancel one appearance of a series.
   *
   * The field is on the series note (`decisions/storage/0795`), so this is an
   * ordinary note write and the pane re-reads afterwards: a row that vanished
   * because the user cancelled it and a row that vanished because the host lost
   * the write must not look the same.
   */
  const skipRow = useCallback(
    async (row: CalendarRow) => {
      setFailure(null);
      try {
        await skipOccurrence({
          noteId: seriesNoteId(row),
          occurrenceDate: occurrenceDate(row),
          io,
        });
        setOccurrence(null);
      } catch (err) {
        setFailure(err instanceof EventWriteRefused ? err.reason : null);
      }
      setReload((n) => n + 1);
    },
    [ws],
  );

  /**
   * Give one appearance a different start time.
   *
   * The day and the duration stay (`decisions/storage/0796`), so what the user
   * types is a clock and not a date: a field that also took a date would be a move,
   * and a move on an occurrence has no legal write.
   */
  const retimeRow = useCallback(
    async (row: DisplayRow) => {
      setFailure(null);
      try {
        await overrideOccurrence({
          noteId: seriesNoteId(row),
          occurrenceDate: occurrenceDate(row),
          time: retime,
          io,
        });
        setOccurrence(null);
        setRetime("");
      } catch (err) {
        setFailure(err instanceof EventWriteRefused ? err.reason : null);
      }
      setReload((n) => n + 1);
    },
    [retime, ws],
  );

  /** ONE writer for every gesture that changes `start`/`end`, so a refused move
   *  cannot be shown as landed by the gesture that did not check.
   *
   * `next` arrives in DISPLAY coordinates, because that is the axis the gesture
   * ran on; `rendered` is the note's own span, because that is what the write is
   * anchored to. The conversion back to the event's zone happens here and nowhere
   * else, and a clock the event's zone does not have (a spring-forward gap) writes
   * nothing at all rather than the nearest clock that exists (#208). */
  const clearOptimistic = useCallback((noteId: string) => {
    setOptimistic((current) => {
      const rest = { ...current };
      delete rest[noteId];
      return rest;
    });
  }, []);

  const commitSpan = useCallback(
    async (row: DisplayRow, next: EventSpan, changed: boolean) => {
      const clear = () => clearOptimistic(row.noteId);
      if (!changed) {
        clear();
        return;
      }
      const rendered = storedSpan(row);
      const record = toRecordSpan(next, windowZone, row.storedZone ?? null);
      if (!record.ok) {
        clear();
        setFailure(record.reason);
        setReload((n) => n + 1);
        return;
      }
      setFailure(null);
      setOptimistic((current) => ({ ...current, [row.noteId]: next }));
      try {
        await applyEventMove({
          noteId: row.noteId,
          rendered,
          next: record.span,
          io,
          renderedZone: row.storedZone ?? null,
          legacyZone,
        });
        // Re-index before reloading, or the fresh read returns the OLD `start`.
        await reindexNote(row.noteId);
        clear();
        setReload((n) => n + 1);
      } catch (err) {
        clear();
        setFailure(err instanceof EventWriteRefused ? err.reason : null);
        setReload((n) => n + 1);
        if (!(err instanceof EventWriteRefused)) throw err;
      }
    },
    [clearOptimistic, io, legacyZone, windowZone],
  );

  const dropOn = useCallback(
    async (date: string) => {
      const gesture = drag;
      setDrag(null);
      if (gesture === null) return;

      // An occurrence is an appearance of a series, not a note, so there is no
      // write a drag on it could perform (§3.8.7 has no per-occurrence
      // exceptions). Refuse it with the two honest alternatives rather than a
      // toast, and refuse BEFORE any planner runs.
      if (isProjected(gesture.row)) {
        refuseOccurrence(gesture.row);
        return;
      }
      const from = parseCivilDate(gesture.rendered.start.slice(0, 10));
      const to = parseCivilDate(date);
      if (from === null || to === null) return;
      const delta = daysBetween(from, to);
      if (delta === 0) return;

      const next = gesture.mode === "move" ? planDrag(gesture.rendered, delta) : planResize(gesture.rendered, delta);
      if (next === null) return; // an end before the start is not a shape to write
      await commitSpan(gesture.row, next, true);
    },
    [drag, commitSpan],
  );

  /** Press and drag on empty hour space: draw the range, then open the form in it.
   *  A press that does not move stays the inline field, so neither is a mode. */
  const beginCreate = (event: React.PointerEvent<HTMLDivElement>, date: string) => {
    if (event.button !== 0 || event.target !== event.currentTarget) return;
    // The geometry is the shared gesture's; the pane supplies the two meanings a
    // press has here: a drag opens the form in the range it drew, and a plain press
    // stays the inline field it always was, so neither is a mode.
    beginCreateGesture(event, {
      date,
      onRange: (from, to) => setCreating({ date, from, to }),
      onDrawn: (from, to) => {
        setCreating(null);
        setComposing({
          ...emptyEventForm(date, defaultCalendar, defaultZone),
          startTime: clockOf(from),
          endDate: date,
          endTime: clockOf(to),
        });
      },
      onTap: (minute) => {
        setCreating(null);
        openNewEvent(date, minute);
      },
      onCancel: () => setCreating(null),
    });
  };

  /** Drag an event's body: the whole span moves by the pointer, so the day and the
   *  time both follow it. The point inside the block that was grabbed stays under
   *  the pointer, so grabbing near its bottom does not slide the start. */
  const beginMove = (
    event: React.PointerEvent<HTMLElement>,
    row: DisplayRow,
    date: string,
    drawnStartMin: number,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    if (row.task !== undefined) return;
    if (isProjected(row)) {
      refuseOccurrence(row);
      return;
    }
    const rendered = spanOf(row);
    // The geometry is the shared gesture's (`calendar/gesture.ts`); what is here is
    // what only a pane knows: the optimistic overlay, the one writer, and that the
    // click which follows a drag must not also open the form. The gesture works in
    // DISPLAY coordinates, which is the axis it is drawn on (`rendered`); the write
    // converts back to the note's zone and anchors on the note's own span.
    beginMoveGesture(event, {
      rendered,
      drawnStartMin,
      date,
      onPreview: (next) => {
        draggedRef.current = true;
        setOptimistic((current) => ({ ...current, [row.noteId]: next }));
      },
      onCommit: (next) => {
        void commitSpan(row, next, next.start !== rendered.start || next.end !== rendered.end);
      },
      onCancel: () => {
        draggedRef.current = false;
        clearOptimistic(row.noteId);
      },
    });
  };

  /** Drag an edge to move that instant. ONE write on release, never per move. */
  const beginResize = (
    event: React.PointerEvent<HTMLElement>,
    row: DisplayRow,
    date: string,
    edge: "start" | "end",
  ) => {
    if (event.button !== 0) return;
    event.preventDefault(); // the pointer's default here is a text selection
    event.stopPropagation();
    if (row.task !== undefined) return;
    if (isProjected(row)) {
      refuseOccurrence(row);
      return;
    }
    const rendered = spanOf(row);
    beginResizeGesture(event, {
      rendered,
      date,
      edge,
      onPreview: (next) => setOptimistic((current) => ({ ...current, [row.noteId]: next })),
      onCommit: (next) => {
        void commitSpan(row, next, next.start !== rendered.start || next.end !== rendered.end);
      },
      onCancel: () => clearOptimistic(row.noteId),
    });
  };

  /**
   * THE way to make an event: open the form for a day, and for the hour a gesture
   * named. Every new-event gesture in this pane lands here.
   */
  const openNewEvent = (date: string, minute: number | null = null) => {
    setComposing({
      ...emptyEventForm(date, defaultCalendar, defaultZone),
      startTime:
        minute === null ? NEW_EVENT_HOUR : clockOf(Math.min(minute, DAY_MINUTES - 1)),
    });
  };

  const heading = useMemo(() => {
    switch (view) {
      case "month":
        return monthLabel(anchor, locale);
      case "week": {
        const cells = weekRow(anchor, []);
        const first = parseCivilDate(cells[0]!.date);
        const last = parseCivilDate(cells[6]!.date);
        if (first === null || last === null) return "";
        return `${shortDayLabel(first, locale)} - ${shortDayLabel(last, locale)}`;
      }
      case "day":
        return dayLabel(anchor, locale);
      case "agenda":
        return t("calendar.agendaRange", { days: AGENDA_DAYS });
      default: {
        const exhaustive: never = view;
        return exhaustive;
      }
    }
  }, [view, anchor, t, locale]);

  const clockRange = (row: DisplayRow) =>
    `${formatWallClockTime(row.start.slice(11), display)}${
      row.end === null ? "" : ` – ${formatWallClockTime(row.end.slice(11), display)}`
    }`;

  const chip = (row: DisplayRow, showTime: boolean, showGrip = showTime, dragToMove = true) => (
    <Button
      key={`${row.noteId}-${row.start}`}
      variant="ghost"
      data-testid="calendar.row"
      data-conflicts={row.conflicts ? "true" : undefined}
      data-occurrence={isProjected(row) ? "true" : undefined}
      title={
        row.task !== undefined
          ? t("calendar.taskRow", { date: row.start.slice(0, 10) })
          : isProjected(row)
            ? `${t("calendar.occurrenceOf", { date: occurrenceDate(row) })} · ${clockRange(row)}`
            : undefined
      }
      data-task={row.task !== undefined ? "true" : undefined}
      // A task is not draggable: its date is a `due:` field on a line (or on the
      // note's frontmatter), not an event `start`, and the move writer would patch a
      // field no reader of that line agrees about.
      draggable={dragToMove && row.task === undefined}
      onDragStart={(event) => {
        if (!dragToMove || row.task !== undefined) {
          event.preventDefault();
          return;
        }
        event.stopPropagation();
        setDrag({
          row,
          mode: "move",
          rendered: spanOf(row),
        });
      }}
      // An event opens its form; a task opens the note it is a line in.
      onClick={() => {
        if (row.task !== undefined) {
          ws.openNewTabInFocused(row.noteId);
          return;
        }
        if (isProjected(row)) {
          // An appearance has no note of its own: the panel names the series.
          refuseOccurrence(row);
          return;
        }
        setViewing(row);
      }}
      onContextMenu={
        isProjected(row)
          ? (event) => {
              // The panel that explains what an occurrence is, reachable without
              // dragging one: right-clicking a projected row offers the three
              // answers (edit the series, add a one-off, cancel this one) instead
              // of a menu with a fourth thing that would have no legal write.
              event.preventDefault();
              refuseOccurrence(row);
            }
          : undefined
      }
      className="myne-calendar__chip"
      // The row's colour is the user's own token choice, so it comes per row, and it
      // arrives as ONE variable: the spine and the wash are the same value or they
      // drift the first time one of them is edited.
      style={{ "--calendar-colour": calendarColour(settings, row.calendar) } as CSSProperties}
    >
      {showTime && (
        <span className="myne-calendar__time">
          {row.allDay ? t("calendar.allDay") : formatWallClockTime(row.start.slice(11), display)}
        </span>
      )}
      <span className="myne-calendar__title">{row.title ?? t("calendar.untitled")}</span>
      {/* **The row's marks, in ONE group** (owner, 2026-12-05: the recurring glyph
          "sağ üst köşede olmalı"). Two bare icon children of a column chip stacked
          themselves under the title, in the middle of the block. As a group they
          can be pinned to the corner by the block's own rule in `components.css`,
          and the month cell and agenda keep them inline where a row is one line. */}
      {(row.task !== undefined || row.occurrenceOf !== null) && (
        <span className="myne-calendar__chip-marks">
          {row.task !== undefined && <Icon name="check" size={10} />}
          {row.occurrenceOf !== null ? (
            <span role="img" aria-label={t("recurrence.builder.family")}>
              <Icon name="rotate-ccw" size={10} />
            </span>
          ) : null}
        </span>
      )}
      {/* The grip only where a time axis exists to lengthen an event along: a month
          cell has none, and `⋯` on every row of a 42-cell grid is noise. */}
      {showGrip && (
        <span
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("calendar.resize", { title: row.title ?? t("calendar.untitled") })}
          draggable
          onDragStart={(event) => {
            event.stopPropagation();
            setDrag({
              row,
              mode: "resize",
              rendered: spanOf(row),
            });
          }}
          onClick={(event) => event.stopPropagation()}
          style={{ flex: "0 0 auto", width: "var(--space-2)", cursor: "ns-resize", color: "var(--fg-3)" }}
        >
          <Icon name="more-horizontal" size={10} />
        </span>
      )}
    </Button>
  );

  /** `YYYY-MM-DDTHH:MM`, the device's own clock, in the shape a row's start uses. */
  function currentMinute(): string {
    const at = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
  }

  const dayHeader = (date: string) => {
    const parsed = parseCivilDate(date);
    const weekday =
      parsed === null ? "" : t(`calendar.weekday.${weekdayOf(parsed)}`);
    return (
      <div style={{ display: "flex", alignItems: "center", gap: "var(--space-1)" }}>
        <span style={{ fontSize: "var(--text-xs)", color: "var(--fg-3)" }}>{weekday}</span>
        <span
          style={{
            fontSize: "var(--text-xs)",
            color: date === today ? "var(--accent)" : "var(--fg-2)",
            fontWeight: date === today ? ("var(--weight-medium, 500)" as unknown as number) : undefined,
          }}
          data-testid={date === today ? "calendar.today-header" : undefined}
        >
          {date.slice(8)}
        </span>
        <span style={{ flex: "1 1 auto" }} />
        <IconButton
          icon="plus"
          label={t("calendar.capture.on", { date })}
          iconSize={12}
          onClick={() => openNewEvent(date)}
        />
      </div>
    );
  };

  const monthCell = (cell: ReturnType<typeof monthGrid>[number][number]) => (
    <div
      key={cell.date}
      data-testid="calendar.cell"
      data-date={cell.date}
      data-outside={cell.inMonth ? undefined : "true"}
      data-today={cell.date === today ? "true" : undefined}
      className="myne-calendar__cell"
      onDragOver={(event) => {
        if (drag !== null) event.preventDefault();
      }}
      onDrop={(event) => {
        event.preventDefault();
        void dropOn(cell.date);
      }}
      // Empty space in a day opens the form for it, which is the same dialog the
      // `+` and the header's own `+` open: one way to make an event.
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        openNewEvent(cell.date);
      }}
    >
      <div className="myne-calendar__cellhead">
        <span className="myne-calendar__daynum">{cell.date.slice(8)}</span>
        <span style={{ flex: "1 1 auto" }} />
        <span className="myne-calendar__add">
          <IconButton
            icon="plus"
            label={t("calendar.capture.on", { date: cell.date })}
            iconSize={11}
            onClick={() => openNewEvent(cell.date)}
          />
        </span>
      </div>
      <div className="myne-calendar__events">
        {cell.rows.slice(0, CELL_CHIPS).map((row) => chip(row, true, false))}
      </div>
      {cell.rows.length > CELL_CHIPS && (
        <span className="myne-calendar__more">
          {t("calendar.more", { count: cell.rows.length - CELL_CHIPS })}
        </span>
      )}
    </div>
  );

  const renderMonth = () => {
    const weeks = monthGrid(anchor, rows);
    return (
      <div className="myne-calendar__month" data-testid="calendar.month">
        <div className="myne-calendar__weekdays">
          {WEEKDAY_HEADERS.map((day) => (
            <span key={day} className="myne-calendar__weekday">
              {t(`calendar.weekday.${day}`)}
            </span>
          ))}
        </div>
        <div
          className="myne-calendar__weeks"
          style={{ gridTemplateRows: `repeat(${weeks.length}, minmax(0, 1fr))` }}
        >
          {weeks.map((week) => (
            <div key={week[0]!.date} className="myne-calendar__week">
              {week.map(monthCell)}
            </div>
          ))}
        </div>
      </div>
    );
  };

  const hoursRef = useRef<HTMLDivElement | null>(null);

  /**
   * Land the axis where the day usually starts: the first thing on it, else the
   * current hour, else a working morning. Never midnight, and the slot's own
   * position is the target so the row height stays in the stylesheet.
   */
  useEffect(() => {
    const el = hoursRef.current;
    if (el === null) return;
    const first = rows
      .map(rowHour)
      .filter((hour): hour is number => hour !== null)
      .sort((a, b) => a - b)[0];
    const showsToday = today >= window.start && today <= window.end;
    const hour = first ?? (showsToday ? Number(now.slice(11, 13)) : FIRST_VISIBLE_HOUR);
    const slot = el.querySelector<HTMLElement>(`[data-hour="${hour}"]`);
    if (slot !== null) {
      // The whole axis scrolls now, so the slot has to clear the pinned headers.
      const heads = el.querySelector<HTMLElement>(".myne-calendar__heads");
      const pinned = heads?.getBoundingClientRect().height ?? 0;
      el.scrollTop =
        slot.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - pinned;
    }
    // Only when the surface changes: re-running on every render would fight the
    // reader's own scrolling while the pane ticks its clock.
  }, [view, anchor, window.start]);

  /**
   * A day column with an hour axis, for both views that want one.
   *
   * A list of rows could not answer "at what hour", and gave a person nowhere to
   * put a 14:00 meeting except the form. Each hour is a target of its own.
   */
  /** A timed row as a BLOCK over its own minutes; `layoutDay` owns the geometry and
   *  the overlap split. The grips are a pointer shortcut the form also offers. */
  const timedBlock = (date: string, block: PlacedSpan<DisplayRow>) => {
    const share = 100 / block.columns;
    const minutes = Math.max(block.endMin - block.startMin, MIN_BLOCK_MINUTES);
    const title = block.row.title ?? t("calendar.untitled");
    return (
      <div
        key={block.key}
        className="myne-calendar__block"
        data-testid="calendar.block"
        // The body is the MOVE target; the grips inside it are the edges. A press
        // that does not move still opens the form, which is what the chip's own
        // click does - the drag suppresses it.
        onPointerDown={(event) => beginMove(event, block.row, date, block.startMin)}
        // The span as NUMBERS, so a scenario (and a test in jsdom, which computes
        // no layout) can assert what the block covers instead of reading pixels.
        data-start-minute={block.startMin}
        data-end-minute={block.endMin}
        // Under an hour the block has one line of height and the clock was taking
        // it, so a 20-minute event drew with no name (owner, 2026-11-11).
        data-compact={minutes < COMPACT_BLOCK_MINUTES ? "true" : undefined}
        // **The clock is the GUTTER's job, and the tooltip's** (owner, 2026-12-05:
        // "saati de yazmaya hiç gerek yok"). The block sits at its own time, so a
        // clock line inside it repeated what the axis already said and spent the
        // block's first line — the line the title needs. The exact minute, which
        // the axis cannot show for a 14:35 event, is here and in the form.
        title={`${clockRange(block.row)} ${title}`}
        style={{
          top: `${(block.startMin / DAY_MINUTES) * 100}%`,
          height: `${(minutes / DAY_MINUTES) * 100}%`,
          insetInlineStart: `${block.column * share}%`,
          width: `calc(${share}% - 2px)`,
        }}
      >
        <span
          aria-hidden="true"
          className="myne-calendar__grip"
          data-edge="start"
          title={t("calendar.resize", { title })}
          onPointerDown={(event) => beginResize(event, block.row, date, "start")}
        />
        {chip(block.row, false, false, false)}
        <span
          aria-hidden="true"
          className="myne-calendar__grip"
          data-edge="end"
          title={t("calendar.resize", { title })}
          onPointerDown={(event) => beginResize(event, block.row, date, "end")}
        />
      </div>
    );
  };

  const renderTimeGrid = (cells: ReturnType<typeof weekRow>) => {
    // The gutter is one width for both grids this function renders: the day header
    // row and the hour rows are separate grids, so an intrinsic track would resolve
    // differently in each and the days would stop lining up with their own axis.
    const gridStyle = {
      gridTemplateColumns: `var(--calendar-gutter) repeat(${cells.length}, minmax(0, 1fr))`,
    };
    const band = cells.some((cell) => cell.rows.some((row) => rowHour(row) === null));
    // The axis is drawn in ONE zone, so the line is placed from that zone's clock
    // rather than the device's, which sat an offset away from its own hour.
    const axisZone = zone !== null && zone !== "" ? zone : deviceZone();
    const nowMinute =
      nowMinutesIn(axisZone) ?? minuteOfDay(now.slice(0, 16).replace("T", " "));
    const secondaryClocks = axisDeviceClocks(cells[0]?.date ?? anchor, zone ?? "", deviceZone());
    return (
      <div className="myne-calendar__timegrid" ref={hoursRef} data-testid="calendar.timegrid">
        {/* The headers pin to the top of THIS box, which also scrolls the hours.
            Three sibling grids of `1fr` columns only line up while their boxes are
            one width, and the hours row's own scrollbar made its box narrower: every
            column sat left of its header, and scrolling that row sideways slid the
            grid out from under headers that could not follow. */}
        <div className="myne-calendar__heads">
          <div className="myne-calendar__days" style={gridStyle}>
            <span aria-hidden="true" />
            {cells.map((cell) => (
              <div key={cell.date} className="myne-calendar__dayhead">
                {dayHeader(cell.date)}
              </div>
            ))}
          </div>
          {band && (
            <div className="myne-calendar__allday" style={gridStyle}>
              <span className="myne-calendar__hourlabel">{t("calendar.allDay")}</span>
              {cells.map((cell) => (
                <div key={cell.date} className="myne-calendar__alldaycell">
                  {cell.rows.filter((row) => rowHour(row) === null).map((row) => chip(row, false))}
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="myne-calendar__hours" style={gridStyle} data-testid="calendar.hours">
          {/* Two clocks per hour, as a two-zone week view is read everywhere else:
              the reader's zone names the axis and the DEVICE's time sits under it,
              so a travelling reader converts by glance instead of by arithmetic.
              One axis serves every column, so the whole gutter is derived from the
              leftmost day; `axisDeviceClocks` answers null all the way down when
              the two zones agree, which is the common case and costs it nothing. */}
          <div
            className="myne-calendar__labels"
            aria-hidden="true"
            title={
              secondaryClocks.some((clock) => clock !== null)
                ? t("calendar.axisZones", { zone: cityOf(zone ?? ""), device: cityOf(deviceZone()) })
                : undefined
            }
          >
            {HOURS.map((hour) => {
              const deviceClock = secondaryClocks[hour] ?? null;
              return (
                <span key={hour} className="myne-calendar__hourlabel" data-device={deviceClock !== null ? "true" : undefined}>
                  <span className="myne-calendar__hourlabel-own">{formatWallClockTime(hourValue(hour), display)}</span>
                  {deviceClock !== null && (
                    <span className="myne-calendar__hourlabel-device">
                      {formatWallClockTime(deviceClock, display)}
                    </span>
                  )}
                </span>
              );
            })}
          </div>
          {cells.map((cell) => (
            <div
              key={cell.date}
              data-testid="calendar.cell"
              data-date={cell.date}
              className="myne-calendar__column"
              // A block moves by the POINTER here: the hour axis can express 10:30.
            >
              {HOURS.map((hour) => {
                return (
                  <div
                    key={hour}
                    data-hour={hour}
                    className="myne-calendar__slot"
                    onPointerDown={(event) => beginCreate(event, cell.date)}
                    // A TARGET, not a control: `currentTarget` keeps a press on a
                    // block's own body out of here.
                    onClick={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (draggedRef.current) {
                        draggedRef.current = false;
                        return;
                      }
                      openNewEvent(cell.date, hour * 60);
                    }}
                  />
                );
              })}
              {/* Its own layer, because a slot is an hour tall and an event is not. */}
              <div className="myne-calendar__layer">
                {cell.date === today && nowMinute !== null && (
                  <div
                    aria-hidden="true"
                    data-testid="calendar.now"
                    className="myne-calendar__now"
                    style={{ top: `${(nowMinute / DAY_MINUTES) * 100}%` }}
                  >
                    <span className="myne-calendar__nowdot" />
                    <span className="myne-calendar__nowrule" />
                    <span className="myne-calendar__nowtime">
                      {formatWallClockTime(clockOf(nowMinute), display)}
                    </span>
                  </div>
                )}
                {layoutDay(cell.rows, cell.date).map((block) => timedBlock(cell.date, block))}
                {creating !== null && creating.date === cell.date && (
                  <div
                    className="myne-calendar__ghost"
                    data-testid="calendar.createSpan"
                    data-start-minute={creating.from}
                    data-end-minute={creating.to}
                    style={{
                      top: `${(creating.from / DAY_MINUTES) * 100}%`,
                      height: `${((creating.to - creating.from) / DAY_MINUTES) * 100}%`,
                    }}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  };

  const renderAgenda = () => {
    // The agenda shows each row once, on the day it STARTS: a three-day trip is one
    // line here and three cells in the month grid, because the agenda answers "what
    // begins on this day" rather than "what fills it".
    const byDate = new Map<string, CalendarRow[]>();
    for (const row of rows) {
      const date = row.start.slice(0, 10);
      const bucket = byDate.get(date);
      if (bucket === undefined) byDate.set(date, [row]);
      else bucket.push(row);
    }
    const days: { date: string; rows: CalendarRow[] }[] = [];
    for (let i = 0; i < AGENDA_DAYS; i++) {
      const date = formatCivilDate(addDays(anchor, i));
      days.push({ date, rows: byDate.get(date) ?? [] });
    }
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-1)", overflowY: "auto", minHeight: 0 }}>
        {days.map((day) => (
          <div
            key={day.date}
            data-testid="calendar.dayRow"
            data-date={day.date}
            onDragOver={(event) => {
              if (drag !== null) event.preventDefault();
            }}
            onDrop={(event) => {
              event.preventDefault();
              void dropOn(day.date);
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "var(--space-1)",
                padding: "var(--space-1) 0",
                borderBottom: "1px solid var(--line-1)",
              }}
            >
              {dayHeader(day.date)}
            </div>
            {day.rows.map((row) => (
              <div key={`${row.noteId}-${row.start}`} style={{ padding: "var(--space-0) 0" }}>
                {chip(row, true)}
              </div>
            ))}
          </div>
        ))}
      </div>
    );
  };

  const body = () => {
    switch (view) {
      case "month":
        return renderMonth();
      case "week":
        return renderTimeGrid(weekRow(anchor, rows));
      case "day":
        return renderTimeGrid(dayCells(anchor, rows));
      case "agenda":
        return renderAgenda();
      default: {
        const exhaustive: never = view;
        return exhaustive;
      }
    }
  };

  /**
   * Where "now" is. ONE interval for the whole pane, not a timer per row: the
   * marker is a single line, and recomputing a hundred cells a minute is a fan
   * nobody can hear the reason for.
   */
  const [now, setNow] = useState<string>(() => currentMinute());
  useEffect(() => {
    const id = setInterval(() => setNow(currentMinute()), 60_000);
    return () => clearInterval(id);
  }, []);

  /**
   * Keyboard navigation, on the pane rather than on the window.
   *
   * A calendar is a grid, so the arrows move through it the way every other calendar
   * does: left and right by a day, up and down by a week. `t` jumps to today and `n`
   * starts a note on the anchor day, which are the two things a keyboard user does
   * most and the two that had no key at all.
   *
   * The handler is on the pane because the editor is where the caret usually lives:
   * a window-level listener would eat an arrow key out of a paragraph the user is
   * typing in, which is the failure mode that makes a shortcut worse than none.
   */
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target !== null && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
      return;
    }
    // The DAY is the unit the arrows move in, whatever the view shows: a week view
    // that moved by a week on every keypress would have no way to reach tuesday, and
    // a month view that did would be the only calendar in the world that does.
    const shift = (days: number) => {
      const next = addDays(anchor, days);
      setAnchor(next);
      event.preventDefault();
    };
    switch (event.key) {
      case "ArrowLeft":
        return shift(-1);
      case "ArrowRight":
        return shift(1);
      case "ArrowUp":
        return shift(-7);
      case "ArrowDown":
        return shift(7);
      case "t":
      case "T":
        setAnchor(parseCivilDate(today) ?? todayCivilDate());
        event.preventDefault();
        return;
      case "n":
      case "N":
        openNewEvent(today);
        event.preventDefault();
        return;
      default:
        return;
    }
  };

  /**
   * ONE refusal surface with two homes: inside the occurrence dialog when the write
   * started there, in the bar when it did not. One string, one test id.
   */
  const writeRefusal =
    failure === null ? null : (
      <span
        role="alert"
        style={{ color: "var(--danger)", fontSize: "var(--text-xs)" }}
        data-testid="calendar.writeRefused"
      >
        {t(`calendar.refused.${failure}`)}
      </span>
    );

  return (
    <div
      // No gutters are granted (`PaneView`'s calendar branch): this surface's
      // inset is its own and symmetric, in `components.css` beside the grid's.
      className="myne-calendar"
      data-testid="calendar.pane"
      data-pane={paneId}
      tabIndex={0}
      onKeyDown={onKeyDown}
      role="application"
      aria-label={t("calendar.view.label")}
    >
      <div className="myne-calendar__bar">
        <Segmented
          ariaLabel={t("calendar.view.label")}
          value={view}
          options={[
            { value: "month", label: t("calendar.view.month") },
            { value: "week", label: t("calendar.view.week") },
            { value: "day", label: t("calendar.view.day") },
            { value: "agenda", label: t("calendar.view.agenda") },
          ]}
          onChange={(next) => ws.setCalendarViewState(paneId, next as CalendarView)}
          testId="calendar.view"
        />
        <Button
          variant="ghost"
          data-testid="calendar.today"
          onClick={() => setAnchor(parseCivilDate(today) ?? todayCivilDate())}
        >
          {t("common.today")}
        </Button>
        <IconButton
          icon="chevron-left"
          label={t("calendar.prev")}
          iconSize={14}
          onClick={() => setAnchor((current) => shiftAnchor(view, current, -1))}
        />
        <span style={{ fontSize: "var(--text-xs)", color: "var(--fg-2)", minWidth: 0 }}>{heading}</span>
        <IconButton
          icon="chevron-right"
          label={t("calendar.next")}
          iconSize={14}
          onClick={() => setAnchor((current) => shiftAnchor(view, current, 1))}
        />
        <span style={{ flex: "1 1 auto" }} />
        {/* Which calendars this view draws (owner, 2026-11-10). A multi-select rather
            than a bespoke menu: it is the primitive that already answers "many things,
            each on or off", with search for a vault with a dozen calendars. Unticking
            writes `calendars.<name>.hidden` into the same prefs map the colours use, so the
            choice survives a restart and a second device merges its own. */}
        {calendars.length > 0 && (
          <SearchableSelect
            multiple
            aria-label={t("calendar.calendarsToggle")}
            testId="calendar.calendars"
            options={calendars.map((name) => ({ value: name, label: name }))}
            selected={calendars.filter((name) => isCalendarVisible(settings, name))}
            onChange={(next: string[]) => {
              const shown = new Set(next);
              for (const name of calendars) {
                if (shown.has(name) !== isCalendarVisible(settings, name)) {
                  // Reported, not thrown away: the box re-ticks itself from the
                  // stored value, so a refusal nothing announces looks like a
                  // control that never worked.
                  void Promise.all(
                    hiddenSettingFor(name, !shown.has(name)).map((entry) =>
                      setCalendarSetting(entry.key, entry.value),
                    ),
                  ).catch(() => {
                    toast({
                      message: t("calendar.calendarsToggleFailed"),
                      variant: "error",
                      testId: "calendar.calendars-toast",
                    });
                  });
                }
              }
              setReload((n) => n + 1);
            }}
          />
        )}
        <IconButton
          icon="calendar-plus"
          // The label is what a screen reader announces, and this button was
          // announced as "Title" - the name of the field inside the form it opens.
          label={t("calendar.form.newEvent")}
          iconSize={14}
          onClick={() => setComposing(emptyEventForm(formatCivilDate(anchor), defaultCalendar, defaultZone))}
        />
        {/* `.ics` exchange. In the pane header rather than the palette because it
            is a control for the view you are already in, and it is the only path
            in or out of another calendar (myne-md/myne#1037). */}
        {/* Import is desktop-only: it needs a path-taking open dialog, and the
            browser client has none. Export is not, because a download needs no
            dialog, so the two affordances do not share a gate. */}
        {canImportIcs() && (
        <IconButton
          icon="file-plus"
          label={t("calendar.import")}
          iconSize={14}
          onClick={() => {
            void importIcsIntoVault({ context: eventContext }).then((outcome) => {
              if (outcome.kind === "cancelled") return;
              if (outcome.kind === "refused") {
                toast({
                  message: t(`calendar.importRefused.${outcome.reason}`),
                  variant: "error",
                  testId: "calendar.ics-toast",
                });
                return;
              }
              toast({
                message:
                  outcome.skipped > 0
                    ? t("calendar.importedSkipped", {
                        filename: outcome.filename,
                        count: outcome.created,
                        skipped: outcome.skipped,
                      })
                    : t("calendar.imported", {
                        filename: outcome.filename,
                        count: outcome.created,
                      }),
                variant: "success",
                testId: "calendar.ics-toast",
              });
            });
          }}
        />
        )}
        <IconButton
          icon="download"
          label={t("calendar.export")}
          iconSize={14}
          onClick={() => {
            // The export owns its read: the series, not a window of occurrences.
            void exportIcsFile(formatCivilDate(anchor), windowZone, legacyZone);
          }}
        />
        {occurrence === null && writeRefusal}
        {error === "failed" && (
          <span role="alert" style={{ color: "var(--danger)", fontSize: "var(--text-xs)" }}>
            {t("calendar.loadFailed")}
          </span>
        )}
      </div>

      {occurrence !== null && (
        <CalendarOccurrenceDialog
          occurrence={occurrence}
          retime={retime}
          displayZone={windowZone}
          refusal={writeRefusal}
          onRetimeChange={setRetime}
          onClose={() => {
            setOccurrence(null);
            setRetime("");
          }}
          onEditSeries={() => {
            // A dialog left standing over an inert page would hide the new tab.
            setOccurrence(null);
            ws.openNewTabInFocused(occurrence.refusal.seriesNoteId);
          }}
          onAddOneOff={() => {
            // A NEW note, not an exception on the series: the series is left
            // byte-identical, which is the whole point of the alternative. The seed
            // is the NOTE's own clock and zone, not the display projection: a one-off
            // that inherited the display clock would be a different instant.
            const seed = oneOffSeed({ ...occurrence.row, ...storedSpan(occurrence.row) });
            if (seed === null) return;
            void createEvent(seed, eventContext).then(() => {
              setOccurrence(null);
              setReload((n) => n + 1);
            });
          }}
          onRetime={() => void retimeRow(occurrence.row)}
          onSkip={() => void skipRow(occurrence.row)}
        />
      )}

      {viewing !== null && (
        <CalendarEventCard
          row={viewing}
          displayZone={windowZone}
          onClose={() => setViewing(null)}
          onEdit={() => {
            // One write path: the card hands over to the same form a create uses.
            setEditing(viewing);
            setViewing(null);
          }}
        />
      )}

      {composing !== null && (
        <CalendarEventForm
          initial={composing}
          calendars={calendars}
          eventContext={eventContext}
          onClose={() => {
            setComposing(null);
            setReload((n) => n + 1);
          }}
        />
      )}

      {editing !== null && (
        <CalendarEventForm
          mode="edit"
          initial={formFromRow({ ...editing, ...storedSpan(editing) })}
          calendars={calendars}
          eventContext={eventContext}
          onOpenNote={() => {
            const noteId = editing.noteId;
            setEditing(null);
            ws.openNewTabInFocused(noteId);
          }}
          onClose={() => setEditing(null)}
          onSubmit={async (values) => {
            const plan = planEventForm(values, undefined, { allowMissingTimezone: true });
            if (!plan.ok) return;
            setFailure(null);
            try {
              await applyEventEdit({
                noteId: editing.noteId,
                // The anchor is what the NOTE says, so the guard can only pass when
                // nobody else moved the event: a projected clock is not a byte.
                rendered: storedSpan(editing),
                next: editFromPlan(plan.input),
                io,
                eventContext,
              });
              // `note_update` does not touch the index this pane reads.
              await reindexNote(editing.noteId);
            } catch (err) {
              setFailure(err instanceof EventWriteRefused ? err.reason : null);
              // A real I/O failure is not a refusal: rethrown so it reaches the
              // pane's error surface instead of closing on the old values.
              if (!(err instanceof EventWriteRefused)) throw err;
            } finally {
              setEditing(null);
              setReload((n) => n + 1);
            }
          }}
        />
      )}

      {error === "locked" ? (
        <p style={{ color: "var(--fg-3)", fontSize: "var(--text-sm)" }} data-testid="calendar.lockedShell">
          {t("calendar.locked")}
        </p>
      ) : (
        <div className="myne-calendar__body">
          {body()}
          {unreadable.length > 0 && (
            <div data-testid="calendar.unreadable" style={{ paddingTop: "var(--space-2)" }}>
              <p style={{ fontSize: "var(--text-xs)", color: "var(--fg-3)" }}>
                {t("calendar.unreadable.heading", { count: unreadable.length })}
              </p>
              {unreadable.map((entry) => (
                <p key={entry.noteId} style={{ fontSize: "var(--text-xs)", color: "var(--fg-2)" }}>
                  {entry.title ?? entry.noteId} - {t(`calendar.unreadable.${entry.reason}`)}
                </p>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * One occurrence of a series, and the four honest things to do with it.
 *
 * **Why a dialog** (myne-md/myne#69): this used to be a wrap-prone strip pinned
 * between the header and the grid, wearing `role="alert"`, pushing the calendar
 * down while it was up. Every neighbour of it is already a dialog
 * (`CalendarEventCard`, `CalendarEventForm`), and so is the mobile client's.
 *
 * **Why four answers.** An occurrence is an appearance of a series, not a note
 * (`decisions/storage/0795`), so no drag on it has a legal write. The four writes
 * that do exist are these, and each names what it touches.
 */
function CalendarOccurrenceDialog({
  occurrence,
  retime,
  displayZone,
  refusal,
  onRetimeChange,
  onClose,
  onEditSeries,
  onAddOneOff,
  onRetime,
  onSkip,
}: {
  occurrence: { refusal: OccurrenceRefusal; row: DisplayRow };
  /** The clock the reader typed, `""` until they type one. */
  retime: string;
  /** The zone the calendar's axis counts, so a differing event zone can be named. */
  displayZone: string;
  refusal: ReactNode;
  onRetimeChange: (next: string) => void;
  onClose: () => void;
  onEditSeries: () => void;
  onAddOneOff: () => void;
  onRetime: () => void;
  onSkip: () => void;
}) {
  const { t } = useTranslation();
  // The override this dialog writes is the SERIES' own wall clock, never a display
  // clock: the host applies it in the series' zone (#208). So the field is seeded
  // from the note and labelled with that zone whenever it is not the one on the
  // axis, which is what makes the typed 20:00 unambiguous.
  const stored = storedSpan(occurrence.row);
  const eventZone = occurrence.row.storedZone ?? null;
  const namedZone = eventZone !== null && eventZone !== displayZone ? eventZone : null;
  return (
    <ModalShell
      open
      width={420}
      title={occurrence.refusal.title ?? t("calendar.untitled")}
      labelId="myne-calendar-occurrence-title"
      onClose={onClose}
      testId="calendar.occurrenceRefused"
    >
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}>
        {/* Which appearance this is. No span line follows: the sentence has the date. */}
        <p style={{ margin: 0, fontSize: "var(--text-sm)", color: "var(--fg-2)" }} data-testid="calendar.occurrence.why">
          {t("calendar.occurrence.thisIsOne", { date: occurrence.refusal.occurrenceDate })}
        </p>
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
          <Button variant="primary" onClick={onEditSeries} data-testid="calendar.occurrence.editSeries">
            {t("calendar.occurrence.editSeries")}
          </Button>
          <Button variant="ghost" onClick={onAddOneOff} data-testid="calendar.occurrence.addOneOff">
            {t("calendar.occurrence.addOneOff")}
          </Button>
        </div>
        {/* "Only this day changes" is what separates this write from editing the series. */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--space-2)",
            paddingTop: "var(--space-2)",
            borderTop: "1px solid var(--line-1)",
          }}
        >
          <span style={{ fontSize: "var(--text-sm)", color: "var(--fg-2)" }}>
            {t("calendar.occurrence.retimeHint")}
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", flexWrap: "wrap" }}>
            <TimeField
              label={namedZone === null ? t("calendar.occurrence.retime") : `${t("calendar.occurrence.retime")} · ${namedZone}`}
              value={retime === "" ? null : retime}
              onChange={(next) => onRetimeChange(next ?? "")}
              testId="calendar.occurrence.retime-field"
            />
            {namedZone !== null && (
              // An IANA identifier beside a clock, which is data rather than copy:
              // there is no sentence here to translate.
              <span
                data-testid="calendar.occurrence.retime-zone"
                style={{ fontSize: "var(--text-xs)", color: "var(--fg-3)" }}
              >
                {namedZone}
              </span>
            )}
          </div>
          <Button
            variant="ghost"
            disabled={retime === "" || retime === stored.start.slice(11, 16)}
            onClick={onRetime}
            data-testid="calendar.occurrence.retime"
          >
            {t("calendar.occurrence.retimeSave")}
          </Button>
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-2)" }}>
          <Button variant="ghost" onClick={onSkip} data-testid="calendar.occurrence.skip">
            {t("calendar.occurrence.skip")}
          </Button>
          {refusal}
        </div>
      </div>
    </ModalShell>
  );
}

/**
 * One event, read-only, with the way into the editor.
 *
 * **Why this exists** (owner, 2026-11-28): clicking an event opened the form, so a
 * person who wanted to know what an event WAS got a screen of fields and a Save
 * button — an invitation to change something they had only asked to see. The card
 * answers the question first; Edit is one press further.
 */
function CalendarEventCard({
  row,
  displayZone,
  onClose,
  onEdit,
}: {
  row: DisplayRow;
  /** The zone the calendar is drawing: the second clock's zone, when there is one. */
  displayZone: string;
  onClose: () => void;
  onEdit: () => void;
}) {
  const { t } = useTranslation();
  const display = useDateTimeDisplay();
  // **The record first** (#208). What the note says is the event's own clock in its
  // own zone, and the card is where a person checks it: printing the stored clock
  // bare left "19:30" meaning nothing in particular. A clock plus an IANA
  // identifier is data, not copy, so no locale holds it.
  const stored = storedSpan(row);
  const zone = row.storedZone ?? null;
  const day = stored.start.slice(0, 10);
  const startClock = formatWallClockTime(stored.start.slice(11), display);
  // A timed point with no end is a point, not an all-day event: the card prints
  // the start alone, as the chip does. `end` is nullable on a CalendarRow, and
  // the old fallback labelled 09:00 as "All day" (PR #59 review).
  const when = row.allDay
    ? day
    : (() => {
        const clock =
          stored.end === null
            ? `${day} · ${startClock}`
            : `${day} · ${startClock} – ${formatWallClockTime(stored.end.slice(11), display)}`;
        return zone === null ? clock : `${clock} · ${zone}`;
      })();
  // The same instant where the reader is looking, on its own line and only when the
  // two zones DISAGREE: a card that repeated one clock twice would state one fact
  // twice, and the same clock in two zone ids is not a second fact.
  const elsewhere =
    row.allDay || zone === null || zone === displayZone || row.start === stored.start
      ? null
      : `${row.start.slice(0, 10)} · ${formatWallClockTime(row.start.slice(11), display)}${
          row.end == null ? "" : ` – ${formatWallClockTime(row.end.slice(11), display)}`
        } · ${displayZone}`;
  return (
    <ModalShell
      open
      width={420}
      title={row.task === undefined ? t("calendar.form.viewTitle") : t("calendar.taskRow")}
      labelId="myne-calendar-view-title"
      onClose={onClose}
      testId="calendar.view"
    >
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}>
        <div data-testid="calendar.view.title" style={{ fontSize: "var(--text-lg)", fontWeight: "var(--weight-semibold)" as unknown as number }}>
          {row.title}
        </div>
        <div style={{ fontSize: "var(--text-sm)", color: "var(--fg-2)" }} data-testid="calendar.view.when">
          {when}
        </div>
        {elsewhere !== null && (
          <div style={{ fontSize: "var(--text-sm)", color: "var(--fg-3)" }} data-testid="calendar.view.displayWhen">
            {elsewhere}
          </div>
        )}
        {row.calendar !== null && row.calendar !== undefined && row.calendar !== "" && (
          <div style={{ fontSize: "var(--text-sm)", color: "var(--fg-3)" }} data-testid="calendar.view.calendar">
            {row.calendar}
          </div>
        )}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "var(--space-2)", marginTop: "var(--space-2)" }}>
          <Button variant="ghost" onClick={onClose} data-testid="calendar.view.close">
            {t("common.close")}
          </Button>
          <Button variant="primary" onClick={onEdit} data-testid="calendar.view.edit">
            {t("common.edit")}
          </Button>
        </div>
      </div>
    </ModalShell>
  );
}
