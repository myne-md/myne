// SPDX-License-Identifier: AGPL-3.0-only
//! The calendar's range read (myne-md/myne#1037).
//!
//! One query answers "what happens between these two instants", and every surface
//! reads it rather than inventing its own interpretation: the desktop and web
//! calendar pane, the mobile screen, the reminder pass and the fifth agent tool.
//!
//! # Why this lives in Rust and in the index plugin
//!
//! An event is a NOTE, so its record is already in the `MYI1` index as typed
//! frontmatter properties (`markdown-dialect.md` §3.10). This module reads those
//! rows and nothing else: **no new index row type, no `index_format_version`
//! bump, no snapshot schema change**.
//!
//! The fifth agent tool runs in the host process and cannot call TypeScript, so
//! the event grammar is read here as well as in `@myne/dialect`. Those two
//! readers are held together by ONE committed fixture
//! (`core/tests/fixtures/calendar/recurrence_projection.json`) that both test
//! suites read, so a change to either side's answer fails the other. That is the
//! same device the property-coercion vectors use across clients (§3.6.4), and it
//! is what makes a duplicated grammar a pinned one rather than a second opinion.
//!
//! # What this module deliberately is not
//!
//! No free-slot engine, no working-hours policy, no buffer. Overlap is a FACT and
//! is returned as one `conflicts` flag per row; a policy stated as a fact is the
//! most visible way a calendar can lie. A timed event stores a WALL CLOCK plus a
//! named zone (`§3.10.2`), so the civil-date arithmetic is still the integer
//! Hinnant pair the daily-note matcher carries, and `jiff` is the one engine that
//! turns that pair into an absolute instant. The two readers (TS and Rust) are
//! pinned by committed fixtures, including the write refusals below.

use super::state::{NoteRecord, VaultIndicesState};
use crate::plugins::notes::daily_match::{civil_from_days, days_from_civil};
use jiff::tz::TimeZone;
use serde::{Deserialize, Serialize};

/// The widest window one call may ask for. The user's own pane is unbounded; this
/// is the bound a CALLER that hands rows to a model carries, and it lives here so
/// the tool cannot forget it.
pub const MAX_WINDOW_DAYS: i64 = 366;

/// The most rows one bounded call may return.
pub const MAX_ROWS: usize = 500;

/// How many occurrences one series may project before the walk gives up. A daily
/// series started 10 000 days ago is 27 years; beyond that the walk stops and says
/// so rather than spinning over a hand-edited `start`.
const MAX_OCCURRENCES_PER_SERIES: usize = 10_000;

/// The `kind:` value that marks a calendar event (`markdown-dialect.md` §3.6.1).
const EVENT_KIND: &str = "event";

/// One calendar point: a civil date plus an optional wall-clock time.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct EventInstant {
    /// Days since 1970-01-01 in the proleptic Gregorian calendar.
    days: i64,
    /// Minutes since local midnight; `None` for an all-day point.
    minutes: Option<u32>,
}

impl EventInstant {
    /// Minutes on one continuous wall-clock scale, so an interval is two integers.
    /// An all-day point starts at its own midnight.
    fn scale(self) -> i64 {
        self.days * 1440 + i64::from(self.minutes.unwrap_or(0))
    }

    /// The emitted form (`§3.10.2`): `YYYY-MM-DD`, or `YYYY-MM-DD HH:MM[:SS]` with
    /// a single space. One separator only, so a round trip cannot produce two
    /// spellings of one note.
    pub fn to_canonical(self) -> String {
        let (y, m, d) = civil_from_days(self.days);
        let date = format!("{y:04}-{m:02}-{d:02}");
        match self.minutes {
            None => date,
            Some(total) => {
                let hours = total / 60;
                let minutes = total % 60;
                format!("{date} {hours:02}:{minutes:02}")
            }
        }
    }

    /// Whole days from `earlier` to this instant, used to measure a query window.
    pub fn span_days(self, earlier: Self) -> i64 {
        self.days - earlier.days
    }

    /// The absolute instant this wall clock names in `zone`, in epoch milliseconds.
    ///
    /// `None` for an all-day point: a date has no instant until a window zone gives
    /// it one, and writing one here would make the row claim a zone it does not have.
    ///
    /// **Ambiguity and gaps use jiff's `Compatible` strategy**, stated once here
    /// because recurrence, range and conflicts all call this same method: a spring
    /// forward gap moves the clock after the gap, and a fall back fold takes the
    /// first repetition. A second policy in any caller would let the same note
    /// appear at two instants.
    pub fn utc_millis(self, zone: &TimeZone) -> Option<i64> {
        let minutes = self.minutes?;
        self.wall_millis(zone, minutes)
    }

    /// The date's own midnight in `zone`, used for all-day comparison only.
    fn midnight_utc_millis(self, zone: &TimeZone) -> Option<i64> {
        self.wall_millis(zone, 0)
    }

    fn wall_millis(self, zone: &TimeZone, minutes: u32) -> Option<i64> {
        let (year, month, day) = civil_from_days(self.days);
        let date = jiff::civil::date(
            i16::try_from(year).ok()?,
            i8::try_from(month).ok()?,
            i8::try_from(day).ok()?,
        );
        let hour = i8::try_from(minutes / 60).ok()?;
        let minute = i8::try_from(minutes % 60).ok()?;
        // `to_zoned_datetime` is the `Compatible` conversion: see `utc_millis`.
        date.at(hour, minute, 0, 0)
            .to_zoned_datetime(zone.clone())
            .ok()
            .map(|zoned| zoned.timestamp().as_millisecond())
    }

    /// A date-only query bound at the end of its day.
    ///
    /// The calendar command applies this to a date-only `to`, so the last day's
    /// 09:00 event is inside a window whose end the caller spelled as `YYYY-MM-DD`.
    /// A timed value is already exact and is returned unchanged.
    pub fn at_end_of_day(mut self) -> Self {
        if self.minutes.is_none() {
            self.minutes = Some(23 * 60 + 59);
        }
        self
    }

    /// Parse an event instant. Refuses rather than repairs, exactly as the dialect
    /// reader does: a non-existent date and an offset-bearing timestamp both fail.
    pub fn parse(value: &str) -> Option<Self> {
        let trimmed = value.trim();
        // `get(..10)` rather than `&trimmed[..10]`: a byte slice at a fixed index
        // panics when that index falls inside a multi-byte character, and this
        // string is CALLER-SUPPLIED on one path (the IPC window) and FILE-SUPPLIED
        // on the other (`start:` on any `kind: event` note), so one hand-typed
        // `start: 123456789ü` took the range read down for the whole vault. On
        // wasm32 that panic is a trap, which is the Worker the web client runs in.
        let head = trimmed.get(..10)?;
        let (y, m, d) = parse_date(head)?;
        let rest = &trimmed[10..];
        let days = days_from_civil(y, m, d);
        if rest.is_empty() {
            return Some(Self {
                days,
                minutes: None,
            });
        }
        let mut chars = rest.chars();
        let sep = chars.next()?;
        if sep != ' ' && sep != 'T' {
            return None;
        }
        let minutes = parse_time(chars.as_str())?;
        Some(Self {
            days,
            minutes: Some(minutes),
        })
    }
}

/// An instant read back from a minute on the continuous wall-clock scale.
///
/// `has_time` is the ALL-DAY flag, not a property of the scale: an all-day point
/// sits at its own midnight and must stay all-day after a projection, because a
/// reader that turned it into `00:00` would render a timed event the user never
/// made.
fn instant_from_scale(scale: i64, has_time: bool) -> EventInstant {
    let days = scale.div_euclid(1440);
    let minutes = (scale.rem_euclid(1440)) as u32;
    EventInstant {
        days,
        minutes: has_time.then_some(minutes),
    }
}

fn parse_date(text: &str) -> Option<(i32, u32, u32)> {
    let bytes = text.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let y: i32 = text[0..4].parse().ok()?;
    let m: u32 = text[5..7].parse().ok()?;
    let d: u32 = text[8..10].parse().ok()?;
    if !(1..=12).contains(&m) || d < 1 || d > days_in_month(y, m) {
        return None;
    }
    Some((y, m, d))
}

fn parse_time(text: &str) -> Option<u32> {
    let bytes = text.as_bytes();
    if bytes.len() != 5 && bytes.len() != 8 {
        return None;
    }
    if bytes[2] != b':' {
        return None;
    }
    if bytes.len() == 8 && bytes[5] != b':' {
        return None;
    }
    let hours: u32 = text[0..2].parse().ok()?;
    let minutes: u32 = text[3..5].parse().ok()?;
    if hours > 23 || minutes > 59 {
        return None;
    }
    if bytes.len() == 8 {
        let seconds: u32 = text[6..8].parse().ok()?;
        if seconds > 59 {
            return None;
        }
        // Seconds are accepted and folded away: the pane never draws them, and
        // keeping them would give one instant two spellings on disk.
    }
    Some(hours * 60 + minutes)
}

fn is_leap(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap(year) => 29,
        2 => 28,
        _ => 0,
    }
}

fn clamp_day(year: i32, month: u32, day: u32) -> u32 {
    day.min(days_in_month(year, month))
}

/// `0` is Monday, matching `markdown-dialect.md` §3.8.7's Monday-first weekday
/// vocabulary.
fn weekday_of(days: i64) -> u32 {
    // 1970-01-01 was a Thursday.
    (days.rem_euclid(7) as u32 + 3) % 7
}

fn add_months(days: i64, months: i64) -> i64 {
    let (y, m, d) = civil_from_days(days);
    let total = i64::from(y) * 12 + i64::from(m) - 1 + months;
    let year = i32::try_from(total.div_euclid(12)).unwrap_or(y);
    let month = u32::try_from(total.rem_euclid(12) + 1).unwrap_or(m);
    days_from_civil(year, month, clamp_day(year, month, d))
}

// === the recurrence vocabulary (§3.8.7, reused, never redefined) ============

const WEEKDAYS: [&str; 7] = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
];

const ORDINALS: [&str; 5] = ["first", "second", "third", "fourth", "last"];

/// One parsed §3.8.7 rule. The anchoring suffix (` when done`) is accepted and
/// recorded, but it changes nothing here: an event has no completion to anchor to,
/// so a completion-anchored rule advances from its own previous date, which is what
/// a user asking for one gets as soon as the event is edited rather than ticked.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum RecurrenceRule {
    /// `every day`, `every 3 weeks`, `every month`, `every 2 years`.
    Interval { unit: IntervalUnit, count: u32 },
    /// `every monday`, `every tuesday and thursday`.
    Weekdays { days: Vec<u32> },
    /// `first monday of every month`, `last friday of every month`.
    Ordinal { ordinal: usize, weekday: u32 },
    /// `day 31 of every month`, or `last day of every month`.
    DayOfMonth { day: Option<u32> },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum IntervalUnit {
    Day,
    Week,
    Month,
    Year,
}

/// Parse a rule expression. `None` means UNRECOGNIZED, which the caller preserves
/// and surfaces rather than defaulting: a rule nothing can read must look unread
/// (§3.8.7's load-bearing clause).
pub fn parse_rule(raw: &str) -> Option<RecurrenceRule> {
    let mut text = raw.trim().to_lowercase();
    if let Some(stripped) = text.strip_suffix(" when done") {
        text = stripped.trim_end().to_string();
    }
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return None;
    }

    // Tier 3a: `last day of every month` FIRST, because it also matches the
    // ordinal shape below and `day` is not a weekday.
    if text == "last day of every month" {
        return Some(RecurrenceRule::DayOfMonth { day: None });
    }
    if let Some(rest) = text.strip_suffix(" of every month") {
        // `day <n>` or `<ordinal> <weekday>`.
        if let Some(num) = rest.strip_prefix("day ") {
            let day: u32 = num.parse().ok()?;
            return (1..=31)
                .contains(&day)
                .then_some(RecurrenceRule::DayOfMonth { day: Some(day) });
        }
        let mut parts = rest.split_whitespace();
        let ordinal_word = parts.next()?;
        let weekday_word = parts.next()?;
        if parts.next().is_some() {
            return None;
        }
        let ordinal = ORDINALS.iter().position(|o| *o == ordinal_word)?;
        let weekday = weekday_index(weekday_word)?;
        return Some(RecurrenceRule::Ordinal { ordinal, weekday });
    }

    let rest = text.strip_prefix("every ")?;

    // Tier 1: `every <unit>` / `every <n> <unit>s`.
    let words: Vec<&str> = rest.split_whitespace().collect();
    match words.as_slice() {
        [unit] => {
            // Falls THROUGH on a word that is not a unit rather than returning
            // `None`: `every tuesday` reaches here as one word, and the `?` that
            // used to sit on `interval_unit` ended the parse instead of trying
            // tier 2. The dialect writes `every tuesday` for a single-weekday rule
            // (`formatRecurrenceRule`), so the host read a weekly series as a
            // one-off and every future occurrence vanished from the pane.
            if let Some(unit) = interval_unit(unit) {
                return Some(RecurrenceRule::Interval { unit, count: 1 });
            }
        }
        [count, unit] => {
            if let Ok(n) = count.parse::<u32>() {
                let unit = interval_unit(unit)?;
                return (1..=999)
                    .contains(&n)
                    .then_some(RecurrenceRule::Interval { unit, count: n });
            }
        }
        _ => {}
    }

    // Tier 2: a weekday set, joined by `and` and/or commas.
    let mut days = Vec::new();
    for word in rest
        .split([' ', ','])
        .filter(|w| !w.is_empty() && *w != "and")
    {
        days.push(weekday_index(word)?);
    }
    if days.is_empty() {
        return None;
    }
    days.sort_unstable();
    days.dedup();
    Some(RecurrenceRule::Weekdays { days })
}

fn interval_unit(word: &str) -> Option<IntervalUnit> {
    match word {
        "day" | "days" => Some(IntervalUnit::Day),
        "week" | "weeks" => Some(IntervalUnit::Week),
        "month" | "months" => Some(IntervalUnit::Month),
        "year" | "years" => Some(IntervalUnit::Year),
        _ => None,
    }
}

fn weekday_index(word: &str) -> Option<u32> {
    WEEKDAYS.iter().position(|w| *w == word).map(|i| i as u32)
}

/// How many cancelled dates one note's `skip:` field may contribute.
///
/// The same number the dialect's `MAX_SKIP_DATES` carries: a reader must not honour
/// a longer list than the writer will produce, or two clients disagree about what
/// the file says.
pub const MAX_SKIP_DATES: usize = 366;

/// How many retimed occurrences one note's `override:` field may contribute.
///
/// The dialect's `MAX_OVERRIDES` carries the same number: a reader must not honour
/// a longer list than a writer will produce.
pub const MAX_OVERRIDES: usize = 120;

/// Read `override:` into `(day, minutes)` pairs, dropping what does not parse.
///
/// An entry is `<date> <time>`; a bare date is dropped, because the field exists to
/// change a time and one without a time changes nothing.
fn parse_overrides(raw: Option<&str>) -> Vec<(i64, u32)> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let mut out: Vec<(i64, u32)> = Vec::new();
    for entry in raw.split(',') {
        let Some(space) = entry.rfind(' ') else {
            continue;
        };
        let (date_text, time_text) = entry.split_at(space);
        let Some((y, m, d)) = parse_date(date_text.trim()) else {
            continue;
        };
        let Some(minutes) = parse_time(time_text.trim()) else {
            continue;
        };
        let day = days_from_civil(y, m, d);
        if let Some(slot) = out.iter_mut().find(|(seen, _)| *seen == day) {
            slot.1 = minutes;
        } else {
            out.push((day, minutes));
        }
        if out.len() >= MAX_OVERRIDES {
            break;
        }
    }
    out
}

/// The occurrence dates strictly after `from` (inclusive of `from` itself when the
/// rule places one there), walked to `until` inclusive.
///
/// The walk is bounded by [`MAX_OCCURRENCES_PER_SERIES`]; hitting the bound returns
/// what it has rather than looping, which is the failure mode a hand-edited
/// `start: 1900-01-01` with `repeat: every day` would otherwise cause.
fn occurrences_from(start: i64, rule: &RecurrenceRule, until: i64) -> Vec<i64> {
    let mut out = Vec::new();
    let mut cursor = start;
    let mut steps = 0usize;
    loop {
        if cursor > until {
            break;
        }
        out.push(cursor);
        if steps >= MAX_OCCURRENCES_PER_SERIES {
            break;
        }
        steps += 1;
        let next = advance(cursor, start, rule);
        if next <= cursor {
            // Defensive: a rule that cannot advance must not spin.
            break;
        }
        cursor = next;
    }
    out
}

/// The next occurrence after `cursor` for `rule`, anchored at `start` (the series'
/// own origin, which is what makes a weekday set and a month position stable).
fn advance(cursor: i64, start: i64, rule: &RecurrenceRule) -> i64 {
    match rule {
        RecurrenceRule::Interval { unit, count } => {
            let n = i64::from(*count);
            match unit {
                IntervalUnit::Day => cursor + n,
                IntervalUnit::Week => cursor + 7 * n,
                IntervalUnit::Month => add_months(cursor, n),
                IntervalUnit::Year => add_months(cursor, 12 * n),
            }
        }
        RecurrenceRule::Weekdays { days } => {
            for step in 1i64..=7 {
                let candidate = cursor + step;
                if days.contains(&weekday_of(candidate)) {
                    return candidate;
                }
            }
            cursor + 7
        }
        RecurrenceRule::Ordinal { ordinal, weekday } => {
            let (y, m, _) = civil_from_days(cursor);
            let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
            let found = ordinal_weekday_of(ny, nm, *ordinal, *weekday);
            let _ = start;
            days_from_civil(ny, nm, found)
        }
        RecurrenceRule::DayOfMonth { day } => {
            let (y, m, _) = civil_from_days(cursor);
            let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
            let target = match day {
                None => days_in_month(ny, nm),
                // Clamps into a short month for THAT occurrence only, then
                // returns to the nominal day: the §3.8.7 calendar family, which
                // does not drift.
                Some(d) => clamp_day(ny, nm, *d),
            };
            days_from_civil(ny, nm, target)
        }
    }
}

/// The day-of-month of the nth (or last) `weekday` in a month.
///
/// A month holding only four of a weekday, addressed as `fourth`, clamps BACK to
/// the last one in that month rather than spilling into the next (`§3.8.7`), so the
/// walk is expressed as "find the last, then step back" rather than as arithmetic
/// that can leave the month.
fn ordinal_weekday_of(year: i32, month: u32, ordinal: usize, weekday: u32) -> u32 {
    let total = days_in_month(year, month);
    let first_weekday = weekday_of(days_from_civil(year, month, 1));
    // `+ 7` before the modulo: a bare `weekday - first` underflows in u32 whenever
    // the target weekday falls earlier in the week than the 1st.
    let first = 1 + (weekday + 7 - first_weekday) % 7;
    let last = {
        let mut day = first;
        while day + 7 <= total {
            day += 7;
        }
        day
    };
    if ordinal == 4 {
        return last;
    }
    let target = first + 7 * ordinal as u32;
    if target > total {
        last
    } else {
        target
    }
}

// === the event record =======================================================

/// Why a note that claims to be an event cannot be shown as one. The same
/// vocabulary the dialect reader reports (`§3.10.4`), so one note reads the same
/// way on the pane, on a phone and in the tool's result.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum UnreadableReason {
    StartMissing,
    StartUnreadable,
    EndUnreadable,
    EndBeforeStart,
    EndTimeWithoutStartTime,
    CalendarUnreadable,
    /// A timed event names a zone this runtime cannot resolve. Its absence is the
    /// legacy shape and stays readable; a present value that does not resolve is
    /// unreadable, because guessing a zone would silently move the event.
    TimezoneUnreadable,
}

/// A note that claims to be an event and does not parse. Surfaced, never dropped.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreadableEvent {
    pub note_id: String,
    pub title: Option<String>,
    pub reason: UnreadableReason,
}

/// One row of the answer. A series contributes one row per occurrence inside the
/// window, each naming its series, so a write always targets the note.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarRow {
    pub note_id: String,
    pub title: Option<String>,
    pub folder: Option<String>,
    pub calendar: Option<String>,
    /// The emitted form of this occurrence's start (`§3.10.2`).
    pub start: String,
    pub end: Option<String>,
    /// The event's own IANA zone, verbatim from the note. `None` on an all-day row
    /// and on a legacy timed row, whose instant was resolved through the query's
    /// legacy zone.
    #[serde(default)]
    pub timezone: Option<String>,
    /// The absolute start/end instants in epoch milliseconds. `None` on an all-day
    /// row: a date has no instant of its own, and its comparison interval is read
    /// in the WINDOW zone rather than written here.
    #[serde(default)]
    pub start_utc: Option<i64>,
    #[serde(default)]
    pub end_utc: Option<i64>,
    pub all_day: bool,
    /// Set on a projected occurrence: the note id of the series it belongs to.
    pub occurrence_of: Option<String>,
    /// Set on a projected occurrence: the occurrence's date, `YYYY-MM-DD`.
    pub occurrence_date: Option<String>,
    /// Whether this row overlaps another row in the same answer. Computed here
    /// because a model must not be asked to do interval arithmetic.
    pub conflicts: bool,
    /// The raw rule expression, preserved verbatim; absent for a one-off.
    pub repeat: Option<String>,
    /// The raw reminder lead (`§3.10.3`), preserved verbatim; absent when the note
    /// carries none. Returned as the FILE holds it, because the horizon it must fit
    /// inside is the caller's policy (`§3.10.4`) and not this reader's.
    #[serde(default)]
    pub remind: Option<String>,
    /// True when the rule expression is outside the closed vocabulary. Such a row
    /// is still returned, because the event exists; what it cannot do is advance.
    pub repeat_unrecognized: bool,
    /// The note's `uid:`, when it has one. The importer's match key, and the reason
    /// it is on the row: see `ParsedEvent::uid`.
    #[serde(default)]
    pub uid: Option<String>,
    /// The dates this series does not occur on, in canonical `YYYY-MM-DD`.
    ///
    /// On the row because the `.ics` export is the one consumer that cannot recompute
    /// them: `EXDATE` is the file's own spelling of a cancellation, and without the
    /// list an export asserts occurrences the user cancelled (`decisions/storage/0795`).
    /// Empty for a one-off, and `default` so a pre-feature reader of this answer still
    /// parses it.
    #[serde(default)]
    pub skip: Vec<String>,
}

/// The whole answer.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarRange {
    pub rows: Vec<CalendarRow>,
    pub unreadable: Vec<UnreadableEvent>,
    /// The zone the query window was read in. All-day rows are compared in it, and
    /// a caller that renders a date needs it to know which day the window meant.
    #[serde(default)]
    pub window_zone: String,
}

/// A caller's own bound, applied to rows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bound {
    pub max_rows: Option<usize>,
}

impl Bound {
    /// The agent tool's bound: at most [`MAX_ROWS`] rows.
    pub const fn agent() -> Self {
        Self {
            max_rows: Some(MAX_ROWS),
        }
    }

    /// The user's own surfaces: no bound.
    pub const fn unbounded() -> Self {
        Self { max_rows: None }
    }
}

/// Why a query window was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowRefusal {
    /// The window does not parse, or its end precedes its start.
    Unreadable,
    /// The caller asked for a bound and the window is wider than it allows.
    TooWide { max_days: i64 },
}

/// Decide a caller's bound for a window.
///
/// Extracted so the one security-relevant decision in the command (how wide a
/// model may look) is a pure function with its own tests, rather than three lines
/// inside a `#[tauri::command]` that no test can reach.
pub fn bound_for_window(
    start: EventInstant,
    end: EventInstant,
    bounded: bool,
) -> Result<Bound, WindowRefusal> {
    if end < start {
        return Err(WindowRefusal::Unreadable);
    }
    if !bounded {
        return Ok(Bound::unbounded());
    }
    if end.span_days(start) > MAX_WINDOW_DAYS {
        return Err(WindowRefusal::TooWide {
            max_days: MAX_WINDOW_DAYS,
        });
    }
    Ok(Bound::agent())
}

struct ParsedEvent {
    start: EventInstant,
    end: Option<EventInstant>,
    /// The timed event's zone, already resolved. `None` on an all-day event and on
    /// a legacy timed event, which is read through the caller's legacy zone.
    zone: Option<TimeZone>,
    /// The zone's spelling as the note wrote it, for the row. `None` exactly when
    /// `zone` is `None`.
    timezone: Option<String>,
    calendar: Option<String>,
    repeat_raw: Option<String>,
    rule: Option<RecurrenceRule>,
    repeat_unrecognized: bool,
    remind: Option<String>,
    /// The note's own `uid:`, when it carries one (`§3.10`).
    ///
    /// An `.ics` file has its own `UID`, and the importer writes it into the note
    /// so a re-import can MATCH instead of duplicating (myne-md/myne#1037). The
    /// row carries it for the same reason: the importer needs the set of uids this
    /// vault already holds, and the alternative is a second index over events,
    /// which is the second store `decisions/storage/0792` refuses.
    uid: Option<String>,
    /// The dates this series does not occur on (`skip:`), as day numbers.
    ///
    /// A field on the note rather than an exception table, which is what
    /// `decisions/storage/0795` settles: a cancellation belongs to the series note,
    /// so it syncs with it, dies with it, and needs no second store to hold it.
    skip: Vec<i64>,
    /// The dates whose START TIME differs from the rule's, and that time in minutes.
    ///
    /// Bound to a date the rule already generates, and to a time only: the day and
    /// the duration stay, so an override cannot contradict the series about what
    /// happens (`decisions/storage/0796`).
    overrides: Vec<(i64, u32)>,
}

/// Read `skip:` into day numbers, dropping anything that does not parse.
///
/// Dropping rather than refusing is deliberate: a typo in a cancellation must not
/// hide the series from its owner. The list is bounded by [`MAX_SKIP_DATES`], so a
/// hand-edited note cannot make every range query walk a million dates.
fn parse_skip_dates(raw: Option<&str>) -> Vec<i64> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let mut out: Vec<i64> = Vec::new();
    for token in raw.split(|c: char| c == ',' || c.is_whitespace()) {
        let token = token.trim();
        if token.is_empty() {
            continue;
        }
        let Some((y, m, d)) = parse_date(token) else {
            continue;
        };
        let day = days_from_civil(y, m, d);
        if !out.contains(&day) {
            out.push(day);
        }
        if out.len() >= MAX_SKIP_DATES {
            break;
        }
    }
    out
}

fn property<'a>(record: &'a NoteRecord, key: &str) -> Option<&'a str> {
    record
        .properties
        .iter()
        .find(|p| p.key == key)
        .and_then(|p| p.value.as_deref())
}

fn read_event(record: &NoteRecord) -> Option<Result<ParsedEvent, UnreadableReason>> {
    if property(record, "kind") != Some(EVENT_KIND) {
        return None;
    }
    let Some(start_raw) = property(record, "start") else {
        return Some(Err(UnreadableReason::StartMissing));
    };
    let Some(start) = EventInstant::parse(start_raw) else {
        return Some(Err(UnreadableReason::StartUnreadable));
    };
    let end = match property(record, "end") {
        None => None,
        Some(raw) => match EventInstant::parse(raw) {
            None => return Some(Err(UnreadableReason::EndUnreadable)),
            Some(end) => Some(end),
        },
    };
    if let Some(end) = end {
        if start.minutes.is_none() && end.minutes.is_some() {
            return Some(Err(UnreadableReason::EndTimeWithoutStartTime));
        }
        if end.scale() < start.scale() {
            return Some(Err(UnreadableReason::EndBeforeStart));
        }
    }
    // A timed event's zone is part of its typing, so an unresolvable one is the
    // event's own refusal. An all-day event ignores a stray `timezone:` entirely:
    // a date does not shift between zones, and a legacy note with a leftover field
    // must keep rendering.
    let (timezone, zone) = if start.minutes.is_some() {
        match property(record, "timezone") {
            None => (None, None),
            Some(name) => match TimeZone::get(name) {
                Ok(zone) => (Some(name.to_string()), Some(zone)),
                Err(_) => return Some(Err(UnreadableReason::TimezoneUnreadable)),
            },
        }
    } else {
        (None, None)
    };
    let calendar = match property(record, "calendar") {
        None => None,
        Some(name) => {
            if !is_legal_calendar_name(name) {
                return Some(Err(UnreadableReason::CalendarUnreadable));
            }
            Some(name.to_string())
        }
    };
    let repeat_raw = property(record, "repeat").map(str::to_string);
    let rule = repeat_raw.as_deref().and_then(parse_rule);
    let repeat_unrecognized = repeat_raw.is_some() && rule.is_none();
    // Preserved rather than validated: a lead is refused by the CALLER's horizon
    // (§3.10.4), and a reader that dropped it would leave the reminder pass with
    // no way to say the event has one.
    let remind = property(record, "remind").map(str::to_string);
    // Not validated: a `uid` is an opaque identity the file or the user chose, and
    // refusing one shape would make an imported event unmatchable against the file
    // it came from. It is never rendered, so no injection surface rides on it.
    let uid = property(record, "uid").map(str::to_string);
    let skip = parse_skip_dates(property(record, "skip"));
    let overrides = parse_overrides(property(record, "override"));

    Some(Ok(ParsedEvent {
        start,
        end,
        zone,
        timezone,
        calendar,
        repeat_raw,
        rule,
        repeat_unrecognized,
        remind,
        skip,
        overrides,
        uid,
    }))
}

/// One legal calendar segment: non-empty, no separator, no control character,
/// bounded like a folder segment (`§3.10.1`).
pub(crate) fn is_legal_calendar_name(name: &str) -> bool {
    // The DIALECT's grammar, not a looser neighbour of it: `isLegalSegment`
    // (`dialect/src/folderPath.ts`) also refuses `.`, `..`, a trailing dot, the
    // segment delimiters and a byte length over `NAME_MAX`. A host that accepted more
    // made one note two notes - rendered by the pane as an ordinary row, and refused
    // by every writer as `start-missing`, so the calendar showed an event nobody could
    // drag, cancel or retime and blamed a missing field.
    !name.is_empty()
        && name.len() <= 255
        && name == name.trim()
        && name != "."
        && name != ".."
        && !name.ends_with('.')
        && !name.contains('/')
        && !name.chars().any(|c| c.is_control())
}

/// Why a host writer refused an event-shaped note before storing it.
///
/// The labels are the wire vocabulary `@myne/dialect` uses and the fixture
/// (`tests/fixtures/calendar/event_write_cases.json`) pins, so a refusal reads the
/// same from the agent, the MCP door and the editor's future planner.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EventWriteRefusal {
    TimezoneMissing,
    TimezoneUnreadable,
    CalendarMissing,
    CalendarUnreadable,
    StartMissing,
    StartUnreadable,
    EndUnreadable,
    EndBeforeStart,
    EndTimeWithoutStartTime,
}

impl EventWriteRefusal {
    /// Stable kebab-case label, safe to log and to put on a wire.
    pub fn label(self) -> &'static str {
        match self {
            Self::TimezoneMissing => "timezone-missing",
            Self::TimezoneUnreadable => "timezone-unreadable",
            Self::CalendarMissing => "calendar-missing",
            Self::CalendarUnreadable => "calendar-unreadable",
            Self::StartMissing => "start-missing",
            Self::StartUnreadable => "start-unreadable",
            Self::EndUnreadable => "end-unreadable",
            Self::EndBeforeStart => "end-before-start",
            Self::EndTimeWithoutStartTime => "end-time-without-start-time",
        }
    }
}

/// The value-strict `kind: event` check the index reader already applies, on the
/// plaintext a host writer is about to store.
fn is_event_body(plaintext: &str) -> bool {
    use crate::plugins::notes::title_extract::extract_title_slices;
    let Some(fm) = extract_title_slices(plaintext.as_bytes()).frontmatter_bytes else {
        return false;
    };
    let text = String::from_utf8_lossy(fm);
    for line in text.lines() {
        let Some(after_key) = line.trim_start().strip_prefix("kind") else {
            continue;
        };
        let Some(value) = after_key.trim_start().strip_prefix(':') else {
            continue;
        };
        // The first `kind:` line wins, and a quoted value is a different value,
        // exactly as `dialect readKindFromFmBody` and `drawing_text::is_drawing`
        // read it. The trailing comment rule is the same one too.
        let value = value
            .find(" #")
            .map(|at| &value[..at])
            .or_else(|| value.find("\t#").map(|at| &value[..at]))
            .unwrap_or(value);
        return value.trim() == EVENT_KIND;
    }
    false
}

/// Refuse a note the host is about to CREATE or OVERWRITE when its `kind: event`
/// claim cannot be read as an event (`§3.10.4`).
///
/// A note that is not an event is always `Ok`: this validator is the host half of
/// the writer contract, not a general frontmatter linter. A timed event needs a
/// resolvable `timezone`; an all-day event has no zone, so a missing one is fine and
/// a stray one is ignored. Every event needs a legal `calendar`, and `start`/`end`
/// must type and be ordered. The user's editor is deliberately NOT gated by this:
/// a legacy note must stay editable, and repair is a later flow.
pub fn validate_event_note(plaintext: &str) -> Result<(), EventWriteRefusal> {
    use crate::plugins::notes::frontmatter_patch::read_string_field;

    if !is_event_body(plaintext) {
        return Ok(());
    }
    let Some(start_raw) = read_string_field(plaintext.as_bytes(), "start") else {
        return Err(EventWriteRefusal::StartMissing);
    };
    let Some(start) = EventInstant::parse(&start_raw) else {
        return Err(EventWriteRefusal::StartUnreadable);
    };
    let end = match read_string_field(plaintext.as_bytes(), "end") {
        None => None,
        Some(raw) => match EventInstant::parse(&raw) {
            None => return Err(EventWriteRefusal::EndUnreadable),
            Some(end) => Some(end),
        },
    };
    if let Some(end) = end {
        if start.minutes.is_none() && end.minutes.is_some() {
            return Err(EventWriteRefusal::EndTimeWithoutStartTime);
        }
        if end.scale() < start.scale() {
            return Err(EventWriteRefusal::EndBeforeStart);
        }
    }
    if start.minutes.is_some() {
        let Some(timezone) = read_string_field(plaintext.as_bytes(), "timezone") else {
            return Err(EventWriteRefusal::TimezoneMissing);
        };
        if TimeZone::get(&timezone).is_err() {
            return Err(EventWriteRefusal::TimezoneUnreadable);
        }
    }
    let Some(calendar) = read_string_field(plaintext.as_bytes(), "calendar") else {
        return Err(EventWriteRefusal::CalendarMissing);
    };
    if !is_legal_calendar_name(&calendar) {
        return Err(EventWriteRefusal::CalendarUnreadable);
    }
    Ok(())
}

/// How long one occurrence occupies, in minutes. A timed point with no `end` lasts
/// a minute (long enough to overlap something at the same instant, short enough not
/// to swallow the hour after it); an all-day point with no `end` occupies its whole
/// day.
fn duration_minutes(start: EventInstant, end: Option<EventInstant>) -> i64 {
    match end {
        Some(end) => (end.scale() - start.scale()).max(1),
        None => {
            if start.minutes.is_none() {
                1440
            } else {
                1
            }
        }
    }
}

/// The zone's spelling for the answer, with UTC as the fallback for a fixed zone.
fn zone_name(zone: &TimeZone) -> String {
    zone.iana_name().unwrap_or("UTC").to_string()
}

struct OccurrenceBounds {
    start: EventInstant,
    end: Option<EventInstant>,
    start_utc: Option<i64>,
    end_utc: Option<i64>,
    compare_start: Option<i64>,
    compare_end: Option<i64>,
}

/// The row's wall clock and absolute bounds, built from the occurrence's minute
/// scale so a retimed occurrence moves both ends.
fn occurrence_bounds(
    event: &ParsedEvent,
    occurs_at: i64,
    all_day: bool,
    event_zone: &TimeZone,
    window_zone: &TimeZone,
) -> OccurrenceBounds {
    let duration = duration_minutes(event.start, event.end);
    let start = instant_from_scale(occurs_at, !all_day);
    let end = event
        .end
        .map(|_| instant_from_scale(occurs_at + duration, !all_day));
    let (start_utc, end_utc, compare_start, compare_end) = if all_day {
        let start = start.midnight_utc_millis(window_zone);
        let end = match end {
            Some(end) => end.midnight_utc_millis(window_zone),
            None => start.map(|start| start + 1_440 * 60_000),
        };
        (None, None, start, end)
    } else {
        let start = start.utc_millis(event_zone);
        let end = end.and_then(|end| end.utc_millis(event_zone));
        let compared_end = match (event.end, end) {
            (Some(_), Some(end)) => Some(end),
            _ => start.map(|start| start + duration * 60_000),
        };
        (start, end, start, compared_end)
    };
    OccurrenceBounds {
        start,
        end,
        start_utc,
        end_utc,
        compare_start,
        compare_end,
    }
}

/// The rows whose interval intersects the window.
///
/// `window_start` / `window_end` are wall clocks in `window_zone`. A timed event is
/// converted from its own zone (or `legacy_zone` when the note predates the field)
/// to an absolute instant; an all-day event has no instant of its own, so its DATE
/// is compared in the window zone and never written into the row. `window_end` is
/// inclusive for an occurrence's START, and an event that began before the window
/// and is still running inside it is returned: a partially visible event is visible.
pub fn range(
    indices: &VaultIndicesState,
    window_start: EventInstant,
    window_end: EventInstant,
    bound: Bound,
    window_zone: &TimeZone,
    legacy_zone: &TimeZone,
) -> CalendarRange {
    let mut answer = CalendarRange {
        window_zone: zone_name(window_zone),
        ..CalendarRange::default()
    };
    let window_start_utc = window_start
        .wall_millis(window_zone, window_start.minutes.unwrap_or(0))
        .unwrap_or(i64::MIN);
    let window_end_utc = window_end
        .wall_millis(window_zone, window_end.minutes.unwrap_or(0))
        .unwrap_or(i64::MAX);
    // A far-east zone can place its next civil day inside a window that closes
    // today in the window zone, so the occurrence walk reaches one day further and
    // lets the absolute comparison decide. All-day rows are compared in the window
    // zone and fall out on their own.
    let last_day = window_end.days.saturating_add(1);

    let snapshot = indices.snapshot();
    for (note_id, record) in snapshot.iter() {
        // A note outside the WORKING SET is absent from every read, and the calendar
        // is a read: `search_vault` was corrected for exactly this in an earlier
        // round, and the pane, the phone and the agent tool all come through here, so
        // one trashed event would otherwise reach all three.
        if !record.live {
            continue;
        }
        let Some(parsed) = read_event(record) else {
            continue;
        };
        let event = match parsed {
            Ok(event) => event,
            Err(reason) => {
                answer.unreadable.push(UnreadableEvent {
                    note_id: note_id.clone(),
                    title: record.title.clone(),
                    reason,
                });
                continue;
            }
        };

        let all_day = event.start.minutes.is_none();
        let event_zone = event.zone.as_ref().unwrap_or(legacy_zone);
        let dates: Vec<i64> = match &event.rule {
            None => vec![event.start.days],
            Some(rule) => occurrences_from(event.start.days, rule, last_day),
        };

        for date in dates {
            // A cancelled occurrence is absent from the answer rather than marked:
            // the surface renders a list of what happens, and "happens on none of
            // these days" has nothing to render. The series note stays, which is
            // the difference between skipping a week and deleting the event.
            if event.skip.contains(&date) {
                continue;
            }
            let shift = (date - event.start.days) * 1440;
            // A retimed occurrence keeps its DAY and its DURATION: only the wall
            // clock moves, so the row is still this series' row on this series' day.
            let occurs_at = match event.overrides.iter().find(|(day, _)| *day == date) {
                Some((_, minutes)) => date * 1440 + i64::from(*minutes),
                None => event.start.scale() + shift,
            };
            let bounds = occurrence_bounds(&event, occurs_at, all_day, event_zone, window_zone);
            let (Some(compare_start), Some(compare_end)) =
                (bounds.compare_start, bounds.compare_end)
            else {
                continue;
            };
            // Intersection, half-open at the end: an event that ends exactly when
            // the window opens is not in it.
            if compare_end <= window_start_utc || compare_start > window_end_utc {
                continue;
            }
            answer.rows.push(CalendarRow {
                note_id: note_id.clone(),
                title: record.title.clone(),
                folder: record.folder.clone(),
                calendar: event.calendar.clone(),
                start: bounds.start.to_canonical(),
                end: bounds.end.map(EventInstant::to_canonical),
                timezone: event.timezone.clone(),
                start_utc: bounds.start_utc,
                end_utc: bounds.end_utc,
                all_day,
                occurrence_of: (event.rule.is_some()).then(|| note_id.clone()),
                occurrence_date: (event.rule.is_some()).then(|| bounds.start.to_canonical_date()),
                conflicts: false,
                repeat: event.repeat_raw.clone(),
                remind: event.remind.clone(),
                repeat_unrecognized: event.repeat_unrecognized,
                uid: event.uid.clone(),
                skip: event
                    .skip
                    .iter()
                    .map(|day| {
                        let (y, m, d) = civil_from_days(*day);
                        format!("{y:04}-{m:02}-{d:02}")
                    })
                    .collect(),
            });
        }
    }

    sort_rows(&mut answer.rows);
    if let Some(max) = bound.max_rows {
        // Truncate BEFORE the conflict pass. It is quadratic on purpose (a second
        // implementation of "overlap" would save nothing a person can measure), so it
        // runs only on the rows somebody will actually see. The export path used to
        // hand it a 110-year window of expanded series, which was tens of thousands of
        // rows and about a billion comparisons on the command's thread; it reads
        // [`series`] now, which expands nothing and marks no overlaps.
        answer.rows.truncate(max);
    }
    mark_conflicts(&mut answer.rows, window_zone);
    sort_unreadable(&mut answer.unreadable);

    answer
}

/// One row per EVENT NOTE, carrying the series as the note wrote it: the export's
/// read (myne-md/myne#104).
///
/// [`range`] cannot stand in for it. It marks every row of a series
/// `occurrence_of: Some(..)` so a surface can tell an appearance from the note, so a
/// caller that filters its rows for the unprojected one drops every repeating event,
/// which is what the `.ics` export used to do. Nothing here expands a rule.
///
/// A series is answered whenever it began at or before the window closes (a rule
/// carries no end), because anchoring at the first in-window appearance would move
/// the phase of an `every 2 weeks` series older than the window. `conflicts` stays
/// false: overlap is what a surface draws, and this path pays for no overlap pass.
pub fn series(
    indices: &VaultIndicesState,
    window_start: EventInstant,
    window_end: EventInstant,
    window_zone: &TimeZone,
    legacy_zone: &TimeZone,
) -> CalendarRange {
    let mut answer = CalendarRange {
        window_zone: zone_name(window_zone),
        ..CalendarRange::default()
    };
    let window_start_utc = window_start
        .wall_millis(window_zone, window_start.minutes.unwrap_or(0))
        .unwrap_or(i64::MIN);
    let window_end_utc = window_end
        .wall_millis(window_zone, window_end.minutes.unwrap_or(0))
        .unwrap_or(i64::MAX);

    let snapshot = indices.snapshot();
    for (note_id, record) in snapshot.iter() {
        if !record.live {
            continue;
        }
        let Some(parsed) = read_event(record) else {
            continue;
        };
        let event = match parsed {
            Ok(event) => event,
            Err(reason) => {
                answer.unreadable.push(UnreadableEvent {
                    note_id: note_id.clone(),
                    title: record.title.clone(),
                    reason,
                });
                continue;
            }
        };

        let all_day = event.start.minutes.is_none();
        let event_zone = event.zone.as_ref().unwrap_or(legacy_zone);
        let bounds = occurrence_bounds(
            &event,
            event.start.scale(),
            all_day,
            event_zone,
            window_zone,
        );
        let reaches_window = if event.rule.is_some() {
            event.start.days <= window_end.days.saturating_add(1)
        } else {
            match (bounds.compare_start, bounds.compare_end) {
                (Some(start), Some(end)) => end > window_start_utc && start <= window_end_utc,
                _ => false,
            }
        };
        if !reaches_window {
            continue;
        }

        answer.rows.push(CalendarRow {
            note_id: note_id.clone(),
            title: record.title.clone(),
            folder: record.folder.clone(),
            calendar: event.calendar.clone(),
            start: bounds.start.to_canonical(),
            end: bounds.end.map(EventInstant::to_canonical),
            timezone: event.timezone.clone(),
            start_utc: bounds.start_utc,
            end_utc: bounds.end_utc,
            all_day,
            // Never projected: this row IS the note, which is the whole point.
            occurrence_of: None,
            occurrence_date: None,
            conflicts: false,
            repeat: event.repeat_raw.clone(),
            remind: event.remind.clone(),
            repeat_unrecognized: event.repeat_unrecognized,
            uid: event.uid.clone(),
            skip: event
                .skip
                .iter()
                .map(|day| {
                    let (y, m, d) = civil_from_days(*day);
                    format!("{y:04}-{m:02}-{d:02}")
                })
                .collect(),
        });
    }

    sort_rows(&mut answer.rows);
    sort_unreadable(&mut answer.unreadable);
    answer
}

pub fn names(indices: &VaultIndicesState) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let snapshot = indices.snapshot();
    for (_note_id, record) in snapshot.iter() {
        if !record.live {
            continue;
        }
        let Some(Ok(event)) = read_event(record) else {
            continue;
        };
        let Some(name) = event.calendar else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        if !found.contains(&name) {
            found.push(name);
        }
    }
    found.sort();
    found
}

/// Stable, so the pane, the tool and the file agree on order: by absolute start
/// when both rows have one, then wall clock, then title, then note id. The first
/// key is what makes a Berlin 09:00 and a New York 09:00 sort by when they actually
/// happen; the wall clock stays the tie-breaker for all-day rows and equal instants.
fn sort_rows(rows: &mut [CalendarRow]) {
    rows.sort_by(|a, b| {
        match (a.start_utc, b.start_utc) {
            (Some(a), Some(b)) => a.cmp(&b),
            _ => std::cmp::Ordering::Equal,
        }
        .then_with(|| a.start.cmp(&b.start))
        .then_with(|| a.title.cmp(&b.title))
        .then_with(|| a.note_id.cmp(&b.note_id))
    });
}

/// Deterministic for the same reason the rows are: the unreadable group is a list
/// a person reads, and BTreeMap iteration order is not a promise anybody should
/// have to know.
fn sort_unreadable(unreadable: &mut [UnreadableEvent]) {
    unreadable.sort_by(|a, b| a.note_id.cmp(&b.note_id));
}

impl EventInstant {
    fn to_canonical_date(self) -> String {
        let (y, m, d) = civil_from_days(self.days);
        format!("{y:04}-{m:02}-{d:02}")
    }
}

/// Mark every row that overlaps another. Quadratic on purpose: the answers this
/// runs on are bounded (the tool at [`MAX_ROWS`], the pane at one window of what a
/// person can look at), and an interval tree would be a second implementation of
/// "overlap" for a saving nobody can measure. [`series`] does not call it: a file
/// carries no conflict field, so the export pays for none of this.
fn mark_conflicts(rows: &mut [CalendarRow], window_zone: &TimeZone) {
    let spans: Vec<(i64, i64)> = rows
        .iter()
        .map(|row| {
            // A timed row already carries its absolute interval. An all-day row
            // does not, so its date is read in the WINDOW zone for this comparison
            // and never stored on the row.
            let start = row.start_utc.or_else(|| {
                let instant = EventInstant::parse(&row.start)?;
                if row.all_day {
                    instant.midnight_utc_millis(window_zone)
                } else {
                    instant.utc_millis(window_zone)
                }
            });
            let start = start.unwrap_or(0);
            let end = row.end_utc.or_else(|| {
                let instant = EventInstant::parse(row.end.as_deref()?)?;
                if row.all_day {
                    instant.midnight_utc_millis(window_zone)
                } else {
                    instant.utc_millis(window_zone)
                }
            });
            let end = end.unwrap_or(start + if row.all_day { 1_440 * 60_000 } else { 60_000 });
            (start, end)
        })
        .collect();
    for (i, (a_start, a_end)) in spans.iter().enumerate() {
        for (j, (b_start, b_end)) in spans.iter().enumerate() {
            if i == j {
                continue;
            }
            if a_start < b_end && b_start < a_end {
                rows[i].conflicts = true;
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn days(y: i32, m: u32, d: u32) -> i64 {
        days_from_civil(y, m, d)
    }

    fn instant(text: &str) -> EventInstant {
        EventInstant::parse(text).expect("fixture instant")
    }

    fn zone(name: &str) -> TimeZone {
        TimeZone::get(name).expect("fixture zone")
    }

    #[test]
    fn parses_the_event_instant_shape_and_refuses_the_rest() {
        assert_eq!(instant("2026-11-05").to_canonical(), "2026-11-05");
        assert_eq!(
            instant("2026-11-05T09:00").to_canonical(),
            "2026-11-05 09:00"
        );
        assert_eq!(
            instant("2026-11-05 09:00:30").to_canonical(),
            "2026-11-05 09:00"
        );
        for bad in [
            "2026-02-31",
            "2026-13-01",
            "2026-11-05T24:00",
            "2026-11-05T09:60",
            "2026-11-05T09:00:00Z",
            "2026-11-05T09:00:00+03:00",
            "2026-11-05 9:00",
            "05/11/2026",
        ] {
            assert!(EventInstant::parse(bad).is_none(), "{bad} should not parse");
        }
    }

    #[test]
    fn weekday_arithmetic_is_monday_first() {
        // 2026-11-05 is a Thursday.
        assert_eq!(weekday_of(days(2026, 11, 5)), 3);
        assert_eq!(weekday_of(days(2026, 11, 2)), 0);
        assert_eq!(weekday_of(days(1970, 1, 1)), 3);
    }

    #[test]
    fn parses_the_closed_recurrence_vocabulary() {
        assert_eq!(
            parse_rule("every day"),
            Some(RecurrenceRule::Interval {
                unit: IntervalUnit::Day,
                count: 1
            })
        );
        assert_eq!(
            parse_rule("every 3 weeks"),
            Some(RecurrenceRule::Interval {
                unit: IntervalUnit::Week,
                count: 3
            })
        );
        assert_eq!(
            parse_rule("every tuesday and thursday"),
            Some(RecurrenceRule::Weekdays { days: vec![1, 3] })
        );
        assert_eq!(
            parse_rule("every friday, monday"),
            Some(RecurrenceRule::Weekdays { days: vec![0, 4] })
        );
        assert_eq!(
            parse_rule("last day of every month"),
            Some(RecurrenceRule::DayOfMonth { day: None })
        );
        assert_eq!(
            parse_rule("day 31 of every month"),
            Some(RecurrenceRule::DayOfMonth { day: Some(31) })
        );
        assert_eq!(
            parse_rule("first monday of every month"),
            Some(RecurrenceRule::Ordinal {
                ordinal: 0,
                weekday: 0
            })
        );
        // The anchoring suffix is part of the expression and is accepted.
        assert_eq!(
            parse_rule("every day when done"),
            Some(RecurrenceRule::Interval {
                unit: IntervalUnit::Day,
                count: 1
            })
        );
        for bad in [
            "",
            "every other blue moon",
            "every 0 days",
            "every 1000 days",
            "weekly",
            "day 32 of every month",
        ] {
            assert!(parse_rule(bad).is_none(), "{bad} should be unrecognized");
        }
    }

    #[test]
    fn calendar_family_clamps_into_short_months_and_returns() {
        // §3.8.7: `day 31 of every month` from 31 January gives 28 February and
        // then 31 March. The interval family would drift; this one must not.
        let rule = parse_rule("day 31 of every month").unwrap();
        let start = days(2026, 1, 31);
        let dates = occurrences_from(start, &rule, days(2026, 4, 30));
        let rendered: Vec<String> = dates
            .iter()
            .map(|d| {
                let (y, m, day) = civil_from_days(*d);
                format!("{y:04}-{m:02}-{day:02}")
            })
            .collect();
        assert_eq!(
            rendered,
            vec!["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]
        );
    }

    #[test]
    fn interval_family_drifts_on_purpose() {
        // The other family: `every month` from 31 January gives 28 February and
        // then 28 March.
        let rule = parse_rule("every month").unwrap();
        let start = days(2026, 1, 31);
        let dates = occurrences_from(start, &rule, days(2026, 3, 31));
        let rendered: Vec<String> = dates
            .iter()
            .map(|d| {
                let (y, m, day) = civil_from_days(*d);
                format!("{y:04}-{m:02}-{day:02}")
            })
            .collect();
        assert_eq!(rendered, vec!["2026-01-31", "2026-02-28", "2026-03-28"]);
    }

    fn event_note(id: &str, props: &[(&str, &str)]) -> (String, NoteRecord) {
        use super::super::state::PropertyEntry;
        let record = NoteRecord {
            title: Some(format!("event {id}")),
            folder: Some("Calendar/".to_string()),
            properties: props
                .iter()
                .map(|(k, v)| PropertyEntry {
                    key: (*k).to_string(),
                    r#type: "string".to_string(),
                    value: Some((*v).to_string()),
                    elements: None,
                })
                .collect(),
            ..Default::default()
        };
        (id.to_string(), record)
    }

    fn state_with(notes: &[(&str, &[(&str, &str)])]) -> VaultIndicesState {
        let state = VaultIndicesState::default();
        for (id, props) in notes {
            let (id, record) = event_note(id, props);
            state.apply(&id, record);
        }
        state
    }

    fn render(answer: &CalendarRange) -> Vec<String> {
        answer
            .rows
            .iter()
            .map(|r| format!("{}@{}", r.title.clone().unwrap_or_default(), r.start))
            .collect()
    }

    #[test]
    fn the_row_carries_the_notes_own_uid() {
        // The importer's match key (myne-md/myne#1037). A note written by an `.ics`
        // import carries the file's `UID`; a hand-authored one carries none, and the
        // distinction has to survive the read or a re-import duplicates.
        let state = state_with(&[
            (
                "imported",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 10:00"),
                    ("uid", "team-standup@example.com"),
                ],
            ),
            (
                "authored",
                &[("kind", "event"), ("start", "2026-11-05 11:00")],
            ),
        ]);
        let answer = range(
            &state,
            instant("2026-11-04"),
            instant("2026-11-10 23:59"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let uids: Vec<Option<String>> = answer.rows.iter().map(|r| r.uid.clone()).collect();
        assert_eq!(
            uids,
            vec![Some("team-standup@example.com".to_string()), None,]
        );
    }

    #[test]
    fn returns_the_events_whose_interval_intersects_the_window() {
        let state = state_with(&[
            ("in", &[("kind", "event"), ("start", "2026-11-05 10:00")]),
            (
                "before",
                &[("kind", "event"), ("start", "2026-11-01 10:00")],
            ),
            ("after", &[("kind", "event"), ("start", "2026-11-20 10:00")]),
        ]);
        let answer = range(
            &state,
            instant("2026-11-04"),
            instant("2026-11-10 23:59"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert_eq!(render(&answer), vec!["event in@2026-11-05 10:00"]);
    }

    #[test]
    fn an_event_that_started_before_the_window_and_is_still_running_is_inside_it() {
        let state = state_with(&[(
            "trip",
            &[
                ("kind", "event"),
                ("start", "2026-11-01"),
                ("end", "2026-11-08"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-11-04"),
            instant("2026-11-05 23:59"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert_eq!(render(&answer), vec!["event trip@2026-11-01"]);
        assert!(answer.rows[0].all_day);
        assert_eq!(answer.rows[0].end.as_deref(), Some("2026-11-08"));
    }

    #[test]
    fn the_reminder_lead_reaches_the_row_verbatim() {
        // The reminder pass reads events through THIS query, so a row that dropped
        // the lead would leave an event reminder unregisterable with nothing
        // failing. It is returned as the file holds it: whether the lead fits the
        // horizon is the caller's policy (§3.10.4), not this reader's.
        let state = state_with(&[
            (
                "dentist",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 09:00"),
                    ("remind", "30m"),
                ],
            ),
            ("plain", &[("kind", "event"), ("start", "2026-11-05 10:00")]),
        ]);
        let answer = range(
            &state,
            instant("2026-11-05"),
            instant("2026-11-05 23:59"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let with_lead = answer
            .rows
            .iter()
            .find(|row| row.remind.is_some())
            .expect("the lead survives");
        assert_eq!(with_lead.remind.as_deref(), Some("30m"));
        assert_eq!(with_lead.note_id, "dentist");
        assert!(
            answer.rows.iter().any(|row| row.remind.is_none()),
            "an event with no lead must carry none rather than an empty string"
        );
    }

    #[test]
    fn a_single_weekday_rule_reaches_tier_two_instead_of_being_read_as_a_one_off() {
        // Found by injection while adding `skip:`: `every tuesday` is what
        // `formatRecurrenceRule` writes for a one-day weekday rule, and tier 1's
        // `interval_unit(unit)?` returned `None` for the whole expression, so the
        // host read a weekly series as a single event. The dialect's own parse
        // accepted it the entire time, which is what made the two readers disagree
        // silently.
        let state = state_with(&[(
            "standup",
            &[
                ("kind", "event"),
                ("start", "2026-11-03 09:15"),
                ("repeat", "every tuesday"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let starts: Vec<&str> = answer.rows.iter().map(|r| r.start.as_str()).collect();
        assert_eq!(
            starts,
            vec![
                "2026-11-03 09:15",
                "2026-11-10 09:15",
                "2026-11-17 09:15",
                "2026-11-24 09:15",
            ]
        );
    }

    #[test]
    fn an_overridden_date_keeps_its_day_and_duration_and_moves_only_its_clock() {
        let state = state_with(&[(
            "standup",
            &[
                ("kind", "event"),
                ("start", "2026-11-03 09:15"),
                ("end", "2026-11-03 09:45"),
                ("repeat", "every tuesday"),
                ("override", "2026-11-10 14:00"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let starts: Vec<&str> = answer.rows.iter().map(|r| r.start.as_str()).collect();
        let ends: Vec<&str> = answer
            .rows
            .iter()
            .map(|r| r.end.as_deref().unwrap_or(""))
            .collect();
        assert_eq!(
            starts,
            vec![
                "2026-11-03 09:15",
                "2026-11-10 14:00",
                "2026-11-17 09:15",
                "2026-11-24 09:15",
            ],
            "one date retimed, every sibling untouched"
        );
        // The duration follows the retimed start: 14:00-14:30, never 14:00-09:45.
        assert_eq!(ends[1], "2026-11-10 14:30");
        assert_eq!(ends[0], "2026-11-03 09:45");
        // It is still this series' appearance, so it is skippable and retimeable again.
        assert_eq!(answer.rows[1].occurrence_of.as_deref(), Some("standup"));
        assert_eq!(
            answer.rows[1].occurrence_date.as_deref(),
            Some("2026-11-10")
        );
    }

    #[test]
    fn an_all_day_series_stays_all_day_after_a_projection() {
        // The ever-present risk of deriving rows from a minute scale: an all-day
        // point sits at midnight, and a reader that read it back as `00:00` would
        // turn every all-day event into a timed one.
        let state = state_with(&[(
            "holiday",
            &[
                ("kind", "event"),
                ("start", "2026-11-03"),
                ("repeat", "every week"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert!(!answer.rows.is_empty());
        for row in &answer.rows {
            assert!(row.all_day, "an all-day series must never gain a time");
        }
    }

    #[test]
    fn an_override_that_does_not_parse_leaves_the_series_alone() {
        let state = state_with(&[(
            "standup",
            &[
                ("kind", "event"),
                ("start", "2026-11-03 09:15"),
                ("repeat", "every tuesday"),
                ("override", "2026-11-10, not-a-time, 2026-11-17 25:00"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let starts: Vec<&str> = answer.rows.iter().map(|r| r.start.as_str()).collect();
        assert_eq!(
            starts,
            vec![
                "2026-11-03 09:15",
                "2026-11-10 09:15",
                "2026-11-17 09:15",
                "2026-11-24 09:15"
            ],
            "a bare date and an impossible clock change nothing"
        );
    }

    #[test]
    fn a_skipped_date_is_absent_from_the_answer_and_the_series_survives() {
        // The whole point of `skip:` over an exception table: the cancellation is a
        // field on the series note, so one note answers for the schedule and the
        // rows it removes leave nothing behind to migrate later.
        let state = state_with(&[(
            "standup",
            &[
                ("kind", "event"),
                ("start", "2026-11-03 09:15"),
                ("repeat", "every tuesday and thursday"),
                ("skip", "2026-11-05, 2026-11-12"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let starts: Vec<&str> = answer.rows.iter().map(|r| r.start.as_str()).collect();
        assert_eq!(
            starts,
            vec![
                "2026-11-03 09:15",
                "2026-11-10 09:15",
                "2026-11-17 09:15",
                "2026-11-19 09:15",
                "2026-11-24 09:15",
                "2026-11-26 09:15",
            ],
            "the two cancelled dates must be gone and every other occurrence kept"
        );
        assert!(
            answer
                .rows
                .iter()
                .all(|row| row.occurrence_of.as_deref() == Some("standup")),
            "the surviving rows still name the series, so it is skippable again"
        );
    }

    #[test]
    fn a_calendar_name_the_dialect_refuses_is_refused_here_too() {
        // The two readers must agree about one persisted value. Before this, the host
        // served `calendar: Work.` as an ordinary row while the dialect called the same
        // note `calendar-unreadable`, so the pane showed an event the writers refused.
        let state = state_with(&[
            (
                "dot",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05"),
                    ("calendar", "Work."),
                ],
            ),
            (
                "dots",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05"),
                    ("calendar", ".."),
                ],
            ),
            (
                "fine",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05"),
                    ("calendar", "Work"),
                ],
            ),
        ]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert_eq!(
            answer.rows.len(),
            1,
            "only the legal name is a row: {:?}",
            answer.rows
        );
        assert_eq!(answer.rows[0].calendar.as_deref(), Some("Work"));
        let reasons: Vec<&str> = answer
            .unreadable
            .iter()
            .map(|entry| match entry.reason {
                UnreadableReason::CalendarUnreadable => "calendar-unreadable",
                _ => "other",
            })
            .collect();
        assert_eq!(reasons, vec!["calendar-unreadable", "calendar-unreadable"]);
    }

    #[test]
    fn a_trashed_event_is_absent_from_the_answer() {
        // Found by review: a note outside the working set is absent from every read,
        // and `search_vault` was corrected for exactly this leak. The pane, the phone
        // and the agent tool all come through `range`, so one trashed event used to
        // reach all three - including the model.
        let (id, mut record) =
            event_note("gone", &[("kind", "event"), ("start", "2026-11-05 09:00")]);
        record.live = false;
        let state = VaultIndicesState::default();
        state.apply(&id, record);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert!(
            answer.rows.is_empty(),
            "a deleted event must not be on the calendar: {:?}",
            answer.rows
        );
    }

    #[test]
    fn a_start_whose_tenth_byte_is_inside_a_character_is_refused_not_fatal() {
        // Found by review. `&trimmed[..10]` panics when index 10 lands inside a
        // multi-byte character, and the string is FILE-SUPPLIED on this path: one
        // hand-typed `start: 123456789ü` took the range read down for the whole vault
        // (and on wasm32 a panic is a trap in the Worker the web client runs in).
        assert!(EventInstant::parse("123456789ü").is_none());
        assert!(EventInstant::parse("2026-11-0ü 09:00").is_none());
        assert!(EventInstant::parse("2026-11-05").is_some());
    }

    #[test]
    fn a_skip_entry_that_does_not_parse_does_not_hide_the_series() {
        // A typo in a cancellation is a typo, not a broken event: refusing the
        // event would hide the whole series from the person who mistyped one date.
        let state = state_with(&[(
            "standup",
            &[
                ("kind", "event"),
                ("start", "2026-11-03 09:15"),
                ("repeat", "every tuesday"),
                ("skip", "2026-13-45, not-a-date, 2026-11-10"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let starts: Vec<&str> = answer.rows.iter().map(|r| r.start.as_str()).collect();
        assert_eq!(
            starts,
            vec!["2026-11-03 09:15", "2026-11-17 09:15", "2026-11-24 09:15"],
            "the readable date is honoured and the garbage changes nothing"
        );
        assert!(answer.unreadable.is_empty());
    }

    #[test]
    fn a_series_projects_one_row_per_occurrence_inside_the_window() {
        let state = state_with(&[(
            "standup",
            &[
                ("kind", "event"),
                ("start", "2026-11-03 09:15"),
                ("end", "2026-11-03 09:30"),
                ("repeat", "every tuesday and thursday"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let starts: Vec<&str> = answer.rows.iter().map(|r| r.start.as_str()).collect();
        assert_eq!(
            starts,
            vec![
                "2026-11-03 09:15",
                "2026-11-05 09:15",
                "2026-11-10 09:15",
                "2026-11-12 09:15",
                "2026-11-17 09:15",
                "2026-11-19 09:15",
                "2026-11-24 09:15",
                "2026-11-26 09:15",
            ]
        );
        // Every row names its series, so a write targets the note.
        for row in &answer.rows {
            assert_eq!(row.occurrence_of.as_deref(), Some("standup"));
            assert!(row.occurrence_date.is_some());
            assert_eq!(row.end.as_deref(), Some(row.end.as_deref().unwrap()));
        }
        // The 15-minute duration is carried, not recomputed.
        assert_eq!(
            answer.rows[2].end.as_deref(),
            Some("2026-11-10 09:30"),
            "the series duration must survive projection"
        );
    }

    #[test]
    fn an_unrecognized_rule_is_returned_and_reported_rather_than_defaulted() {
        let state = state_with(&[(
            "weird",
            &[
                ("kind", "event"),
                ("start", "2026-11-05 10:00"),
                ("repeat", "every other blue moon"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert_eq!(answer.rows.len(), 1);
        assert!(answer.rows[0].repeat_unrecognized);
        assert_eq!(
            answer.rows[0].repeat.as_deref(),
            Some("every other blue moon")
        );
    }

    #[test]
    fn a_broken_event_is_surfaced_not_dropped() {
        let state = state_with(&[
            ("nostart", &[("kind", "event")]),
            ("badstart", &[("kind", "event"), ("start", "next tuesday")]),
            (
                "backwards",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 14:00"),
                    ("end", "2026-11-05 09:00"),
                ],
            ),
            ("ordinary", &[("start", "2026-11-05 10:00")]),
        ]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert!(answer.rows.is_empty());
        let reasons: Vec<(String, UnreadableReason)> = answer
            .unreadable
            .iter()
            .map(|u| (u.note_id.clone(), u.reason))
            .collect();
        assert_eq!(
            reasons,
            vec![
                ("backwards".to_string(), UnreadableReason::EndBeforeStart),
                ("badstart".to_string(), UnreadableReason::StartUnreadable),
                ("nostart".to_string(), UnreadableReason::StartMissing),
            ]
        );
        // A note with a `start` but no `kind: event` is not an event at all, so it
        // is neither a row nor unreadable: the property is just a property.
        assert!(!answer.unreadable.iter().any(|u| u.note_id == "ordinary"));
    }

    #[test]
    fn overlaps_are_flagged_by_the_host_not_by_the_caller() {
        let state = state_with(&[
            (
                "a",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 09:00"),
                    ("end", "2026-11-05 10:00"),
                ],
            ),
            ("b", &[("kind", "event"), ("start", "2026-11-05 09:30")]),
            ("c", &[("kind", "event"), ("start", "2026-11-05 11:00")]),
        ]);
        let answer = range(
            &state,
            instant("2026-11-05"),
            instant("2026-11-05 23:59"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let flags: Vec<bool> = answer.rows.iter().map(|r| r.conflicts).collect();
        assert_eq!(flags, vec![true, true, false]);

        // Two events that touch exactly at a boundary do not conflict: intervals
        // are half-open, which is what keeps a back-to-back schedule clean.
        let touching = state_with(&[
            (
                "x",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 09:00"),
                    ("end", "2026-11-05 10:00"),
                ],
            ),
            (
                "y",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 10:00"),
                    ("end", "2026-11-05 11:00"),
                ],
            ),
        ]);
        let answer = range(
            &touching,
            instant("2026-11-05"),
            instant("2026-11-05 23:59"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert!(answer.rows.iter().all(|r| !r.conflicts));
    }

    #[test]
    fn one_wall_clock_resolves_through_each_zone_it_names() {
        // The same 09:00 on the same date is five different instants. The expected
        // epoch millis are hard-coded (computed once from the IANA rules) so this is
        // a pin rather than a second implementation of jiff.
        let state = state_with(&[
            (
                "utc",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 09:00"),
                    ("timezone", "UTC"),
                    ("calendar", "Work"),
                ],
            ),
            (
                "berlin",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 09:00"),
                    ("timezone", "Europe/Berlin"),
                    ("calendar", "Work"),
                ],
            ),
            (
                "new-york",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 09:00"),
                    ("timezone", "America/New_York"),
                    ("calendar", "Work"),
                ],
            ),
            (
                "kathmandu",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 09:00"),
                    ("timezone", "Asia/Kathmandu"),
                    ("calendar", "Work"),
                ],
            ),
            (
                "lord-howe",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 09:00"),
                    ("timezone", "Australia/Lord_Howe"),
                    ("calendar", "Work"),
                ],
            ),
        ]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30 23:59"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let starts: Vec<(&str, Option<i64>)> = answer
            .rows
            .iter()
            .map(|row| (row.note_id.as_str(), row.start_utc))
            .collect();
        assert_eq!(
            starts,
            vec![
                ("lord-howe", Some(1_793_829_600_000)),
                ("kathmandu", Some(1_793_848_500_000)),
                ("berlin", Some(1_793_865_600_000)),
                ("utc", Some(1_793_869_200_000)),
                ("new-york", Some(1_793_887_200_000)),
            ]
        );
        for row in &answer.rows {
            assert_eq!(row.start, "2026-11-05 09:00", "the wall clock is unchanged");
            assert!(row.timezone.is_some(), "a timed row names its zone");
        }
    }

    #[test]
    fn a_weekly_berlin_series_keeps_0900_wall_clock_across_spring_forward() {
        let state = state_with(&[(
            "spring",
            &[
                ("kind", "event"),
                ("start", "2026-03-22 09:00"),
                ("end", "2026-03-22 10:00"),
                ("timezone", "Europe/Berlin"),
                ("calendar", "Work"),
                ("repeat", "every week"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-03-20"),
            instant("2026-04-05 23:59"),
            Bound::unbounded(),
            &zone("Europe/Berlin"),
            &zone("Europe/Berlin"),
        );
        let starts: Vec<(&str, Option<i64>)> = answer
            .rows
            .iter()
            .map(|row| (row.start.as_str(), row.start_utc))
            .collect();
        assert_eq!(
            starts,
            vec![
                ("2026-03-22 09:00", Some(1_774_166_400_000)),
                ("2026-03-29 09:00", Some(1_774_767_600_000)),
                ("2026-04-05 09:00", Some(1_775_372_400_000)),
            ],
            "09:00 stays 09:00 and the UTC instant moves by one hour"
        );
    }

    #[test]
    fn a_weekly_berlin_series_keeps_0900_wall_clock_across_fall_back() {
        let state = state_with(&[(
            "fall",
            &[
                ("kind", "event"),
                ("start", "2026-10-18 09:00"),
                ("timezone", "Europe/Berlin"),
                ("calendar", "Work"),
                ("repeat", "every week"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-10-17"),
            instant("2026-11-01 23:59"),
            Bound::unbounded(),
            &zone("Europe/Berlin"),
            &zone("Europe/Berlin"),
        );
        let starts: Vec<(&str, Option<i64>)> = answer
            .rows
            .iter()
            .map(|row| (row.start.as_str(), row.start_utc))
            .collect();
        assert_eq!(
            starts,
            vec![
                ("2026-10-18 09:00", Some(1_792_306_800_000)),
                ("2026-10-25 09:00", Some(1_792_915_200_000)),
                ("2026-11-01 09:00", Some(1_793_520_000_000)),
            ],
            "09:00 stays 09:00 and the UTC instant moves by one hour"
        );
    }

    #[test]
    fn the_compatible_strategy_moves_a_gap_forward_and_takes_the_first_fold() {
        // 2026-03-29 02:30 does not exist in Berlin: Compatible lands after the gap
        // at 03:30 CEST (01:30 UTC). 2026-10-25 02:30 happens twice: the first
        // repetition is CEST (00:30 UTC). One policy, stated here once.
        assert_eq!(
            instant("2026-03-29 02:30").utc_millis(&zone("Europe/Berlin")),
            Some(1_774_747_800_000)
        );
        assert_eq!(
            instant("2026-10-25 02:30").utc_millis(&zone("Europe/Berlin")),
            Some(1_792_888_200_000)
        );
    }

    #[test]
    fn a_date_only_window_end_includes_that_days_0900_event() {
        // The command opens a date-only `to` to 23:59 before it calls this reader,
        // which is the half that makes the last day visible.
        let state = state_with(&[(
            "last",
            &[
                ("kind", "event"),
                ("start", "2026-11-30 09:00"),
                ("timezone", "Europe/Berlin"),
                ("calendar", "Work"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30").at_end_of_day(),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert_eq!(render(&answer), vec!["event last@2026-11-30 09:00"]);
        assert_eq!(answer.window_zone, "UTC");
    }

    #[test]
    fn a_legacy_unzoned_row_resolves_through_the_legacy_zone_and_stays_unzoned() {
        let state = state_with(&[(
            "legacy",
            &[
                ("kind", "event"),
                ("start", "2026-11-05 09:00"),
                ("calendar", "Work"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30 23:59"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &zone("Europe/Berlin"),
        );
        assert_eq!(answer.rows.len(), 1);
        let row = &answer.rows[0];
        assert_eq!(row.timezone, None, "absence stays the legacy shape");
        assert_eq!(
            row.start_utc,
            Some(1_793_865_600_000),
            "the legacy zone, not UTC, decides the instant"
        );
    }

    #[test]
    fn a_timed_event_with_an_unreadable_zone_is_surfaced_not_guessed() {
        let state = state_with(&[(
            "bad-zone",
            &[
                ("kind", "event"),
                ("start", "2026-11-05 09:00"),
                ("timezone", "Mars/Olympus"),
                ("calendar", "Work"),
            ],
        )]);
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30 23:59"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert!(answer.rows.is_empty());
        assert_eq!(
            answer.unreadable,
            vec![UnreadableEvent {
                note_id: "bad-zone".to_string(),
                title: Some("event bad-zone".to_string()),
                reason: UnreadableReason::TimezoneUnreadable,
            }]
        );
    }

    #[test]
    fn conflicts_compare_absolute_intervals_not_wall_clocks() {
        let state = state_with(&[
            (
                "berlin-nine",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 09:00"),
                    ("end", "2026-11-05 10:00"),
                    ("timezone", "Europe/Berlin"),
                    ("calendar", "Work"),
                ],
            ),
            (
                "new-york-nine",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 09:00"),
                    ("end", "2026-11-05 10:00"),
                    ("timezone", "America/New_York"),
                    ("calendar", "Work"),
                ],
            ),
            (
                "berlin-four",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 16:00"),
                    ("end", "2026-11-05 17:00"),
                    ("timezone", "Europe/Berlin"),
                    ("calendar", "Work"),
                ],
            ),
            (
                "new-york-ten",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05 10:00"),
                    ("end", "2026-11-05 11:00"),
                    ("timezone", "America/New_York"),
                    ("calendar", "Work"),
                ],
            ),
        ]);
        let answer = range(
            &state,
            instant("2026-11-05"),
            instant("2026-11-05 23:59"),
            Bound::unbounded(),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let conflict = |note_id: &str| {
            answer
                .rows
                .iter()
                .find(|row| row.note_id == note_id)
                .unwrap_or_else(|| panic!("{note_id} is on the answer"))
                .conflicts
        };
        assert!(!conflict("berlin-nine"));
        assert!(
            !conflict("new-york-nine"),
            "the same wall clock in two zones is two different instants"
        );
        assert!(conflict("berlin-four"));
        assert!(
            conflict("new-york-ten"),
            "16:00 Berlin and 10:00 New York are the same hour"
        );
    }

    #[test]
    fn the_shared_write_fixture_answers_every_case() {
        #[derive(serde::Deserialize)]
        struct Case {
            name: String,
            body: String,
            ok: bool,
            refusal: Option<String>,
        }
        #[derive(serde::Deserialize)]
        struct Fixture {
            cases: Vec<Case>,
        }

        let raw = include_str!("../../../tests/fixtures/calendar/event_write_cases.json");
        let fixture: Fixture = serde_json::from_str(raw).expect("fixture parses");
        assert!(
            fixture.cases.len() >= 10,
            "the shared write fixture must stay populated"
        );
        for case in &fixture.cases {
            let got = validate_event_note(&case.body);
            if case.ok {
                assert!(got.is_ok(), "{} should be accepted, got {got:?}", case.name);
                assert!(case.refusal.is_none(), "{} names no refusal", case.name);
            } else {
                let reason = match got {
                    Ok(()) => panic!("{} should be refused", case.name),
                    Err(reason) => reason,
                };
                let expected = case.refusal.as_deref().unwrap_or_default();
                assert_eq!(reason.label(), expected, "{}", case.name);
            }
        }
    }

    /// The shared verdict fixture: the SAME cases `@myne/dialect` runs through
    /// `nextOccurrence` in `tests/dialect/calendarRecurrenceFixture.test.ts`.
    ///
    /// This is the whole anti-drift argument for having the closed vocabulary
    /// parsed twice. A change to either side's advance fails here or there, and
    /// the file itself is hand-written from the spec's worked examples rather
    /// than generated from either implementation.
    #[test]
    fn agrees_with_the_shared_recurrence_fixture() {
        #[derive(serde::Deserialize)]
        struct Case {
            rule: String,
            start: String,
            until: String,
            occurrences: Option<Vec<String>>,
        }
        #[derive(serde::Deserialize)]
        struct Fixture {
            cases: Vec<Case>,
        }

        let raw = include_str!("../../../tests/fixtures/calendar/recurrence_projection.json");
        let fixture: Fixture = serde_json::from_str(raw).expect("fixture parses");

        // A loop over a roster passes trivially when the roster is empty, and this
        // fixture is the only thing holding the two implementations of the §3.8.7
        // grammar together. Its TS twin pins the same floor.
        assert!(
            fixture.cases.len() > 10,
            "the shared recurrence fixture must stay populated: {} case(s)",
            fixture.cases.len()
        );
        for case in &fixture.cases {
            let Some(expected) = &case.occurrences else {
                assert!(
                    parse_rule(&case.rule).is_none(),
                    "{} must stay unrecognized",
                    case.rule
                );
                continue;
            };
            let rule =
                parse_rule(&case.rule).unwrap_or_else(|| panic!("{} should parse", case.rule));
            let start = EventInstant::parse(&case.start).expect("start").days;
            let until = EventInstant::parse(&case.until).expect("until").days;
            let got: Vec<String> = occurrences_from(start, &rule, until)
                .into_iter()
                .map(|d| {
                    let (y, m, day) = civil_from_days(d);
                    format!("{y:04}-{m:02}-{day:02}")
                })
                .collect();
            assert_eq!(&got, expected, "rule {}", case.rule);
        }
    }

    #[test]
    fn a_bounded_window_is_capped_at_366_days_and_an_unbounded_one_is_not() {
        let start = instant("2026-11-01");
        let inside = instant("2027-10-01");
        let outside = instant("2028-02-01");
        assert_eq!(
            bound_for_window(start, inside, true).map(|b| b.max_rows),
            Ok(Some(MAX_ROWS))
        );
        assert_eq!(
            bound_for_window(start, outside, true),
            Err(WindowRefusal::TooWide {
                max_days: MAX_WINDOW_DAYS
            })
        );
        // The user's own surfaces are never refused: the cap is a property of the
        // CALLER handing rows to a model, not of the query.
        assert_eq!(
            bound_for_window(start, outside, false).map(|b| b.max_rows),
            Ok(None)
        );
        assert_eq!(
            bound_for_window(inside, start, false),
            Err(WindowRefusal::Unreadable)
        );
    }

    #[test]
    fn the_bound_truncates_rows_and_keeps_the_earliest() {
        use super::super::state::PropertyEntry;
        let state = VaultIndicesState::default();
        for i in 0..10u32 {
            let (id, mut record) = event_note(&format!("n{i}"), &[]);
            record.properties = vec![
                PropertyEntry {
                    key: "kind".to_string(),
                    r#type: "string".to_string(),
                    value: Some("event".to_string()),
                    elements: None,
                },
                PropertyEntry {
                    key: "start".to_string(),
                    r#type: "string".to_string(),
                    value: Some(format!("2026-11-{:02} 10:00", i + 1)),
                    elements: None,
                },
            ];
            state.apply(&id, record);
        }
        let answer = range(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            Bound { max_rows: Some(3) },
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert_eq!(
            answer
                .rows
                .iter()
                .map(|r| r.start.clone())
                .collect::<Vec<_>>(),
            vec!["2026-11-01 10:00", "2026-11-02 10:00", "2026-11-03 10:00"]
        );
    }

    #[test]
    fn ordinal_position_clamps_back_to_the_last_of_that_weekday() {
        // February 2026 holds four Mondays, so `fifth`-shaped positions clamp back;
        // `fourth monday` is 2026-02-23.
        let rule = parse_rule("fourth monday of every month").unwrap();
        let dates = occurrences_from(days(2026, 1, 26), &rule, days(2026, 3, 31));
        let feb = dates[1];
        assert_eq!(civil_from_days(feb), (2026, 2, 23));
    }

    // ── the series read (myne-md/myne#104) ───────────────────────────────────
    //
    // The export writes the SERIES once with its rule, and `range` marks every row
    // of a series as projected, so these cases pin the read that answers the note.

    #[test]
    fn the_series_read_answers_the_note_rather_than_its_projection() {
        let state = state_with(&[(
            "standup",
            &[
                ("kind", "event"),
                ("start", "2026-11-03 09:15"),
                ("end", "2026-11-03 09:45"),
                ("repeat", "every tuesday"),
                ("calendar", "Work"),
                ("uid", "standup@example.com"),
            ],
        )]);
        let answer = series(
            &state,
            instant("1990-01-01"),
            instant("2100-12-31"),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert_eq!(
            answer.rows.len(),
            1,
            "one row per event note, never one per occurrence"
        );
        let row = &answer.rows[0];
        assert_eq!(row.occurrence_of, None);
        assert_eq!(row.occurrence_date, None);
        assert_eq!(row.start, "2026-11-03 09:15");
        assert_eq!(row.end.as_deref(), Some("2026-11-03 09:45"));
        assert_eq!(row.repeat.as_deref(), Some("every tuesday"));
        assert_eq!(row.calendar.as_deref(), Some("Work"));
        assert_eq!(row.uid.as_deref(), Some("standup@example.com"));
    }

    #[test]
    fn a_series_that_began_before_the_window_keeps_its_own_anchor() {
        // The phase of an `every 2 weeks` series is its origin, so a window that
        // opens decades later must not re-anchor it.
        let state = state_with(&[(
            "biweekly",
            &[
                ("kind", "event"),
                ("start", "1974-01-07 09:15"),
                ("repeat", "every 2 weeks"),
            ],
        )]);
        let answer = series(
            &state,
            instant("2026-11-01"),
            instant("2026-11-30"),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        assert_eq!(answer.rows.len(), 1);
        assert_eq!(answer.rows[0].start, "1974-01-07 09:15");
    }

    #[test]
    fn the_series_read_answers_only_what_touches_the_window() {
        let state = state_with(&[
            ("in", &[("kind", "event"), ("start", "2026-11-05 10:00")]),
            (
                "before",
                &[("kind", "event"), ("start", "2026-11-01 10:00")],
            ),
            ("after", &[("kind", "event"), ("start", "2026-11-20 10:00")]),
        ]);
        let answer = series(
            &state,
            instant("2026-11-04"),
            instant("2026-11-10 23:59"),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let titles: Vec<&str> = answer
            .rows
            .iter()
            .map(|r| r.title.as_deref().unwrap_or_default())
            .collect();
        assert_eq!(titles, vec!["event in"]);
    }

    #[test]
    fn the_series_read_carries_the_cancelled_dates_and_marks_no_conflicts() {
        // `skip` rides on the row because the export cannot recompute it
        // (`decisions/storage/0795`); overlap marking is a rendering fact.
        let state = state_with(&[
            (
                "standup",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-03 09:15"),
                    ("repeat", "every tuesday"),
                    ("skip", "2026-11-10"),
                ],
            ),
            (
                "clash",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-03 09:15"),
                    ("end", "2026-11-03 09:45"),
                ],
            ),
        ]);
        let answer = series(
            &state,
            instant("1990-01-01"),
            instant("2100-12-31"),
            &TimeZone::UTC,
            &TimeZone::UTC,
        );
        let standup = answer
            .rows
            .iter()
            .find(|r| r.note_id == "standup")
            .expect("the series is answered");
        assert_eq!(standup.skip, vec!["2026-11-10".to_string()]);
        assert!(
            answer.rows.iter().all(|r| !r.conflicts),
            "this read answers what the notes say, so no overlap pass runs"
        );
    }

    #[test]
    fn calendar_names_keep_distinct_live_readable_event_names_sorted() {
        let mut state = state_with(&[
            (
                "dup-a",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-05"),
                    ("calendar", "Work"),
                ],
            ),
            (
                "dup-b",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-06"),
                    ("calendar", "Work"),
                ],
            ),
            (
                "other",
                &[
                    ("kind", "event"),
                    ("start", "2026-11-07"),
                    ("calendar", "Hangout"),
                ],
            ),
            ("empty", &[("kind", "event"), ("start", "2026-11-08")]),
            (
                "blank",
                &[("kind", "event"), ("start", "2026-11-09"), ("calendar", "")],
            ),
            ("unreadable", &[("kind", "event"), ("calendar", "Ghost")]),
            (
                "ordinary",
                &[("start", "2026-11-10"), ("calendar", "Ordinary")],
            ),
        ]);
        let (id, mut record) = event_note(
            "gone",
            &[
                ("kind", "event"),
                ("start", "2026-11-11"),
                ("calendar", "Trash"),
            ],
        );
        record.live = false;
        state.apply(&id, record);
        assert_eq!(
            names(&state),
            vec!["Hangout".to_string(), "Work".to_string()]
        );
    }
}
