// The folder tree, rendered as the approval dialog's content (hand test
// 2026-12-01). It reports a DRAFT, so the dialog's Done applies it and its Cancel
// throws it away: the tree never writes the grant itself.
//
// Why this is a view of the dialog rather than a dialog of its own: the modal was
// already one surface, and stacking a second card over it put two scroll regions
// and two close controls on screen for one decision.

import { useMemo, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";

import { Icon } from "../primitives/Icon";
import { Input } from "../primitives/Input";
import { ScrollArea } from "../primitives/ScrollArea";
import type { SelectOption } from "../primitives/Select";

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

/** The tree itself, rendered as the approval dialog's content: search on top, the
 *  whole vault below it, and the ticks applied by the dialog's own footer. It
 *  reports a draft, so Cancel is free. */
export function FolderTreePicker({
  label,
  placeholder,
  emptyText,
  options,
  draft,
  onToggle,
  disabled = false,
  testId,
}: {
  label: string;
  placeholder: string;
  emptyText: string;
  options: readonly SelectOption<string>[];
  draft: readonly string[];
  onToggle: (value: string) => void;
  disabled?: boolean;
  testId: string;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const shown = useMemo(() => {
    if (needle.length === 0) return options;
    return options.filter((option) => option.label.toLowerCase().includes(needle));
  }, [needle, options]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)", minHeight: 0 }}>
      <Input
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        disabled={disabled}
        data-testid={`${testId}-search`}
      />
      {/* The same cap the step view's scroller uses, so swapping views does not
          resize the dialog: the content changes, the card does not. */}
      <ScrollArea style={{ maxHeight: "56vh", minHeight: 220 }} testId={`${testId}-scroll`}>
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
                  onClick={() => onToggle(option.value)}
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
      <p style={HINT_STYLE} data-testid={`${testId}-note`}>
        {t("settings.ai.externalAccess.pickerNote", {
          count: draft.length,
        })}
      </p>
    </div>
  );
}
