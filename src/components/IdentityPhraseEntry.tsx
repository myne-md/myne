// SPDX-License-Identifier: AGPL-3.0-only
// The shared 24-word identity-phrase field: visible label and hint, the
// 4-column `PhraseEntryGrid`, paste distribution, cell normalisation and the
// optional failure line. Hosts keep their title, explanation, extra fields,
// action row and modal/shell chrome.
import type { ChangeEvent, ClipboardEvent, CSSProperties, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { applyPastedPhrase, phrasePasteTokens } from "@myne/client-core/phrase-cells";
import { PhraseEntryGrid } from "./PhraseEntryGrid";

const ROOT: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-2)",
};

const ERROR: CSSProperties = {
  fontSize: "var(--text-sm)",
  color: "var(--danger)",
};

export interface IdentityPhraseEntryProps {
  baseId: string;
  cells: readonly string[];
  onChange: (cells: string[]) => void;
  onEdit?: () => void;
  disabled?: boolean;
  error?: ReactNode;
  errorTestId?: string;
  gridTestId?: string;
  cellTestId?: (index: number) => string;
  columns?: number;
}

export function IdentityPhraseEntry({
  baseId,
  cells,
  onChange,
  onEdit,
  disabled = false,
  error,
  errorTestId,
  gridTestId,
  cellTestId,
  columns,
}: IdentityPhraseEntryProps) {
  const { t } = useTranslation();

  const handleCellChange =
    (index: number) => (event: ChangeEvent<HTMLInputElement>) => {
      onEdit?.();
      const cleaned = event.target.value.replace(/\s+/g, "");
      onChange(cells.map((cell, cellIndex) => (cellIndex === index ? cleaned : cell)));
    };

  const handleCellPaste = () => (event: ClipboardEvent<HTMLInputElement>) => {
    const tokens = phrasePasteTokens(event.clipboardData.getData("text"));
    if (tokens.length < 2) return;
    event.preventDefault();
    onEdit?.();
    onChange(applyPastedPhrase(cells, tokens));
  };

  return (
    <div style={ROOT}>
      <PhraseEntryGrid
        baseId={baseId}
        label={t("unlock.identityPhrase.label")}
        hint={t("unlock.identityPhrase.hint")}
        cells={cells}
        onCellChange={handleCellChange}
        onCellPaste={handleCellPaste}
        columns={columns}
        disabled={disabled}
        gridTestId={gridTestId}
        cellTestId={cellTestId}
      />
      {error !== undefined && error !== null && error !== "" ? (
        <p role="alert" data-testid={errorTestId} style={ERROR}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
