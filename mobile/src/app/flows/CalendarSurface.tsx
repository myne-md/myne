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
import { formatCivilDate, parseCivilDate } from "@myne/dialect-civil-date";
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
import { beginHoldCreateGesture, beginMoveGesture, beginResizeGesture, beginTapGesture } from "@myne/calendar-gesture";
import { CALENDAR_COLOUR_SETTING_PREFIX, calendarColour } from "@myne/calendar-colour";
import { knownCalendars, visibleRows } from "@myne/calendar-visibility";
import { EventWriteRefused, applyEventMove, type EventSpan, type EventWriteRefusal } from "@myne/calendar-drag-write";
import type { CivilDate } from "@myne/dialect-civil-date";
import type { CalendarRow } from "@myne/vault-indices";
import { tappable } from "../a11y/tappable";
import { EventComposerSheet } from "./EventComposerSheet";
import { ActionRow } from "./editor/sheets/ActionRow";
import { skipOccurrence } from "@myne/calendar-skip";
import { overrideOccurrence } from "@myne/calendar-override";
import { noteRead, noteUpdate } from "../../lib/notes";
import { axisDeviceClocks, deviceZone, nowMinutesIn } from "@myne/time-zones";
import { usePrefs } from "../../lib/use-prefs";
import { calendarEventContextFromSettings, resolveDefaultZone } from "../../lib/prefs";
import { isRtl } from "../../lib/util";
import { isRegularSizeClass, useSizeClass } from "../../formfactor/SizeClassContext";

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
  // An ABBREVIATED month (owner, 2026-12-04: "december november falan yazan yerde
  // kısaltma ay kullanalım"): "December 2026" at 32pt spends the whole title row
  // on a word the grid below already spells out seven columns wide, and the
  // abbreviation is what fits beside the pagers, the view menu and the today chip
  // without shrinking the type. `short` is the locale's own abbreviation, not a
  // `slice(0, 3)` of the long name: June is "Haz" in Turkish, not "Haz".
  const month = new Intl.DateTimeFormat(locale, { month: "short" }).format(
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

/** One hour's height at rest: `--space-7`, the height the shared skin gives a slot. */
const HOUR_BASE_PX = 48;
/** Absolute pinch floor; the live minimum is `minimumHourHeightPx`, so 24 rows reach the bottom. */
const HOUR_MIN_PX = 24;
const HOUR_MAX_PX = 120;

/** How long a page slide takes, and the fallback the commit arms in case the
 *  transition never reports (a reduced-motion profile can suppress it, and a
 *  transform that does not animate never fires `transitionend`). */
const PAGE_SLIDE_MS = 260;

/** How wide one page of the strip is: a third of the track, or a phone's width
 *  when the track has not been laid out yet. */
function pageWidthOf(track: { clientWidth: number } | null): number {
  const width = track?.clientWidth ?? 0;
  return width > 0 ? Math.round(width / 3) : 320;
}

/** The rows the strip needs: the previous page's window through the next page's.
 *
 *  **One page is not enough, and reading only the anchor's window is what made the
 *  drag preview an empty page** — week and day neighbours had no rows at all, and a
 *  month neighbour lost every day outside the anchor's grid. Each page's cells are
 *  still built from its OWN anchor, so the anchor renders exactly as it did.
 *
 *  `windowForView` stays the authority on what a page covers: the union of three of
 *  its answers cannot drift from the page it is previewing. */
function windowForStrip(view: ViewName, anchor: CivilDate): { start: string; end: string } {
  const pages = [anchor, shiftAnchor(view, anchor, -1), shiftAnchor(view, anchor, 1)].map((pageAnchor) =>
    windowForView(view, pageAnchor, 0),
  );
  // Wall-clock strings, so `min`/`max` is the string order: every start is a bare
  // date and every end is a date plus ` 23:59`, and both sort chronologically.
  return pages.reduce((span, page) => ({
    start: page.start < span.start ? page.start : span.start,
    end: page.end > span.end ? page.end : span.end,
  }));
}

/** Shortest hour height that still fills `freeHeight`: 24 rows reach the bottom, rounded up. */
export function minimumHourHeightPx(freeHeight: number): number {
  if (!(freeHeight > 0)) return HOUR_MIN_PX;
  return Math.max(HOUR_MIN_PX, Math.ceil(freeHeight / HOURS.length));
}

/** Usable hour height: the scrolling axis minus its pinned day strip / all-day band. */
function hourFloorOf(box: HTMLElement | null): number {
  if (box === null) return HOUR_MIN_PX;
  const pinned = box.querySelector(".myne-calendar__heads")?.getBoundingClientRect().height ?? 0;
  return minimumHourHeightPx(box.clientHeight - pinned);
}

/** Clamp a pinched hour height, keeping it on whole pixels. */
function clampHourHeight(px: number, minimum: number = HOUR_MIN_PX): number {
  return Math.round(Math.min(HOUR_MAX_PX, Math.max(Math.max(HOUR_MIN_PX, minimum), px)));
}

/** The drag's translation, with resistance past one page: the neighbour keeps
 *  coming, at a fifth of the finger's speed, so the edge of the page stays
 *  visible and says "this is the end" without a rubber band that snaps. */
function withResistance(dx: number, width: number): number {
  const limit = Math.max(width, 1);
  if (Math.abs(dx) <= limit) return dx;
  const over = Math.abs(dx) - limit;
  return Math.sign(dx) * (limit + over / 5);
}

/** True when a press at `now` belongs to a swipe that fired at `firedAt`. */
export function belongsToSwipe(firedAt: number, now: number): boolean {
  return now - firedAt < SWIPE_TAP_WINDOW_MS;
}

/**
 * Where the axis has to scroll to keep the minute under the fingers while the
 * hour rows scale by `ratio`. The day strip is pinned in the same box and does
 * not scale, so the ratio is taken about the line the hours begin at; taking it
 * about the box's top drifts by `pinned * (ratio - 1)` every frame.
 */
export function pinchedScrollTop(
  from: { scrollTop: number; anchorY: number; pinnedHeight: number },
  ratio: number,
): number {
  const { scrollTop, anchorY, pinnedHeight } = from;
  return pinnedHeight + (scrollTop + anchorY - pinnedHeight) * ratio - anchorY;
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
  const [hourHeight, setHourHeight] = useState(HOUR_BASE_PX);
  /** How far the page strip is dragged, in px, signed: negative right-to-left.
   *  The REF is what the gesture reads: `swipeEnd` fires from a handler created
   *  before the last `touchmove` re-rendered, so reading the state there read 0
   *  and every drag sprang back. */
  const [dragX, setDragX] = useState(0);
  const dragXRef = useRef(0);
  /** One writer, so the ref and the transform can never disagree. */
  const moveStrip = (px: number) => {
    dragXRef.current = px;
    setDragX(px);
  };
  /** The SETTLE: an offset written one frame after the finger lifts.
   *
   *  The transform's transition is off while `dragging`, and the release clears it
   *  in the same React batch that would write the new offset, so whether the slide
   *  animated depended on which of the two the commit order happened to apply
   *  first. The owner saw the losing case: "bırakınca o kadar anlık jump ediyor ki
   *  ileri mi gitti gitmedi mi anlamıyorum" (2026-12-07). Writing the offset on the
   *  next frame makes the order explicit: that frame already carries the enabled
   *  transition, so the strip travels from where the finger stopped. */
  const settleStrip = (px: number) => {
    window.requestAnimationFrame(() => moveStrip(px));
  };
  /** The page slide is IN FLIGHT: a second commit would land mid-transition and
   *  swap the anchor twice. */
  const snapRef = useRef<1 | -1 | null>(null);
  /** Suppress the transition for exactly one paint, after a slide has landed, so
   *  the invisible re-centre cannot be animated (that re-centre is what the owner
   *  saw as "bırakınca bir kere daha kayıyor"). */
  const [noTransition, setNoTransition] = useState(false);

  /** Slide one page and change the anchor when the slide LANDS.
   *
   *  Both entry points share this - the drag's release and the two pagers - so a
   *  dragged month and an arrowed one move the same way (owner, 2026-12-05: "oklarda
   *  ileri geri yaparken de smooth geçmeli").
   *
   *  The anchor moves in `onTransitionEnd`, not on a timer: the old code used a
   *  `setTimeout(PAGE_SLIDE_MS)`, and when the reset fired on the transition's own
   *  last frame the browser had not committed the slide yet, so the re-centre WAS
   *  animated and the strip visibly slid twice. An event cannot race the thing that
   *  emits it. */
  const snapTimerRef = useRef<number | null>(null);
  const commitPage = (dir: 1 | -1): boolean => {
    const width = stripWidth();
    if (width <= 0 || snapRef.current !== null) return false;
    snapRef.current = dir;
    setDragging(false);
    // **Which way the TRACK slides is not which way the page moves**: under RTL the
    // three flex children are laid out from the right, so `dir` names the page but
    // the offset that brings it on screen is mirrored. `-dir * width` slid it to the
    // page opposite the one it was about to show (owner round, D7).
    // Written through the settle, so the transition is enabled on the frame this
    // offset lands on (see `settleStrip`).
    settleStrip((dir === 1) !== isRtl() ? -width : width);
    // **Both triggers, and `settlePage` is idempotent.** The event is the accurate
    // one; the timer is what keeps a suppressed transition (reduced motion, a
    // viewer that does not animate) from freezing the calendar on the old month.
    snapTimerRef.current = window.setTimeout(settlePage, PAGE_SLIDE_MS + 80);
    return true;
  };

  /** The pager's width: one visible page. Read from the track's PARENT, because
   *  the track itself is three pages wide, and fall back to `pageWidthOf` where the
   *  document has no layout (a test environment), which is the same 320pt default
   *  the drag uses. */
  const stripWidth = (): number => {
    const page = stripRef.current?.parentElement?.clientWidth ?? 0;
    return page > 0 ? page : pageWidthOf(stripRef.current);
  };

  const settlePage = (event?: React.TransitionEvent) => {
    const dir = snapRef.current;
    if (dir === null) return;
    // **Only the TRACK's own transform ends a slide.** React's handler bubbles, so
    // a chip's hover fade or a cell's own transition inside the strip ended the
    // slide early and the month changed mid-flight (caught in a browser by sampling
    // the transform; jsdom never fires either event).
    if (event !== undefined && (event.target !== stripRef.current || event.propertyName !== "transform")) {
      return;
    }
    snapRef.current = null;
    if (snapTimerRef.current !== null) {
      window.clearTimeout(snapTimerRef.current);
      snapTimerRef.current = null;
    }
    setNoTransition(true);
    setAnchor((current: CivilDate) => shiftAnchor(view, current, dir));
    moveStrip(0);
    // **Two frames, not one.** Re-enabling inside a single `requestAnimationFrame`
    // still ran BEFORE the browser had painted the re-centred frame, so it
    // transitioned from the old offset to the new one - the "bırakınca bir kere
    // daha kayıyor" the owner reported, reproduced in a browser by sampling the
    // transform. The first frame flushes the no-transition state, the second
    // restores the transition once that state is on screen.
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => setNoTransition(false));
    });
  };
  /** True while a finger is on the strip, so the transform follows it with no
   *  transition; false while it springs back or slides home. */
  const [dragging, setDragging] = useState(false);
  /** The touch a drag is being measured from, and how wide the strip is. */
  const swipeRef = useRef<{ x: number; y: number; fired: boolean; width: number } | null>(null);
  /** The two-finger spread a pinch is being measured from, with the scroll
   *  offset it started on so the hour under the fingers stays put. */
  const pinchRef = useRef<{
    spread: number;
    height: number;
    scrollTop: number;
    anchorY: number;
    /** The pinned day strip's height, in the same box's scroll content. */
    pinnedHeight: number;
    /** Pinch floor for this axis: 24 rows reach the bottom. */
    minimum: number;
  } | null>(null);
  /** The axis's scrolling box: the timegrid, not the hours row inside it. */
  const hoursRef = useRef<HTMLDivElement>(null);
  /** Where the axis should sit once the new hour height has been laid out. */
  const pendingScrollTop = useRef<number | null>(null);

  // A pinch writes its offset AFTER the new hour height is in the DOM: assigning
  // `scrollTop` in the same turn clamps it against the OLD scroll height, so a
  // pinch near the bottom of the day landed short.
  useLayoutEffect(() => {
    const target = pendingScrollTop.current;
    if (target === null) return;
    pendingScrollTop.current = null;
    const box = hoursRef.current;
    if (box !== null) box.scrollTop = target;
  }, [hourHeight]);
  // Keep the hour floor current when the view, rows or window height changes.
  useLayoutEffect(() => {
    if (view === "month") return;
    const fitFloor = () => {
      const floor = hourFloorOf(hoursRef.current);
      setHourHeight((h) => (h < floor ? floor : h));
    };
    fitFloor();
    window.addEventListener("resize", fitFloor);
    return () => window.removeEventListener("resize", fitFloor);
  }, [view, rows, sizeClass]);
  /** When the last swipe moved the period, so the press it also started is not
   *  read as a tap. */
  const swipeFiredAt = useRef(0);
  /** The strip's own width, measured on the first touch: the commit threshold is
   *  a fraction of the page, not a magic pixel count on one phone. */
  const stripRef = useRef<HTMLDivElement>(null);

  const [editing, setEditing] = useState<CalendarRow | null>(null);
  const [failure, setFailure] = useState<{
    action: "skip" | "retime" | "move";
    reason: EventWriteRefusal;
  } | null>(null);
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
  /** Every calendar the vault knows, for the event sheet's picker. The same
   *  answer `knownCalendars` gives the desktop form and the colour resolver, so a
   *  name the phone offers is a name the other clients draw. */
  const calendars = knownCalendars(calendarSettings, rows ?? [], CALENDAR_COLOUR_SETTING_PREFIX);
  const eventContext = calendarEventContextFromSettings(
    calendarSettings,
    prefs.timezone ?? null,
  );
  const windowZone =
    prefs.timezone !== null && prefs.timezone !== undefined && isSupportedTimeZone(prefs.timezone)
      ? prefs.timezone
      : deviceZone() || "UTC";
  const legacyZone = resolveDefaultZone(calendarSettings);

  /** Where the "now" line sits: the axis's own clock, once a minute. The phone drew
   *  none at all until the owner asked for one; the desktop pane's marker, same rule. */
  const [nowMinute, setNowMinute] = useState<number | null>(() => nowMinutesIn(windowZone));
  useEffect(() => {
    const tick = () => setNowMinute(nowMinutesIn(windowZone));
    tick();
    const id = setInterval(tick, 60_000);
    return () => clearInterval(id);
  }, [windowZone]);
  const todayKey = formatCivilDate(today);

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
    // Three pages rather than one: see `windowForStrip`.
    const window = windowForStrip(view, anchor);
    setFailed(false);
    void vaultIndicesCalendarRange(window.start, window.end, false, windowZone, legacyZone)
      .then((answer) => setRows(answer.rows))
      .catch(() => {
        setRows([]);
        setFailed(true);
      });
  }, [view, anchor, windowZone, legacyZone]);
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
      setFailure(null);
      try {
        await skipOccurrence({
          noteId: row.occurrenceOf ?? row.noteId,
          occurrenceDate: row.occurrenceDate ?? row.start.slice(0, 10),
          io: EVENT_IO,
        });
      } catch (err) {
        if (err instanceof EventWriteRefused) setFailure({ action: "skip", reason: err.reason });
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
    setFailure(null);
    try {
      await overrideOccurrence({
        noteId: retiming.row.occurrenceOf ?? retiming.row.noteId,
        occurrenceDate: retiming.row.occurrenceDate ?? retiming.row.start.slice(0, 10),
        time: retiming.time,
        io: EVENT_IO,
      });
      setRetiming(null);
    } catch (err) {
      if (err instanceof EventWriteRefused) setFailure({ action: "retime", reason: err.reason });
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
      setFailure(null);
      try {
        await applyEventMove({ noteId: row.noteId, rendered, next, io: EVENT_IO });
      } catch (err) {
        if (err instanceof EventWriteRefused) setFailure({ action: "move", reason: err.reason });
        else throw err;
      }
      await load();
    },
    [load],
  );

  /**
   * Press AND HOLD on empty hour space: a half-hour draft appears, the same hold's
   * drag sizes it, and lifting the finger opens the form on that range.
   *
   * **A tap creates nothing** (owner, 2026-12-07: "tıklama kısmı çok hassas, burda
   * tıklarken event oluşturmamalı basılı tutarken oluşturmalı"). The axis is a
   * scroll surface and a target at once, and the old tap-to-create made every
   * stray touch and every attempt to scroll leave a form behind it. A drag that
   * never became a hold now does nothing at all, which is what leaves a vertical
   * sweep free to scroll. `+` and the form's typed fields remain the paths that
   * need no gesture (WCAG 2.5.7).
   */
  const beginCreate = (event: React.PointerEvent<HTMLDivElement>, date: string) => {
    if (event.button !== 0 || event.target !== event.currentTarget) return;
    if ((event.target as HTMLElement).dataset.hour === undefined) return;
    // A hold's default is the platform's own text interaction: a caret and selection
    // handles over the axis instead of a draft (owner, 2026-12-09). The desktop
    // gestures cancel it the same way.
    event.preventDefault();
    // Without this the finger that paged the week left the create form behind it.
    const swiped = () => belongsToSwipe(swipeFiredAt.current, Date.now());
    beginHoldCreateGesture(event, {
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
      onCancelled: () => setCreating(null),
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
      onCancel: () =>
        setRows((current) =>
          (current ?? []).map((candidate) =>
            candidate.noteId === row.noteId ? { ...candidate, start: rendered.start, end: rendered.end } : candidate,
          ),
        ),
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
      onCancel: () =>
        setRows((current) =>
          (current ?? []).map((candidate) =>
            candidate.noteId === row.noteId ? { ...candidate, start: rendered.start, end: rendered.end } : candidate,
          ),
        ),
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
   * **A horizontal drag turns the page; a pinch changes how much time fits.**
   *
   * Touch events, not pointer events: the create-drag, the block move and the
   * resize grip are pointer gestures on this same surface, so a second pointer
   * stream would cancel them. A touch starting on a block, a chip or inside a
   * modal is left alone — those own their drag.
   *
   * The strip used to switch the period the MOMENT a 56px horizontal wobble
   * registered, so the page flipped instantly with no sign of where it came from
   * (owner, 2026-12-04: "çok anlık ekranın için switchliyor ... yanlardan gidiş
   * gelişini görmen lazım", "hassasiyeti çok fazla"). It now follows the finger:
   * the three pages sit side by side in one track, the drag slides it, and a
   * release past a QUARTER of the width hands the anchor to the neighbour. A
   * shorter drag springs back and nothing moves.
   */
  const swipeStart = (event: React.TouchEvent) => {
    if (event.touches.length === 2) {
      const [a, b] = [event.touches[0]!, event.touches[1]!];
      const hours = hoursRef.current;
      const rect = hours?.getBoundingClientRect();
      const midY = (a.clientY + b.clientY) / 2;
      // The month grid has no hour axis, so there is nothing for a pinch to
      // change there; the gesture does nothing (owner: "ay görünümünde direkt
      // pinch olmamalı").
      if (view === "month" || hours === null || rect === undefined) {
        pinchRef.current = null;
        swipeRef.current = null;
        return;
      }
      // The day strip / all-day band is pinned above the hours; the floor uses
      // the same pinned height so 24 rows fill the rest of the axis.
      const pinnedHeight = hours.querySelector(".myne-calendar__heads")?.getBoundingClientRect().height ?? 0;
      pinchRef.current = {
        spread: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
        height: hourHeight,
        scrollTop: hours.scrollTop,
        anchorY: midY - rect.top,
        pinnedHeight,
        minimum: minimumHourHeightPx(hours.clientHeight - pinnedHeight),
      };
      swipeRef.current = null;
      return;
    }
    pinchRef.current = null;
    swipeRef.current = null;
    if (event.touches.length !== 1) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(".myne-calendar__block, .myne-calendar__chip, .myne-calendar__ghost, [data-overlay='modal']") != null) return;
    swipeRef.current = {
      x: event.touches[0]!.clientX,
      y: event.touches[0]!.clientY,
      fired: false,
      // One PAGE is a third of the track (the track is exactly 300% of it), and
      // the page is what the threshold is a fraction of. An unlaid-out track (a
      // test, the first frame) falls back to a phone's 320: a zero width would
      // make every wobble a page turn.
      width: pageWidthOf(stripRef.current),
    };
    setDragging(true);
  };

  const swipeMove = (event: React.TouchEvent) => {
    if (event.touches.length === 2) {
      const pinch = pinchRef.current;
      if (pinch === null) return;
      const [a, b] = [event.touches[0]!, event.touches[1]!];
      const spread = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const next = clampHourHeight((pinch.height * spread) / Math.max(pinch.spread, 1), pinch.minimum);
      // The SAME minute stays under the fingers: without this the grid scrolled
      // away from the gesture, which reads as the calendar sliding by itself.
      pendingScrollTop.current = pinchedScrollTop(pinch, next / pinch.height);
      setHourHeight(next);
      return;
    }
    const swipe = swipeRef.current;
    if (swipe === null || swipe.fired || event.touches.length !== 1) return;
    const dx = event.touches[0]!.clientX - swipe.x;
    const dy = event.touches[0]!.clientY - swipe.y;
    // A vertical intent is a scroll, not a page turn: hand it back and stop
    // tracking this touch. A mostly horizontal one slides the strip, with a
    // resistance past a full page so the edge of the next month stays visible.
    if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 12) {
      swipeRef.current = null;
      setDragging(false);
      moveStrip(0);
      return;
    }
    const travelled = withResistance(dx, swipe.width);
    // Stamp the moment the swipe COMMITS, not at touchend: the browser fires the
    // window pointerup that ends this press before touchend, so a stamp written
    // in swipeEnd arrives too late and the create gesture opens the composer on
    // the day being paged away (myne#164).
    if (Math.abs(travelled) >= swipe.width / 4) swipeFiredAt.current = Date.now();
    moveStrip(travelled);
  };

  const swipeEnd = (event: React.TouchEvent) => {
    if (event.touches.length !== 0) return;
    pinchRef.current = null;
    const swipe = swipeRef.current;
    swipeRef.current = null;
    if (swipe === null) {
      setDragging(false);
      return;
    }
    // A quarter of the page, not 56px: the old threshold meant a thumb roll on a
    // 390pt phone turned the month, and the direction was decided by 56 pixels.
    const travelled = dragXRef.current;
    const commit = Math.abs(travelled) >= swipe.width / 4;
    setDragging(false);
    if (!commit) {
      // Back to where the page was, from the finger's own offset: a spring, not a
      // teleport (owner, 2026-12-07: the release must complete the slide).
      settleStrip(0);
      return;
    }
    swipe.fired = true;
    swipeFiredAt.current = Date.now();
    // **Finish from where the finger stopped, not by re-running the slide.** The
    // commit animates only the REMAINDER of the page (the transform already sits at
    // the drag's own offset), so the release reads as the page settling rather than
    // as a second swipe (owner, 2026-12-05: "bırakınca sanki 1 kere daha
    // kayıyormuş gibi"). `settlePage` swaps the anchor when the slide lands.
    // A commit that cannot run (a slide already in flight, no layout) must still
    // put the strip back where it belongs, or the page sits at the finger's offset.
    // The finger says which neighbour is coming; the writing direction says which
    // PAGE that is, because the strip's three flex children reverse under RTL.
    if (!commitPage((travelled < 0) !== isRtl() ? 1 : -1)) settleStrip(0);
  };

  /** Sees every cell of one page, so the strip can draw its neighbours. */
  const cellsFor = (pageAnchor: CivilDate): ReturnType<typeof dayCells> =>
    shown === null
      ? []
      : view === "week"
        ? weekRow(pageAnchor, shown)
        : view === "day"
          ? dayCells(pageAnchor, shown)
          : [];


  /** A test id only on the page that is on screen: the strip's neighbours are
   *  scenery (`inert`, out of the a11y tree) and a second `calendar.block` in the
   *  document would make every query ambiguous. */
  const pageTestId = (live: boolean, id: string) => (live ? id : undefined);

  /** The chip both the axis and the all-day band draw: one row, one look. */
  const chip = (row: CalendarRow, showTime: boolean, live = true) => (
    <div
      key={`${row.noteId}:${row.start}`}
      // `myne-btn` carries the chip SKIN (spine, wash, type) from the shared sheet;
      // the block owns the gesture, so the chip itself is not a control here.
      className="myne-btn myne-calendar__chip"
      data-testid={pageTestId(live, `calendar.chip.${row.noteId}`)}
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
  const timedBlock = (date: string, live: boolean, block: { row: CalendarRow; startMin: number; endMin: number; key: string; column: number; columns: number }) => {
    const geometry = blockGeometry(block, MIN_BLOCK_MINUTES);
    return (
      <div
        key={block.key}
        className="myne-calendar__block"
        data-testid={pageTestId(live, "calendar.block")}
        data-start-minute={block.startMin}
        data-end-minute={block.endMin}
        // The window's tooltip: the clock left the block, and a start the axis
        // cannot show (14:35) has to be readable somewhere on this row.
        title={`${block.row.start.slice(11, 16)}${
          block.row.end === null ? "" : ` – ${block.row.end.slice(11, 16)}`
        } · ${block.row.title || t("calendar.untitled")}`}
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
            beginTapGesture(event, { onTap: () => setOccurrenceActions(block.row) });
            return;
          }
          beginMove(event, block.row, date, block.startMin);
        }}
      >
        {/* **No clock line in the block** (owner, 2026-12-05: "saati de yazmaya
            hiç gerek yok"): the block sits at its own time and the axis gutter
            already names the hour, so the line the clock spent is the line the
            title needs. Desktop's `CalendarPane` drops it the same way and keeps
            the exact minute in the block's tooltip. */}
        {chip(block.row, false, live)}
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

  const renderAxis = (pageAnchor: CivilDate, live: boolean) => {
    const cells = cellsFor(pageAnchor);
    const gridStyle = {
      gridTemplateColumns: `var(--space-7) repeat(${Math.max(cells.length, 1)}, minmax(0, 1fr))`,
    };
    const band = cells.some((cell) => cell.rows.some((row) => rowHour(row) === null));
    // Two clocks per hour (`decisions/storage/0806`): the reader's zone names the axis,
    // the device's time sits under it, and both are null when the zones agree.
    const deviceClocks = axisDeviceClocks(cells[0]?.date ?? pageAnchor, prefs.timezone ?? "", deviceZone());
    return (
      <div
        className="myne-calendar__timegrid"
        // The hour height is a LENGTH, not a `zoom` (owner, 2026-12-04: the pinch
        // "saatleri falan büyütmemeli, sadece aralıkları arttırmalı"). `zoom`
        // scaled the whole grid — type included — and in WKWebView it also fought
        // the page's own pinch-zoom, which is how the whole app ended up at half
        // width under a two-finger gesture. `--m-calendar-hour` moves the hour
        // rows; the blocks are percentage-positioned (`blockGeometry`), so they
        // follow with no arithmetic on this side.
        style={{ flex: "1 1 auto", minHeight: 0, "--m-calendar-hour": `${hourHeight}px` } as CSSProperties}
        data-testid={pageTestId(live, "calendar.timegrid")}
        // The scroll box is this one, so the pinch baseline is taken from it too.
        ref={live ? hoursRef : undefined}
      >
        {/* Pinned inside the scrolling box, as the desktop pane's are: a header left
            outside it would scroll out of the columns it names. */}
        {(view !== "day" || band) && (
          <div className="myne-calendar__heads">
            {/* The day view has one column and its title names the date, so it draws
                no day-head strip: a lone "9" there attached to nothing. */}
            {view !== "day" && (
              <div className="myne-calendar__days" style={gridStyle}>
                <span aria-hidden="true" />
                {cells.map((cell) => (
                  // The abbreviated weekday over its date, as the month strip reads.
                  <div
                    key={cell.date}
                    className="myne-calendar__dayhead"
                    data-testid={pageTestId(live, `calendar.dayhead.${cell.date}`)}
                    style={{ display: "flex", flexDirection: "column", alignItems: "center", lineHeight: 1.2 }}
                  >
                    <span style={{ fontSize: "var(--text-xs)", color: "var(--fg-3)" }}>{weekdayHeader(cell.date, i18n.language)}</span>
                    <span style={{ fontSize: "var(--text-sm)" }}>{cell.date.slice(8, 10).replace(/^0/, "")}</span>
                  </div>
                ))}
              </div>
            )}
            {band && (
              <div className="myne-calendar__allday" style={gridStyle} data-testid={pageTestId(live, "calendar.allday")}>
                <span className="myne-calendar__hourlabel">{t("calendar.allDay")}</span>
                {cells.map((cell) => (
                  <div key={cell.date} className="myne-calendar__alldaycell">
                    {cell.rows.filter((row) => rowHour(row) === null).map((row) => chip(row, false))}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        <div
          // `m-calendar-axis` is what the hour height is hung on (mobile.css):
          // one variable moves the slot rows and the labels together.
          className="myne-calendar__hours m-calendar-axis"
          style={gridStyle}
          data-testid={live ? "calendar.hours" : undefined}
        >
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
            <div key={cell.date} data-date={cell.date} className="myne-calendar__column" data-testid={pageTestId(live, `calendar.cell.${cell.date}`)}>
              {HOURS.map((hour) => (
                <div key={hour} data-hour={hour} className="myne-calendar__slot" onPointerDown={(event) => beginCreate(event, cell.date)} />
              ))}
              {/* Its own layer, because a slot is an hour tall and an event is not. */}
              <div className="myne-calendar__layer">
                {live && cell.date === todayKey && nowMinute !== null && (
                  <div
                    aria-hidden="true"
                    data-testid={pageTestId(live, "calendar.now")}
                    className="myne-calendar__now"
                    style={{ top: `${(nowMinute / DAY_MINUTES) * 100}%` }}
                  >
                    <span className="myne-calendar__nowdot" />
                    <span className="myne-calendar__nowrule" />
                    <span className="myne-calendar__nowtime">{clockOf(nowMinute)}</span>
                  </div>
                )}
                {layoutDay(cell.rows, cell.date).map((block) => timedBlock(cell.date, live, block))}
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


  /** One month page of the strip, drawn from `pageAnchor` instead of the live
   *  anchor: the page beside this one is the real next (or previous) month, which
   *  is what makes the drag show where it is going. */
  const renderMonth = (pageAnchor: CivilDate, live: boolean) => (

        // The month FILLS the screen it was given, through the shared stylesheet's
        // own grid (`.myne-calendar__month` → weekday strip + `minmax(0, 1fr)`
        // weeks, `client-core/src/components.css`). It used to be rebuilt inline
        // with a fixed `--target-min` per cell, so six weeks ended a third of the
        // way down the screen and the rest was empty paper (owner, 2026-11-10).
        // The same sheet is what the desktop pane draws, so the two clients now
        // share the layout arithmetic rather than agreeing by eye.
        <div className="myne-calendar__month" style={{ flex: "1 1 auto", paddingTop: "var(--space-0)", paddingBottom: "var(--space-3)", paddingInlineStart: isRegular ? "var(--space-2)" : "var(--space-4)", paddingInlineEnd: isRegular ? "var(--space-2)" : 0 }} data-testid={pageTestId(live, "calendar.grid")}>
          <div className="myne-calendar__weekdays">
            {shortWeekdays(i18n.language).map((label) => (
              <span key={label} className="myne-calendar__weekday">
                {label}
              </span>
            ))}
          </div>
          <div className="myne-calendar__weeks" style={{ gridTemplateRows: `repeat(${monthGrid(pageAnchor, shown ?? []).length}, minmax(0, 1fr))` }}>
          {monthGrid(pageAnchor, shown ?? []).map((week, wi) => (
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
                    data-testid={pageTestId(live, `calendar.cell.${cell.date}`)}
                    aria-pressed={chosen}
                    style={{
                      border: "none",
                      background: "transparent",
                      color: cell.inMonth ? "var(--fg-1)" : "var(--fg-3)",
                      borderRadius: "var(--radius-2)",
                      display: "flex",
                      flexDirection: "column",
                      // `start`, not `center`: the day number sits directly under
                      // its own column label, on the same 12pt line the title
                      // above it starts on. A centred number read as a column of
                      // dots rather than as a calendar.
                      alignItems: "start",
                      gap: "var(--space-1)",
                      // The WEEKDAY LABEL's own inset (`.myne-calendar__weekday`
                      // pads 4px inside its column). The digits start on that same
                      // line — owner, 2026-12-05: "numeric kısımlar onlara kıyasla
                      // fazla solda, gözümü rahatsız etti". They were 4px left of
                      // it because the marker pulled itself back into the cell's
                      // padding to keep its pill off the column edge.
                      padding: "var(--space-1) var(--space-1)",
                      cursor: "pointer",
                    }}
                  >
                    {/* The marker is the day's own number, not the cell: a filled
                        column reads as a selected WEEK on a phone (owner, 2026-11-28). */}
                    <span
                      style={{
                        display: "flex",
                        alignItems: "center",
                        // **A square marker, not a vertical oval** (owner,
                        // 2026-12-05: "şu dikey dikdörtgen gibi, daha karesel
                        // olsun o indikatör"). The box was `height: 28` with no
                        // minimum width, so a two-digit day came out 24 wide and
                        // 28 tall - an oval taller than it was wide. A `minWidth`
                        // of the same 28 fixes the single-digit case and lets two
                        // digits grow sideways, which is the shape a pill wants.
                        //
                        // The DIGITS stay flush with the weekday label above them
                        // (see the cell's `padding`); the chosen marker reaches 4px
                        // back into that inset so the fill wraps the number instead
                        // of hugging it.
                        justifyContent: chosen ? "center" : "flex-start",
                        minWidth: 28,
                        height: 28,
                        paddingInline: chosen ? 4 : 0,
                        marginInlineStart: chosen ? -4 : 0,
                        borderRadius: "var(--radius-2)",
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
                        data-testid={pageTestId(live, `calendar.dot.${cell.date}`)}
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
  );

  return (
    <div
      style={{
        // **A column, always** — never a fixed overlay. It used to become one
        // while one of its own sheets was up, to clear the tab bar; the sheet
        // layer already outranks that bar (`--z-modal`, see `components/misc.tsx`),
        // so all the fixed branch did was widen the surface to the window: the
        // month's column widths jumped every time the view menu opened and
        // snapped back when it closed (owner, 2026-12-04: "month rowlarının
        // genişliği artıp azalıyor sheet açılıp kapanırken"). The sheets are
        // rendered by this component either way, so nothing moves with this gone.
        position: "relative" as const,
        flex: "1 1 auto",
        minWidth: 0,
        minHeight: 0,
        ...(isRegular ? { paddingInline: 20, maxWidth: 980, width: "100%", marginInline: "auto" } : {}),
        display: "flex",
        flexDirection: "column",
        background: "var(--bg-1)",
        // **The page does not pinch-zoom inside the calendar** (owner,
        // 2026-12-04: "pinch mekaniği ekranı zoom etmemeli asla"). `pan-y` leaves
        // the vertical scroll alone and takes pinch-zoom away from the platform
        // for this subtree, so a two-finger gesture is THIS surface's gesture —
        // the hour density in week/day and nothing in month. Page zoom is off at
        // the root anyway: the viewport meta says no zoom and
        // `ios_chrome.rs`'s `setZoomEnabled:NO` switches the WKWebView scroll
        // view zoom off for every screen.
        touchAction: "pan-y",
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
          // **The title shares the grid's own left edge** (owner, 2026-12-04:
          // "december'ın sol gapı ... alttaki mon 30'un sol kısmıyla eşit
          // olmalı"): the grid pads 16 and each cell pads 4 more, so the weekday
          // and the day number start at 20, and the header starts there too.
          //
          // **Both header gutters are the same now** (owner, 2026-12-20: the
          // gap right of the today chip looked narrower than December's left
          // gap, so `paddingInlineEnd` moved off 8pt to the leading gutter).
          // The grid itself keeps its asymmetric insets below; the header reads
          // as one band on every view (month, week, day), regular size class
          // keeps the surface's own frame.
          paddingInline: isRegular ? 0 : "calc(var(--space-4) + var(--space-1))",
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
            // Keyed on its own text: a new month mounts a new span, which is what
            // lets the stylesheet's fade run at the spot the old one occupied
            // (owner, 2026-12-07: the title changed with no transition at all).
            key={monthHeading}
            ref={headingRef}
            className="m-calendar-title"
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
        <PagerButton label={t("calendar.prev")} testId="calendar.prev" glyph="‹" onClick={() => commitPage(-1)} />
        <PagerButton label={t("calendar.next")} testId="calendar.next" glyph="›" onClick={() => commitPage(1)} />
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
      ) : (
        // Three pages in one track, the middle one on screen. The drag slides the
        // track (see `swipeStart`/`swipeMove`), so the neighbour is visible while
        // the finger is down and the commit slides it into place.
        <div
          data-testid="calendar.pager"
          style={{ flex: "1 1 auto", minHeight: 0, overflow: "hidden", position: "relative", display: "flex" }}
        >
          <div
            ref={stripRef}
            data-testid="calendar.strip"
            style={{
              display: "flex",
              // `0 0 300%`, not `width: 300%`: a flex child SHRINKS to its
              // container by default, so the track came out one page wide and the
              // three pages were squeezed into it (which is what the first cut of
              // this drew: two half-months side by side).
              flex: "0 0 300%",
              height: "100%",
              minHeight: 0,
              // **The rest offset is mirrored with the document.** Under RTL the
              // track's own start edge is the RIGHT one, so `-33.3333%` (measured on
              // the track's 300% width) carried the middle page off screen entirely.
              // The drag is a physical px delta in both, so it is added unchanged.
              transform: `translateX(calc(${isRtl() ? "" : "-"}33.3333% + ${dragX}px))`,
              // **The slow step for a page turn.** `--duration-base` (180ms) is the
              // house duration for a hover or a fade; travelling a whole page in it
              // is what made a release read as a jump rather than as the swipe
              // finishing (owner, 2026-12-07). The slide keeps its own duration
              // because it moves the largest thing on the screen.
              transition: dragging || noTransition ? "none" : "transform var(--duration-slow) var(--ease-out)",
            }}
            // The slide's landing is what changes the anchor (see `commitPage`).
            onTransitionEnd={settlePage}
          >
            {[shiftAnchor(view, anchor, -1), anchor, shiftAnchor(view, anchor, 1)].map((pageAnchor, index) => (
              <div
                key={index}
                // Only the middle page is the real one: the neighbours are scenery
                // until the drag commits, so they leave the a11y tree and the tab
                // order (`inert`) and announce nothing.
                aria-hidden={index === 1 ? undefined : true}
                inert={index === 1 ? undefined : true}
                style={{ flex: "0 0 33.3333%", minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}
              >
                {view === "month" ? renderMonth(pageAnchor, index === 1) : renderAxis(pageAnchor, index === 1)}
              </div>
            ))}
          </div>
        </div>
      )}


      {composing !== null && (
        <EventComposerSheet
          date={composing.date}
          startTime={composing.startTime}
          endTime={composing.endTime}
          calendars={calendars}
          eventContext={eventContext}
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
          calendars={calendars}
          eventContext={eventContext}
          onClose={() => setEditing(null)}
          onCreated={() => {
            setEditing(null);
            load();
          }}
        />
      )}

      {failure !== null && failure.action !== "retime" && (
        <p
          role="alert"
          style={{ flex: "none", padding: "var(--space-0) var(--space-4)", fontSize: "var(--text-sm)", color: "var(--danger)" }}
          data-testid={failure.action === "skip" ? "calendar.skipFailed" : "calendar.writeRefused"}
        >
          {failure.action === "skip" ? t("calendar.skipFailed") : t(`calendar.refused.${failure.reason}`)}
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
                setFailure(null);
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
            {failure !== null && failure.action === "retime" && (
              <p
                role="alert"
                style={{ margin: 0, fontSize: "var(--text-sm)", color: "var(--danger)" }}
                data-testid="calendar.writeRefused"
              >
                {t(`calendar.refused.${failure.reason}`)}
              </p>
            )}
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
