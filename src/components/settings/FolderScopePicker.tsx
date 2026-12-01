// A folder scope picker for the external-access dialog, in two parts: the block
// that states the scope, and the tree dialog that changes it (hand test 2026-12-01).
//
// **Why a dialog.** Two earlier shapes failed the same test: a folded row that
// opened into a scrolling tree (a scroller inside a dialog that already scrolls,
// and two states that shared nothing visible), and then a search field whose list
// only appeared once you typed. The second answered "where is this folder" and
// never "what is there": with no query it showed one hint line, so the block read
// as a text box rather than as a set of folders, and there was nothing to click.
// A tree with its own search and its own Done answers both, and the step keeps
// the summary and the chips.
//
// Deliberately NOT a general-purpose primitive: `MultiSelectBox` still serves the
// settings rows that want a folded picker.

import { useMemo, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "../primitives/Button";
import { ModalShell } from "../primitives/ModalShell";
import { ScrollArea } from "../primitives/ScrollArea";
import { Icon } from "../primitives/Icon";
import { Input } from "../primitives/Input";
import type { SelectOption } from "../primitives/Select";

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
  const [open, setOpen] = useState(false);
  // The draft lives in the dialog: Cancel has to put back exactly what was there
  // before it opened, and a live `onChange` per click could not do that.
  const [draft, setDraft] = useState<string[]>([]);
  const [query, setQuery] = useState("");

  const chosen = useMemo(
    () =>
      selected.map(
        (value) => options.find((option) => option.value === value) ?? { value, label: value },
      ),
    [options, selected],
  );

  const needle = query.trim().toLowerCase();
  const shown = useMemo(() => {
    if (needle.length === 0) return options;
    return options.filter((option) => option.label.toLowerCase().includes(needle));
  }, [needle, options]);

  const toggle = (value: string) => {
    setDraft((current) =>
      current.includes(value)
        ? current.filter((entry) => entry !== value)
        : [...current, value],
    );
  };

  return (
    <div style={BOX_STYLE} role="group" aria-label={label} data-testid={testId}>
      <div style={HEADING_ROW}>
        <p style={HEADING_STYLE}>{label}</p>
        <p style={SUMMARY_STYLE} data-testid={`${testId}-summary`}>
          {summary}
        </p>
        <Button
          variant="secondary"
          disabled={disabled}
          onClick={() => {
            setDraft([...selected]);
            setQuery("");
            setOpen(true);
          }}
          data-testid={`${testId}-open`}
        >
          {t("settings.ai.externalAccess.selectFolders")}
        </Button>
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

      {/* **The choosing happens in a dialog of its own** (hand test 2026-12-01).
          A field that filters in place answers "which folder is this" but never
          "what is there": with no query it showed a hint and nothing to click, so
          the block read as a text box rather than a set of folders. A tree with
          its own search and its own Done states both, and the step keeps the
          summary and the chips. */}
      <ModalShell
        open={open}
        title={label}
        onClose={() => setOpen(false)}
        labelId="mcp-folder-picker-title"
        width={520}
        testId={`${testId}-dialog`}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)", minHeight: 0 }}>
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={placeholder}
            aria-label={placeholder}
            data-testid={`${testId}-search`}
          />
          <ScrollArea style={{ maxHeight: "46vh", minHeight: 120 }}>
            <div
              role="listbox"
              aria-multiselectable="true"
              aria-label={label}
              style={RESULTS_STYLE}
              data-testid={`${testId}-results`}
            >
              {shown.length === 0 ? (
                <p style={HINT_STYLE} data-testid={`${testId}-empty`}>
                  {emptyText}
                </p>
              ) : (
                shown.map((option) => {
                  const isSelected = draft.includes(option.value);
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
                })
              )}
            </div>
          </ScrollArea>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "var(--space-2)" }}>
            <Button
              variant="secondary"
              onClick={() => setOpen(false)}
              data-testid={`${testId}-cancel`}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                onChange(draft);
                setOpen(false);
              }}
              data-testid={`${testId}-done`}
            >
              {t("common.done")}
            </Button>
          </div>
        </div>
      </ModalShell>
    </div>
  );
}
