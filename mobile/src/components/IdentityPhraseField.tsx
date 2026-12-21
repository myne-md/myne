// The shared 24-word identity-phrase field: the visible label and hint, the
// space-normalising `PhraseEntryGrid` and the optional error banner. Hosts keep
// their own title, explanation, action row and surrounding chrome.
import { useId, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { FieldLabel } from "@myne/field-label";
import { PhraseEntryGrid } from "./inputs";
import { Banner } from "./feedback";

/** Secondary ink for a hint line under a field or section. */
const HINT_STYLE = { fontSize: "var(--text-sm)", lineHeight: "var(--leading-normal)", color: "var(--fg-3)" } as const;

export interface IdentityPhraseFieldProps {
  labelId?: string;
  labelTestId?: string;
  cells: readonly string[];
  onChange: (next: string[]) => void;
  onEdit?: () => void;
  testIdPrefix: string;
  cellTestId?: (index: number) => string;
  layout?: "grid" | "field";
  disabled?: boolean;
  style?: CSSProperties;
  error?: string | null;
  errorKind?: "warning" | "danger";
  errorTestID?: string;
  columns?: number;
}

export function IdentityPhraseField({
  labelId,
  labelTestId,
  cells,
  onChange,
  onEdit,
  testIdPrefix,
  cellTestId,
  layout,
  disabled,
  style,
  error,
  errorKind = "warning",
  errorTestID,
  columns,
}: IdentityPhraseFieldProps) {
  const { t } = useTranslation();
  const generatedLabelId = useId();
  const resolvedLabelId = labelId ?? generatedLabelId;
  return (
    <>
      <div id={resolvedLabelId} data-testid={labelTestId} style={{ marginTop: "var(--space-4)" }}>
        <FieldLabel>{t("unlock.identityPhrase.label")}</FieldLabel>
      </div>
      <div style={HINT_STYLE}>{t("unlock.identityPhrase.hint")}</div>
      <PhraseEntryGrid
        cells={cells}
        onCells={(next) => onChange(next.map((w) => w.replace(/\s+/g, "")))}
        onCellEdited={onEdit}
        layout={layout}
        disabled={disabled}
        testIdPrefix={testIdPrefix}
        cellTestId={cellTestId}
        columns={columns}
        cellLabel={(i) => t("sync.enroll.wordAria", { number: i + 1 })}
        labelledBy={resolvedLabelId}
        style={style}
      />
      {error ? (
        <Banner kind={errorKind} testID={errorTestID} style={{ marginTop: "var(--space-4)" }}>
          {error}
        </Banner>
      ) : null}
    </>
  );
}
