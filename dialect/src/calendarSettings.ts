// The calendar registry inside `vault.prefs.calendar_settings` (myne-md/myne#1037).
//
// A calendar is still not a store: its identity is the `calendar:` value on an
// event, and this map only carries the user's metadata about that name. The keys
// live in the SHARED per-entry map (protocol §9.5.2), so two devices editing two
// fields of one calendar in the same round keep both edits.
//
// `<name>` may contain dots. Parsing therefore strips the prefix and matches the
// LAST segment against the known suffixes, rather than guessing where a name ends.
// The same fold as `visibility.ts` identifies one calendar across cases.

import { isLegalSegment } from "./folderPath";
import { isValidTimeZone } from "./event";

export const CALENDAR_REGISTRY_PREFIX = "calendars.";
export const CALENDAR_LEGACY_COLOUR_PREFIX = "colours.";
export const CALENDAR_LEGACY_HIDDEN_PREFIX = "hidden.";
export const CALENDAR_DEFAULT_NAME = "Personal";
export const CALENDAR_DEFAULT_ZONE = "UTC";
export const CALENDAR_DEFAULT_CALENDAR_KEY = "default_calendar";
export const CALENDAR_DEFAULT_ZONE_KEY = "default_timezone";
export const CALENDAR_MODEL_VERSION_KEY = "calendar_model_version";
export const CALENDAR_MODEL_VERSION = "1";

export type CalendarSettingSuffix =
  | "colour"
  | "hidden"
  | "order"
  | "timezone"
  | "default_reminders";

const SUFFIXES: readonly CalendarSettingSuffix[] = [
  "colour",
  "hidden",
  "order",
  "timezone",
  "default_reminders",
];

/** One calendar's metadata, with the legacy entries folded in when the registry
 *  has no value for that field. */
export type CalendarMeta = {
  readonly name: string;
  readonly colour: string | null;
  readonly hidden: boolean;
  readonly order: number | null;
  readonly timezone: string | null;
  readonly defaultReminders: string | null;
};

type MutableMeta = {
  name: string;
  colour: string | null;
  hidden: boolean;
  order: number | null;
  timezone: string | null;
  defaultReminders: string | null;
};

/** The identity fold visibility.ts uses: `Work` and `work` are one calendar. */
export function foldCalendarName(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

function parseRegistryKey(key: string): { name: string; suffix: CalendarSettingSuffix } | null {
  if (!key.startsWith(CALENDAR_REGISTRY_PREFIX)) return null;
  const rest = key.slice(CALENDAR_REGISTRY_PREFIX.length);
  const dot = rest.lastIndexOf(".");
  if (dot <= 0) return null;
  const suffix = rest.slice(dot + 1) as CalendarSettingSuffix;
  if (!SUFFIXES.includes(suffix)) return null;
  return { name: rest.slice(0, dot), suffix };
}

function legalName(name: string): boolean {
  return name.trim() === name && isLegalSegment(name);
}

/**
 * Every calendar the settings mention, including names that only exist in the
 * legacy `colours.<name>` / `hidden.<name>` entries.
 */
export function calendarRegistry(
  settings: Readonly<Record<string, string>>,
): readonly CalendarMeta[] {
  const byName = new Map<string, MutableMeta>();
  const entry = (name: string): MutableMeta => {
    const folded = foldCalendarName(name);
    let found = byName.get(folded);
    if (found === undefined) {
      found = {
        name,
        colour: null,
        hidden: false,
        order: null,
        timezone: null,
        defaultReminders: null,
      };
      byName.set(folded, found);
    }
    return found;
  };

  // Legacy first, so a registry field can override it and an untouched field
  // still reads exactly as the old vault wrote it.
  for (const [key, value] of Object.entries(settings)) {
    if (key.startsWith(CALENDAR_LEGACY_COLOUR_PREFIX)) {
      const name = key.slice(CALENDAR_LEGACY_COLOUR_PREFIX.length);
      if (!legalName(name)) continue;
      entry(name).colour = value;
    } else if (key.startsWith(CALENDAR_LEGACY_HIDDEN_PREFIX)) {
      const name = key.slice(CALENDAR_LEGACY_HIDDEN_PREFIX.length);
      if (!legalName(name)) continue;
      entry(name).hidden = value === "1";
    }
  }

  for (const [key, value] of Object.entries(settings)) {
    const parsed = parseRegistryKey(key);
    if (parsed === null || !legalName(parsed.name)) continue;
    const found = entry(parsed.name);
    switch (parsed.suffix) {
      case "colour":
        found.colour = value;
        break;
      case "hidden":
        found.hidden = value === "1";
        break;
      case "order": {
        const order = Number(value);
        found.order = Number.isInteger(order) ? order : null;
        break;
      }
      case "timezone":
        // An unreadable zone is ignored rather than trusted; callers fall back to
        // the default zone like they do when the field is absent.
        found.timezone = isValidTimeZone(value) ? value : null;
        break;
      case "default_reminders":
        found.defaultReminders = value === "" ? null : value;
        break;
    }
  }

  return [...byName.values()].sort((a, b) => {
      if (a.order !== null || b.order !== null) {
        if (a.order === null) return 1;
        if (b.order === null) return -1;
        if (a.order !== b.order) return a.order - b.order;
      }
      return a.name.localeCompare(b.name);
    });
}

/** One calendar's metadata, or `null` when neither the registry nor the legacy
 *  entries mention it. */
export function calendarMeta(
  settings: Readonly<Record<string, string>>,
  name: string,
): CalendarMeta | null {
  const folded = foldCalendarName(name);
  return (
    calendarRegistry(settings).find((entry) => foldCalendarName(entry.name) === folded) ?? null
  );
}

/** The names a picker may offer: the registry's own names plus the default. */
export function knownCalendars(settings: Readonly<Record<string, string>>): readonly string[] {
  const names = new Map<string, string>();
  for (const entry of calendarRegistry(settings)) names.set(foldCalendarName(entry.name), entry.name);
  const fallback = resolveDefaultCalendar(settings);
  if (!names.has(foldCalendarName(fallback))) names.set(foldCalendarName(fallback), fallback);
  return [...names.values()].sort((a, b) => {
    const aDefault = foldCalendarName(a) === foldCalendarName(fallback);
    const bDefault = foldCalendarName(b) === foldCalendarName(fallback);
    if (aDefault !== bDefault) return aDefault ? -1 : 1;
    return a.localeCompare(b);
  });
}

/** The calendar an event with no `calendar:` belongs to. */
export function resolveDefaultCalendar(settings: Readonly<Record<string, string>>): string {
  const stored = settings[CALENDAR_DEFAULT_CALENDAR_KEY]?.trim();
  return stored !== undefined && stored !== "" && isLegalSegment(stored)
    ? stored
    : CALENDAR_DEFAULT_NAME;
}

/** The vault's default event zone, or UTC when the setting is absent or invalid. */
export function resolveDefaultZone(settings: Readonly<Record<string, string>>): string {
  const stored = settings[CALENDAR_DEFAULT_ZONE_KEY]?.trim();
  return stored !== undefined && isValidTimeZone(stored) ? stored : CALENDAR_DEFAULT_ZONE;
}

/** The zone one calendar's timed events use, falling back to the default zone. */
export function resolveCalendarZone(
  settings: Readonly<Record<string, string>>,
  name: string,
): string {
  const target = name.trim() === "" ? resolveDefaultCalendar(settings) : name;
  return calendarMeta(settings, target)?.timezone ?? resolveDefaultZone(settings);
}
