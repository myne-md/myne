// The phone's calendar (myne-md/myne#1037, grill Q11: "all three clients,
// including a full-screen mobile calendar").
//
// # What it is
//
// Month, week and day over ONE set of shared answers, and the same ones the desktop
// pane draws from: `@myne/calendar-grid` says which day an event falls on and how a
// month lays out, `@myne/calendar-layout` says where a block sits on an hour axis and
// what a finger's position means, `@myne/calendar-drag-write` / `@myne/calendar-update`
// are the writers, and `.myne-calendar__*` in `@myne/client-core` is the skin. A phone
// and a laptop cannot disagree about what is on Thursday or where 10:30 is, because
// they are not two implementations that happen to agree: they are one function called
// twice. What IS per-client is only the shape of the surface (a full-screen overlay
// instead of a pane) and the IO below the writers.
//
// # Gestures are pointer gestures, never HTML5 drag
//
// The HTML5 drag attribute does not fire on touch, so every move here is
// `pointerdown` -> `pointermove` -> `pointerup` on the element or its window, exactly
// as the desktop pane does it: press and drag empty space to draw a range, drag a
// block's body to reschedule it, drag its ends to change one instant. A press that
// does not move is a tap and opens the form, so neither gesture is a mode the user
// has to know about — and every one of those changes is also reachable by TYPING in
// the event sheet (its date, start and end fields), which is the alternative WCAG
// 2.5.7 asks for: the drag is an accelerator, never the only path.
//
// # Why the read is not bounded
//
// `bounded` is the MODEL's clamp on this query, not the user's. This screen is the
// owner looking at their own calendar, so it asks for the whole window, the same way
// the desktop pane does.

import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { parseCivilDate, weekdayOf } from "@myne/dialect-civil-date";
import { DEFAULT_DISPLAY, isSupportedTimeZone, todayIn } from "@myne/editor/host/lib/datetimeFormat";
import { Button, Segmented, Sheet, Spinner, TextField } from "../../components";
import { vaultIndicesCalendarRange } from "../../lib/calendar";
import {
  dayCells,
  monthGrid,
  shiftAnchor,
  weekRow,
  windowForView,
} from "@myne/calendar-grid";
import {
  DAY_MINUTES,
  MIN_BLOCK_MINUTES,
  blockGeometry,
  clockOf,
  layoutDay,
  rowHour,
} from "@myne/calendar-layout";
import { beginCreateGesture, beginMoveGesture, beginResizeGesture } from "@myne/calendar-gesture";
import { calendarColour } from "@myne/calendar-colour";
import { visibleRows } from "@myne/calendar-visibility";
import { EventWriteRefused, applyEventMove, type EventSpan } from "@myne/calendar-drag-write";
import type { CivilDate } from "@myne/dialect-civil-date";
import type { CalendarRow } from "@myne/vault-indices";
import { monthLabel } from "@myne/calendar-format";
import { tappable } from "../a11y/tappable";
import { EventComposerSheet } from "./EventComposerSheet";
import { skipOccurrence } from "@myne/calendar-skip";
import { overrideOccurrence } from "@myne/calendar-override";
import { noteRead, noteUpdate } from "../../lib/notes";
import { axisDeviceClocks, deviceZone } from "@myne/time-zones";
import { usePrefs } from "../../lib/use-prefs";

type ViewName = "month" | "week" | "day";

/** The three views, in the order the segmented control shows them. */
const VIEWS: readonly ViewName[] = ["month", "week", "day"];

/** The hours an axis draws: a fixed set, so two days' 14:00 sit level. */
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

/** The one IO the shared writers take, bound to the phone's own note commands. */
const EVENT_IO = {
  readNote: noteRead,
  writeNote: (id: string, body: string, base: string) => noteUpdate(id, body, base),
};

/** Today in the reader's zone (0806); an unresolvable id is the device day (§9.5.2). */
function todayCivil(zone: string | null): CivilDate {
  const usable = zone !== null && isSupportedTimeZone(zone) ? zone : null;
  const day = todayIn({ ...DEFAULT_DISPLAY, timeZone: usable });
  return (parseCivilDate(day) ?? { year: 1970, month: 1, day: 1 }) as CivilDate;
}

/**
 * The seven column headers, Monday first, in the reader's language.
 *
 * `WEEKDAY_HEADERS` is the shared dialect's list of full names — `monday` …
 * `sunday` — which the desktop's wider columns can print. Seven of them across a
 * 390px phone is about 55px each, so they ran together as one word
 * ("MONDAYTUESDAYWEDNESDAY…", owner 2026-11-10). `Intl` already knows the short
 * form for every locale the app ships, so there is no new catalogue key to
 * translate and the header cannot drift from the rest of the date formatting.
 */
function shortWeekdays(locale: string): string[] {
  const format = new Intl.DateTimeFormat(locale, { weekday: "short" });
  // 2024-01-01 was a Monday, which is the grid's first column.
  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(2024, 0, 1 + index);
    return format.format(date);
  });
}

/** The weekday header for a `YYYY-MM-DD`, Monday first like the grid. */
function weekdayHeader(date: string, locale: string): string {
  const civil = parseCivilDate(date);
  if (civil === null) return "";
  const index = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].indexOf(weekdayOf(civil));
  if (index < 0) return "";
  return new Intl.DateTimeFormat(locale, { weekday: "short" }).format(new Date(2024, 0, 1 + index));
}

/** Where a create gesture or a tap opened the composer. */
type ComposeSeed = { date: string; startTime?: string; endTime?: string };

export function CalendarSurface({
  /** Status-bar clearance for this surface's own header row: 0 when an AppHeader
   *  renders above it, the page top when this is the page. Same contract as
   *  `GraphTab`. */
  pageTop = 8,
}: {
  pageTop?: string | number;
}) {
  const { t, i18n } = useTranslation();
  // Which layout this surface is drawn in decides whether it is an overlay or a
  // column; see the root's style comment.
  const [view, setView] = useState<ViewName>("month");
  const [anchor, setAnchor] = useState<CivilDate>(() => todayCivil(null));
  const [selected, setSelected] = useState<string | null>(null);
  const [rows, setRows] = useState<readonly CalendarRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [composing, setComposing] = useState<ComposeSeed | null>(null);

  const [editing, setEditing] = useState<CalendarRow | null>(null);
  const [writeFailed, setWriteFailed] = useState(false);
  /** The range a create-drag is drawing, so the ghost can follow the finger. */
  const [creating, setCreating] = useState<{ date: string; from: number; to: number } | null>(null);
  /** The row whose start time is being changed, and the time typed for it. */
  const [retiming, setRetiming] = useState<{ row: CalendarRow; time: string } | null>(null);
  /** A recurring appearance offers two things a one-off does not, and tapping the block
   *  is where they live now that the month's day list is gone (owner, 2026-11-29). */
  const [occurrenceActions, setOccurrenceActions] = useState<CalendarRow | null>(null);

  // The same prefs the desktop reads: which calendars are switched off and what
  // colour each one draws in. `usePrefs` is the phone's reader over the one prefs
  // command, so this is a read of the vault's own settings and not a copy of them.
  const { prefs } = usePrefs();
  const calendarSettings = prefs.calendar_settings ?? {};

  // The pref resolves after the first render: move the anchor once, and only while it
  // is still the day it started on.
  const zonePref = prefs.timezone ?? null;
  useEffect(() => {
    const deviceDay = todayCivil(null);
    setAnchor((current) =>
      current.year === deviceDay.year && current.month === deviceDay.month && current.day === deviceDay.day
        ? todayCivil(zonePref)
        : current,
    );
  }, [zonePref]);

  const load = useCallback(() => {
    const window = windowForView(view, anchor, 0);
    setFailed(false);
    void vaultIndicesCalendarRange(window.start, window.end, false)
      .then((answer) => setRows(answer.rows))
      .catch(() => {
        setRows([]);
        setFailed(true);
      });
  }, [view, anchor]);
  useEffect(load, [load]);

  /**
   * Cancel one appearance of a series from the phone.
   *
   * The write is the shared one (`@myne/calendar-skip`), so the field's bytes are
   * the same ones the desktop pane writes; only the IO below it is the phone's.
   * A refusal is shown, not swallowed: the row is re-read either way, and a row
   * that came back because the write did not land must not look like one the user
   * never cancelled.
   */
  const skip = useCallback(
    async (row: CalendarRow) => {
      setWriteFailed(false);
      try {
        await skipOccurrence({
          noteId: row.occurrenceOf ?? row.noteId,
          occurrenceDate: row.occurrenceDate ?? row.start.slice(0, 10),
          io: EVENT_IO,
        });
      } catch (err) {
        if (err instanceof EventWriteRefused) setWriteFailed(true);
        else throw err;
      }
      await load();
    },
    [load],
  );

  /**
   * Retime one appearance, through the writer the desktop pane uses.
   *
   * The day and the duration stay (`decisions/storage/0796`), so the sheet asks for
   * a clock only; a date field here would be a move, and a move on an occurrence has
   * no legal write on either client.
   */
  const retime = useCallback(async () => {
    if (retiming === null) return;
    setWriteFailed(false);
    try {
      await overrideOccurrence({
        noteId: retiming.row.occurrenceOf ?? retiming.row.noteId,
        occurrenceDate: retiming.row.occurrenceDate ?? retiming.row.start.slice(0, 10),
        time: retiming.time,
        io: EVENT_IO,
      });
      setRetiming(null);
    } catch (err) {
      if (err instanceof EventWriteRefused) setWriteFailed(true);
      else throw err;
    }
    await load();
  }, [load, retiming]);

  /**
   * ONE writer for every gesture that changes `start`/`end`, so a refused move
   * cannot be shown as landed by the gesture that did not check.
   */
  const commitSpan = useCallback(
    async (row: CalendarRow, rendered: EventSpan, next: EventSpan) => {
      if (next.start === rendered.start && next.end === rendered.end) return;
      setWriteFailed(false);
      try {
        await applyEventMove({ noteId: row.noteId, rendered, next, io: EVENT_IO });
      } catch (err) {
        if (err instanceof EventWriteRefused) setWriteFailed(true);
        else throw err;
      }
      await load();
    },
    [load],
  );

  /**
   * Press and drag on empty hour space: draw the range, then open the form in it.
   * A press that does not move is a TAP, and it opens the form at that hour: on a
   * phone that is the whole "create here" gesture, and it needs no second mode.
   */
  const beginCreate = (event: React.PointerEvent<HTMLDivElement>, date: string) => {
    if (event.button !== 0 || event.target !== event.currentTarget) return;
    if ((event.target as HTMLElement).dataset.hour === undefined) return;
    // A drag draws a range and opens the form in it; a TAP opens the form at that
    // hour, because a phone has no second gesture for "create here".
    beginCreateGesture(event, {
      date,
      onRange: (from, to) => setCreating({ date, from, to }),
      onDrawn: (from, to) => {
        setCreating(null);
        setComposing({ date, startTime: clockOf(from), endTime: clockOf(to) });
      },
      onTap: (minute) => {
        setCreating(null);
        setComposing({ date, startTime: clockOf(minute) });
      },
    });
  };

  /**
   * Drag a block's body: the whole span moves by the pointer, so the DAY and the
   * TIME both follow it and the duration survives. The point that was grabbed stays
   * under the finger, so grabbing near the bottom does not slide the start.
   */
  const beginMove = (
    event: React.PointerEvent<HTMLDivElement>,
    row: CalendarRow,
    date: string,
    drawnStartMin: number,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    if (row.occurrenceOf !== null) return; // an appearance has no legal move on either client
    const rendered: EventSpan = { start: row.start, end: row.end, allDay: row.allDay };
    beginMoveGesture(event, {
      rendered,
      drawnStartMin,
      date,
      onPreview: (next) => {
        // The row follows the finger before the write: one gesture, one write.
        setRows((current) =>
          (current ?? []).map((candidate) =>
            candidate.noteId === row.noteId ? { ...candidate, start: next.start, end: next.end } : candidate,
          ),
        );
      },
      onCommit: (next) => {
        setRows((current) =>
          (current ?? []).map((candidate) =>
            candidate.noteId === row.noteId ? { ...candidate, start: next.start, end: next.end } : candidate,
          ),
        );
        void commitSpan(row, rendered, next);
      },
      // A TAP on a block opens its form: the same door `+` opens, prefilled.
      onTap: () => setEditing(row),
    });
  };

  /** Drag an end to move that instant. One write on release, never per move. */
  const beginResize = (
    event: React.PointerEvent<HTMLSpanElement>,
    row: CalendarRow,
    date: string,
    edge: "start" | "end",
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    if (row.occurrenceOf !== null) return;
    const rendered: EventSpan = { start: row.start, end: row.end, allDay: row.allDay };
    beginResizeGesture(event, {
      rendered,
      date,
      edge,
      onPreview: (next) =>
        setRows((current) =>
          (current ?? []).map((candidate) =>
            candidate.noteId === row.noteId ? { ...candidate, start: next.start, end: next.end } : candidate,
          ),
        ),
      onCommit: (next) => void commitSpan(row, rendered, next),
    });
  };

  // A calendar switched off on any client is off here too: the filter runs on the rows
  // as the host returned them, so it applies to the month grid, the axis and the list.
  // `rows` is null until the read resolves, and a host that answers with nothing
  // leaves it undefined: either way there is no row list yet, and the surface must
  // say "still loading" rather than take the whole app down on a `.filter` of
  // nothing (owner, 2026-11-28: the calendar blanked in the harness).
  const shown = rows == null ? null : visibleRows(calendarSettings, rows);
  /** Whether one of this surface's sheets is up: they are modals, the bar is not. */
  const sheetOpen =
    composing !== null || editing !== null || occurrenceActions !== null || retiming !== null;
  const cells = shown === null ? [] : view === "week" ? weekRow(anchor, shown) : dayCells(anchor, shown);


  /** The chip both the axis and the all-day band draw: one row, one look. */
  const chip = (row: CalendarRow, showTime: boolean) => (
    <div
      key={`${row.noteId}:${row.start}`}
      // `myne-btn` carries the chip SKIN (spine, wash, type) from the shared sheet;
      // the block owns the gesture, so the chip itself is not a control here.
      className="myne-btn myne-calendar__chip"
      data-testid={`calendar.chip.${row.noteId}`}
      data-conflicts={row.conflicts ? "true" : undefined}
      // One variable for the spine and the wash, exactly as the desktop chip does.
      style={{ "--calendar-colour": calendarColour(calendarSettings, row.calendar) } as CSSProperties}
    >
      {showTime && (
        <span className="myne-calendar__time">
          {row.allDay ? t("calendar.allDay") : row.start.slice(11, 16)}
        </span>
      )}
      <span className="myne-calendar__title">{row.title || t("calendar.untitled")}</span>
    </div>
  );

  /** One block on the axis: geometry from the shared layout, gestures on top. */
  const timedBlock = (date: string, block: { row: CalendarRow; startMin: number; endMin: number; key: string; column: number; columns: number }) => {
    const geometry = blockGeometry(block, MIN_BLOCK_MINUTES);
    return (
      <div
        key={block.key}
        className="myne-calendar__block"
        data-testid="calendar.block"
        data-start-minute={block.startMin}
        data-end-minute={block.endMin}
        style={{
          top: geometry.top,
          height: geometry.height,
          insetInlineStart: `calc(${block.column} * (100% / ${block.columns}))`,
          width: `calc(100% / ${block.columns})`,
        }}
        onPointerDown={(event) => {
          // An appearance cannot be dragged, so its press opens what it CAN do:
          // move this one to another time, or cancel just this one.
          if (block.row.occurrenceOf !== null) {
            event.preventDefault();
            setOccurrenceActions(block.row);
            return;
          }
          beginMove(event, block.row, date, block.startMin);
        }}
      >
        {chip(block.row, true)}
        <span
          aria-hidden="true"
          className="myne-calendar__grip"
          data-edge="start"
          onPointerDown={(event) => beginResize(event, block.row, date, "start")}
        />
        <span
          aria-hidden="true"
          className="myne-calendar__grip"
          data-edge="end"
          onPointerDown={(event) => beginResize(event, block.row, date, "end")}
        />
      </div>
    );
  };

  const renderAxis = () => {
    const gridStyle = {
      gridTemplateColumns: `var(--space-7) repeat(${Math.max(cells.length, 1)}, minmax(0, 1fr))`,
    };
    const band = cells.some((cell) => cell.rows.some((row) => rowHour(row) === null));
    // Two clocks per hour (`decisions/storage/0806`): the reader's zone names the axis,
    // the device's time sits under it, and both are null when the zones agree.
    const deviceClocks = axisDeviceClocks(cells[0]?.date ?? anchor, prefs.timezone ?? "", deviceZone());
    return (
      <div className="myne-calendar__timegrid" style={{ flex: "1 1 auto", minHeight: 0 }}>
        <div className="myne-calendar__days" style={gridStyle}>
          <span aria-hidden="true" />
          {cells.map((cell) => (
            <div key={cell.date} className="myne-calendar__dayhead" data-testid={`calendar.dayhead.${cell.date}`}>
              <span style={{ fontSize: "var(--text-xs)", color: "var(--fg-3)" }}>{weekdayHeader(cell.date, i18n.language)}</span>{" "}
              <span style={{ fontSize: "var(--text-sm)" }}>{cell.date.slice(8, 10).replace(/^0/, "")}</span>
            </div>
          ))}
        </div>
        {band && (
          <div className="myne-calendar__allday" style={gridStyle} data-testid="calendar.allday">
            <span className="myne-calendar__hourlabel">{t("calendar.allDay")}</span>
            {cells.map((cell) => (
              <div key={cell.date} className="myne-calendar__alldaycell">
                {cell.rows.filter((row) => rowHour(row) === null).map((row) => chip(row, false))}
              </div>
            ))}
          </div>
        )}
        <div className="myne-calendar__hours" style={gridStyle} data-testid="calendar.hours">
          <div className="myne-calendar__labels" aria-hidden="true">
            {HOURS.map((hour) => {
              const deviceClock = deviceClocks[hour] ?? null;
              return (
                <span key={hour} className="myne-calendar__hourlabel" data-device={deviceClock !== null ? "true" : undefined}>
                  <span className="myne-calendar__hourlabel-own">{`${String(hour).padStart(2, "0")}:00`}</span>
                  {deviceClock !== null && (
                    <span className="myne-calendar__hourlabel-device">{deviceClock}</span>
                  )}
                </span>
              );
            })}
          </div>
          {cells.map((cell) => (
            <div key={cell.date} data-date={cell.date} className="myne-calendar__column" data-testid={`calendar.cell.${cell.date}`}>
              {HOURS.map((hour) => (
                <div key={hour} data-hour={hour} className="myne-calendar__slot" onPointerDown={(event) => beginCreate(event, cell.date)} />
              ))}
              {/* Its own layer, because a slot is an hour tall and an event is not. */}
              <div className="myne-calendar__layer">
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

  return (
    <div
      style={{
        // **An overlay on a phone, a column on a tablet.** On the compact layout the
        // calendar draws OVER the list and the editor and stops above the tab bar,
        // because the bar is the only way back. On the regular classes there is a
        // rail and no bar, and an absolutely positioned surface painted over the
        // rail: the iPad showed a calendar with no navigation (owner, 2026-11-28).
        // In the page's own flow, not an overlay: the AppHeader above it stays
        // visible (owner, 2026-11-29 wants the vault row to remain), and the screen
        // no longer opens with a band of dead space and then jumps up as the layout
        // settles. While one of its sheets is open the surface covers the whole
        // screen instead, one level above the tab bar, so the sheet opens from the
        // very bottom edge rather than floating above the bar.
        ...(sheetOpen
          ? { position: "fixed" as const, top: 0, left: 0, right: 0, bottom: 0, zIndex: "calc(var(--z-dropdown) + 2)" as unknown as number }
          : { position: "relative" as const, flex: "1 1 auto", minWidth: 0, minHeight: 0 }),
        display: "flex",
        flexDirection: "column",
        background: "var(--bg-1)",
      }}
      data-testid="calendar.surface"
    >
      {/* Two rows, because one row was four jobs wide (owner, 2026-11-10).
          It carried paging, the month, Today, a create button and the way out on a
          390px line, so the month — the thing the screen is named after — was the
          one that gave way and rendered as "N". Now the month gets a row to itself, and
          the three controls that act sit on the row below beside the view switch.
          The "+" is gone: tapping a day cell or an hour already opens the composer,
          and a button that duplicates the surface's main gesture is the one that
          makes the header look crowded. */}
      <div
        style={{
          flex: "none",
          display: "flex",
          alignItems: "center",
          gap: "var(--space-1)",
          // Two rows, not three: the Done button is gone (the tab bar and the rail
          // are the way out, and a control that only repeats them costs a row), and
          // Today moved up beside the pager, so the surface keeps its month and its
          // view switch and nothing else (owner, 2026-11-29).
          paddingTop: pageTop,
          paddingInline: 20,
        }}
      >
        <Button
          variant="ghost"
          full={false}
          {...tappable}
          aria-label={t("calendar.prev")}
          data-testid="calendar.prev"
          onClick={() => setAnchor((current: CivilDate) => shiftAnchor(view, current, -1))}
        >
          ‹
        </Button>
        <span
          // Centred between the paging arrows, and the only thing in this row
          // allowed to shrink.
          style={{
            textAlign: "center",
            flex: "1 1 auto",
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontSize: "var(--text-md)",
            fontWeight: "var(--weight-semibold, 600)" as unknown as number,
          }}
          data-testid="calendar.heading"
        >
          {monthLabel(anchor, i18n.language)}
        </span>
        <Button
          variant="ghost"
          full={false}
          {...tappable}
          aria-label={t("calendar.next")}
          data-testid="calendar.next"
          onClick={() => setAnchor((current: CivilDate) => shiftAnchor(view, current, 1))}
        >
          ›
        </Button>
        <span style={{ flex: "1 1 auto" }} />
        <Button variant="ghost" full={false} {...tappable} data-testid="calendar.today" onClick={() => setAnchor(todayCivil(prefs.timezone ?? null))}>
          {t("common.today")}
        </Button>
      </div>

      {/* The view switch on its own row, and the last row: squeezed beside Today and
          Done it lost its last option at 402pt (owner, 2026-11-29). Month / Week / Day
          are the desktop's three views with the desktop's semantics (week moves by
          seven days, day by one) because `shiftAnchor` owns them. */}
      <div style={{ flex: "none", padding: "0 20px var(--space-2)" }}>
        <Segmented
          ariaLabel={t("calendar.view")}
          options={[t("calendar.view.month"), t("calendar.view.week"), t("calendar.view.day")]}
          active={VIEWS.indexOf(view)}
          onChange={(index) => setView(VIEWS[index] ?? "month")}
          testIdPrefix="calendar.view"
          optionValues={[...VIEWS]}
        />
      </div>

      {rows === null ? (
        <div style={{ flex: "1 1 auto", display: "grid", placeItems: "center" }} data-testid="calendar.loading">
          <Spinner />
        </div>
      ) : view === "month" ? (
        // The month FILLS the screen it was given, through the shared stylesheet's
        // own grid (`.myne-calendar__month` → weekday strip + `minmax(0, 1fr)`
        // weeks, `client-core/src/components.css`). It used to be rebuilt inline
        // with a fixed `--target-min` per cell, so six weeks ended a third of the
        // way down the screen and the rest was empty paper (owner, 2026-11-10).
        // The same sheet is what the desktop pane draws, so the two clients now
        // share the layout arithmetic rather than agreeing by eye.
        <div className="myne-calendar__month" style={{ flex: "1 1 auto", padding: "var(--space-0) var(--space-2) var(--space-3)" }} data-testid="calendar.grid">
          <div className="myne-calendar__weekdays">
            {shortWeekdays(i18n.language).map((label) => (
              <span key={label} className="myne-calendar__weekday" style={{ textAlign: "center" }}>
                {label}
              </span>
            ))}
          </div>
          <div className="myne-calendar__weeks" style={{ gridTemplateRows: `repeat(${monthGrid(anchor, shown ?? []).length}, minmax(0, 1fr))` }}>
          {monthGrid(anchor, shown ?? []).map((week, wi) => (
            <div key={wi} className="myne-calendar__week">
              {week.map((cell) => {
                const dayNumber = cell.date.slice(8, 10).replace(/^0/, "");
                const chosen = selected === cell.date;
                return (
                  <button
                    {...tappable}
                    key={cell.date}
                    // A day is a doorway, not a selection: tapping it opens that
                    // day's own view, where the hours are (owner, 2026-11-29).
                    onClick={() => {
                      // The anchor moves with the press, or the day view opens on
                      // today and the day the person tapped is nowhere in it.
                      setAnchor(parseCivilDate(cell.date) ?? anchor);
                      setSelected(cell.date);
                      setView("day");
                    }}
                    data-testid={`calendar.cell.${cell.date}`}
                    aria-pressed={chosen}
                    style={{
                      border: "none",
                      background: "transparent",
                      color: cell.inMonth ? "var(--fg-1)" : "var(--fg-3)",
                      borderRadius: "var(--radius-2)",
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      gap: "var(--space-1)",
                      padding: "var(--space-1) var(--space-0)",
                      cursor: "pointer",
                    }}
                  >
                    {/* The marker is the day's own number, not the cell: a filled
                        column reads as a selected WEEK on a phone (owner, 2026-11-28). */}
                    <span
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        width: 28,
                        height: 28,
                        borderRadius: "var(--radius-pill)",
                        background: chosen ? "var(--accent)" : "transparent",
                        color: chosen ? "var(--accent-on)" : "inherit",
                        fontSize: "var(--text-sm)",
                        fontWeight: chosen ? (600 as unknown as number) : undefined,
                      }}
                    >
                      {dayNumber}
                    </span>
                    {cell.rows.length > 0 && (
                      <span
                        data-testid={`calendar.dot.${cell.date}`}
                        style={{ width: "var(--space-1)", height: "var(--space-1)", borderRadius: "var(--radius-pill)", background: "var(--accent)" }}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          ))}
          </div>
        </div>
      ) : (
        renderAxis()
      )}


      {composing !== null && (
        <EventComposerSheet
          date={composing.date}
          startTime={composing.startTime}
          endTime={composing.endTime}
          onClose={() => setComposing(null)}
          onCreated={() => {
            const day = composing.date;
            setComposing(null);
            setSelected(day);
            load();
          }}
        />
      )}

      {editing !== null && (
        <EventComposerSheet
          date={editing.start.slice(0, 10)}
          edit={editing}
          onClose={() => setEditing(null)}
          onCreated={() => {
            setEditing(null);
            load();
          }}
        />
      )}

      {writeFailed && (
        <p role="alert" style={{ flex: "none", padding: "var(--space-0) var(--space-4)", fontSize: "var(--text-sm)", color: "var(--danger)" }} data-testid="calendar.skipFailed">
          {t("calendar.skipFailed")}
        </p>
      )}

      {occurrenceActions !== null && (
        <Sheet onClose={() => setOccurrenceActions(null)} padded>
          <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }} data-testid="calendar.occurrence-sheet">
            <div>
              <div style={{ fontSize: "var(--text-lg)", fontWeight: "var(--weight-semibold, 600)" as unknown as number }}>
                {occurrenceActions.title || t("calendar.untitled")}
              </div>
              <div style={{ fontSize: "var(--text-sm)", color: "var(--fg-2)" }}>
                {occurrenceActions.allDay ? t("calendar.allDay") : occurrenceActions.start.slice(11, 16)}
                {`  ·  ${occurrenceActions.occurrenceDate ?? occurrenceActions.start.slice(0, 10)}`}
                {occurrenceActions.calendar === null ? "" : `  ·  ${occurrenceActions.calendar}`}
              </div>
            </div>
            <Button
              full
              data-testid="calendar.occurrence.retime-open"
              onClick={() => {
                const row = occurrenceActions;
                setOccurrenceActions(null);
                setRetiming({ row, time: row.allDay ? "" : row.start.slice(11, 16) });
              }}
            >
              {t("calendar.occurrence.retime")}
            </Button>
            <Button
              full
              variant="ghost"
              data-testid="calendar.occurrence.skip-open"
              onClick={() => {
                const row = occurrenceActions;
                setOccurrenceActions(null);
                void skip(row);
              }}
            >
              {t("calendar.occurrence.skip")}
            </Button>
            <Button full variant="ghost" data-testid="calendar.occurrence.close" onClick={() => setOccurrenceActions(null)}>
              {t("common.cancel")}
            </Button>
          </div>
        </Sheet>
      )}

      {retiming !== null && (
        <Sheet onClose={() => setRetiming(null)} padded>
          <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }} data-testid="calendar.retime-sheet">
            <p style={{ margin: 0, fontSize: "var(--text-sm)", color: "var(--fg-2)" }}>
              {t("calendar.occurrence.retimeHint", { date: retiming.row.occurrenceDate ?? retiming.row.start.slice(0, 10) })}
            </p>
            <TextField
              label={t("calendar.occurrence.retime")}
              value={retiming.time}
              onChange={(value) => setRetiming({ row: retiming.row, time: value })}
              testId="calendar.retime.time-field"
            />
            <Button disabled={retiming.time === ""} onClick={() => void retime()} data-testid="calendar.retime.save">
              {t("calendar.occurrence.retimeSave")}
            </Button>
          </div>
        </Sheet>
      )}

      {failed && (
        <p role="alert" style={{ flex: "none", padding: "var(--space-0) var(--space-4) var(--space-4)", fontSize: "var(--text-sm)", color: "var(--danger)" }} data-testid="calendar.error">
          {t("calendar.loadFailed")}
        </p>
      )}
    </div>
  );
}
