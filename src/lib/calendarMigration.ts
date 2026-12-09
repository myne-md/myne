// The one-time calendar model migration (myne-md/myne#1037, myne-md/myne#187).
//
// Every timed event now carries an IANA `timezone`; every event carries a
// `calendar`. The migration writes only the MISSING fields, so a note's stored wall
// clock is byte-identical afterwards, and it leaves the note alone when its event is
// unreadable rather than guessing a repair.
//
// The marker is the LAST write, but no run trusts it: every unlock inspects each
// note again, because the marker syncs and a second device may not have run yet.
//
// Nothing here is a second store: the additions are frontmatter lines on the note,
// written through the ordinary `noteUpdate` path.

import {
  CALENDAR_DEFAULT_NAME,
  CALENDAR_DEFAULT_ZONE_KEY,
  CALENDAR_MODEL_VERSION,
  CALENDAR_MODEL_VERSION_KEY,
  resolveCalendarZone,
} from "@myne/dialect/calendarSettings";
import {
  isValidTimeZone,
  readEventFromFmBody,
  type CalendarEvent,
} from "@myne/dialect/event";
import { locateFrontmatter } from "@myne/dialect/lezer/frontmatter";
import { patchFrontmatterField } from "@myne/dialect/surgery";
import { sha256Hex } from "../notes/baseHash";
import { flushBeforeFrontmatterWrite } from "../notes/flushBeforeFrontmatterWrite";
import { noteList } from "../notes/listNotes";
import { noteRead } from "../notes/readNote";
import { noteUpdate } from "../notes/updateNote";
import { prefsRead, setCalendarSetting } from "./prefs";
import { deviceZone } from "./timeZones";

export const CALENDAR_MIGRATION_BATCH_SIZE = 50;

export type CalendarEventAdditions = {
  readonly timezone?: string;
  readonly calendar?: string;
};

export type CalendarMigrationReport = {
  readonly status: "already-migrated" | "completed";
  readonly zone: string;
  readonly events: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly skippedUnreadable: number;
};

type PrefsShape = {
  readonly calendar_settings?: Readonly<Record<string, string>>;
};

export type CalendarMigrationDeps = {
  readonly prefsRead: () => Promise<PrefsShape>;
  readonly setCalendarSetting: (setting: string, value: string | null) => Promise<void>;
  readonly noteList: () => Promise<string[]>;
  readonly noteRead: (noteId: string) => Promise<string>;
  readonly noteUpdate: (noteId: string, plaintext: string, baseHashHex: string) => Promise<void>;
  readonly hash: (plaintext: string) => Promise<string>;
  readonly deviceZone: () => string;
  readonly batchSize?: number;
  readonly yieldToUi?: () => Promise<void>;
  readonly flushDirtyPanes?: () => Promise<void>;
};

/**
 * The fields one event still needs. Pure, so a test can drive every branch without
 * a vault: the wall clock is not part of the answer, which is what guarantees the
 * migration never moves an event.
 */
export function planCalendarEventMigration(
  event: Pick<CalendarEvent, "start" | "timezone" | "calendar" | "allDay">,
  defaultCalendar: string,
  calendarZone: (name: string) => string | null,
): CalendarEventAdditions | null {
  const calendar = event.calendar?.trim() ? event.calendar : defaultCalendar;
  const additions: { timezone?: string; calendar?: string } = {};
  if (event.calendar?.trim() !== calendar) additions.calendar = calendar;
  if (!event.allDay && (event.timezone === null || event.timezone.trim() === "")) {
    const zone = calendarZone(calendar);
    if (zone !== null && isValidTimeZone(zone)) additions.timezone = zone;
  }
  return additions.timezone === undefined && additions.calendar === undefined
    ? null
    : additions;
}

/** The zone every new field uses: the vault default, then the device, then UTC. */
export function resolveCalendarMigrationZone(
  prefs: Pick<PrefsShape, "calendar_settings">,
  ownZone: string,
): string {
  const chosen = prefs.calendar_settings?.[CALENDAR_DEFAULT_ZONE_KEY]?.trim() ?? "";
  if (isValidTimeZone(chosen)) return chosen;
  return isValidTimeZone(ownZone) ? ownZone : "UTC";
}

function defaultDeps(): CalendarMigrationDeps {
  return {
    prefsRead,
    setCalendarSetting,
    noteList,
    noteRead,
    noteUpdate,
    hash: sha256Hex,
    deviceZone,
    batchSize: CALENDAR_MIGRATION_BATCH_SIZE,
    yieldToUi: () => new Promise((resolve) => setTimeout(resolve, 0)),
    flushDirtyPanes: flushBeforeFrontmatterWrite,
  };
}

/**
 * Run the migration. Safe to call after every unlock: the per-note decision is
 * idempotent, so a completed vault writes nothing and an interrupted one resumes.
 */
export async function runCalendarMigration(
  overrides: Partial<CalendarMigrationDeps> = {},
): Promise<CalendarMigrationReport> {
  const deps = { ...defaultDeps(), ...overrides };
  const prefs = await deps.prefsRead();
  const initialSettings = prefs.calendar_settings ?? {};
  const zone = resolveCalendarMigrationZone(prefs, deps.deviceZone());
  const defaultCalendar = CALENDAR_DEFAULT_NAME;

  // Before touching a note, make the fallbacks durable so a resumed run uses the
  // same zone this run started with.
  await deps.setCalendarSetting("default_timezone", zone);
  await deps.setCalendarSetting("default_calendar", CALENDAR_DEFAULT_NAME);
  await deps.setCalendarSetting(`calendars.${CALENDAR_DEFAULT_NAME}.timezone`, zone);

  const settings: Record<string, string> = {
    ...initialSettings,
    default_timezone: zone,
    default_calendar: CALENDAR_DEFAULT_NAME,
    [`calendars.${CALENDAR_DEFAULT_NAME}.timezone`]: zone,
  };
  const calendarZone = (name: string) => resolveCalendarZone(settings, name);

  const report = {
    status: "completed" as const,
    zone,
    events: 0,
    updated: 0,
    unchanged: 0,
    skippedUnreadable: 0,
  };
  const batchSize = Math.max(1, deps.batchSize ?? CALENDAR_MIGRATION_BATCH_SIZE);
  let batch: { noteId: string; plaintext: string; baseHashHex: string }[] = [];

  const flush = async (): Promise<void> => {
    for (const write of batch) {
      await deps.noteUpdate(write.noteId, write.plaintext, write.baseHashHex);
      report.updated += 1;
    }
    batch = [];
    if (report.updated > 0) await deps.yieldToUi?.();
  };

  for (const noteId of await deps.noteList()) {
    await deps.flushDirtyPanes?.();
    let source: string;
    try {
      source = await deps.noteRead(noteId);
    } catch {
      report.skippedUnreadable += 1;
      continue;
    }
    const range = locateFrontmatter(source);
    if (range === null) continue;
    const read = readEventFromFmBody(source.slice(range.bodyStart, range.bodyEnd));
    if (read.state === "absent") continue;
    if (read.state === "unreadable") {
      report.skippedUnreadable += 1;
      continue;
    }
    report.events += 1;

    const additions = planCalendarEventMigration(read.event, defaultCalendar, calendarZone);
    if (additions === null) {
      report.unchanged += 1;
      continue;
    }
    let next = source;
    if (additions.calendar !== undefined) {
      next = new TextDecoder().decode(
        patchFrontmatterField(new TextEncoder().encode(next), "calendar", additions.calendar),
      );
    }
    if (additions.timezone !== undefined) {
      next = new TextDecoder().decode(
        patchFrontmatterField(new TextEncoder().encode(next), "timezone", additions.timezone),
      );
    }
    batch.push({ noteId, plaintext: next, baseHashHex: await deps.hash(source) });
    if (batch.length >= batchSize) await flush();
  }
  if (batch.length > 0) await flush();

  await deps.setCalendarSetting(CALENDAR_MODEL_VERSION_KEY, CALENDAR_MODEL_VERSION);
  return report;
}
