// Time zones: the picker's list, the labels it prints, and the second clock the
// calendar draws on its hour axis.
//
// Three things about this module are load bearing, and each has a decision
// behind it:
//
// 1. **No zone table ships.** `Intl.supportedValuesOf("timeZone")` and
//    `Intl.DateTimeFormat` answer from the host's own ICU data, so the list and
//    every offset are right for the runtime drawing them, and DST is right by
//    construction (`decisions/editor/0793`).
// 2. **The display zone never reaches a note.** The value is a choice kept in
//    the encrypted prefs blob (`prefs.timezone`), so a vault that exports as
//    plaintext still says "09:00" and nothing about where anybody lives. A timed
//    EVENT carries its own IANA `timezone` on the note, by design; that is the
//    event's meaning, not this display choice.
// 3. **Two clocks, one axis.** The hour gutter prints the chosen zone's hour
//    and, under it, what the device's clock reads at that same instant. When the
//    two are the same zone there is no second label: one fact, stated once.

/** Hours in a day axis. */
const HOURS_IN_DAY = 24;

/** Milliseconds in a day, used to bracket a wall clock's DST transitions. */
const DAY_MS = 86_400_000;

/** The zone this device is in, as `Intl` reports it, or `""` when it cannot say. */
export function deviceZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    return "";
  }
}

/**
 * `Europe/Istanbul` → `Istanbul`.
 *
 * The id's last segment IS the city, and that is the only source available:
 * `Intl.DisplayNames` cannot name a zone (its `timeZone` type is not implemented
 * in every engine this app runs on), so a human-readable name has to come out of
 * the identifier. The upside is that all 418 zones have a name and none of them
 * needed a table; the downside is that the names are the IANA spellings rather
 * than localised ones, which is also what makes them searchable.
 */
export function cityOf(zone: string): string {
  const last = zone.split("/").pop() ?? zone;
  return last.replace(/_/g, " ");
}

/** `+180` → `UTC+03:00`. Minutes, because a zone is not always a whole hour. */
export function offsetLabel(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const absolute = Math.abs(minutes);
  const hours = String(Math.floor(absolute / 60)).padStart(2, "0");
  const rest = String(absolute % 60).padStart(2, "0");
  return `UTC${sign}${hours}:${rest}`;
}

/**
 * How far ahead of UTC `zone` is at `epochMs`, in minutes, DST included.
 *
 * Derived by reading the instant back as wall-clock parts in that zone and
 * comparing them with what UTC says it is: the difference IS the offset. A table
 * would be a second source of truth with an annual failure date.
 */
function zoneOffsetMinutes(zone: string, epochMs: number): number {
  if (Number.isNaN(epochMs)) return Number.NaN;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    }).formatToParts(epochMs);
  } catch {
    // An id this runtime cannot resolve (`protocol.md` §9.5.2 decodes it as unset,
    // and another device's ICU may know a zone this one does not). NaN, not a throw.
    return Number.NaN;
  }
  const pick = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? "NaN");
  const asUtc = Date.UTC(pick("year"), pick("month") - 1, pick("day"), pick("hour"), pick("minute"), pick("second"));
  return Math.round((asUtc - epochMs) / 60_000);
}

/** `HH:MM` for an instant as `zone` writes it, or `null` when it cannot. */
function wallClockIn(zone: string, epochMs: number): string | null {
  if (Number.isNaN(epochMs)) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(epochMs);
    const hour = parts.find((part) => part.type === "hour")?.value;
    const minute = parts.find((part) => part.type === "minute")?.value;
    return hour === undefined || minute === undefined ? null : `${hour}:${minute}`;
  } catch {
    return null;
  }
}

/**
 * The instant a wall clock names in `zone`.
 *
 * Two passes, because the offset depends on the instant and the instant depends
 * on the offset: the first guess can land on the wrong side of a DST change, and
 * the second corrects it. One pass is the classic bug that leaves every label an
 * hour out for the half of the year nobody tested.
 */
function epochOfWallClock(day: string, hour: number, zone: string, minute = 0): number {
  const [year, month, date] = day.split("-").map(Number);
  if (year === undefined || month === undefined || date === undefined) return Number.NaN;
  const guess = Date.UTC(year, month - 1, date, hour, minute);
  const firstOffset = zoneOffsetMinutes(zone, guess) * 60_000;
  const first = guess - firstOffset;
  return guess - zoneOffsetMinutes(zone, first) * 60_000;
}

/**
 * Every instant that reads as `day` and `hour:minute` in `zone`, earliest first.
 *
 * A wall clock names one instant, except in a fall-back fold where it names two.
 * The offsets a day either side of the clock's own guess bracket any change near
 * it; an instant is a candidate only when reading it back in `zone` names the
 * same clock. A spring-forward gap names none, which is why the caller falls back
 * to the compatible conversion that moves the clock past the gap.
 */
function wallClockCandidates(day: string, hour: number, zone: string, minute: number): number[] {
  const [year, month, date] = day.split("-").map(Number);
  if (year === undefined || month === undefined || date === undefined) return [];
  const guess = Date.UTC(year, month - 1, date, hour, minute);
  if (!Number.isFinite(guess)) return [];
  const offsets = new Set(
    [guess - DAY_MS, guess, guess + DAY_MS]
      .map((probe) => zoneOffsetMinutes(zone, probe))
      .filter((offset) => Number.isFinite(offset)),
  );
  const candidates = new Set<number>();
  for (const offset of offsets) {
    const instant = guess - offset * 60_000;
    const actual = zoneOffsetMinutes(zone, instant);
    if (Number.isFinite(actual) && instant + actual * 60_000 === guess) {
      candidates.add(instant);
    }
  }
  return [...candidates].sort((a, b) => a - b);
}

/**
 * The instant a `YYYY-MM-DD` and `HH:MM` name in `zone`.
 *
 * The event form's dual preview uses this once for the event's own zone and then
 * reads the result back in the display and device zones. An invalid date, time or
 * zone answers `null` so the preview can fall back rather than render `NaN`.
 *
 * A fall-back fold takes the FIRST of the two instants that share the clock, the
 * same policy the host uses when it resolves a stored event, so a preview and the
 * drawn row cannot disagree about which repetition was meant.
 */
export function instantOfWallClock(day: string, time: string, zone: string): Date | null {
  const match = /^(\d{2}):(\d{2})/.exec(time);
  const hour = Number(match?.[1] ?? "NaN");
  const minute = Number(match?.[2] ?? "NaN");
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  const [first] = wallClockCandidates(day, hour, zone, minute);
  const ms = first ?? epochOfWallClock(day, hour, zone, minute);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** The wall clock `epochMs` reads in `zone`, as `HH:MM`, or `null` when it cannot. */
export function wallClockInZone(zone: string, epochMs: number): string | null {
  return wallClockIn(zone, epochMs);
}

/**
 * The minute of the day `zone`'s own clock reads at `at`, or `null` when the
 * runtime cannot resolve the zone. The hour axis is drawn in one zone, so the
 * "now" line is placed from that zone and not from the device's clock.
 */
export function nowMinutesIn(zone: string, at: number = Date.now()): number | null {
  const hhmm = wallClockInZone(zone, at);
  const match = hhmm === null ? null : /^(\d{1,2}):(\d{2})/.exec(hhmm);
  if (match === null) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return hour * 60 + minute;
}

/**
 * `UTC+03:00 · Istanbul` — the offset first, because "how many hours away" is
 * what a reader is looking for; the identifier stays searchable behind it.
 */
export function zoneLabel(zone: string, now: Date = new Date()): string {
  const offset = zoneOffsetMinutes(zone, now.getTime());
  // No offset to state, so the identifier stands alone rather than the row
  // throwing: the setting can hold a zone this runtime does not know.
  if (Number.isNaN(offset)) return cityOf(zone);
  return `${offsetLabel(offset)} · ${cityOf(zone)}`;
}

/** One row of the picker. `value` is the IANA identifier, `""` the device. */
export interface ZoneChoice {
  readonly value: string;
  readonly label: string;
}

/**
 * The zone ids this runtime can enumerate.
 *
 * `Intl.supportedValuesOf` is ES2022, and a WebView old enough to lack it can
 * still RESOLVE every id it is handed; it just cannot list them. Returning the
 * device's own zone in that case keeps the picker usable rather than empty, and
 * a saved value is always offered as well (see {@link zoneChoices}).
 */
function enumerableZones(): readonly string[] {
  const runtime = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  if (typeof runtime.supportedValuesOf === "function") {
    try {
      const list = runtime.supportedValuesOf("timeZone");
      if (list.length > 0) {
        // `UTC` is RESOLVABLE but not enumerable (the spec omits fixed offsets
        // and aliases), and it is the one entry a reader asks for by name.
        return list.includes("UTC") ? list : ["UTC", ...list];
      }
    } catch {
      // An engine that knows the name but not the key: fall through.
    }
  }
  const own = deviceZone();
  return own === "" ? ["UTC"] : ["UTC", own];
}

let cache: { readonly day: string; readonly choices: readonly ZoneChoice[] } | null = null;

/**
 * Every zone this runtime knows, ordered by offset and then by city.
 *
 * Offset order rather than alphabetical: the label leads with the offset, so the
 * list reads the same way the label does, and "the zone next to mine" is a
 * glance rather than a search. The search box in the picker matches the city,
 * the identifier and the offset text, which is what makes either order livable.
 *
 * Cached per UTC day. An offset only changes at a transition, and a menu opens
 * far more often than midnight passes.
 */
export function zoneChoices(now: Date = new Date()): readonly ZoneChoice[] {
  const day = now.toISOString().slice(0, 10);
  if (cache !== null && cache.day === day) return cache.choices;
  const nowMs = now.getTime();
  const choices = [...new Set(enumerableZones())]
    .map((zone) => ({ zone, offset: zoneOffsetMinutes(zone, nowMs) }))
    .sort((a, b) => a.offset - b.offset || cityOf(a.zone).localeCompare(cityOf(b.zone)))
    .map(({ zone }) => ({ value: zone, label: zoneLabel(zone, now) }));
  cache = { day, choices };
  return choices;
}

/**
 * For each hour of the day axis, what the DEVICE's clock reads at that hour of
 * the reader's zone, or `null` when the two zones agree and there is nothing to
 * add.
 *
 * The axis hour is read as the chosen zone's wall clock, because that zone is
 * what decides which day is today and so which day the grid draws; the second
 * line is the same instant as the device's own clock writes it. A zone that is
 * half an hour away therefore produces labels with `:30` in them, which is the
 * behaviour a two-clock axis owes the reader.
 *
 * All labels are computed from ONE day, because the gutter is shared by every
 * column of a week. On a transition day the hours after the change are labelled
 * with the axis's own offset; a per-column axis would fix that and is a
 * different calendar.
 */
export function axisDeviceClocks(
  day: string,
  zone: string,
  fromZone: string = deviceZone(),
): ReadonlyArray<string | null> {
  const chosen = zone.trim();
  if (chosen === "" || fromZone === "" || chosen === fromZone) {
    return new Array<string | null>(HOURS_IN_DAY).fill(null);
  }
  const clocks: Array<string | null> = [];
  for (let hour = 0; hour < HOURS_IN_DAY; hour += 1) {
    clocks.push(wallClockIn(fromZone, epochOfWallClock(day, hour, chosen)));
  }
  return clocks;
}
