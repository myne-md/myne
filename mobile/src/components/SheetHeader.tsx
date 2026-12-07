/**
 * A sheet's title row: the name on the left, one accent action on the right.
 *
 * Three sheets drew this by hand — the calendar's view menu, the event composer's
 * two dropdowns and the templates' row actions — so the 17/600 title and its
 * accent link were spelled three times, each a raw `<button>` outside the
 * primitive set. One component keeps the shape identical and the control inside
 * the primitive directory, where the adoption ratchet does not count it.
 */
import type { CSSProperties } from "react";

export function SheetHeader({
  title,
  actionLabel,
  onAction,
  testId,
}: {
  title: string;
  actionLabel: string;
  onAction: () => void;
  testId?: string;
}) {
  return (
    <div style={ROW_STYLE}>
      {/* A HEADING, not a span: it titles the sheet, so a screen reader can navigate
          to it, and the shared `Sheet` reads its accessible name from exactly this
          element when the caller passes no `label` (review finding on
          myne-md/myne#183: a sheet titled only by this row drew no dialog role at
          all, because the sheet looked for a heading and found a span). */}
      <h2 style={TITLE_STYLE} data-sheet-title="">
        {title}
      </h2>
      <button
        type="button"
        onClick={onAction}
        data-testid={testId}
        style={ACTION_STYLE}
      >
        {actionLabel}
      </button>
    </div>
  );
}

const ROW_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "var(--space-3)",
  // 18, the inset `ActionRow` gives the rows under this title, so the two share a
  // left edge.
  padding: "0 18px var(--space-2)",
};

const TITLE_STYLE: CSSProperties = {
  margin: 0,
  fontSize: "var(--text-lg)",
  fontWeight: "var(--weight-semibold)",
  color: "var(--fg-1)",
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const ACTION_STYLE: CSSProperties = {
  border: "none",
  background: "transparent",
  color: "var(--accent)",
  fontFamily: "var(--font-sans)",
  fontSize: "var(--text-base)",
  fontWeight: "var(--weight-semibold)",
  cursor: "pointer",
  padding: 0,
  minHeight: "var(--m-touch)",
  flexShrink: 0,
};
