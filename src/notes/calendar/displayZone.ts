// Drawing a stored event on an axis that counts another zone's hours
// (myne-md/myne#208).
//
// The record is the event's OWN clock: `start: 2026-12-09 19:30` beside
// `timezone: Europe/Istanbul` means half past seven in Istanbul, and that is what
// the note says on every device. The calendar's hour axis is a different fact: it
// counts the READER's hours, so its 17:00 label is 17:00 in the display zone and
// one hour of it is one hour of that zone. Drawing the stored clock on that axis
// put a 19:30 Istanbul event two hours below where it happens, because the Berlin
// clock at that instant reads 17:30. Stored clocks stay the record; only the
// presentation converts, and the conversion comes back the other way before a
// write.
//
// **No engine of its own.** `instantOfWallClock` and `wallClockInZone`
// (`lib/timeZones.ts`) already read a wall clock into an instant and an instant
// back into a wall clock, DST included, from the runtime's own ICU data
// (`decisions/storage/0797`). A second conversion here would be a second thing to
// be wrong on the last Sunday of March, and a shipped offset table would be a
// third.
//
// **Identity is a fast path with a meaning, not a micro-optimisation.** A row whose
// own zone IS the display zone comes back as the very same strings, so the common
// case draws exactly what it drew before this module existed.
//
// **A clock that does not exist is refused, never invented.** On a spring-forward
// day the display zone has an hour the event's zone does not, and a drag can land
// on it. Converting one way answers SOME instant; reading that instant back does
// not answer the clock the user dropped on. That round trip is the gap test, and a
// failed one returns a refusal so the caller writes nothing.

import { addDays, formatCivilDate, parseCivilDate } from "@myne/dialect/civilDate";
import { instantOfWallClock, wallClockInZone } from "../../lib/timeZones";
import type { EventSpan, EventWriteRefusal } from "./dragWrite";

const DAY_MS = 86_400_000;

/** The row fields the zone resolution reads; a `CalendarRow` satisfies it. */
export type ZoneRow = {
  readonly allDay: boolean;
  readonly timezone?: string | null;
};

/** The row fields a span is read from; a `CalendarRow` satisfies it. */
export type SpanFields = {
  readonly start: string;
  readonly end: string | null;
  readonly allDay: boolean;
};

/**
 * The canonical instants the host resolved for a timed occurrence.
 *
 * A row may carry these beside its wall clocks. When it does they are the record's
 * instant, so projecting from them cannot resolve a fall-back clock to the other
 * repetition the way re-reading the stored wall clock can.
 */
export type SpanInstants = {
  readonly startUtc?: number | null;
  readonly endUtc?: number | null;
};

/** Why a display clock has no clock in the event's own zone. */
export type RecordRefusal = Extract<EventWriteRefusal, "timezone-missing" | "timezone-unreadable">;

/** A display span read back as the record: the span, or the reason there is none. */
export type RecordSpan =
  | { readonly ok: true; readonly span: EventSpan }
  | { readonly ok: false; readonly reason: RecordRefusal };

/** The emitted span a row carries, as the writers take it. */
export function spanOf(row: SpanFields): EventSpan {
  return { start: row.start, end: row.end, allDay: row.allDay };
}

/**
 * The zone a row's wall clocks are recorded in, or `null` when the row has none.
 *
 * A row's own `timezone` is the record. All-day rows have no zone at all: a date is
 * a date wherever it is read, which is why the dialect omits the field there. A
 * timed row that predates the field was resolved through the query's `legacyZone`
 * (`resolveDefaultZone`, the same value the range read is handed), so its clocks
 * are read in that zone.
 */
export function rowZone(row: ZoneRow, legacyZone: string): string | null {
  if (row.allDay) return null;
  const own = row.timezone?.trim() ?? "";
  if (own !== "") return own;
  const fallback = legacyZone.trim();
  return fallback === "" ? null : fallback;
}

/** The day and minute a stored instant names, or `null` when it carries no clock. */
function clockOf(value: string): { readonly day: string; readonly time: string } | null {
  if (value.length < 16) return null;
  return { day: value.slice(0, 10), time: value.slice(11, 16) };
}

/**
 * Which calendar day `epochMs` is, in `zone`.
 *
 * `wallClockInZone` answers the minute exactly, and the day is whichever of the
 * three neighbouring days names that clock at that same instant: two zones are
 * never a whole day apart, so those three are the only candidates. The fallback
 * covers the repeated hour of a fall-back day, where the two-pass resolution can
 * land on the other of the two instants that share a clock - the difference is
 * still a whole number of days, so rounding it is exact.
 */
function dayInZone(zone: string, epochMs: number, nearDay: string, clock: string): string | null {
  const start = parseCivilDate(nearDay);
  if (start === null) return null;
  for (const step of [0, -1, 1]) {
    const candidate = addDays(start, step);
    const probe = instantOfWallClock(formatCivilDate(candidate), clock, zone);
    if (probe !== null && probe.getTime() === epochMs) return formatCivilDate(candidate);
  }
  const middle = instantOfWallClock(nearDay, clock, zone);
  if (middle === null) return null;
  return formatCivilDate(addDays(start, Math.round((epochMs - middle.getTime()) / DAY_MS)));
}

/**
 * One instant (`epochMs`) as `to` writes it, or `null`.
 *
 * `nearDay` names the calendar day the instant belongs on: two zones are never a
 * whole day apart, so `dayInZone` only has to inspect its neighbours.
 */
function convertEpoch(epochMs: number, to: string, nearDay: string): string | null {
  const clock = wallClockInZone(to, epochMs);
  if (clock === null) return null;
  const day = dayInZone(to, epochMs, nearDay, clock);
  return day === null ? null : `${day} ${clock}`;
}

/**
 * One emitted instant (`YYYY-MM-DD HH:MM`) as `to` writes it, or `null`.
 *
 * A value that carries no clock is returned untouched: a date has no instant, so
 * there is nothing to convert (the same rule the dialect follows, where a `start`
 * with no time is an all-day event).
 */
function convertInstant(value: string, from: string, to: string): string | null {
  const parts = clockOf(value);
  if (parts === null) return value;
  const instant = instantOfWallClock(parts.day, parts.time, from);
  if (instant === null) return null;
  return convertEpoch(instant.getTime(), to, parts.day);
}

/** A canonical instant, or `null` when the row does not carry a usable one. */
function canonicalInstant(value: number | null | undefined): number | null {
  return value === null || value === undefined || !Number.isFinite(value) ? null : value;
}

/**
 * One edge of a span as `to` writes it. A canonical instant, when the row carries
 * one, wins over re-reading the stored wall clock: the host already decided which
 * instant the note means, including which repetition of a fall-back clock.
 */
function convertEdge(
  value: string,
  canonical: number | null | undefined,
  from: string,
  to: string,
): string | null {
  const parts = clockOf(value);
  if (parts === null) return value;
  const epochMs = canonicalInstant(canonical);
  return epochMs === null ? convertInstant(value, from, to) : convertEpoch(epochMs, to, parts.day);
}

/**
 * `span` as `displayZone` draws it.
 *
 * All-day spans, and rows already in the display zone, come back untouched. A zone
 * this runtime cannot resolve leaves the span on its own clock, which is what the
 * surface drew before this module: a row is better drawn at its own time than
 * missing from the calendar, and the range read has already told the pane which
 * notes it could not read.
 */
export function toDisplaySpan(
  span: EventSpan,
  eventZone: string | null,
  displayZone: string,
  instants?: SpanInstants,
): EventSpan {
  if (span.allDay || eventZone === null || eventZone === "" || displayZone === "") return span;
  if (eventZone === displayZone) return span;
  const start = convertEdge(span.start, instants?.startUtc, eventZone, displayZone);
  const end =
    span.end === null ? null : convertEdge(span.end, instants?.endUtc, eventZone, displayZone);
  if (start === null || (span.end !== null && end === null)) return span;
  return { start, end, allDay: false };
}

/**
 * `span`, a display-zone clock, read back as the event's own record.
 *
 * The inverse of {@link toDisplaySpan}, and the only thing a write may carry: the
 * note stores its own zone's clock, so a drag on the display axis has to be turned
 * around before it becomes bytes. A REFUSAL rather than a guess in three cases: the
 * row has no zone to read the clock in (`timezone-missing`), the runtime cannot
 * resolve that zone (`timezone-unreadable`), or the clock does not exist in it (a
 * spring-forward gap, refused with the same `timezone-unreadable` the unresolvable
 * zone gets, because the fix for the reader is the same one: the clock they picked
 * is not a clock that zone has).
 */
export function toRecordSpan(
  span: EventSpan,
  displayZone: string,
  eventZone: string | null,
): RecordSpan {
  if (span.allDay) return { ok: true, span };
  if (eventZone === null || eventZone === "") return { ok: false, reason: "timezone-missing" };
  if (eventZone === displayZone) return { ok: true, span };

  const start = convertInstant(span.start, displayZone, eventZone);
  const end = span.end === null ? null : convertInstant(span.end, displayZone, eventZone);
  if (start === null || (span.end !== null && end === null)) {
    return { ok: false, reason: "timezone-unreadable" };
  }

  // Reading the record's clock back has to answer the clock the user chose. It does
  // not when that clock fell in a gap, and the nearest existing clock is a time
  // nobody asked for.
  if (convertInstant(start, eventZone, displayZone) !== span.start) {
    return { ok: false, reason: "timezone-unreadable" };
  }
  if (end !== null && convertInstant(end, eventZone, displayZone) !== span.end) {
    return { ok: false, reason: "timezone-unreadable" };
  }
  return { ok: true, span: { start, end, allDay: false } };
}
