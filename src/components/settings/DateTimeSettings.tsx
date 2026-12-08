// Settings → Editor → Text & display: how dates and times are PRINTED (myne#279).
//
// Three rows over the `date_format` / `time_format` / `timezone` prefs. Each
// vocabulary is CLOSED — the same reasoning that keeps the recurrence vocabulary
// closed: a free-text pattern string is a mini-language to validate, localize
// and round-trip, for a setting most people set once.
//
// The timezone row is worth reading twice, because what it does is narrower than
// it looks. `dialect/src/taskFields.ts` is normative that TASK times are
// zone-free local wall-clock - "09:00" means 09:00 wherever the user is - and
// this setting does not walk that back. It decides what the app treats as
// "today" and how a genuine INSTANT (an attachment's `created_at`) is printed.
// A stored task date or time is never converted. A timed EVENT is different:
// §3.10.2 puts an IANA `timezone` on the note, and converting that event's
// absolute instant for display waits until the zone is threaded into the host
// row and the pane; this release draws the stored wall clock. The display zone never reaches a `.myn`
// file; an event's own zone does, by design, and is not this preference.
//
// Be exact about the rest of the reach, because the looser claim was written
// here first and this file is one of nine that carried it: the zone DOES live in
// the encrypted `vault.prefs` blob, which is pushed and pulled like every other
// prefs field. `PrefClass::DeviceLocal` is a MERGE classification
// (`sync-protocol.md` 10.2), meaning the local value survives the merge, and
// 10.2.1 has a newly enrolled device adopt it as a starting default.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingRow } from "./SettingRow";
import { Select } from "../primitives/Select";
import { TimeZoneSelect } from "./TimeZoneSelect";
import { prefsRead, setDateFormat, setTimeFormat, setTimezone } from "../../lib/prefs";
import {
  DATE_FORMATS,
  TIME_FORMATS,
  asDateFormat,
  asTimeFormat,
  formatCivilDate,
  type DateFormat,
  type TimeFormat,
} from "../../lib/datetimeFormat";
import { useDateTimeDisplay } from "../../lib/useDateTimeDisplay";

/** A fixed sample so each option's label carries a worked example — the whole
 *  point of the setting is what the output looks like. */
const SAMPLE_DATE = "2026-08-01";


export function DateTimeSettings() {
  const { t } = useTranslation();
  const display = useDateTimeDisplay();
  const [dateFormat, setDateFormatState] = useState<DateFormat>("system");
  const [timeFormat, setTimeFormatState] = useState<TimeFormat>("system");
  const [zone, setZone] = useState<string>("");
  const [dateError, setDateError] = useState<string | null>(null);
  const [timeError, setTimeError] = useState<string | null>(null);
  const [zoneError, setZoneError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void prefsRead()
      .then((p) => {
        if (cancelled) return;
        setDateFormatState(asDateFormat(p.date_format));
        setTimeFormatState(asTimeFormat(p.time_format));
        setZone(p.timezone ?? "");
      })
      .catch(() => {
        /* locked / no vault — leave the system defaults */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function chooseDate(next: DateFormat) {
    const prev = dateFormat;
    setDateFormatState(next); // optimistic
    try {
      // `system` is the default — persist it as unset so a vault that never
      // chose a format stays byte-identical to a pre-feature one.
      await setDateFormat(next === "system" ? null : next);
      setDateError(null);
    } catch {
      setDateFormatState(prev);
      setDateError(t("settings.dateTime.errorSave"));
    }
  }

  async function chooseTime(next: TimeFormat) {
    const prev = timeFormat;
    setTimeFormatState(next);
    try {
      await setTimeFormat(next === "system" ? null : next);
      setTimeError(null);
    } catch {
      setTimeFormatState(prev);
      setTimeError(t("settings.dateTime.errorSave"));
    }
  }

  async function commitZone(next: string) {
    // The picker can only answer with a zone this runtime can resolve or with
    // `""` ("this device"), so there is no refusal branch left here: what can
    // still go wrong is the write itself.
    try {
      await setTimezone(next === "" ? null : next);
      setZoneError(null);
    } catch {
      setZoneError(t("settings.dateTime.errorSave"));
    }
  }

  const dateOptions = (DATE_FORMATS as readonly DateFormat[]).map((value) => ({
    value,
    label:
      value === "system"
        ? t("settings.dateTime.dateSystem")
        : formatCivilDate(SAMPLE_DATE, { ...display, dateFormat: value }),
  }));

  const timeOptions = (TIME_FORMATS as readonly TimeFormat[]).map((value) => ({
    value,
    label:
      value === "system"
        ? t("settings.dateTime.timeSystem")
        : t(`settings.dateTime.time${value === "24h" ? "24" : "12"}`),
  }));

  return (
    <>
      <SettingRow
        anchorId="editor.date-format"
        label={t("settings.dateTime.dateLabel")}
        helper={t("settings.dateTime.dateHelper")}
        error={dateError}
        control={
          // Every row-level picker in Settings is a `Select`, whatever its
          // option count — the count rule's Settings-list override
          // (docs/design/README.md "Which picker"; myne-md/myne#769, which
          // finished what #668 started on this row alone). The zone row below
          // is a free-text input because a timezone is not a fixed list.
          <Select
            options={dateOptions}
            value={dateFormat}
            onChange={(v) => void chooseDate(v)}
            aria-label={t("settings.dateTime.dateLabel")}
            testId="settings.date-format"
          />
        }
      />
      <SettingRow
        anchorId="editor.time-format"
        label={t("settings.dateTime.timeLabel")}
        helper={t("settings.dateTime.timeHelper")}
        error={timeError}
        control={
          <Select
            options={timeOptions}
            value={timeFormat}
            onChange={(v) => void chooseTime(v as TimeFormat)}
            aria-label={t("settings.dateTime.timeLabel")}
            testId="settings.time-format"
          />
        }
      />
      <SettingRow
        anchorId="editor.timezone"
        testId="settings.timezone-row"
        label={t("settings.dateTime.zoneLabel")}
        // 345 characters was the longest helper in the catalog (myne-md/myne#885).
        // The sentence that says what the setting DOES stays on the row; the
        // paragraph behind the question mark is the same key it always was,
        // unchanged, and it is the part that explains how the choice settles
        // across devices.
        helper={t("settings.dateTime.zoneInline")}
        explanation={[t("settings.dateTime.zoneHelper")]}
        error={zoneError}
        control={(helperId, explanationId) => (
          <TimeZoneSelect
            value={zone}
            onChange={(next) => {
              setZone(next);
              void commitZone(next);
            }}
            ariaLabel={t("settings.dateTime.zoneLabel")}
            describedBy={
              explanationId === undefined
                ? helperId
                : `${helperId} ${explanationId}`
            }
            testId="settings.timezone"
          />
        )}
      />
    </>
  );
}
