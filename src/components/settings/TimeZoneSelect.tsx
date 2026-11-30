// The time zone row's control: a closed list from the runtime's own ICU data.
//
// It replaces a free-text input whose placeholder was itself an IANA identifier
// (`Europe/Berlin`), which asked the reader to spell an id from memory. The list
// comes from `Intl.supportedValuesOf("timeZone")`, the labels lead with the
// offset (`UTC+03:00 · Istanbul`) and the search box matches the city, the
// identifier and the offset text, so a reader who knows only "three hours ahead"
// can still find their zone.
//
// `SearchableSelect` is the primitive: 418 entries is far past where a plain
// `Select` is comfortable, which is the same reason `LanguageSelect` uses it.
//
// The empty value is a real choice and leads the list: it means "follow this
// device", which is the default and what a vault that never chose anything
// stores. A saved value the runtime cannot enumerate is still offered, because
// an id the engine cannot list is usually an id it can still resolve.

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SearchableSelect } from "../primitives/SearchableSelect";
import { deviceZone, zoneChoices, zoneLabel } from "../../lib/timeZones";

interface TimeZoneSelectProps {
  /** The stored IANA identifier, or `""` for this device's own zone. */
  value: string;
  onChange: (zone: string) => void;
  ariaLabel: string;
  /** Ids of the row's helper text, so the trigger keeps the description the
   *  free-text field used to carry. */
  describedBy?: string;
  testId?: string;
}

export function TimeZoneSelect({ value, onChange, ariaLabel, describedBy, testId }: TimeZoneSelectProps) {
  const { t } = useTranslation();
  const own = deviceZone();
  const options = useMemo(() => {
    const saved = value.trim();
    const zones = zoneChoices();
    // A saved id that the runtime cannot enumerate is still a value this row has
    // to show: otherwise the trigger falls back to the placeholder and the
    // setting reads as unset while it is very much set.
    const missing = saved !== "" && !zones.some((choice) => choice.value === saved);
    return [
      {
        value: "",
        label:
          own === ""
            ? t("common.thisdevice")
            : t("settings.dateTime.zoneDevice", { zone: zoneLabel(own) }),
      },
      ...(missing ? [{ value: saved, label: zoneLabel(saved) }] : []),
      ...zones,
    ];
  }, [own, t, value]);

  return (
    <SearchableSelect
      options={options}
      selected={[value]}
      onChange={(next) => {
        const chosen = next[0];
        // A single-select menu always answers with one value; an empty answer
        // would mean the reader closed it, which `SearchableSelect` never sends.
        if (chosen !== undefined) onChange(chosen);
      }}
      aria-label={ariaLabel}
      describedBy={describedBy}
      testId={testId}
    />
  );
}
