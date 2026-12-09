// The calendar model migration (myne-md/myne#187).
//
// The migration only ADDS fields, so the wall clock on every note stays exactly as
// the user wrote it. These cases drive the pure decision and the resumable run
// without IPC: a marker written early or a missing field counted as done would make
// a second unlock silently stop halfway.

import { describe, expect, it } from "vitest";
import {
  planCalendarEventMigration,
  resolveCalendarMigrationZone,
  runCalendarMigration,
  type CalendarMigrationDeps,
} from "../../src/lib/calendarMigration";

function note(fields: readonly string[]): string {
  return ["---", ...fields, "---", "", "Body.", ""].join("\n");
}

function harness(initial: Record<string, string>, notes: Record<string, string>) {
  const settings: Record<string, string> = { ...initial };
  const bodies = { ...notes };
  const order: string[] = [];
  let failOn: string | null = null;
  const deps: CalendarMigrationDeps = {
    prefsRead: async () => ({ calendar_settings: { ...settings } }),
    setCalendarSetting: async (setting, value) => {
      order.push(`setting:${setting}`);
      if (value === null) delete settings[setting];
      else settings[setting] = value;
    },
    noteList: async () => Object.keys(bodies).sort(),
    noteRead: async (noteId) => bodies[noteId] ?? "",
    noteUpdate: async (noteId, plaintext) => {
      order.push(`note:${noteId}`);
      if (noteId === failOn) throw new Error("interrupted");
      bodies[noteId] = plaintext;
    },
    hash: async (plaintext) => `hash:${plaintext.length}`,
    deviceZone: () => "Europe/Berlin",
    batchSize: 1,
    yieldToUi: async () => undefined,
    flushDirtyPanes: async () => undefined,
  };
  return { deps, settings, bodies, order, fail: (id: string | null) => { failOn = id; } };
}

describe("planCalendarEventMigration", () => {
  const zone = () => "Europe/Berlin";

  it("adds Personal and a zone to a timed event with neither", () => {
    expect(
      planCalendarEventMigration(
        {
          allDay: false,
          timezone: null,
          calendar: null,
          start: { date: { year: 2026, month: 11, day: 5 }, time: "09:00" },
        },
        "Personal",
        zone,
      ),
    ).toEqual({ calendar: "Personal", timezone: "Europe/Berlin" });
  });

  it("gives an all-day event no zone", () => {
    expect(
      planCalendarEventMigration(
        {
          allDay: true,
          timezone: null,
          calendar: null,
          start: { date: { year: 2026, month: 11, day: 5 }, time: null },
        },
        "Personal",
        zone,
      ),
    ).toEqual({ calendar: "Personal" });
  });

  it("answers null when the note already has both fields", () => {
    expect(
      planCalendarEventMigration(
        {
          allDay: false,
          timezone: "Europe/Berlin",
          calendar: "Work",
          start: { date: { year: 2026, month: 11, day: 5 }, time: "09:00" },
        },
        "Personal",
        zone,
      ),
    ).toBeNull();
  });
});

describe("resolveCalendarMigrationZone", () => {
  it("uses the vault default, then the device, then UTC", () => {
    expect(
      resolveCalendarMigrationZone(
        { calendar_settings: { default_timezone: "Asia/Tokyo" } },
        "Europe/Berlin",
      ),
    ).toBe("Asia/Tokyo");
    expect(
      resolveCalendarMigrationZone(
        { calendar_settings: { default_timezone: "Mars/Olympus" } },
        "Europe/Berlin",
      ),
    ).toBe("Europe/Berlin");
    expect(resolveCalendarMigrationZone({ calendar_settings: {} }, "Mars/Olympus")).toBe(
      "UTC",
    );
  });

  it("never uses the display-only timezone preference", () => {
    const prefs = {
      timezone: "America/New_York",
      calendar_settings: { default_timezone: "Asia/Tokyo" },
    };
    expect(resolveCalendarMigrationZone(prefs, "Europe/Berlin")).toBe("Asia/Tokyo");
    const displayOnly = { timezone: "America/New_York", calendar_settings: {} };
    expect(resolveCalendarMigrationZone(displayOnly, "Europe/Berlin")).toBe(
      "Europe/Berlin",
    );
  });
});

describe("runCalendarMigration", () => {
  it("adds missing fields, preserves the wall clock, skips unreadable events and writes the marker last", async () => {
    const original = "2026-11-05 09:00";
    const h = harness(
      { "calendars.Work.timezone": "Asia/Tokyo" },
      {
        a: note(["kind: event", `start: ${original}`, "calendar: Work"]),
        b: note(["kind: event", "start: 2026-11-05", "uid: day"]),
        broken: note(["kind: event", "title: no start"]),
        ordinary: note(["title: not an event"]),
      },
    );

    const report = await runCalendarMigration(h.deps);

    expect(report).toMatchObject({
      status: "completed",
      zone: "Europe/Berlin",
      events: 2,
      updated: 2,
      unchanged: 0,
      skippedUnreadable: 1,
    });
    expect(h.bodies.a).toContain(`start: ${original}`);
    expect(h.bodies.a).toContain("timezone: Asia/Tokyo");
    expect(h.bodies.b).toContain("calendar: Personal");
    expect(h.bodies.b).not.toContain("timezone:");
    expect(h.bodies.broken).toBe(note(["kind: event", "title: no start"]));
    expect(h.bodies.ordinary).toBe(note(["title: not an event"]));
    expect(h.settings.calendar_model_version).toBe("1");
    expect(h.settings.default_calendar).toBe("Personal");
    expect(h.settings.default_timezone).toBe("Europe/Berlin");
    expect(h.settings["calendars.Personal.timezone"]).toBe("Europe/Berlin");
    // The marker follows every note write, never precedes one.
    expect(h.order.at(-1)).toBe("setting:calendar_model_version");
  });

  it("inspects this device's notes even when a peer wrote the marker", async () => {
    const h = harness(
      { calendar_model_version: "1" },
      { a: note(["kind: event", "start: 2026-11-05 09:00"]) },
    );
    const report = await runCalendarMigration(h.deps);
    expect(report).toMatchObject({ status: "completed", updated: 1 });
    expect(h.bodies.a).toContain("timezone: Europe/Berlin");
    expect(h.bodies.a).toContain("calendar: Personal");
  });

  it("leaves a user-set default calendar and Personal zone alone on later runs", async () => {
    const h = harness(
      {
        default_calendar: "Work",
        default_timezone: "Asia/Tokyo",
        "calendars.Personal.timezone": "America/New_York",
      },
      {
        a: note([
          "kind: event",
          "start: 2026-11-05 09:00",
          "timezone: Asia/Tokyo",
          "calendar: Work",
        ]),
      },
    );
    await runCalendarMigration(h.deps);
    h.order.length = 0;
    await runCalendarMigration(h.deps);
    expect(h.order).toEqual(["setting:calendar_model_version"]);
    expect(h.settings.default_calendar).toBe("Work");
    expect(h.settings.default_timezone).toBe("Asia/Tokyo");
    expect(h.settings["calendars.Personal.timezone"]).toBe("America/New_York");
  });

  it("resumes from the first note still missing a field after an interruption", async () => {
    const h = harness(
      {},
      {
        a: note(["kind: event", "start: 2026-11-05 09:00"]),
        b: note(["kind: event", "start: 2026-11-06 09:00"]),
      },
    );
    h.fail("b");
    await expect(runCalendarMigration(h.deps)).rejects.toThrow("interrupted");
    expect(h.settings.calendar_model_version).toBeUndefined();
    expect(h.bodies.a).toContain("timezone: Europe/Berlin");
    expect(h.bodies.b).not.toContain("timezone:");

    h.fail(null);
    const second = await runCalendarMigration(h.deps);
    expect(second).toMatchObject({ status: "completed", updated: 1, unchanged: 1 });
    expect(h.bodies.a).toContain("timezone: Europe/Berlin");
    expect(h.bodies.b).toContain("timezone: Europe/Berlin");
    expect(h.settings.calendar_model_version).toBe("1");
  });
});
