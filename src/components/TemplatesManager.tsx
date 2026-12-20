// Template-management surface — a pane TAB body mounted from `PaneView` when the
// `templates` tab opens (MYND-189, myne-md/myne#779). NOT a Stage variant, NOT a
// 6th Settings panel, NOT a modal: the template library is something you browse,
// rename in and delete from. Creating one is the one question the surface asks,
// and that opens the shared `ModalShell` dialog.
//
// Lists the user's templates (the `template: true` filter, SYNC-9 `listTemplates`)
// and exposes exactly the SYNC-9 row operations:
//   - New              → createTemplate, open the fresh marked note in the editor
//   - Edit (row click) → open the existing template in the normal note editor
//   - Remove           → convertTemplateToNote (non-destructive demotion)
//   - Delete           → deleteTemplate (normal note soft-trash, recoverable)
// "Remove from templates" and "Delete" are kept visually + verbally distinct so
// demotion is never mistaken for destruction.
//
// Design canon: Penpot page "4 — Desktop UI Kit", `screen------templates--manage`.
// Visual treatment: inline style + CSS-variable design tokens only; reuses
// ModalShell / Button / Icon primitives; sentence case; one iron-blue accent;
// honors prefers-reduced-motion via no motion (parity with SettingsModal).

import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "./primitives/Icon";
import { Button } from "./primitives/Button";
import { Input } from "./primitives/Input";
import { ModalShell } from "./primitives/ModalShell";
import { EmptyState } from "./primitives/EmptyState";
import { HOVER_TRANSITION } from "./primitives/hoverSurface";
import { useWorkspaceOptional } from "../notes/workspaceContext";
import {
  createTemplate,
  convertTemplateToNote,
  deleteTemplate,
  listTemplates,
  TemplateNoteLeftBehindError,
  type NoteId,
  type TitleRecord,
} from "../notes";
import { toast } from "./toast/toastStore";

interface TemplatesManagerProps {
  open: boolean;
  /**
   * Close the surface. As a tab this is "open a note and replace me", which the
   * `onOpenNote` path already does — so it survives only for the callers that
   * had one, and a tab body can pass a no-op.
   */
  onClose: () => void;
  /** Open a template in the normal note editor (selects it + closes the surface). */
  onOpenNote: (id: NoteId) => void;
  /** Start with the create dialog already open (story catalogue state). */
  initialCreateDialogOpen?: boolean;
}

/** The pane's own heading (hand test 2026-12-01). The tab strip names the tab, and
 *  a body that opened straight into a primary button over a rule read as a
 *  toolbar that had lost its page: the heading says what this surface IS, the
 *  count says how much of it there is, and the one action sits where an action
 *  beside a heading belongs. The rule under the old toolbar is gone with it, so
 *  nothing draws a line to separate a button from the list it acts on. */
const HEADER_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "flex-end",
  gap: "var(--space-3)",
  padding: "var(--space-5) var(--space-5) var(--space-3)",
  flex: "0 0 auto",
};

const TITLE_STYLE: CSSProperties = {
  margin: 0,
  fontSize: "var(--text-lg)",
  fontWeight: "var(--weight-semibold)" as CSSProperties["fontWeight"],
  color: "var(--fg-1)",
};

const COUNT_STYLE: CSSProperties = {
  margin: 0,
  fontSize: "var(--text-sm)",
  color: "var(--fg-3)",
};

const HEADER_TEXT_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
  minWidth: 0,
};

const LIST_STYLE: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflow: "auto",
  padding: "0 var(--space-4) var(--space-4)",
  display: "flex",
  flexDirection: "column",
  gap: 2,
};

const ROW_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  padding: "0 var(--space-2)",
  height: 40,
  borderRadius: "var(--radius-1)",
};

const ROW_OPEN_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  background: "transparent",
  border: 0,
  padding: "0 var(--space-1)",
  height: 36,
  textAlign: "start",
  cursor: "pointer",
  color: "var(--fg-1)",
  fontFamily: "var(--font-sans)",
  fontSize: "var(--text-base)",
  borderRadius: "var(--radius-1)",
  transition: HOVER_TRANSITION,
};

const ROW_NAME_STYLE: CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const REMOVE_BUTTON_STYLE: CSSProperties = {
  background: "transparent",
  border: 0,
  color: "var(--fg-3)",
  cursor: "pointer",
  fontFamily: "var(--font-sans)",
  fontSize: "var(--text-sm)",
  padding: "4px 8px",
  borderRadius: "var(--radius-1)",
  whiteSpace: "nowrap",
  transition: HOVER_TRANSITION,
};

const DIALOG_BODY_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-2)",
};

const DIALOG_LABEL_STYLE: CSSProperties = {
  fontSize: "var(--text-sm)",
  color: "var(--fg-2)",
};

const DIALOG_FOOTER_STYLE: CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  gap: "var(--space-2)",
  paddingTop: "var(--space-4)",
  borderTop: "1px solid var(--line-1)",
};

const DIALOG_ERROR_STYLE: CSSProperties = {
  margin: 0,
  color: "var(--danger)",
  fontSize: "var(--text-sm)",
};

const LOADING_STYLE: CSSProperties = {
  flex: 1,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  color: "var(--fg-3)",
  fontSize: "var(--text-sm)",
};

function displayName(rec: TitleRecord, fallback: string): string {
  return rec.title?.trim() || fallback;
}

export function TemplatesManager({
  open,
  onClose,
  onOpenNote,
  initialCreateDialogOpen = false,
}: TemplatesManagerProps) {
  const { t } = useTranslation();
  // Optional: the manager is always mounted inside `WorkspaceProvider` in the
  // app, but its unit test renders it bare, so a missing provider must degrade
  // to "no panes to close" rather than throw.
  const ws = useWorkspaceOptional();
  /** Default name for a brand-new template (renamed later via the editor). */
  const newTemplateName = t("common.untitledtemplate");
  // `null` = loading; `[]` = loaded-but-empty (first-run empty state).
  const [templates, setTemplates] = useState<TitleRecord[] | null>(null);
  // The "name your template" dialog (myne-md/myne#820): creating a template
  // asks for a name rather than silently minting "Untitled template".
  const [dialogOpen, setDialogOpen] = useState(initialCreateDialogOpen);
  const [draftName, setDraftName] = useState(
    initialCreateDialogOpen ? newTemplateName : "",
  );
  const titleId = useId();
  const fieldId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  // In-flight guard: Enter key auto-repeat or a double-click would otherwise
  // fire `createTemplate` several times and mint duplicate templates
  // (myne-md/myne#824).
  const [creating, setCreating] = useState(false);
  // Create/open failure is surfaced inline rather than swallowed (myne-md/myne#824).
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    setTemplates(null);
    void listTemplates()
      .then((recs) => setTemplates(recs))
      .catch(() => setTemplates([]));
  }, []);

  // Load (and reload) whenever the surface opens, and clear the transient
  // naming/error state so reopening starts on the list (myne-md/myne#824).
  useEffect(() => {
    if (open) refresh();
    else {
      setDialogOpen(false);
      setDraftName("");
      setCreating(false);
      setError(null);
    }
  }, [open, refresh]);

  // Re-fetch authoritative state after a row mutation, success or failure
  // (the modal is the single source of truth; cheap at modal scale).
  const afterMutation = useCallback(
    (p: Promise<unknown>) => {
      void p.finally(refresh);
    },
    [refresh],
  );

  // Delete a template: soft-trash it, then close any pane tab holding it
  // (myne-md/myne#819). A template is an ordinary note and the row-open button
  // above opens it into a pane, so a resident tab would let the next autosave
  // write the pre-trash buffer back and return it from the trash. Only on
  // SUCCESS: a failed delete left the note alone, so its tab stays.
  const handleDelete = useCallback(
    (id: NoteId) => {
      void deleteTemplate(id)
        .then(() => {
          ws?.closeNoteEverywhere(id);
        })
        .catch(() => {
          /* refresh() below re-reads the authoritative list */
        })
        .finally(refresh);
    },
    [refresh, ws],
  );

  const handleNew = useCallback(() => {
    if (creating) return; // re-entry guard (Enter key-repeat / double-click)
    const name = draftName.trim() || newTemplateName;
    setCreating(true);
    setError(null);
    void createTemplate(name, "")
      .then((id) => {
        setDialogOpen(false);
        setDraftName("");
        onOpenNote(id as NoteId);
        onClose();
      })
      .catch((err: unknown) => {
        // The create failed and the compensating trash failed too, so the note
        // at `err.noteId` EXISTS: the retry copy would mint a second template and
        // leave this one invisible. Open it and name it. Toast, not `setError`,
        // because in a pane `onOpenNote` replaces this tab with the note.
        if (err instanceof TemplateNoteLeftBehindError) {
          setDialogOpen(false);
          setDraftName("");
          refresh();
          toast({
            message: t("templates.manager.createLeftBehind", { name }),
            variant: "error",
            testId: "templates.left-behind",
          });
          onOpenNote(err.noteId as NoteId);
          onClose();
          return;
        }
        // Surface stays open on failure; show why (myne-md/myne#824).
        setError(t("templates.manager.createFailed"));
      })
      .finally(() => setCreating(false));
  }, [onOpenNote, onClose, newTemplateName, draftName, creating, t, refresh]);

  const openDialog = useCallback(() => {
    setDraftName(newTemplateName);
    setError(null);
    setDialogOpen(true);
  }, [newTemplateName]);

  const closeDialog = useCallback(() => {
    if (creating) return;
    setDialogOpen(false);
    setError(null);
  }, [creating]);

  return (
    // A TAB body, not a modal (myne-md/myne#779, design-notes/ui/0633). A
    // template library is something you browse, rename in and delete from —
    // none of which is a question the app is asking, which is the test that
    // decides the shape. The title and the close affordance come from the tab
    // strip now, so neither is rendered here.
    <div
      data-testid="templates.pane"
      style={{
        display: "flex",
        flexDirection: "column",
        flex: 1,
        height: "100%",
        width: "100%",
        minHeight: 0,
        boxSizing: "border-box",
      }}
    >
      <div style={HEADER_STYLE}>
        <div style={HEADER_TEXT_STYLE}>
          <h2 style={TITLE_STYLE}>{t("templates.manager.title")}</h2>
          {templates !== null && templates.length > 0 ? (
            <p style={COUNT_STYLE} data-testid="templates.count">
              {t("templates.manager.count", { count: templates.length })}
            </p>
          ) : null}
        </div>
        <span style={{ flex: "1 1 auto" }} />
        {templates !== null && templates.length > 0 ? (
          <Button
            variant="primary"
            icon="file-plus"
            onClick={openDialog}
            data-testid="templates.new"
          >
            {t("templates.manager.newTemplate")}
          </Button>
        ) : null}
      </div>

      {templates === null ? (
        <div style={LOADING_STYLE}>{t("common.loading")}</div>
      ) : templates.length === 0 ? (
        <EmptyState
          variant="firstRun"
          icon="file-text"
          fill
          title={t("templates.manager.emptyTitle")}
          body={t("templates.manager.emptyBody")}
          testId="templates.empty"
          action={
            <Button
              variant="primary"
              icon="file-plus"
              onClick={openDialog}
              data-testid="templates.new"
            >
              {t("templates.manager.newTemplate")}
            </Button>
          }
        />
      ) : (
        <div
          role="list"
          aria-label={t("templates.manager.listLabel")}
          style={LIST_STYLE}
          data-testid="templates.list"
        >
          {templates.map((rec) => {
            const id = rec.noteUuid as NoteId;
            const name = displayName(rec, newTemplateName);
            return (
              <div key={id} role="listitem" style={ROW_STYLE} data-testid="templates.row">
                <Button
                  variant="ghost"
                  onClick={() => {
                    onOpenNote(id);
                    onClose();
                  }}
                  style={ROW_OPEN_STYLE}
                  aria-label={t("templates.manager.editTemplateLabel", { name })}
                  data-testid="templates.row-open"
                >
                  <Icon
                    name="file-text"
                    size={16}
                    style={{ color: "var(--fg-3)" }}
                  />
                  <span style={ROW_NAME_STYLE}>{name}</span>
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => afterMutation(convertTemplateToNote(id))}
                  style={REMOVE_BUTTON_STYLE}
                  aria-label={t("templates.manager.removeRowLabel", { name })}
                  data-testid="templates.row-remove"
                >
                  {t("templates.manager.removeFromTemplates")}
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => handleDelete(id)}
                  style={{ color: "var(--danger)", padding: "var(--space-1)" }}
                  aria-label={t("templates.manager.deleteRowLabel", { name })}
                  data-testid="templates.row-delete"
                >
                  <Icon name="trash-2" size={16} />
                </Button>
              </div>
            );
          })}
        </div>
      )}
      <ModalShell
        open={dialogOpen}
        width={440}
        title={t("templates.manager.newTemplate")}
        labelId={titleId}
        onClose={closeDialog}
        testId="templates.new-dialog"
        initialFocusRef={inputRef}
      >
        <div style={DIALOG_BODY_STYLE}>
          <label htmlFor={fieldId} style={DIALOG_LABEL_STYLE}>
            {t("templates.manager.nameLabel")}
          </label>
          <Input
            id={fieldId}
            ref={inputRef}
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                // preventDefault stops a native form-ish default and pairs
                // with the re-entry guard so held Enter cannot mint dupes.
                e.preventDefault();
                handleNew();
              }
            }}
            disabled={creating}
            data-testid="templates.new-name"
          />
          {error !== null && (
            <p role="alert" style={DIALOG_ERROR_STYLE} data-testid="templates.error">
              {error}
            </p>
          )}
          <div style={DIALOG_FOOTER_STYLE}>
            <Button
              variant="ghost"
              onClick={closeDialog}
              disabled={creating}
              data-testid="templates.new-cancel"
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={handleNew}
              disabled={creating}
              data-testid="templates.new-create"
            >
              {t("templates.manager.create")}
            </Button>
          </div>
        </div>
      </ModalShell>
    </div>
  );
}
