// Dragging and resizing an event (myne-md/myne#1037, task 6).
//
// An event's position on the grid is two frontmatter fields, so a drag is an
// ordinary note write: `start` and (if the row has one) `end` move by the same
// delta, and nothing else in the blob changes. There is no journal, no sidecar
// state and no calendar-specific store; the note IS the record, which is the
// whole reason an event is a note rather than a sealed family.
//
// Two properties make this safe enough to hang a gesture on:
//
// 1. **Value-anchored.** The drag carries the `start` the row was RENDERED from,
//    and the write refuses when the note no longer says that. Without it, a sync
//    pull-apply between the read and the drag lands the move on a note that has
//    since been rescheduled by another device.
// 2. **One write, base-hashed.** `end - start` is preserved as a duration, so a
//    moved event keeps its length, and the content hash the backend checks means
//    a raced write is refused rather than applied to bytes nobody read.
//
// A refusal REJECTS. It does not resolve quietly: a surface that swallows it goes
// on showing the row where the user dropped it while the note says otherwise, and
// every later drag in that session then fails for a reason nothing displayed. This
// file has one test whose only job is that a refusal is not swallowed.

import { describe, expect, it } from "vitest";
import {
  EventWriteRefused,
  applyEventMove,
  planDrag,
  planEdgeResize,
  planResize,
  type EventSpan,
  type EventWriteIo,
} from "../../src/notes/calendar/dragWrite";
import { buildEventNoteBytes } from "../../src/notes/createEvent";
import { parseEventInstant, type EventContext } from "../../src/dialect/event";

const decoder = new TextDecoder();
const context: EventContext = {
  defaultCalendar: "Personal",
  calendarZone: () => "UTC",
  deviceZone: null,
  displayZone: null,
};
const encoder = new TextEncoder();

function note(over: Partial<{ title: string; start: string; end: string | null }> = {}): string {
  const start = parseEventInstant(over.start ?? "2026-11-05 09:00");
  const end = over.end === undefined || over.end === null ? null : parseEventInstant(over.end);
  if (start === null) throw new Error("bad fixture start");
  return decoder.decode(
    buildEventNoteBytes({ title: over.title ?? "Standup", start, end }, context),
  );
}

/** A note with an explicit zone, or none for the legacy shape. */
function zonedNote(zone: string | null, start = "2026-11-05 09:00"): string {
  const zoneLine = zone === null ? "" : `timezone: ${zone}\n`;
  return `---\nkind: event\nstart: ${start}\n${zoneLine}---\n\nStandup\n`;
}

function span(over: Partial<EventSpan> = {}): EventSpan {
  return { start: "2026-11-05 09:00", end: null, allDay: false, ...over };
}

/** A host whose `writeNote` records what it was asked to write. */
function io(source: string, over: Partial<EventWriteIo> = {}): EventWriteIo & {
  writes: Array<{ noteId: string; body: string; base: string }>;
  flushes: () => number;
} {
  const writes: Array<{ noteId: string; body: string; base: string }> = [];
  let flushes = 0;
  const base: EventWriteIo = {
    readNote: async () => source,
    writeNote: async (noteId, body, baseHashHex) => {
      writes.push({ noteId, body, base: baseHashHex });
    },
    flushDirtyPanes: async () => {
      flushes += 1;
    },
    ...over,
  };
  return Object.assign(base as never, { writes, flushes: () => flushes });
}

describe("planDrag", () => {
  it("shifts both ends by the same delta, preserving the duration", () => {
    const next = planDrag(span({ start: "2026-11-05 09:00", end: "2026-11-05 10:30" }), 1);
    expect(next.start).toBe("2026-11-06 09:00");
    expect(next.end).toBe("2026-11-06 10:30");
  });

  it("moves a point event without inventing an end", () => {
    const next = planDrag(span({ start: "2026-11-05 09:00" }), -2);
    expect(next.start).toBe("2026-11-03 09:00");
    expect(next.end).toBeNull();
  });

  it("keeps an all-day event all-day", () => {
    const next = planDrag(span({ start: "2026-11-05", end: "2026-11-07", allDay: true }), 1);
    expect(next.start).toBe("2026-11-06");
    expect(next.end).toBe("2026-11-08");
  });

  it("crosses a month and a year boundary", () => {
    expect(planDrag(span({ start: "2026-12-31 09:00" }), 1).start).toBe("2027-01-01 09:00");
    expect(planDrag(span({ start: "2026-03-01 09:00" }), -1).start).toBe("2026-02-28 09:00");
  });

  it("is a no-op for a zero delta", () => {
    const original = span({ start: "2026-11-05 09:00", end: "2026-11-05 10:00" });
    expect(planDrag(original, 0)).toEqual(original);
  });
});

describe("planEdgeResize", () => {
  it("moves the dragged edge to the instant the gesture landed on", () => {
    const rendered = span({ start: "2026-11-05 09:00", end: "2026-11-05 10:00" });
    // The hour axis snaps to a quarter hour before it gets here, so 09:15 stays
    // 09:15: rounding it to the hour would make a drag land somewhere else.
    expect(planEdgeResize(rendered, "end", "2026-11-05 11:15")?.end).toBe("2026-11-05 11:15");
    expect(planEdgeResize(rendered, "start", "2026-11-05 08:45")?.start).toBe("2026-11-05 08:45");
  });

  it("moves ONE edge and leaves the other where the note had it", () => {
    const rendered = span({ start: "2026-11-05 09:00", end: "2026-11-05 10:00" });
    const end = planEdgeResize(rendered, "end", "2026-11-05 12:00")!;
    expect(end.start).toBe("2026-11-05 09:00");
    const start = planEdgeResize(rendered, "start", "2026-11-05 08:00")!;
    expect(start.end).toBe("2026-11-05 10:00");
  });

  it("grows a point event into a span when its end is dragged away", () => {
    const next = planEdgeResize(span({ start: "2026-11-05 09:00" }), "end", "2026-11-05 09:45")!;
    expect(next).toEqual({ start: "2026-11-05 09:00", end: "2026-11-05 09:45", allDay: false });
  });

  it("refuses an edge that would empty or invert the span", () => {
    const rendered = span({ start: "2026-11-05 09:00", end: "2026-11-05 10:00" });
    // Dragging the end onto (or past) the start is not a shorter event: it is the
    // `end-before-start` shape the reader refuses.
    expect(planEdgeResize(rendered, "end", "2026-11-05 09:00")).toBeNull();
    expect(planEdgeResize(rendered, "end", "2026-11-05 08:00")).toBeNull();
    expect(planEdgeResize(rendered, "start", "2026-11-05 10:00")).toBeNull();
  });
});

describe("planResize", () => {
  it("changes only the end", () => {
    const next = planResize(span({ start: "2026-11-05 09:00", end: "2026-11-05 10:00" }), 1)!;
    expect(next.start).toBe("2026-11-05 09:00");
    expect(next.end).toBe("2026-11-06 10:00");
  });

  it("gives a point event an end rather than refusing the gesture", () => {
    const next = planResize(span({ start: "2026-11-05 09:00" }), 1)!;
    expect(next.end).toBe("2026-11-06 09:00");
  });

  it("refuses an end that would precede the start", () => {
    expect(planResize(span({ start: "2026-11-05 09:00", end: "2026-11-05 10:00" }), -1)).toBeNull();
  });
});

describe("applyEventMove", () => {
  it("writes start and end in one write, and nothing else in the note moves", async () => {
    const source = note({ start: "2026-11-05 09:00", end: "2026-11-05 10:30" });
    const host = io(source);
    await applyEventMove({
      noteId: "n1",
      rendered: span({ start: "2026-11-05 09:00", end: "2026-11-05 10:30" }),
      next: planDrag(span({ start: "2026-11-05 09:00", end: "2026-11-05 10:30" }), 1),
      io: host,
    });
    expect(host.writes).toHaveLength(1);
    const written = host.writes[0]!.body;
    expect(written).toContain("start: 2026-11-06 09:00");
    expect(written).toContain("end: 2026-11-06 10:30");
    // The title and the kind are untouched: this is a frontmatter edit, not a
    // rewrite of the note.
    expect(written).toContain("kind: event");
    expect(written).toContain("Standup");
  });

  it("keeps the day count of a multi-day span", async () => {
    const source = note({ start: "2026-11-05", end: "2026-11-07" });
    const host = io(source);
    const rendered = span({ start: "2026-11-05", end: "2026-11-07", allDay: true });
    await applyEventMove({ noteId: "n1", rendered, next: planDrag(rendered, 2), io: host });
    expect(host.writes[0]!.body).toContain("start: 2026-11-07");
    expect(host.writes[0]!.body).toContain("end: 2026-11-09");
  });

  it("flushes a dirty pane BEFORE it reads", async () => {
    const order: string[] = [];
    const source = note({ start: "2026-11-05 09:00" });
    await applyEventMove({
      noteId: "n1",
      rendered: span({ start: "2026-11-05 09:00" }),
      next: span({ start: "2026-11-06 09:00" }),
      io: {
        flushDirtyPanes: async () => {
          order.push("flush");
        },
        readNote: async () => {
          order.push("read");
          return source;
        },
        writeNote: async () => {
          order.push("write");
        },
      },
    });
    expect(order).toEqual(["flush", "read", "write"]);
  });

  it("refuses when the note no longer says what the row was rendered from", async () => {
    // The rendered row says the 5th; the note says the 6th, so another device (or
    // another pane) moved it and this drag would land on a stale position.
    const source = note({ start: "2026-11-06 09:00" });
    const host = io(source);
    await expect(
      applyEventMove({
        noteId: "n1",
        rendered: span({ start: "2026-11-05 09:00" }),
        next: span({ start: "2026-11-06 09:00" }),
        io: host,
      }),
    ).rejects.toBeInstanceOf(EventWriteRefused);
    // The refusal is not a silent return: nothing was written either.
    expect(host.writes).toHaveLength(0);
  });

  it("carries the reason on the refusal", async () => {
    const host = io(note({ start: "2026-11-06 09:00" }));
    await expect(
      applyEventMove({
        noteId: "n1",
        rendered: span({ start: "2026-11-05 09:00" }),
        next: span({ start: "2026-11-06 09:00" }),
        io: host,
      }),
    ).rejects.toMatchObject({ reason: "value-changed", noteId: "n1" });
  });

  it("refuses a drag when only the note's zone changed, instead of writing the old zone", async () => {
    // The `start` still says the clock the row was drawn from, but the note now
    // reads it in Berlin while the drag was computed in Istanbul: writing its
    // converted 20:00 would move the event two hours from where it now happens.
    const host = io(zonedNote("Europe/Berlin"));
    await expect(
      applyEventMove({
        noteId: "n1",
        rendered: span({ start: "2026-11-05 09:00" }),
        next: span({ start: "2026-11-05 10:00" }),
        io: host,
        renderedZone: "Europe/Istanbul",
      }),
    ).rejects.toMatchObject({ reason: "value-changed", noteId: "n1" });
    expect(host.writes).toHaveLength(0);
  });

  it("refuses a drag when a legacy row's fallback zone no longer matches", async () => {
    const host = io(zonedNote(null));
    await expect(
      applyEventMove({
        noteId: "n1",
        rendered: span({ start: "2026-11-05 09:00" }),
        next: span({ start: "2026-11-05 10:00" }),
        io: host,
        renderedZone: "Europe/Berlin",
        legacyZone: "Europe/Istanbul",
      }),
    ).rejects.toMatchObject({ reason: "value-changed", noteId: "n1" });
    expect(host.writes).toHaveLength(0);
  });

  it("refuses a legacy note that gained a zone between render and drop", async () => {
    // The note had no zone when the row was drawn, so the drag was computed in the
    // legacy zone. A sync pull then added Berlin; writing the old legacy clock would
    // record a different instant from the one the note now means.
    const host = io(zonedNote("Europe/Berlin"));
    await expect(
      applyEventMove({
        noteId: "n1",
        rendered: span({ start: "2026-11-05 09:00" }),
        next: span({ start: "2026-11-05 10:00" }),
        io: host,
        renderedZone: "UTC",
        legacyZone: "UTC",
      }),
    ).rejects.toMatchObject({ reason: "value-changed", noteId: "n1" });
    expect(host.writes).toHaveLength(0);
  });

  it("treats a missing zone and an empty rendered zone as the same value", async () => {
    // The pane can carry a missing zone as null while the note resolves it as the
    // empty legacy fallback. Neither is a zone change, so the identity write lands.
    const host = io(zonedNote(null));
    await applyEventMove({
      noteId: "n1",
      rendered: span({ start: "2026-11-05 09:00" }),
      next: span({ start: "2026-11-05 10:00" }),
      io: host,
      renderedZone: "",
      legacyZone: "",
    });
    expect(host.writes).toHaveLength(1);
    expect(host.writes[0]!.body).toContain("start: 2026-11-05 10:00");
  });

  it("refuses a note that is no longer an event", async () => {
    const host = io("# just a note\n");
    await expect(
      applyEventMove({
        noteId: "n1",
        rendered: span({ start: "2026-11-05 09:00" }),
        next: span({ start: "2026-11-06 09:00" }),
        io: host,
      }),
    ).rejects.toMatchObject({ reason: "start-missing" });
    expect(host.writes).toHaveLength(0);
  });

  it("reports a raced write as a refusal, not as a crash", async () => {
    const source = note({ start: "2026-11-05 09:00" });
    const host = io(source, {
      writeNote: async () => {
        throw Object.assign(new Error("base mismatch"), { kind: "BaseMismatch" });
      },
    });
    await expect(
      applyEventMove({
        noteId: "n1",
        rendered: span({ start: "2026-11-05 09:00" }),
        next: span({ start: "2026-11-06 09:00" }),
        io: host,
      }),
    ).rejects.toMatchObject({ reason: "base-mismatch" });
  });

  it("passes the content hash of the bytes it read, always", async () => {
    const source = note({ start: "2026-11-05 09:00" });
    const host = io(source);
    await applyEventMove({
      noteId: "n1",
      rendered: span({ start: "2026-11-05 09:00" }),
      next: span({ start: "2026-11-06 09:00" }),
      io: host,
    });
    expect(host.writes[0]!.base).toMatch(/^[0-9a-f]{64}$/);
  });

  it("does not write when the move changes nothing", async () => {
    const source = note({ start: "2026-11-05 09:00" });
    const host = io(source);
    const rendered = span({ start: "2026-11-05 09:00" });
    await applyEventMove({ noteId: "n1", rendered, next: rendered, io: host });
    expect(host.writes).toHaveLength(0);
    void encoder;
  });
});
