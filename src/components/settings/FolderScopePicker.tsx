// A search-first folder scope picker, for the external-access dialog
// (hand test 2026-12-01).
//
// **What it replaced and why.** The dialog used `MultiSelectBox collapsible`: a
// folded row that opened into a search field over a `ScrollArea` with a pixel
// ceiling. Two things were wrong with that here, and neither was a matter of
// taste. First, it put a scrolling list inside a dialog that is itself a
// scrolling region, so the wheel did one thing over the folders and another over
// the step, and a short dialog showed a scrollbar for a list it could have shown
// whole. Second, its folded and open states shared nothing visible: one is a
// `ghost` row with a count, the other a bordered box, so toggling it read as
// swapping components rather than opening one.
//
// So the shape here is: a heading, one line that states the scope, a search
// field, and results that appear in place as you type. There is no fold, no
// inner scroll, and no height that changes with the vault: a folder tree of four
// and a tree of four hundred both print at most `MAX_RESULTS` rows and say how
// many more matched. Choosing is a chip you can take back; what is chosen is
// always visible without scrolling.
//
// Deliberately NOT a general-purpose primitive: `MultiSelectBox` still serves the
// settings rows that want a folded picker, and that one is reused rather than
// forked. This exists because the dialog's constraints (one scroll region, no
// height surprise) are the opposite of a settings row's.

import { useId, useMemo, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "../primitives/Button";
import { Icon } from "../primitives/Icon";
import { Input } from "../primitives/Input";
import type { SelectOption } from "../primitives/Select";

/** How many matches print at once. Past this the list would need a ceiling, and
 *  a ceiling is what a scroller is; narrowing the query is the cheaper ask. */
const MAX_RESULTS = 6;

const BOX_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-2)",
};

const HEADING_ROW: CSSProperties = {
  display: "flex",
  alignItems: "baseline",
  gap: "var(--space-2)",
  flexWrap: "wrap",
};

const HEADING_STYLE: CSSProperties = {
  margin: 0,
  fontSize: "var(--text-base)",
  fontWeight: "var(--weight-medium)" as CSSProperties["fontWeight"],
  color: "var(--fg-1)",
};

const SUMMARY_STYLE: CSSProperties = {
  margin: 0,
  fontSize: "var(--text-sm)",
  color: "var(--fg-3)",
};

const CHIPS_STYLE: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "var(--space-1)",
};

const CHIP_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "var(--space-1)",
  padding: "0 var(--space-2)",
  minHeight: 24,
  fontSize: "var(--text-sm)",
};

const RESULTS_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
};

const HINT_STYLE: CSSProperties = {
  margin: 0,
  padding: "var(--space-1) var(--space-2)",
  fontSize: "var(--text-sm)",
  color: "var(--fg-3)",
};

export function FolderScopePicker({
  label,
  summary,
  placeholder,
  emptyText,
  options,
  selected,
  onChange,
  disabled = false,
  testId,
}: {
  /** The question the picker answers ("Leave out"). */
  label: string;
  /** One line stating the scope as it stands, above the field. Own line, so a
   *  longer sentence cannot move the rows below it. */
  summary: string;
  placeholder: string;
  emptyText: string;
  options: readonly SelectOption<string>[];
  selected: readonly string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  testId: string;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const searchId = useId();

  const chosen = useMemo(
    () =>
      selected.map(
        (value) => options.find((option) => option.value === value) ?? { value, label: value },
      ),
    [options, selected],
  );

  const needle = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (needle.length === 0) return [];
    return options.filter((option) => option.label.toLowerCase().includes(needle));
  }, [needle, options]);
  const shown = matches.slice(0, MAX_RESULTS);
  const hidden = matches.length - shown.length;

  const toggle = (value: string) => {
    onChange(
      selected.includes(value)
        ? selected.filter((entry) => entry !== value)
        : [...selected, value],
    );
  };

  return (
    <div style={BOX_STYLE} role="group" aria-label={label} data-testid={testId}>
      <div style={HEADING_ROW}>
        <p style={HEADING_STYLE}>{label}</p>
        <p style={SUMMARY_STYLE} data-testid={`${testId}-summary`}>
          {summary}
        </p>
      </div>

      {chosen.length > 0 && (
        <div style={CHIPS_STYLE} data-testid={`${testId}-chips`}>
          {chosen.map((option) => (
            <Button
              key={option.value}
              variant="secondary"
              style={CHIP_STYLE}
              disabled={disabled}
              onClick={() => toggle(option.value)}
              data-testid={`${testId}-chip`}
            >
              {option.label}
              <Icon name="circle-x" size={12} />
            </Button>
          ))}
        </div>
      )}

      <label htmlFor={searchId} style={{ display: "none" }}>
        {label}
      </label>
      <Input
        id={searchId}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={placeholder}
        aria-label={label}
        disabled={disabled}
        data-testid={`${testId}-search`}
      />

      {/* The results are IN the flow: no ceiling, no scrollbar, and nothing is
          printed until a query narrows the vault down. */}
      {needle.length === 0 ? (
        <p style={HINT_STYLE} data-testid={`${testId}-hint`}>
          {t("settings.ai.externalAccess.typeToFind")}
        </p>
      ) : shown.length === 0 ? (
        <p style={HINT_STYLE} data-testid={`${testId}-empty`}>
          {emptyText}
        </p>
      ) : (
        <div
          role="listbox"
          aria-multiselectable="true"
          aria-label={label}
          style={RESULTS_STYLE}
          data-testid={`${testId}-results`}
        >
          {shown.map((option) => {
            const isSelected = selected.includes(option.value);
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                className="myne-select-option"
                data-active={isSelected ? "true" : "false"}
                data-selected={isSelected ? "true" : "false"}
                disabled={disabled}
                onClick={() => toggle(option.value)}
                data-testid={`${testId}-option`}
                data-value={option.value}
              >
                <span className="myne-select-option__check" aria-hidden="true">
                  {isSelected && <Icon name="check" size={14} />}
                </span>
                <span className="myne-select-option__label">{option.label}</span>
              </button>
            );
          })}
          {hidden > 0 && (
            <p style={HINT_STYLE} data-testid={`${testId}-more`}>
              {t("settings.ai.externalAccess.moreMatches", { count: hidden })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
