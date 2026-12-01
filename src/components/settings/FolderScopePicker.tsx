// The folder scope picker's BLOCK: the question, the scope as it stands, the
// chosen folders as chips, and the way into the tree (hand test 2026-12-01).
//
// Two earlier shapes left a scroller inside the approval dialog: a folded row
// that opened into a tree, and a filter field whose list appeared only once you
// typed (which answered "where is this folder" and never "what is there"). The
// tree lives in `FolderTreePicker` now, as the dialog's OTHER view rather than a
// card stacked over it, so this block never scrolls and never shows an empty list
// with nothing to click.
//
// Deliberately not a general-purpose primitive: `MultiSelectBox` still serves the
// settings rows that want a folded picker.

import { useMemo, type CSSProperties } from "react";

import { Button } from "../primitives/Button";
import { Icon } from "../primitives/Icon";
import type { SelectOption } from "../primitives/Select";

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

/** The picker's row labels carry the tree's indentation as leading U+2003, which
 *  is right in the tree and wrong inside a chip or a sentence: it renders as a
 *  gap before the name that no padding explains. */
function withoutIndent(label: string): string {
  return label.replace(/^[\s\u2003]+/, "");
}

/** The block the step shows: the question, the scope as it stands, the chosen
 *  folders as chips you can take back, and the way into the tree. */
export function FolderScopePicker({
  label,
  summary,
  openLabel,
  onOpen,
  options,
  selected,
  onChange,
  disabled = false,
  testId,
}: {
  /** The question the picker answers ("Leave out"). */
  label: string;
  /** One line stating the scope as it stands. */
  summary: string;
  /** The control that opens the tree ("Select folders"). */
  openLabel: string;
  onOpen: () => void;
  options: readonly SelectOption<string>[];
  selected: readonly string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  testId: string;
}) {
  const chosen = useMemo(
    () =>
      selected.map(
        (value) => options.find((option) => option.value === value) ?? { value, label: value },
      ),
    [options, selected],
  );

  const toggle = (value: string) => {
    onChange(
      selected.includes(value)
        ? selected.filter((entry) => entry !== value)
        : [...selected, value],
    );
  };

  return (
    <div
      role="group"
      aria-label={label}
      data-testid={testId}
      style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}
    >
      <div style={HEADING_ROW}>
        <p style={HEADING_STYLE}>{label}</p>
        <p style={SUMMARY_STYLE} data-testid={`${testId}-summary`}>
          {summary}
        </p>
        <Button
          variant="secondary"
          disabled={disabled}
          // Far right of the row: it is the row's one action, and next to the
          // summary it read as part of the sentence.
          style={{ marginInlineStart: "auto" }}
          onClick={onOpen}
          data-testid={`${testId}-open`}
        >
          {openLabel}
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
              {withoutIndent(option.label)}
              <Icon name="circle-x" size={12} />
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
