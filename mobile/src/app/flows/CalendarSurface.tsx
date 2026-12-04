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

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { parseCivilDate } from "@myne/dialect-civil-date";
import { DEFAULT_DISPLAY, isSupportedTimeZone, todayIn } from "@myne/editor/host/lib/datetimeFormat";
import { Button, Icon, Sheet, SheetHeader, Spinner, TextField } from "../../components";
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
import { tappable } from "../a11y/tappable";
import { EventComposerSheet } from "./EventComposerSheet";
import { ActionRow } from "./editor/sheets/ActionRow";
import { skipOccurrence } from "@myne/calendar-skip";
import { overrideOccurrence } from "@myne/calendar-override";
import { noteRead, noteUpdate } from "../../lib/notes";
import { axisDeviceClocks, deviceZone } from "@myne/time-zones";
import { usePrefs } from "../../lib/use-prefs";
import { isRegularSizeClass, useSizeClass } from "../../formfactor/SizeClassContext";
import { isRtl } from "../../lib/util";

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
  // Not a `WEEKDAYS` lookup: that list spells whole names ("thursday"), so a
  // three-letter index never matched and the week drew bare numbers.
  return weekdayShort(civil, locale);
}

/** The one-row header's controls (owner, 2026-12-04: the header carried 20pt
 *  gutters and 52pt buttons for four items). */
const PAGER_STYLE: CSSProperties = {
  // `--m-touch` (44), not `--target-min` (WCAG's 24px floor): at 24 the pagers read
  // as text with hairlines.
  width: 32,
  height: "var(--m-touch)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  border: "none",
  background: "transparent",
  color: "var(--accent)",
  fontSize: 22,
  lineHeight: 1,
  cursor: "pointer",
  padding: 0,
  flexShrink: 0,
};

/** Today's date in a squircle: the shape says "a day", the number says which. */
const TODAY_STYLE: CSSProperties = {
  // A SQUIRCLE, 40x40 with a 12pt radius.
  width: 40,
  height: 40,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  border: "none",
  borderRadius: 12,
  background: "var(--accent-soft)",
  color: "var(--accent)",
  fontSize: 17,
  fontWeight: 700,
  cursor: "pointer",
  flexShrink: 0,
  fontVariantNumeric: "tabular-nums",
};

/**
 * The page title: the day on the day view, the month on week and month, and the
 * year only when it is not the current one.
 */
function headingLabel(anchor: CivilDate, view: ViewName, locale: string, today: CivilDate): string {
  const year = anchor.year === today.year ? "" : ` ${anchor.year}`;
  if (view === "day") {
    // Two lines on the day view (owner, 2026-12-04): the day itself is the page
    // title and the month is context under it, so "Thu 10" carries the weight and
    // "December" is the small line — one long run at 32pt made the date a
    // sentence that had to shrink to fit beside four controls.
    return `${weekdayShort(anchor, locale)} ${anchor.day}`;
  }
  const month = new Intl.DateTimeFormat(locale, { month: "long" }).format(
    new Date(anchor.year, anchor.month - 1, 1),
  );
  return `${month}${year}`;
}

/** The day view's second line: the month, and the year only when it is not this one. */
function subheadingLabel(anchor: CivilDate, locale: string, today: CivilDate): string {
  const month = new Intl.DateTimeFormat(locale, { month: "long" }).format(
    new Date(anchor.year, anchor.month - 1, 1),
  );
  return anchor.year === today.year ? month : `${month} ${anchor.year}`;
}

/** A weekday's short name, in the reader's locale. */
function weekdayShort(date: CivilDate, locale: string): string {
  // `Date.UTC` keeps the calendar arithmetic civil, the same way `weekdayOf` does:
  // no local instant, so no DST edge can move the day. The formatter needs the
  // matching `timeZone: "UTC"`: without it the UTC midnight is rendered in the
  // reader's zone, and every zone west of Greenwich names the previous weekday.
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
    new Date(Date.UTC(date.year, date.month - 1, date.day)),
  );
}

/**
 * Shrink the title until it fits rather than ellipsising it: a 390pt phone cannot
 * hold "September 2027" at 32pt beside two pagers, a dropdown and the today chip,
 * and "Septembe…" reads as broken. Measured, not guessed — `scrollWidth` against
 * `clientWidth`, two points at a time, down to the floor.
 */
/** How long after a swipe its own press stays that swipe, so the create form does not
 *  open behind a page turn. */
const SWIPE_TAP_WINDOW_MS = 500;

/** True when a press at `now` belongs to a swipe that fired at `firedAt`. */
export function belongsToSwipe(firedAt: number, now: number): boolean {
  return now - firedAt < SWIPE_TAP_WINDOW_MS;
}

const TITLE_MAX_PX = 32;
const TITLE_MIN_PX = 20;

function useFitTitle(text: string) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const fit = () => {
      let size = TITLE_MAX_PX;
      el.style.fontSize = `${size}px`;
      while (el.scrollWidth > el.clientWidth && size > TITLE_MIN_PX) {
        size -= 2;
        el.style.fontSize = `${size}px`;
      }
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [text]);
  return ref;
}

/** A pager, not `<Button>`: a chevron in a 32pt column, with no label to pad for. */
function PagerButton({
  label,
  testId,
  glyph,
  onClick,
}: {
  label: string;
  testId: string;
  glyph: string;
  onClick: () => void;
}) {
  return (
    <button type="button" aria-label={label} data-testid={testId} onClick={onClick} {...tappable} style={PAGER_STYLE}>
      {glyph}
    </button>
  );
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
  const { sizeClass } = useSizeClass();
  /** One 20pt gutter and one maximum width, so the title and the grid share a box. */
  const isRegular = isRegularSizeClass(sizeClass);
  const [view, setView] = useState<ViewName>("month");
  const [anchor, setAnchor] = useState<CivilDate>(() => todayCivil(null));
  const [selected, setSelected] = useState<string | null>(null);
  const [rows, setRows] = useState<readonly CalendarRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [composing, setComposing] = useState<ComposeSeed | null>(null);
  /** The one-row header's view dropdown (Month / Week / Day). */
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  /** How tall an hour draws: a phone fits 24 of them in about 430pt, so pinching out
   *  gives the hours room and pinching in puts the whole day back on one screen. */
  const [hourScale, setHourScale] = useState(1);
  /** The touch a drag is being measured from, and whether it already moved a period. */
  const swipeRef = useRef<{ x: number; y: number; fired: boolean } | null>(null);
  /** The two-finger spread a pinch is being measured from. */
  const pinchRef = useRef<{ spread: number; scale: number } | null>(null);
  /** When the last swipe moved the period, so the press it also started is not
   *  read as a tap. */
  const swipeFiredAt = useRef(0);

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
  /** The month heading, with the year only off the current year. */
  const today = todayCivil(prefs.timezone ?? null);
  const monthHeading = headingLabel(anchor, view, i18n.language, today);
  const headingRef = useFitTitle(monthHeading);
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
    // Without this the finger that paged the week left the create form behind it.
    const swiped = () => belongsToSwipe(swipeFiredAt.current, Date.now());
    // A drag draws a range and opens the form in it; a TAP opens the form at that
    // hour, because a phone has no second gesture for "create here".
    beginCreateGesture(event, {
      date,
      onRange: (from, to) => {
        if (swiped()) return;
        setCreating({ date, from, to });
      },
      onDrawn: (from, to) => {
        setCreating(null);
        if (swiped()) return;
        setComposing({ date, startTime: clockOf(from), endTime: clockOf(to) });
      },
      onTap: (minute) => {
        setCreating(null);
        if (swiped()) return;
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
  /**
   * **A horizontal swipe moves the period, a pinch resizes the hour grid.** Touch
   * events, not pointer events: the create-drag, the block move and the resize grip
   * are pointer gestures on this same surface, so a second pointer stream would
   * cancel them. A touch starting on a block, a chip or inside a modal is left
   * alone — those own their drag.
   */
  const swipeStart = (event: React.TouchEvent) => {
    pinchRef.current = null;
    if (event.touches.length === 2) {
      const [a, b] = [event.touches[0], event.touches[1]];
      pinchRef.current = { spread: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), scale: hourScale };
      swipeRef.current = null;
      return;
    }
    swipeRef.current = null;
    if (event.touches.length !== 1) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(".myne-calendar__block, .myne-calendar__chip, .myne-calendar__ghost, [data-overlay='modal']") != null) return;
    swipeRef.current = { x: event.touches[0].clientX, y: event.touches[0].clientY, fired: false };
  };

  const swipeMove = (event: React.TouchEvent) => {
    if (event.touches.length === 2) {
      const pinch = pinchRef.current;
      if (pinch === null || view === "month") return;
      const [a, b] = [event.touches[0], event.touches[1]];
      const spread = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const next = Math.min(1.8, Math.max(0.6, (pinch.scale * spread) / Math.max(pinch.spread, 1)));
      setHourScale(Math.round(next * 20) / 20);
      return;
    }
    const swipe = swipeRef.current;
    if (swipe === null || swipe.fired || event.touches.length !== 1) return;
    const dx = event.touches[0].clientX - swipe.x;
    const dy = event.touches[0].clientY - swipe.y;
    // Mostly horizontal, and far enough not to be the start of a create-drag.
    if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    swipe.fired = true;
    swipeFiredAt.current = Date.now();
    // Rightwards goes back, except in a right-to-left locale.
    const step = (dx < 0) !== isRtl() ? 1 : -1;
    setAnchor((current: CivilDate) => shiftAnchor(view, current, step));
  };

  const swipeEnd = (event: React.TouchEvent) => {
    if (event.touches.length === 0) {
      swipeRef.current = null;
      pinchRef.current = null;
    }
  };

  const sheetOpen =
    composing !== null ||
    editing !== null ||
    occurrenceActions !== null ||
    retiming !== null ||
    viewMenuOpen;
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
      <div
        className="myne-calendar__timegrid"
        // `zoom`, so the hour rows and their labels scale together.
        style={{ flex: "1 1 auto", minHeight: 0, zoom: view === "month" ? undefined : hourScale }}
        data-testid="calendar.timegrid"
      >
        {/* The day view has one column and its title names the date, so it draws no
            day-head strip: a lone "9" there attached to nothing. */}
        {view !== "day" && (
          <div className="myne-calendar__days" style={gridStyle}>
            <span aria-hidden="true" />
            {cells.map((cell) => (
              // The abbreviated weekday over its date, as the month strip reads.
              <div
                key={cell.date}
                className="myne-calendar__dayhead"
                data-testid={`calendar.dayhead.${cell.date}`}
                style={{ display: "flex", flexDirection: "column", alignItems: "center", lineHeight: 1.2 }}
              >
                <span style={{ fontSize: "var(--text-xs)", color: "var(--fg-3)" }}>{weekdayHeader(cell.date, i18n.language)}</span>
                <span style={{ fontSize: "var(--text-sm)" }}>{cell.date.slice(8, 10).replace(/^0/, "")}</span>
              </div>
            ))}
          </div>
        )}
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
        // **An overlay on a phone, a column on a tablet**: compact draws over the
        // list and stops above the tab bar; regular sits beside the rail.
        // The fixed overlay is a PHONE rule: there the sheet has to clear the tab
        // bar. On the regular classes it only threw the rail away.
        ...(sheetOpen && !isRegular
          ? { position: "fixed" as const, top: 0, left: 0, right: 0, bottom: 0, zIndex: "calc(var(--z-dropdown) + 2)" as unknown as number }
          : { position: "relative" as const, flex: "1 1 auto", minWidth: 0, minHeight: 0 }),
        ...(isRegular ? { paddingInline: 20, maxWidth: 980, width: "100%", marginInline: "auto" } : {}),
        display: "flex",
        flexDirection: "column",
        background: "var(--bg-1)",
      }}
      data-testid="calendar.surface"
      onTouchStart={swipeStart}
      onTouchMove={swipeMove}
      onTouchEnd={swipeEnd}
      onTouchCancel={swipeEnd}
    >
      {/* ONE row (owner, 2026-12-04): `‹ › December  [Month ▾]  [4]`.
          Two rows cost a third of the phone's height for four controls that fit
          on one line, and the arrows now sit BESIDE the month name instead of
          flanking it, so the title reads as one object rather than as a title
          squeezed between two chevrons. The year appears only when the month is
          not in the current year: repeating "2026" eleven months out of twelve
          is chrome that says nothing.
          Today is a squircle carrying the date, which answers "which day is this
          view anchored on" without a word. */}
      <div
        style={{
          flex: "none",
          display: "flex",
          alignItems: "center",
          gap: 2,
          paddingTop: pageTop,
          // Phone: 8, a third of the old 20pt gutter. Regular: 0, because the
          // surface itself carries the 20pt frame.
          paddingInline: isRegular ? 0 : 8,
          // The 12pt every other page leaves under its title row.
          paddingBottom: 12,
        }}
      >
        {/* Title first, pagers after it (owner, 2026-12-04: "december ve < >
            kısımlarının yerini switchle"). The month now starts on the page's
            own left gutter, exactly where every other destination puts its title,
            and the two arrows sit beside it as the controls they are. */}
        <span
          style={{
            // `0 1 auto`: the title takes the width its text needs, so the pagers
            // sit beside it instead of being pushed to the far end.
            flex: "0 1 auto",
            minWidth: 0,
            overflow: "hidden",
            marginInlineEnd: 2,
            display: "flex",
            flexDirection: view === "day" ? "column" : "row",
            alignItems: view === "day" ? "flex-start" : "baseline",
          }}
        >
          <span
            ref={headingRef}
            style={{
              minWidth: 0,
              overflow: "hidden",
              whiteSpace: "nowrap",
              // The page-title size every destination draws.
              fontSize: 32,
              fontWeight: 700,
              letterSpacing: "-0.025em",
              lineHeight: view === "day" ? 1.05 : undefined,
              color: "var(--fg-display)",
            }}
            data-testid="calendar.heading"
          >
            {monthHeading}
          </span>
          {view === "day" && (
            // The month is context under the day that is the page's title.
            <span
              style={{ fontSize: 15, fontWeight: 600, color: "var(--fg-3)", whiteSpace: "nowrap", marginTop: 1 }}
              data-testid="calendar.subheading"
            >
              {subheadingLabel(anchor, i18n.language, today)}
            </span>
          )}
        </span>
        <PagerButton label={t("calendar.prev")} testId="calendar.prev" glyph="‹" onClick={() => setAnchor((current: CivilDate) => shiftAnchor(view, current, -1))} />
        <PagerButton label={t("calendar.next")} testId="calendar.next" glyph="›" onClick={() => setAnchor((current: CivilDate) => shiftAnchor(view, current, 1))} />
        <span style={{ flex: "1 1 auto" }} />
        {/* The app's OWN secondary button, because the first cut of this was a
            hand-rolled bordered box that matched nothing else on the screen
            (owner, 2026-12-04). */}
        <Button
          variant="secondary"
          full={false}
          onClick={() => setViewMenuOpen(true)}
          aria-haspopup="dialog"
          aria-expanded={viewMenuOpen}
          data-testid="calendar.view-menu"
          style={{ minHeight: 40, height: 40, padding: "0 8px", gap: 2, fontSize: 14 }}
        >
          {t(`calendar.view.${view}`)}
          <Icon name="chevron-down" size={14} color="var(--fg-3)" />
        </Button>
        {/* A date chip, not `<Button>`: a day number in a squircle no variant draws. */}
        <button
          type="button"
          onClick={() => setAnchor(todayCivil(prefs.timezone ?? null))}
          aria-label={t("common.today")}
          data-testid="calendar.today"
          // Two different controls, so 8pt apart and not the row's 2pt gap.
          style={{ ...TODAY_STYLE, marginInlineStart: 8 }}
        >
          {todayCivil(prefs.timezone ?? null).day}
        </button>
      </div>

      {viewMenuOpen && (
        <Sheet onClose={() => setViewMenuOpen(false)} padded>
          {/* 18pt, the same inset `ActionRow` gives the option rows below, so the
              title and the options share one left edge (owner, 2026-12-04). */}
          <SheetHeader
            title={t("calendar.viewMenu")}
            actionLabel={t("common.done")}
            onAction={() => setViewMenuOpen(false)}
            testId="calendar.view-done"
          />
          {VIEWS.map((name) => (
            <ActionRow
              key={name}
              icon={name === "month" ? "columns-2" : name === "week" ? "file-text" : "clock"}
              label={t(`calendar.view.${name}`)}
              testId={`calendar.view-${name}`}
              onClick={() => {
                setView(name);
                setViewMenuOpen(false);
              }}
            />
          ))}
        </Sheet>
      )}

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
