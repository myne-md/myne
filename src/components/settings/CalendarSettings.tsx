// Settings > Editor > Calendar: the calendar registry (myne-md/myne#1037, #187).
//
// A calendar is still not a table: its identity is the `calendar:` value on an
// event, and `calendar_settings` only carries the user's metadata about that name.
// This panel is the one place those entries are written, through
// `setCalendarSetting`, so each field keeps its own sync clock.
//
// The legacy `colours.<name>` / `hidden.<name>` entries still read through the
// registry helpers; new writes always land on `calendars.<name>.*`. Rename and
// delete are deliberately absent from this PR.

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isLegalSegment } from "@myne/dialect/folderPath";
import { AnchoredPanel } from "../primitives/AnchoredPanel";
import { Button } from "../primitives/Button";
import { ColorSwatchPicker } from "../primitives/ColorSwatchPicker";
import { IconButton } from "../primitives/IconButton";
import { Input } from "../primitives/Input";
import { ModalShell } from "../primitives/ModalShell";
import { Select } from "../primitives/Select";
import { Switch } from "../primitives/Switch";
import { ControlBlock } from "./ControlBlock";
import { SettingRow } from "./SettingRow";
import { usePrefs } from "../../hooks/usePrefs";
import { colorGroupVar, GROUP_COLOR_PALETTE } from "../../notes/graphColorGroups";
import {
  CALENDAR_ANCHOR_SETTING,
  CALENDAR_COLOUR_PREFIX,
  CALENDAR_REGISTRY_PREFIX,
  foldCalendarName,
  resolveCalendarDayAnchor,
  resolveDefaultCalendar,
  resolveDefaultZone,
  setCalendarSetting,
  type CalendarMeta,
} from "../../lib/prefs";
import { calendarRoster, hiddenSettingFor } from "../../notes/calendar/visibility";
import { zoneChoices } from "../../lib/timeZones";
import { vaultIndicesCalendarNames } from "../../notes/vaultIndices";
import { useIndexNonce } from "../../notes/indexNonce";

/** Every half-hour of the day, `00:00` first. */
const ANCHOR_CHOICES: ReadonlyArray<string> = Array.from({ length: 48 }, (_, i) => {
  const hours = String(Math.floor(i / 2)).padStart(2, "0");
  const minutes = i % 2 === 0 ? "00" : "30";
  return `${hours}:${minutes}`;
});

function zoneOptions(current: string | null): ReadonlyArray<{ value: string; label: string }> {
  const options = zoneChoices().map((choice) => ({
    value: choice.value,
    label: `${choice.value} · ${choice.label}`,
  }));
  if (current !== null && current !== "" && !options.some((entry) => entry.value === current)) {
    options.unshift({ value: current, label: current });
  }
  return options;
}

function registryKey(name: string, suffix: string): string {
  return `${CALENDAR_REGISTRY_PREFIX}${name}.${suffix}`;
}

/** One calendar's colour, and the palette behind it. */
function ColourSwatch({
  name,
  colour,
  onPick,
  onClear,
}: {
  name: string;
  colour: string | null;
  onPick: (key: string) => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const token = colour ?? GROUP_COLOR_PALETTE[0]!.key;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-1)" }}>
      <span ref={anchorRef} style={{ display: "inline-flex" }}>
        <Button
          variant="secondary"
          aria-label={t("settings.calendar.colourOf", { name })}
          aria-expanded={open}
          data-testid="settings.calendar.swatch-open"
          data-calendar={name}
          onClick={() => setOpen((current) => !current)}
          style={{ padding: "var(--space-1)", minWidth: "var(--target-min)" }}
        >
          <span
            aria-hidden="true"
            style={{
              width: "var(--space-3)",
              height: "var(--space-3)",
              borderRadius: "var(--radius-pill)",
              background: colorGroupVar(token),
            }}
          />
        </Button>
      </span>
      {colour !== null && (
        <IconButton
          icon="circle-x"
          label={t("settings.calendar.removeColour", { name })}
          tooltip
          testId="settings.calendar.swatch-remove"
          onClick={onClear}
        />
      )}
      <AnchoredPanel
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        minWidth={220}
        align="end"
        testId="settings.calendar.swatch-menu"
      >
        <ColorSwatchPicker
          palette={GROUP_COLOR_PALETTE}
          value={token}
          testId="settings.calendar.swatch"
          onChange={(key) => {
            onPick(key);
            setOpen(false);
          }}
        />
      </AnchoredPanel>
    </span>
  );
}

function CalendarRow({
  entry,
  first,
  last,
  defaultZone,
  onWrite,
  onMove,
}: {
  entry: CalendarMeta;
  first: boolean;
  last: boolean;
  defaultZone: string;
  onWrite: (setting: string, value: string | null) => void;
  onMove: (name: string, direction: -1 | 1) => void;
}) {
  const { t } = useTranslation();
  const zone = entry.timezone ?? defaultZone;
  return (
    <div
      data-testid="settings.calendar.row"
      data-calendar={entry.name}
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "var(--space-2)",
        padding: "var(--space-2) 0",
        borderTop: "1px solid var(--line-1)",
      }}
    >
      <span
        style={{
          flex: "1 1 9em",
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          color: "var(--fg-1)",
          fontSize: "var(--text-sm)",
        }}
      >
        {entry.name}
      </span>
      <ColourSwatch
        name={entry.name}
        colour={entry.colour}
        onPick={(colour) => onWrite(registryKey(entry.name, "colour"), colour)}
        onClear={() => {
          onWrite(registryKey(entry.name, "colour"), null);
          onWrite(`${CALENDAR_COLOUR_PREFIX}${entry.name}`, null);
        }}
      />
      <Switch
        checked={!entry.hidden}
        ariaLabel={t("settings.calendar.visibilityOf", { name: entry.name })}
        testId={`settings.calendar.hidden-${entry.name}`}
        onChange={(shown) => {
          for (const write of hiddenSettingFor(entry.name, !shown)) {
            onWrite(write.key, write.value);
          }
        }}
      />
      <IconButton
        icon="chevron-up"
        label={t("settings.calendar.moveUp", { name: entry.name })}
        tooltip
        disabled={first}
        testId={`settings.calendar.up-${entry.name}`}
        onClick={() => onMove(entry.name, -1)}
      />
      <IconButton
        icon="chevron-down"
        label={t("settings.calendar.moveDown", { name: entry.name })}
        tooltip
        disabled={last}
        testId={`settings.calendar.down-${entry.name}`}
        onClick={() => onMove(entry.name, 1)}
      />
      <Select
        aria-label={t("settings.calendar.zoneOf", { name: entry.name })}
        value={zone}
        options={zoneOptions(zone)}
        onChange={(next) => onWrite(registryKey(entry.name, "timezone"), next)}
        testId={`settings.calendar.zone-${entry.name}`}
        style={{ minWidth: "14em" }}
      />
    </div>
  );
}

function AddCalendar({
  defaultZone,
  error,
  onAdd,
  onClearError,
  onDialogOpenChange,
}: {
  defaultZone: string;
  error: string | null;
  onAdd: (name: string, colour: string, zone: string) => Promise<boolean>;
  onClearError: () => void;
  onDialogOpenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [colour, setColour] = useState<string>(GROUP_COLOR_PALETTE[0]!.key);
  const [zone, setZone] = useState(defaultZone);

  useEffect(() => {
    onDialogOpenChange?.(open);
    return () => onDialogOpenChange?.(false);
  }, [open, onDialogOpenChange]);

  const close = () => {
    setOpen(false);
    onClearError();
  };

  return (
    <>
      <IconButton
        icon="plus"
        label={t("settings.calendar.addCalendar")}
        tooltip
        bordered
        expanded={open}
        testId="settings.calendar.add-open"
        onClick={() => {
          onClearError();
          setOpen(true);
        }}
      />
      <ModalShell
        open={open}
        title={t("settings.calendar.addCalendar")}
        onClose={close}
        labelId="settings-calendar-add-title"
        closeLabel={t("common.close")}
        testId="settings.calendar.add-dialog"
      >
        <form
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--space-3)",
            width: "100%",
          }}
          onSubmit={(event) => {
            event.preventDefault();
            void onAdd(name, colour, zone).then((added) => {
              if (!added) return;
              setName("");
              setOpen(false);
            });
          }}
        >
          <Input
            aria-label={t("settings.calendar.newNameLabel")}
            placeholder={t("settings.calendar.newNamePlaceholder")}
            value={name}
            onChange={(event) => setName(event.target.value)}
            data-testid="settings.calendar.new-name"
          />
          <ColorSwatchPicker
            palette={GROUP_COLOR_PALETTE}
            value={colour}
            testId="settings.calendar.new-swatch"
            onChange={setColour}
          />
          <Select
            aria-label={t("settings.calendar.newZoneLabel")}
            value={zone}
            options={zoneOptions(zone)}
            onChange={setZone}
            testId="settings.calendar.new-zone"
            style={{ width: "100%" }}
          />
          {error !== null && (
            <p
              role="alert"
              data-testid="settings.calendar.add-error"
              style={{ margin: 0, color: "var(--danger)", fontSize: "var(--text-sm)" }}
            >
              {error}
            </p>
          )}
          <div
            style={{
              display: "flex",
              justifyContent: "flex-end",
              gap: "var(--space-2)",
            }}
          >
            <Button
              type="button"
              variant="secondary"
              data-testid="settings.calendar.add-cancel"
              onClick={close}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={name.trim() === ""}
              data-testid="settings.calendar.add"
            >
              {t("settings.calendar.addCalendar")}
            </Button>
          </div>
        </form>
      </ModalShell>
    </>
  );
}

export function CalendarSettings({
  onDialogOpenChange,
}: {
  onDialogOpenChange?: (open: boolean) => void;
} = {}) {
  const { t } = useTranslation();
  const { prefs, loaded } = usePrefs();
  const nonce = useIndexNonce();
  const [error, setError] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [eventNames, setEventNames] = useState<readonly string[]>([]);

  useEffect(() => {
    let cancelled = false;
    void vaultIndicesCalendarNames()
      .then((names) => {
        if (cancelled) return;
        setEventNames(Array.isArray(names) ? names : []);
      })
      .catch(() => {
        if (cancelled) return;
      });
    return () => {
      cancelled = true;
    };
  }, [nonce]);

  const settings = prefs.calendar_settings ?? {};
  const anchor = resolveCalendarDayAnchor(settings);
  const entries = calendarRoster(settings, eventNames);
  const defaultCalendar = resolveDefaultCalendar(settings);
  const defaultZone = resolveDefaultZone(settings);
  const defaultFold = foldCalendarName(defaultCalendar);
  const defaultEntry = entries.find((entry) => foldCalendarName(entry.name) === defaultFold);
  const calendarOptions = [
    ...(defaultEntry ? [defaultEntry.name] : [defaultCalendar]),
    ...entries
      .filter((entry) => foldCalendarName(entry.name) !== defaultFold)
      .map((entry) => entry.name),
  ].map((name) => ({ value: name, label: name }));

  async function write(
    setting: string,
    value: string | null,
    reportError: (message: string | null) => void = setError,
  ): Promise<boolean> {
    reportError(null);
    try {
      await setCalendarSetting(setting, value);
      return true;
    } catch {
      reportError(t("settings.calendar.saveFailed"));
      return false;
    }
  }

  async function addCalendar(name: string, colour: string, zone: string): Promise<boolean> {
    const trimmed = name.trim();
    if (trimmed === "" || !isLegalSegment(trimmed)) {
      setAddError(t("settings.calendar.invalidName"));
      return false;
    }
    const folded = foldCalendarName(trimmed);
    if (entries.some((entry) => foldCalendarName(entry.name) === folded)) {
      setAddError(t("settings.calendar.alreadyExists"));
      return false;
    }
    const order = entries.reduce((last, entry) => Math.max(last, entry.order ?? 0), 0) + 1;
    if (!(await write(registryKey(trimmed, "colour"), colour, setAddError))) return false;
    if (!(await write(registryKey(trimmed, "timezone"), zone, setAddError))) return false;
    if (!(await write(registryKey(trimmed, "order"), String(order), setAddError))) return false;
    return true;
  }

  async function move(name: string, direction: -1 | 1): Promise<void> {
    const names = entries.map((entry) => entry.name);
    const index = names.indexOf(name);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= names.length) return;
    [names[index], names[target]] = [names[target]!, names[index]!];
    for (let i = 0; i < names.length; i += 1) {
      await write(registryKey(names[i]!, "order"), String(i + 1));
    }
  }

  return (
    <>
      <SettingRow
        label={t("settings.calendar.anchorLabel")}
        helper={t("settings.calendar.anchorHelper")}
        testId="settings.calendar.anchor"
        anchorId="calendar.day_reminder_anchor"
        error={error}
        control={(helperId) => (
          <Select
            aria-label={t("settings.calendar.anchorLabel")}
            ariaDescribedBy={helperId}
            value={anchor}
            options={ANCHOR_CHOICES.map((value) => ({ value, label: value }))}
            onChange={(value) => void write(CALENDAR_ANCHOR_SETTING, value)}
          />
        )}
      />

      <ControlBlock
        label={t("settings.calendar.registryLabel")}
        action={
          <AddCalendar
            defaultZone={defaultZone}
            error={addError}
            onAdd={addCalendar}
            onClearError={() => setAddError(null)}
            onDialogOpenChange={onDialogOpenChange}
          />
        }
        helper={
          loaded && entries.length === 0
            ? t("settings.calendar.registryEmpty")
            : t("settings.calendar.registryHelper")
        }
        testId="settings.calendar.list"
        anchorId="calendar.registry"
        control={
          <div data-testid="settings.calendar.rows">
            {entries.map((entry, index) => (
              <CalendarRow
                key={entry.name}
                entry={entry}
                first={index === 0}
                last={index === entries.length - 1}
                defaultZone={defaultZone}
                onWrite={(setting, value) => void write(setting, value)}
                onMove={(name, direction) => void move(name, direction)}
              />
            ))}
          </div>
        }
      />

      <SettingRow
        label={t("settings.calendar.defaultCalendarLabel")}
        helper={t("settings.calendar.defaultCalendarHelper")}
        testId="settings.calendar.default"
        anchorId="calendar.default_calendar"
        control={(helperId) => (
          <Select
            aria-label={t("settings.calendar.defaultCalendarLabel")}
            ariaDescribedBy={helperId}
            value={defaultCalendar}
            options={calendarOptions}
            onChange={(name) => void write("default_calendar", name)}
            testId="settings.calendar.default-select"
            style={{ minWidth: "14em" }}
          />
        )}
      />

      <SettingRow
        label={t("settings.calendar.defaultZoneLabel")}
        helper={t("settings.calendar.defaultZoneHelper")}
        testId="settings.calendar.default-zone"
        anchorId="calendar.default_timezone"
        control={(helperId) => (
          <Select
            aria-label={t("settings.calendar.defaultZoneLabel")}
            ariaDescribedBy={helperId}
            value={defaultZone}
            options={zoneOptions(defaultZone)}
            onChange={(zone) => void write("default_timezone", zone)}
            testId="settings.calendar.default-zone-select"
            style={{ minWidth: "14em" }}
          />
        )}
      />
    </>
  );
}
