// A stored event drawn on an axis that counts another zone's hours
// (myne-md/myne#208).
//
// The record is the event's own wall clock plus its own IANA zone, so drawing it
// where a reader lives is a conversion of ONE instant, and there are three ways a
// conversion is easy to get wrong: a DST change on the day itself, a zone that is
// not a whole number of hours away, and a clock that crosses midnight and belongs to
// the neighbouring date. Each has a case below.
//
// The second claim is what keeps the fix honest: the conversion is REVERSIBLE, so a
// drag writes the clock the note reads back, and a display clock the event's zone
// does not have (the spring-forward gap) is refused rather than rounded to the
// nearest clock that exists.

import { describe, expect, it } from "vitest";
import { rowZone, spanOf, toDisplaySpan, toRecordSpan } from "../../src/notes/calendar/displayZone";
import type { EventSpan } from "../../src/notes/calendar/dragWrite";

const BERLIN = "Europe/Berlin";
const ISTANBUL = "Europe/Istanbul";

/** A timed span in the emitted form, as a note carries it. */
function timed(start: string, end: string | null = null): EventSpan {
  return { start, end, allDay: false };
}

describe("which zone a row is read in", () => {
  it("takes the event's own zone", () => {
    expect(rowZone({ allDay: false, timezone: ISTANBUL }, BERLIN)).toBe(ISTANBUL);
  });

  it("gives an all-day row no zone at all, whatever the field says", () => {
    // A date is a date wherever it is read, which is why the dialect omits the
    // field; a stray one is not a clock to convert.
    expect(rowZone({ allDay: true, timezone: ISTANBUL }, BERLIN)).toBeNull();
    expect(rowZone({ allDay: true }, BERLIN)).toBeNull();
  });

  it("falls back to the query's legacy zone on a timed row that predates the field", () => {
    // The same value the pane hands the range read, so the row and the window it
    // arrived in are read in one zone.
    expect(rowZone({ allDay: false, timezone: null }, BERLIN)).toBe(BERLIN);
    expect(rowZone({ allDay: false }, BERLIN)).toBe(BERLIN);
  });

  it("reads the span a row carries, which is what every write anchors on", () => {
    expect(spanOf({ start: "2026-12-09 19:30", end: "2026-12-09 19:45", allDay: false })).toEqual({
      start: "2026-12-09 19:30",
      end: "2026-12-09 19:45",
      allDay: false,
    });
  });
});

describe("drawing a record in another zone", () => {
  it("moves the clock by the two zones' offset, not by a fixed hour", () => {
    // Istanbul is UTC+3 and Berlin is UTC+1 in December, so it is two hours.
    expect(toDisplaySpan(timed("2026-12-09 19:30", "2026-12-09 19:45"), ISTANBUL, BERLIN)).toEqual({
      start: "2026-12-09 17:30",
      end: "2026-12-09 17:45",
      allDay: false,
    });
  });

  it("carries a clock into the neighbouring date rather than past midnight", () => {
    // 01:30 in Istanbul is 23:30 the day BEFORE in Berlin, so the row lands in a
    // different month cell than the note's own date.
    expect(toDisplaySpan(timed("2026-12-09 01:30", "2026-12-09 02:30"), ISTANBUL, BERLIN)).toEqual({
      start: "2026-12-08 23:30",
      end: "2026-12-09 00:30",
      allDay: false,
    });
  });

  it("handles a zone that is not a whole number of hours away", () => {
    // Kathmandu is UTC+05:45: a conversion that assumed whole hours would be 15
    // minutes out and would look right for eleven months of the year.
    expect(toDisplaySpan(timed("2026-11-05 09:00", "2026-11-05 10:00"), BERLIN, "Asia/Kathmandu")).toEqual({
      start: "2026-11-05 13:45",
      end: "2026-11-05 14:45",
      allDay: false,
    });
    expect(toDisplaySpan(timed("2026-11-05 09:00", null), BERLIN, "Asia/Kathmandu").start).toBe(
      "2026-11-05 13:45",
    );
  });

  it("reads the SPRING-FORWARD hour the zone actually has", () => {
    // Berlin skips 02:00-03:00 on 2026-03-29. 04:30 Istanbul is 01:30Z, which
    // Berlin reads as 03:30: the hour that follows the gap, not 02:30.
    expect(toDisplaySpan(timed("2026-03-29 04:30"), ISTANBUL, BERLIN).start).toBe("2026-03-29 03:30");
  });

  it("reads the FALL-BACK hour as the instant it is, not as the first of two", () => {
    // Berlin repeats 02:00-03:00 on 2026-10-25. 04:30 Istanbul is 01:30Z, which is
    // AFTER the change, so Berlin reads 02:30 CET and the event keeps its duration.
    expect(toDisplaySpan(timed("2026-10-25 04:30", "2026-10-25 05:30"), ISTANBUL, BERLIN)).toEqual({
      start: "2026-10-25 02:30",
      end: "2026-10-25 03:30",
      allDay: false,
    });
  });

  it("projects the canonical instant through a fall-back clock the host already resolved", () => {
    // Berlin repeats 02:00-03:00 on 2026-10-25. The host takes the FIRST repetition,
    // 00:30Z, so the same event reads 03:30 in Istanbul. Re-reading the stored
    // 02:30 would take the later repetition and draw it an hour off at 04:30.
    const startUtc = Date.UTC(2026, 9, 25, 0, 30);
    const endUtc = Date.UTC(2026, 9, 25, 2, 30);
    expect(
      toDisplaySpan(
        timed("2026-10-25 02:30", "2026-10-25 03:30"),
        BERLIN,
        ISTANBUL,
        { startUtc, endUtc },
      ),
    ).toEqual({ start: "2026-10-25 03:30", end: "2026-10-25 05:30", allDay: false });
  });

  it("leaves an all-day span alone, and a row already in the display zone byte-identical", () => {
    const allDay: EventSpan = { start: "2026-12-09", end: "2026-12-11", allDay: true };
    expect(toDisplaySpan(allDay, null, BERLIN)).toBe(allDay);

    // The identical-strings fast path is load bearing: the common case is an event
    // in the reader's own zone, and it must draw what it always drew.
    const own = timed("2026-12-09 19:30", "2026-12-09 19:45");
    expect(toDisplaySpan(own, BERLIN, BERLIN)).toBe(own);
  });

  it("draws a row at its own clock when the zone cannot be read, rather than hiding it", () => {
    // A zone another device wrote and this runtime's ICU data does not know. The
    // row stays on the calendar at the clock the note carries.
    const own = timed("2026-12-09 19:30");
    expect(toDisplaySpan(own, "Mars/Olympus", BERLIN)).toBe(own);
  });
});

describe("turning a display clock back into the record", () => {
  it("is the inverse of the projection, both ways", () => {
    const record = timed("2026-12-09 19:30", "2026-12-09 19:45");
    const shown = toDisplaySpan(record, ISTANBUL, BERLIN);
    expect(toRecordSpan(shown, BERLIN, ISTANBUL)).toEqual({ ok: true, span: record });
  });

  it("writes the event's own zone, which is one clock in and another out", () => {
    // A drag to 18:00 on a Berlin axis is 20:00 in Istanbul: the note records its
    // own zone, so this is the start the file must carry.
    expect(toRecordSpan(timed("2026-12-09 18:00", "2026-12-09 18:15"), BERLIN, ISTANBUL)).toEqual({
      ok: true,
      span: { start: "2026-12-09 20:00", end: "2026-12-09 20:15", allDay: false },
    });
  });

  it("keeps the duration through a half-hour zone", () => {
    const shown = toDisplaySpan(timed("2026-11-05 09:00", "2026-11-05 10:00"), BERLIN, "Asia/Kathmandu");
    expect(toRecordSpan(shown, "Asia/Kathmandu", BERLIN)).toEqual({
      ok: true,
      span: { start: "2026-11-05 09:00", end: "2026-11-05 10:00", allDay: false },
    });
  });

  it("reads an ambiguous display clock as the FIRST repetition, the instant the host chose", () => {
    // The host resolved this Istanbul event's stored 03:30 to 00:30Z, which Berlin
    // draws as the FIRST of its two 02:30s. Turning the dropped block back must land
    // on that same instant, not on the later 02:30 an hour away.
    const startUtc = Date.UTC(2026, 9, 25, 0, 30);
    const record = timed("2026-10-25 03:30");
    const shown = toDisplaySpan(record, ISTANBUL, BERLIN, { startUtc });
    expect(shown.start).toBe("2026-10-25 02:30");
    expect(toRecordSpan(shown, BERLIN, ISTANBUL)).toEqual({ ok: true, span: record });
  });

  it("refuses a clock the event's zone does not have, instead of inventing one", () => {
    // Berlin has no 02:30 on 2026-03-29. Converting it answers SOME instant, and
    // reading that instant back does not answer 02:30, which is the refusal: the
    // nearest existing clock is a time nobody dropped the block on.
    expect(toRecordSpan(timed("2026-03-29 02:30"), BERLIN, ISTANBUL)).toEqual({
      ok: false,
      reason: "timezone-unreadable",
    });
    // The same clock one hour later is a clock Berlin has, so the guard is about the
    // gap and not about the gesture.
    expect(toRecordSpan(timed("2026-03-29 03:30"), BERLIN, ISTANBUL)).toEqual({
      ok: true,
      span: { start: "2026-03-29 04:30", end: null, allDay: false },
    });
  });

  it("writes a zone-less row as the display clock, and refuses a zone it cannot resolve", () => {
    // A legacy row has no zone to read the clock in, so its display clock IS the
    // record: dragging it still has to land rather than disappear.
    const legacy = timed("2026-12-09 18:00");
    expect(toRecordSpan(legacy, BERLIN, null)).toEqual({ ok: true, span: legacy });
    expect(toRecordSpan(timed("2026-12-09 18:00"), BERLIN, "Mars/Olympus")).toEqual({
      ok: false,
      reason: "timezone-unreadable",
    });
  });

  it("passes an all-day span through, and an identity row unchanged", () => {
    const allDay: EventSpan = { start: "2026-12-09", end: null, allDay: true };
    expect(toRecordSpan(allDay, BERLIN, ISTANBUL)).toEqual({ ok: true, span: allDay });

    const own = timed("2026-12-09 18:00");
    expect(toRecordSpan(own, BERLIN, BERLIN)).toEqual({ ok: true, span: own });
  });
});
