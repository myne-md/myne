import { useTranslation } from "react-i18next";
import { Button, Sheet, SHEET_HEADING } from "../../../../components";
import { ColorGroupsBlock } from "../../../../components";
import { usePrefs } from "../../../../lib/use-prefs";

/**
 * The graph screen's own settings sheet (owner, 2026-12-04: "color groups gibi
 * graph related şeyler bence graph ekranında bir ayarlar tuşu ile açılan bir
 * bottom shette olmalı").
 *
 * It holds what this client can actually AUTHOR about the graph. The physics and
 * appearance sliders a computer offers (label fade, node size, repel distance…)
 * are persisted in the desktop workspace descriptor's `graphSettings` field,
 * which this client's MYW1 descriptor does not carry yet, so the phone draws
 * them at their shipped defaults rather than offering a control that cannot be
 * saved. What it does carry — the vault's synced `color_groups` — is here, next
 * to the picture those colours paint, instead of three taps away under
 * Appearance.
 */
export function GraphSettingsSheet({
  onClose,
  onToast,
}: {
  onClose: () => void;
  /** The parent's toast: a failed colour-group write is reported, and the row
   *  rolls back to what the vault holds. */
  onToast: (message: string) => void;
}) {
  const { t } = useTranslation();
  const { prefs } = usePrefs();
  return (
    <Sheet onClose={onClose} style={{ maxHeight: "82%", display: "flex", flexDirection: "column", overflow: "hidden" }}>
      {(close) => (
        <>
          <div style={{ flex: "none", display: "flex", alignItems: "center", gap: "var(--space-1)", paddingBottom: "var(--space-3)" }}>
            <h2 style={SHEET_HEADING}>
              {t("notes.graph.settings.title")}
            </h2>
            <Button
              type="button"
              variant="ghost"
              full={false}
              data-quiet="true"
              onClick={close}
              data-testid="graph.settings-done"
              // The heading's own type and the row's own box: the sheet header is
              // one line tall beside a 17px title, not the 52px a full-bleed
              // action takes. Paint stays the primitive's.
              style={{ color: "var(--accent)", fontSize: "var(--m-text-secondary)", padding: 0, minWidth: 44, minHeight: 36 }}
            >
              {t("common.done")}
            </Button>
          </div>
          <div style={{ overflowY: "auto", minHeight: 0, flex: "1 1 auto" }} data-testid="graph.settings-body">
            <div style={{ fontSize: "var(--text-xs)", fontWeight: "var(--weight-semibold)", letterSpacing: "var(--tracking-caps)", textTransform: "uppercase", color: "var(--fg-3)", paddingBottom: "var(--space-2)" }}>
              {t("notes.graph.colorGroups.heading")}
            </div>
            <ColorGroupsBlock groups={prefs.color_groups} onToast={onToast} />
          </div>
        </>
      )}
    </Sheet>
  );
}
