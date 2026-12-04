// Note-template management (mobile) — list template notes, author a new one,
// use one (instantiate a note from it), edit, un-mark (convert back to an
// ordinary note), or delete. Templates are notes with a `template: true` flag
// (see `lib/templates.ts`); the daily-note engine already instantiates them.
//
// Renders either as a floating `Sheet` (`variant="sheet"`) or as a full
// bottom-tab page reached from the header (`variant="page"`, with a back chevron).

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Icon, Sheet, SCREEN_TOP } from "../../components";
import { ActionRow, ActionRowSeparator } from "./editor/sheets/ActionRow";

export interface TemplateItem {
  id: string;
  title: string;
}

export function TemplatesSheet({
  templates,
  onUse,
  onEdit,
  onUnmark,
  onDelete,
  onNew,
  onClose,
  variant = "sheet",
}: {
  templates: TemplateItem[];
  onUse: (id: string) => void;
  onEdit: (id: string) => void;
  onUnmark: (id: string) => void;
  onDelete: (id: string) => void;
  onNew: () => void;
  onClose: () => void;
  /** Page-variant back target (returns to the Notes tab). */
  variant?: "sheet" | "page";
}) {
  const { t } = useTranslation();
  const [actionsFor, setActionsFor] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const listInner =
    templates.length === 0 ? (
      <div style={{ // `height: 100%` (not `minHeight`) because the scroll container around it is a
          // block box with a definite height: a percentage resolves there and the
          // message truly holds the middle of the pane.
          height: "100%", display: "flex", alignItems: "center", justifyContent: "center", textAlign: "center", padding: "30px 20px", color: "var(--fg-3)", fontSize: 14, lineHeight: 1.55 }}>
        {t("templates.emptyBefore")}<span style={{ color: "var(--accent)", fontWeight: 600 }}>{t("templates.newAction")}</span>{t("templates.emptyAfter")}
      </div>
    ) : (
      templates.map((tpl) => (
        <div
          key={tpl.id}
          data-testid="templates.row"
          style={{ borderTop: "1px solid var(--line-1)", padding: "10px 4px", minHeight: 52, display: "flex", alignItems: "center", gap: 10 }}
        >
          <div style={{ flex: 1, minWidth: 0, fontSize: 16, fontWeight: 600, color: "var(--fg-1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {tpl.title || t("common.untitledtemplate")}
          </div>
          <button onClick={() => onUse(tpl.id)} style={useBtn}>{t("templates.use")}</button>
          {/* ONE overflow affordance instead of four inline text links (owner,
              2026-12-04: the two-row action cluster read as accidental). It is
              the same idiom the note and folder rows already use — a row actions
              sheet — so every list in this client offers its secondary actions the
              same way, and the row itself is one line at a fixed height. */}
          <button
            onClick={() => setActionsFor(tpl.id)}
            aria-label={t("templates.rowActions", { title: tpl.title || t("common.untitledtemplate") })}
            data-testid="templates.row-actions"
            style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 44, height: 44, border: "none", background: "transparent", color: "var(--fg-3)", cursor: "pointer", padding: 0, marginInlineEnd: -10 }}
          >
            <Icon name="more-horizontal" size={20} />
          </button>
        </div>
      ))
    );

  const actionsRow = actionsFor === null ? null : templates.find((x) => x.id === actionsFor);
  const rowActionsSheet = actionsRow === undefined || actionsRow === null ? null : (
    <Sheet onClose={() => { setActionsFor(null); setConfirmDelete(null); }} padded>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "0 4px 8px" }}>
        <span style={{ fontSize: 17, fontWeight: 600, color: "var(--fg-1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {actionsRow.title || t("common.untitledtemplate")}
        </span>
        <button onClick={() => { setActionsFor(null); setConfirmDelete(null); }} style={{ border: "none", background: "transparent", color: "var(--accent)", fontSize: 15, fontWeight: 600, cursor: "pointer", padding: 0, minHeight: 44 }}>
          {t("common.done")}
        </button>
      </div>
      {confirmDelete === actionsRow.id ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: "8px 4px 4px" }}>
          <span style={{ fontSize: 15, lineHeight: 1.5, color: "var(--fg-2)" }}>{t("templates.deleteConfirm")}</span>
          <div style={{ display: "flex", gap: 8 }}>
            <Button variant="secondary" data-testid="templates.delete-cancel" onClick={() => setConfirmDelete(null)} style={{ flex: 1 }}>
              {t("common.prompt.cancel")}
            </Button>
            <Button variant="danger" data-testid="templates.delete-confirm" onClick={() => { setConfirmDelete(null); setActionsFor(null); onDelete(actionsRow.id); }} style={{ flex: 1 }}>
              {t("attachments.deleteDialog.delete")}
            </Button>
          </div>
        </div>
      ) : (
        <div>
          <ActionRow icon="edit" label={t("common.edit")} testId="templates.action-edit" onClick={() => { setActionsFor(null); onEdit(actionsRow.id); }} />
          <ActionRow icon="file-text" label={t("templates.convertToNote")} testId="templates.action-convert" onClick={() => { setActionsFor(null); onUnmark(actionsRow.id); }} />
          <ActionRowSeparator />
          <ActionRow icon="trash" danger groupTop label={t("attachments.deleteDialog.delete")} testId="templates.action-delete" onClick={() => setConfirmDelete(actionsRow.id)} />
        </div>
      )}
    </Sheet>
  );

  const newAction = (
    <button onClick={onNew} style={{ border: "none", background: "transparent", color: "var(--accent)", fontSize: 14, fontWeight: 600, cursor: "pointer", padding: 0 }}>
      {t("templates.newAction")}
    </button>
  );

  if (variant === "page") {
    return (
      <>
        <div style={{ flex: "none", paddingTop: SCREEN_TOP, paddingInline: 20 }}>
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12 }}>
            <h1 style={{ margin: 0, fontSize: 32, fontWeight: 700, letterSpacing: "-0.025em", color: "var(--fg-display)" }}>{t("templates.manager.listLabel")}</h1>
            {newAction}
          </div>
        </div>
        <div style={{ overflowY: "auto", flex: 1, minHeight: 0, padding: "12px 20px 0" }}>{listInner}</div>
        {rowActionsSheet}
      </>
    );
  }

  return (
    <>
    <Sheet onClose={onClose} style={{ maxHeight: "82%", display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flex: "none" }}>
        <span style={{ width: 72 }} />
        <span style={{ fontSize: 17, fontWeight: 600, color: "var(--fg-1)" }}>{t("templates.manager.listLabel")}</span>
        <span style={{ width: 72, textAlign: "end" }}>{newAction}</span>
      </div>

      <div style={{ marginTop: 12, overflowY: "auto", flex: 1, minHeight: 0 }}>{listInner}</div>
    </Sheet>
    {rowActionsSheet}
    </>
  );
}

/** The row's one primary action. Sized to the pointer floor rather than the
 *  old 13px text link, which was the smallest target on the screen. */
const useBtn: React.CSSProperties = {
  minHeight: 44,
  padding: "0 12px",
  border: "none",
  borderRadius: 10,
  background: "var(--accent-soft)",
  color: "var(--accent)",
  fontSize: 15,
  fontWeight: 600,
  cursor: "pointer",
  flexShrink: 0,
};
