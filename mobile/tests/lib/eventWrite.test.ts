// The phone's event create path (myne-md/myne#187).
//
// The composer has no zone picker yet, but it must still write the shared default:
// a timed event with no zone would be unreadable on every other client.

import { describe, expect, it, vi } from "vitest";
import { parseEventInstant, type EventContext } from "@myne/dialect/event";

const created: string[] = [];
vi.mock("../../src/lib/notes", () => ({
  noteCreate: async (body: string) => {
    created.push(body);
    return "note-id";
  },
}));

import { createEventNote } from "../../src/lib/eventWrite";

const context: EventContext = {
  defaultCalendar: "Work",
  calendarZone: () => "Europe/Berlin",
  deviceZone: null,
  displayZone: null,
};

describe("createEventNote", () => {
  it("writes the default calendar and that calendar's zone", async () => {
    const start = parseEventInstant("2026-11-05 09:00");
    if (start === null) throw new Error("fixture");
    await createEventNote({ title: "Standup", start }, context);
    const body = created.at(-1) ?? "";
    expect(body).toContain("timezone: Europe/Berlin");
    expect(body).toContain("calendar: Work");
  });

  it("keeps an all-day event date-only", async () => {
    const start = parseEventInstant("2026-11-05");
    if (start === null) throw new Error("fixture");
    await createEventNote({ title: "Holiday", start }, context);
    const body = created.at(-1) ?? "";
    expect(body).not.toContain("timezone:");
    expect(body).toContain("calendar: Work");
  });
});
