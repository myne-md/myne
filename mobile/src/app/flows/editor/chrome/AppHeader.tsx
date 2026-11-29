import { useTranslation } from "react-i18next";
import { Icon, VaultMark, LIST_TOP } from "../../../../components";

/** Consistent top bar shared by the Notes / Search / Graph / Files tabs: vault
 *  switcher on the left; command-palette search + Settings gear on the right.
 *  Stays fixed while the tab content below it animates between pages. */
export function AppHeader({
  label,
  icon,
  onSwitcher,
  onPalette,
  onFilter,
  filterActive = false,
  onSettings,
}: {
  label: string;
  icon: string | null;
  onSwitcher: () => void;
  onPalette: () => void;
  /**
   * The status filter (tag / saved view), when this surface has one.
   *
   * **Here rather than above the list** (owner, 2026-11-28). Flipping to archived
   * notes changes WHICH notes the page holds, which is a property of the page, not
   * a query over it: it belongs beside the vault switcher that names the page. And
   * it leaves the list's own top edge for the list.
   */
  onFilter?: () => void;
  /** Whether a filter is in force, so the control says so at a glance. */
  filterActive?: boolean;
  onSettings: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="workspace.app-header"
      style={{
        flex: "none",
        paddingTop: LIST_TOP,
        paddingRight: 14,
        paddingBottom: 6,
        paddingLeft: 20,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
      }}
    >
      <button
        onClick={onSwitcher}
        style={{ display: "flex", alignItems: "center", gap: 6, border: "none", background: "transparent", padding: 0, cursor: "pointer", minWidth: 0 }}
      >
        <VaultMark icon={icon} size={22} radius={4} testId="workspace.vault-mark" />
        <span style={{ fontSize: 15, fontWeight: 600, color: "var(--fg-1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
          <path d="M2 4l4 4 4-4" stroke="var(--fg-3)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
        {onFilter !== undefined && (
          <button
            onClick={onFilter}
            aria-label={t("editor.filterSheet.title")}
            aria-pressed={filterActive}
            data-testid="workspace.app-header.filter"
            style={{
              width: 36,
              height: 36,
              borderRadius: 8,
              border: "none",
              background: filterActive ? "var(--accent-soft)" : "transparent",
              color: filterActive ? "var(--accent)" : "var(--fg-2)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
            }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M3 5h18l-7 8v6l-4-2v-6z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
            </svg>
          </button>
        )}
        <button
          onClick={onPalette}
          aria-label={t("commandPalette.dialogLabel")}
          style={{ width: 36, height: 36, borderRadius: 8, border: "none", background: "transparent", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}
        >
          <Icon name="search" size={21} color="var(--fg-2)" strokeWidth={1.7} />
        </button>
        <button
          onClick={onSettings}
          aria-label={t("editor.chrome.barItems.settings")}
          style={{ width: 36, height: 36, borderRadius: 8, border: "none", background: "transparent", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}
        >
          <Icon name="settings" size={21} color="var(--fg-2)" strokeWidth={1.7} />
        </button>
      </div>
    </div>
  );
}
