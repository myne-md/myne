// `.ics` export (myne-md/myne#1037, and myne-md/myne#104 for the read).
//
// Two rules are pinned here, and both would silently corrupt a calendar. A
// projected occurrence is a RENDER of a series, so writing one per row would make
// every repeating event multiply on its next import; and an export built on the
// windowed read cannot see a series at all, because every row that read returns for
// one is projected, so the file used to omit every repeating event. The first rule
// is `writeIcsFile`'s, the second is `exportIcsFile`'s, and the split is what lets
// both be driven here without a vault.

import { beforeEach, describe, expect, it, vi } from "vitest";

const saved: { path: string | null } = { path: null };
const invoked: { command: string; args: unknown }[] = [];
/** What the host answers for the series read, and whether it refuses. */
const host: { series: unknown; refuse: boolean } = {
  series: { rows: [], unreadable: [] },
  refuse: false,
};

vi.mock("../../src/platform/core", () => ({
  invoke: async (command: string, args: unknown) => {
    invoked.push({ command, args });
    if (command === "plugin:vault-indices|vault_indices_calendar_series") {
      if (host.refuse) throw new Error("calendar read refused");
      return host.series;
    }
    return undefined;
  },
}));
vi.mock("../../src/platform/capabilities", () => ({
  // Desktop: it has both the import dialog and a path-taking save.
  has: (capability: string) => capability === "icsImport" || capability === "nativeSaveAs",
}));
vi.mock("../../src/platform/dialog", () => ({
  save: async () => saved.path,
}));
vi.mock("../../src/platform/download", () => ({
  deliverFile: async () => undefined,
}));
vi.mock("../../src/platform/filePicker", () => ({
  pickFiles: async () => null,
}));

const toasted: { message: string }[] = [];
vi.mock("../../src/components/toast/toastStore", () => ({
  toast: (entry: { message: string }) => {
    toasted.push({ message: entry.message });
  },
}));

import { exportIcsFile, writeIcsFile } from "../../src/lib/calendarIcs";
import type { CalendarRow } from "../../src/notes/vaultIndices";

function row(overrides: Partial<CalendarRow>): CalendarRow {
  return {
    noteId: "note-1",
    title: "Standup",
    folder: "Calendar/",
    calendar: "work",
    start: "2026-11-05 09:00",
    end: "2026-11-05 09:15",
    allDay: false,
    occurrenceOf: null,
    occurrenceDate: null,
    conflicts: false,
    repeat: null,
    remind: "10m",
    repeatUnrecognized: false,
    uid: null,
    ...overrides,
  };
}

/** The export's toast arrives through dynamic imports, so it lands a tick later. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(async () => {
  // Drain the previous case's pending toasts BEFORE clearing, so an assertion about
  // `toasted[0]` reads this case's message rather than the one before it.
  await settle();
  invoked.length = 0;
  saved.path = "/tmp/calendar.ics";
  host.series = { rows: [], unreadable: [] };
  host.refuse = false;
  toasted.length = 0;
});

describe("exportIcsFile", () => {
  it("reads the series, never the occurrences, and writes what the host answered", async () => {
    host.series = {
      rows: [
        row({ noteId: "series", repeat: "every week" }),
        row({ noteId: "one-off", title: "Dentist" }),
      ],
      unreadable: [],
    };
    const outcome = await exportIcsFile("2026-11-07");
    expect(outcome).toBe("saved");
    expect(invoked[0]).toEqual({
      command: "plugin:vault-indices|vault_indices_calendar_series",
      args: { windowStart: "1990-01-01", windowEnd: "2100-12-31" },
    });
    // The occurrences read is what dropped every repeating event, so the export
    // must not reach for it on any path (myne-md/myne#104).
    expect(invoked.map((call) => call.command)).not.toContain(
      "plugin:vault-indices|vault_indices_calendar_range",
    );
    const content = (invoked[1]?.args as { content: string }).content;
    expect(content.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(content).toContain("RRULE:FREQ=WEEKLY");
    expect(content).toContain("Dentist");
  });

  it("reports a refused read instead of doing nothing at all", async () => {
    // This was a promise with no catch: pressing the button against a locked slot
    // produced no toast, no dialog and no change.
    host.refuse = true;
    const outcome = await exportIcsFile("2026-11-07");
    expect(outcome).toBe("failed");
    expect(invoked.map((call) => call.command)).not.toContain(
      "plugin:text-file|export_text_file",
    );
  });

  it("reports a series whose rule the file cannot state, instead of dropping it quietly", async () => {
    // The dialect clamps a `day 31` series into February; RFC 5545 skips that month.
    // The series is written once with no rule, and the toast says so (myne-md/myne#104
    // review).
    host.series = {
      rows: [row({ noteId: "month-end", repeat: "day 30 of every month", start: "2026-01-30" })],
      unreadable: [],
    };
    const outcome = await exportIcsFile("2026-11-07");
    expect(outcome).toBe("saved");
    const content = (invoked[1]?.args as { content: string }).content;
    expect(content).not.toContain("RRULE:");
    await settle();
    expect(toasted[0]?.message).toContain("carry a rule this file cannot state");
  });

  it("says nothing about rules when every one of them travelled", async () => {
    host.series = { rows: [row({ noteId: "weekly", repeat: "every week" })], unreadable: [] };
    await exportIcsFile("2026-11-07");
    await settle();
    expect(toasted[0]?.message).toBe("Wrote 1 events to calendar.ics");
  });

  it("writes nothing when the vault holds no event", async () => {
    const outcome = await exportIcsFile("2026-11-07");
    expect(outcome).toBe("failed");
    expect(invoked.map((call) => call.command)).not.toContain(
      "plugin:text-file|export_text_file",
    );
  });
});

describe("writeIcsFile", () => {
  it("writes the series once and skips every projected occurrence", async () => {
    const rows = [
      row({ noteId: "series", repeat: "every week" }),
      row({ noteId: "week-1", occurrenceOf: "series", occurrenceDate: "2026-11-05" }),
      row({ noteId: "week-2", occurrenceOf: "series", occurrenceDate: "2026-11-12" }),
      row({ noteId: "one-off", title: "Dentist" }),
    ];
    const outcome = await writeIcsFile(rows, "2026-11-07");
    expect(outcome).toBe("saved");

    const write = invoked.find((call) => call.command === "plugin:text-file|export_text_file");
    expect(write).toBeDefined();
    const content = (write?.args as { content: string }).content;
    // Two notes, not four occurrences.
    expect(content.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(content).toContain("Dentist");
    expect(content).toContain("work");
  });

  it("exports the note's own uid, and falls back to the note id", async () => {
    await writeIcsFile(
      [row({ noteId: "n1", uid: "team-standup@example.com" }), row({ noteId: "n2", uid: null })],
      "2026-11-07",
    );
    const content = (invoked[0]?.args as { content: string }).content;
    // The file's own identity survives the round trip, which is what makes a
    // re-import match instead of duplicating; a hand-authored note has none, so
    // its note id stands in.
    expect(content).toContain("UID:team-standup@example.com");
    expect(content).toContain("UID:n2");
  });

  it("writes the event's zone onto DTSTART and DTEND, and leaves a legacy row floating", async () => {
    await writeIcsFile(
      [row({ timezone: "Europe/Berlin" }), row({ noteId: "legacy", timezone: null })],
      "2026-11-07",
    );
    const content = (invoked[0]?.args as { content: string }).content;
    expect(content).toContain("DTSTART;TZID=Europe/Berlin:20261105T090000");
    expect(content).toContain("DTEND;TZID=Europe/Berlin:20261105T091500");
    expect(content).toContain("DTSTART:20261105T090000");
  });

  it("does not export a rule the dialect does not recognise", async () => {
    await writeIcsFile(
      [row({ repeat: "every other tuesday", repeatUnrecognized: true })],
      "2026-11-07",
    );
    const content = (invoked[0]?.args as { content: string }).content;
    // The string must not appear as an RRULE: a rule this client cannot read is
    // not a rule it may write back and call supported.
    expect(content).not.toContain("every other tuesday");
  });

  it("reports failure rather than writing an empty calendar", async () => {
    const outcome = await writeIcsFile([], "2026-11-07");
    expect(outcome).toBe("failed");
    expect(invoked).toHaveLength(0);
  });

  it("writes nothing when the save dialog is dismissed", async () => {
    saved.path = null;
    const outcome = await writeIcsFile([row({})], "2026-11-07");
    expect(outcome).toBe("cancelled");
    expect(invoked).toHaveLength(0);
  });
});
