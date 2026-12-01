// Settings > Editor > Calendar: the calendar's settings (myne-md/myne#1037).
//
// The day anchor and the calendar colour map ride ONE flat prefs map,
// `calendar_settings`, keyed by setting: `day_reminder_anchor` (the wall-clock hour
// an all-day event's relative reminder counts back from) and `colours.<calendar
// name>` (the design-token name that calendar draws in). The map is written one
// entry at a time because the entry IS the Phase 2 field clock (protocol.md
// §9.5.2): a colour changed on one device and an anchor changed on another, in the
// same round, both survive.
//
// **The anchor is chosen, never typed.** The control offers the 48 half-hours the
// day has, which is the same discipline the recurrence builder follows: a value a
// user cannot misspell never needs a validation message.
//
// **A colour is a token name, never a literal.** The pickers offer the categorical
// `--group-*` tokens through {@link GROUP_COLOR_PALETTE}, the list the colour-group
// editor and the default tag grouping already share, so a custom theme repaints the
// calendar with the rest of the app and a pasted `#rrggbb` cannot outlive the
// theme it was chosen in. A name the sheet does not carry renders in the default
// colour rather than blocking a write, which is what lets a theme drop a token
// safely.
//
// **The palette is behind the swatch, not printed in the row** (hand test
// 2026-12-01): eight dots per calendar made the list look like the picker was the
// page, and the always-open "add" form put a name field and a second copy of the
// same eight dots under a list that was supposed to be read. One row is now a name,
// its colour, and the two things you can do to it; the palette opens over the row
// that asked for it.

import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AnchoredPanel } from "../primitives/AnchoredPanel";
import { Button } from "../primitives/Button";
import { ColorSwatchPicker } from "../primitives/ColorSwatchPicker";
import { IconButton } from "../primitives/IconButton";
import { Input } from "../primitives/Input";
import { Select } from "../primitives/Select";
import { ControlBlock } from "./ControlBlock";
import { SettingRow } from "./SettingRow";
import { usePrefs } from "../../hooks/usePrefs";
import { colorGroupVar, GROUP_COLOR_PALETTE } from "../../notes/graphColorGroups";
import {
  CALENDAR_ANCHOR_SETTING,
  CALENDAR_COLOUR_PREFIX,
  resolveCalendarDayAnchor,
  setCalendarSetting,
} from "../../lib/prefs";

/** Every half-hour of the day, `00:00` first. */
const ANCHOR_CHOICES: ReadonlyArray<string> = Array.from({ length: 48 }, (_, i) => {
  const hours = String(Math.floor(i / 2)).padStart(2, "0");
  const minutes = i % 2 === 0 ? "00" : "30";
  return `${hours}:${minutes}`;
});

/** One calendar's colour, and the palette behind it. */
function ColourRow({
  name,
  colour,
  onPick,
  onRemove,
}: {
  name: string;
  colour: string;
  onPick: (key: string) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)" }}>
      <span
        style={{
          flex: "1 1 auto",
          minWidth: 0,
          fontSize: "var(--text-sm)",
          color: "var(--fg-1)",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {name}
      </span>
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
              background: colorGroupVar(colour),
            }}
          />
        </Button>
      </span>
      <IconButton
        icon="circle-x"
        label={t("settings.calendar.removeColour", { name })}
        tooltip
        testId="settings.calendar.swatch-remove"
        onClick={onRemove}
      />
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
          value={colour}
          testId="settings.calendar.swatch"
          onChange={(key) => {
            onPick(key);
            setOpen(false);
          }}
        />
      </AnchoredPanel>
    </div>
  );
}

/** The way to add a calendar, beside the list's own name. */
function AddColour({
  onAdd,
}: {
  onAdd: (name: string, colour: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [colour, setColour] = useState<string>(GROUP_COLOR_PALETTE[0]!.key);
  const anchorRef = useRef<HTMLSpanElement | null>(null);

  return (
    <>
      <span ref={anchorRef} style={{ display: "inline-flex" }}>
        <IconButton
          icon="plus"
          label={t("settings.calendar.addColour")}
          tooltip
          bordered
          expanded={open}
          testId="settings.calendar.add-open"
          onClick={() => setOpen((current) => !current)}
        />
      </span>
      <AnchoredPanel
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        minWidth={260}
        align="start"
        testId="settings.calendar.add-menu"
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)", padding: "var(--space-2)" }}>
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
          <Button
            variant="primary"
            disabled={name.trim() === ""}
            data-testid="settings.calendar.add"
            onClick={() => {
              void onAdd(name, colour).then(() => {
                setName("");
                setOpen(false);
              });
            }}
          >
            {t("settings.calendar.addColour")}
          </Button>
        </div>
      </AnchoredPanel>
    </>
  );
}

export function CalendarSettings() {
  const { t } = useTranslation();
  const { prefs, loaded } = usePrefs();
  const [error, setError] = useState<string | null>(null);

  const settings = prefs.calendar_settings ?? {};
  const anchor = resolveCalendarDayAnchor(settings);
  const colours = Object.entries(settings)
    .filter(([key]) => key.startsWith(CALENDAR_COLOUR_PREFIX))
    .map(([key, value]) => ({
      name: key.slice(CALENDAR_COLOUR_PREFIX.length),
      colour: value,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  async function write(setting: string, value: string | null) {
    setError(null);
    try {
      await setCalendarSetting(setting, value);
    } catch {
      setError(t("settings.calendar.saveFailed"));
    }
  }

  async function addColour(name: string, colour: string) {
    const trimmed = name.trim();
    if (trimmed === "") return;
    await write(`${CALENDAR_COLOUR_PREFIX}${trimmed}`, colour);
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
            aria-describedby={helperId}
            value={anchor}
            options={ANCHOR_CHOICES.map((value) => ({ value, label: value }))}
            onChange={(value) => void write(CALENDAR_ANCHOR_SETTING, value)}
          />
        )}
      />

      <ControlBlock
        label={t("settings.calendar.coloursLabel")}
        action={<AddColour onAdd={addColour} />}
        helper={
          loaded && colours.length === 0
            ? t("settings.calendar.coloursEmpty")
            : t("settings.calendar.coloursHelper")
        }
        testId="settings.calendar.colours"
        anchorId="calendar.colours"
        control={
          <div style={{ display: "grid", gap: "var(--space-1)" }}>
            {colours.map(({ name, colour }) => (
              <ColourRow
                key={name}
                name={name}
                colour={colour}
                onPick={(key) => void write(`${CALENDAR_COLOUR_PREFIX}${name}`, key)}
                onRemove={() => void write(`${CALENDAR_COLOUR_PREFIX}${name}`, null)}
              />
            ))}
          </div>
        }
      />
    </>
  );
}
