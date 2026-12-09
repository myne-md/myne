// The calendar registry in `calendar_settings` (myne-md/myne#187).
//
// These helpers are the one read of the shared map: a name may contain dots, the
// identity is NFC + lower case, and the legacy `colours.<name>` / `hidden.<name>`
// entries still read after a vault starts writing `calendars.<name>.*`.

import { describe, expect, it } from "vitest";
import {
  CALENDAR_DEFAULT_NAME,
  CALENDAR_DEFAULT_ZONE,
  calendarMeta,
  calendarRegistry,
  knownCalendars,
  resolveCalendarZone,
  resolveDefaultCalendar,
  resolveDefaultZone,
} from "../../src/lib/prefs";

describe("calendarRegistry", () => {
  it("keeps a dotted calendar name whole and finds the last suffix", () => {
    const settings = {
      "calendars.Work.2026.colour": "group-2",
      "calendars.Work.2026.timezone": "Europe/Berlin",
      "calendars.Work.2026.hidden": "1",
    };
    expect(calendarRegistry(settings)).toEqual([
      {
        name: "Work.2026",
        colour: "group-2",
        hidden: true,
        order: null,
        timezone: "Europe/Berlin",
        defaultReminders: null,
      },
    ]);
    expect(calendarMeta(settings, "work.2026")?.hidden).toBe(true);
  });

  it("folds NFC and case into one calendar", () => {
    const settings = {
      "calendars.Café.colour": "group-3",
      "calendars.cafe\u0301.order": "2",
    };
    const registry = calendarRegistry(settings);
    expect(registry).toHaveLength(1);
    expect(registry[0]).toMatchObject({ colour: "group-3", order: 2 });
  });

  it("reads legacy colour and hidden when the registry entry is absent", () => {
    const settings = { "colours.Old": "group-4", "hidden.Old": "1" };
    expect(calendarMeta(settings, "old")).toMatchObject({
      name: "Old",
      colour: "group-4",
      hidden: true,
    });
  });

  it("lets the registry win over a legacy value without deleting the old key", () => {
    const settings = {
      "colours.Work": "group-1",
      "calendars.Work.colour": "group-5",
    };
    expect(calendarMeta(settings, "Work")?.colour).toBe("group-5");
    expect(settings["colours.Work"]).toBe("group-1");
  });

  it("ignores a timezone this runtime cannot resolve", () => {
    const settings = {
      "calendars.Work.timezone": "Mars/Olympus",
      "calendars.Work.colour": "group-2",
    };
    expect(calendarMeta(settings, "Work")?.timezone).toBeNull();
    expect(resolveCalendarZone(settings, "Work")).toBe(CALENDAR_DEFAULT_ZONE);
  });
});

describe("the defaults", () => {
  it("falls back to Personal and UTC", () => {
    expect(resolveDefaultCalendar({})).toBe(CALENDAR_DEFAULT_NAME);
    expect(resolveDefaultZone({})).toBe(CALENDAR_DEFAULT_ZONE);
  });

  it("uses the stored default calendar and zone when they are legal", () => {
    expect(
      resolveDefaultCalendar({ default_calendar: "Work" }),
    ).toBe("Work");
    expect(
      resolveDefaultZone({ default_timezone: "Europe/Berlin" }),
    ).toBe("Europe/Berlin");
  });

  it("offers the registry names and the default", () => {
    const settings = {
      "calendars.Work.colour": "group-2",
      "calendars.Side.timezone": "Europe/Berlin",
    };
    expect(knownCalendars(settings)).toEqual(["Personal", "Side", "Work"]);
  });
});
