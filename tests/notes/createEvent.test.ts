// Event creation bytes (myne-md/myne#1037, task 4).
//
// The shape IS the contract: an event is a note, so what this asserts is the
// frontmatter a cell click writes. A test that could only see the result through
// `invoke` would be asserting the mock, which is why the builder is exported and
// the bytes are asserted directly (the `initialNotePlaintext` precedent).
//
// The emitted form matters twice: `start:` is a wall clock (`markdown-dialect.md`
// §3.10.2), and it round-trips through the reader the pane uses. A second spelling
// on disk would make every save produce a spurious diff.

import { describe, expect, it } from "vitest";
import { buildEventNoteBytes, EventPlanRefused } from "../../src/notes/createEvent";
import {
  parseEventInstant,
  readEventFromFmBody,
  type EventContext,
} from "../../src/dialect/event";
import { parseCivilDate } from "../../src/dialect/civilDate";

const decoder = new TextDecoder();

const context: EventContext = {
  defaultCalendar: "Personal",
  calendarZone: () => "UTC",
  deviceZone: null,
  displayZone: null,
};

function bytesFor(
  start: string,
  extra: Record<string, unknown> = {},
  ctx: EventContext = context,
): string {
  const instant = parseEventInstant(start);
  if (instant === null) throw new Error(`bad fixture instant ${start}`);
  return decoder.decode(
    buildEventNoteBytes(
      {
        title: "Dentist",
        start: instant,
        ...(extra as { end?: ReturnType<typeof parseEventInstant> }),
      },
      ctx,
    ),
  );
}

/** The frontmatter body, which is the slice every reader takes. */
function fmBody(plaintext: string): string {
  const start = plaintext.indexOf("---\n");
  const end = plaintext.indexOf("\n---", start + 4);
  return plaintext.slice(start + 4, end);
}

describe("buildEventNoteBytes", () => {
  it("writes kind: event, the title, the start, a zone and a calendar", () => {
    const plaintext = bytesFor("2026-11-05 09:00");
    const read = readEventFromFmBody(fmBody(plaintext));
    expect(read.state).toBe("ok");
    if (read.state !== "ok") throw new Error("unreachable");
    expect(read.event.start.time).toBe("09:00");
    expect(read.event.allDay).toBe(false);
    expect(read.event.timezone).toBe("UTC");
    expect(read.event.calendar).toBe("Personal");
    expect(plaintext).toContain("title:");
    expect(plaintext).toContain("kind: event");
  });

  it("writes an all-day event as a date with no time", () => {
    const plaintext = bytesFor("2026-11-05");
    const read = readEventFromFmBody(fmBody(plaintext));
    if (read.state !== "ok") throw new Error("expected ok");
    expect(read.event.allDay).toBe(true);
  });

  it("carries a time zone through the create helper", () => {
    const plaintext = decoder.decode(
      buildEventNoteBytes(
        {
          title: "Dentist",
          start: parseEventInstant("2026-11-05 09:00")!,
          timezone: "Europe/Berlin",
        },
        context,
      ),
    );
    expect(plaintext).toContain("timezone: Europe/Berlin");
    const read = readEventFromFmBody(fmBody(plaintext));
    if (read.state !== "ok") throw new Error("expected ok");
    expect(read.event.timezone).toBe("Europe/Berlin");
  });

  it("carries an end, a calendar, a rule and a relative lead", () => {
    const plaintext = decoder.decode(
      buildEventNoteBytes(
        {
          title: "Standup",
          start: parseEventInstant("2026-11-05 09:15")!,
          end: parseEventInstant("2026-11-05 09:30")!,
          calendar: "Work",
          repeat: "every tuesday and thursday",
          remind: "30m",
        },
        context,
      ),
    );
    const read = readEventFromFmBody(fmBody(plaintext), { reminderHorizonDays: 7 });
    if (read.state !== "ok") throw new Error("expected ok");
    expect(read.event.calendar).toBe("Work");
    expect(read.event.end).toEqual(parseEventInstant("2026-11-05 09:30"));
    expect(read.event.repeat?.ok).toBe(true);
    expect(read.event.remind?.minutes).toBe(30);
    expect(read.event.remind?.beyondHorizon).toBe(false);
  });

  it("uses the emitted form, so a re-read produces the same instant", () => {
    const plaintext = bytesFor("2026-11-05T09:00");
    // The builder never emits the `T` separator the reader also accepts.
    expect(plaintext).toContain("2026-11-05 09:00");
    expect(plaintext).not.toContain("2026-11-05T09:00");
  });

  it("omits an all-day event's zone and every other absent optional field", () => {
    const body = fmBody(bytesFor("2026-11-05"));
    expect(body).not.toContain("timezone:");
    expect(body).not.toContain("end:");
    expect(body).not.toContain("repeat:");
    expect(body).not.toContain("remind:");
    expect(body).toContain("calendar: Personal");
    expect(parseCivilDate("2026-11-05")).not.toBeNull();
  });

  it("refuses a timed create with no zone and no fallback", () => {
    const nowhere = {
      ...context,
      calendarZone: () => null,
      deviceZone: null,
      displayZone: null,
    };
    expect(() => bytesFor("2026-11-05 09:00", {}, nowhere)).toThrow(EventPlanRefused);
    try {
      bytesFor("2026-11-05 09:00", {}, nowhere);
    } catch (error) {
      expect((error as EventPlanRefused).refusal.label).toBe("timezone-missing");
    }
  });

  it("refuses an event with no calendar when the context has no default", () => {
    const noDefault = { ...context, defaultCalendar: "" };
    try {
      bytesFor("2026-11-05", {}, noDefault);
      throw new Error("expected a refusal");
    } catch (error) {
      expect((error as EventPlanRefused).refusal.label).toBe("calendar-missing");
    }
  });

  it("ignores a stray zone on an all-day event", () => {
    const body = fmBody(bytesFor("2026-11-05", { timezone: "Mars/Olympus" }));
    expect(body).not.toContain("timezone:");
  });
});
