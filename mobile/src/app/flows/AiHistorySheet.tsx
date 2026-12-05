// The phone's conversation-history sheet (myne-md/myne#675, task 13).
//
// Bottom-sheet anatomy mirroring `AiScopeSheet` (fixed scrim + bottom card,
// same radii and tokens): list the roster newest-first, open one, start a new
// chat, and act on one through a row's three-dot trigger.
//
// The row's actions are a SECOND, NESTED bottom sheet (owner, 2026-12-04: "rename
// ve delete kısmı bottom sheet olarak açılmalı inline değil"). They used to be an
// inline panel under the title plus an inline rename field and an inline
// delete-confirm pair, which pushed the list sideways and read as a form that had
// fallen into a row. Rename and delete keep their own panel of that one sheet
// (prompt, then confirm), so a destructive tap never runs on the first touch.
//
// This sheet OWNS no transcript state: rows come in as props, and every
// mutation reports back out (`onOpen`/`onNew`/`onRenamed`/`onDeleted`) so the
// caller stays the single owner of the active conversation. What it owns is
// the list's own loading/error/rename/delete-arm UI state.

import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "../../components/Button";
import { Icon } from "../../components/Icon";
import { SQUARE_ICON_BUTTON } from "../../components/iconButton";
import { useEnterTransition } from "../../components/misc";
import { isRtl } from "../../lib/util";
import { EmptyState } from "@myne/client-core/emptyState";
import { chatsDelete, chatsList, chatsRename, type ConversationListRow } from "../../lib/chats";
import { Sheet } from "../../components";
import { ActionRow, ActionRowSeparator } from "./editor/sheets/ActionRow";
import { formatRelativeTime } from "../../lib/relative-time";

const SCRIM: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: "var(--z-modal)",
  display: "flex",
  flexDirection: "column",
  justifyContent: "flex-end",
  background: "var(--scrim, rgba(0,0,0,0.45))",
};

const SIDEBAR_SCRIM: CSSProperties = {
  ...SCRIM,
  justifyContent: "flex-start",
  flexDirection: "row",
};

/** Full height, one thumb wide, sliding over the conversation. */
const SIDEBAR_CARD: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  width: "min(86%, 340px)",
  height: "100%",
  background: "var(--bg-1)",
  borderInlineEnd: "1px solid var(--line-1)",
  borderTopRightRadius: "var(--radius-3)",
  borderBottomRightRadius: "var(--radius-3)",
  paddingTop: "env(safe-area-inset-top, 0px)",
};

const CARD: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  maxHeight: "88%",
  background: "var(--bg-1)",
  borderTopLeftRadius: "var(--radius-3)",
  borderTopRightRadius: "var(--radius-3)",
  borderTop: "1px solid var(--line-1)",
};

const HEADER: CSSProperties = {
  flex: "none",
  padding: "var(--space-4) var(--space-4) var(--space-2)",
};

const BODY: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: "auto",
  // The header above already paid the card's top inset; an even `space-4` here
  // would double it and leave a gap under the pinned search field.
  padding: "0 var(--space-4) var(--space-4)",
};

const TITLE: CSSProperties = {
  margin: 0,
  fontSize: "var(--text-lg)",
  fontWeight: "var(--weight-semibold)",
  color: "var(--fg-1)",
};

const ROW: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  padding: "var(--space-2) 0",
  borderBottom: "1px solid var(--line-1)",
};

const ROW_TITLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontSize: "var(--text-md)",
  color: "var(--fg-1)",
};

/** A row's title as a button, WITHOUT the browser's button skin (the platform
 *  paints a raw `<button>` as a grey pill, which read as a stuck hover). */
const ROW_TITLE_BUTTON: CSSProperties = {
  ...ROW_TITLE,
  background: "transparent",
  border: "none",
  padding: 0,
  textAlign: "start",
  font: "inherit",
  fontSize: "var(--text-md)",
  color: "var(--fg-1)",
  cursor: "pointer",
};

/** The target glyph, so a row states what the conversation is about. */
const TARGET: CSSProperties = {
  flex: "none",
  display: "inline-flex",
  color: "var(--fg-3)",
};

/** The three-dot trigger: only what the primitive does not already do, which is
 *  the 44px touch floor every tap target here keeps and the width it gives back
 *  to the title. */
const MENU_TRIGGER: CSSProperties = SQUARE_ICON_BUTTON;

/** The list's filter: an icon, a field, and a quiet fill instead of a border. */
const SEARCH_FIELD: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  height: 40,
  paddingInline: "var(--space-3)",
  borderRadius: "var(--radius-2)",
  background: "var(--bg-2)",
  border: "1px solid var(--line-1)",
  marginBottom: "var(--space-3)",
};

const SEARCH_INPUT: CSSProperties = {
  flex: 1,
  minWidth: 0,
  border: "none",
  outline: "none",
  background: "transparent",
  color: "var(--fg-1)",
  fontFamily: "var(--font-sans)",
  // 16: iOS zooms the page when a control under 16px takes focus.
  fontSize: "var(--text-md)",
  height: "100%",
};

const ROW_META: CSSProperties = {
  flex: "none",
  fontSize: "var(--text-sm)",
  color: "var(--fg-3)",
};

export function AiHistorySheet({
  activeId,
  onOpen,
  onNew,
  onDeleted,
  onClose,
  variant = "sheet",
}: {
  /** The open conversation, if any: its row renders active and deleting it
   *  clears the caller's transcript (the desktop delete-own discipline). */
  activeId: string | null;
  /** A row was chosen: the caller reads it, binds it, and closes this sheet. */
  onOpen: (id: string) => void;
  /** New chat: the caller clears its transcript; the next send creates. */
  onNew: () => void;
  /** A row was deleted (after confirm): the caller drops it if it was open. */
  onDeleted: (id: string) => void;
  onClose: () => void;
  /** `sheet` rises from the bottom edge; `sidebar` slides in from the left. */
  variant?: "sheet" | "sidebar";
}) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<ConversationListRow[] | null>(null);
  const [error, setError] = useState(false);
  /** The row whose action sheet is open, and which panel of it (myne-md/myne#848).
   *  One sheet, three panels: the menu, the rename prompt, the delete confirm. */
  const [actionsFor, setActionsFor] = useState<ConversationListRow | null>(null);
  const [panel, setPanel] = useState<"menu" | "rename" | "delete">("menu");
  const [draft, setDraft] = useState("");
  /**
   * The hub's filter (myne-md/myne#771 task 14).
   *
   * Client-side over the roster already in memory, exactly as the desktop hub
   * does it: the catalog is small and a server-side search would be a second
   * answer to a question one answer already covers.
   */
  const [query, setQuery] = useState("");

  async function refresh(): Promise<void> {
    try {
      // Newest first, client-side: the backend orders the same way, and
      // holding the order here keeps the list correct even if a future
      // backend ever stops guaranteeing it (the desktop modal's discipline).
      const list = [...(await chatsList())].sort((a, b) => b.updated_at - a.updated_at);
      setRows(list);
    } catch {
      setError(true);
    }
  }

  useEffect(() => {
    let cancelled = false;
    void chatsList()
      .then((list) => {
        if (!cancelled) {
          setRows([...list].sort((a, b) => b.updated_at - a.updated_at));
        }
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Dialog focus: move into the card on open, return to the opener on close.
  // (No full focus trap: the sheet holds no tabbable loop worth trapping;
  // Escape and scrim-tap are the exits.)
  const cardRef = useRef<HTMLDivElement>(null);
  /** The "before" frame the entrance interpolates from; see `Sheet`. */
  const [shown] = useEnterTransition(cardRef);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    cardRef.current?.focus();
    return () => {
      opener?.focus?.();
    };
  }, []);

  async function commitRename(id: string): Promise<void> {
    const title = draft.trim();
    if (title.length === 0) {
      setActionsFor(null);
      return;
    }
    try {
      await chatsRename(id, title);
      setActionsFor(null);
      await refresh();
    } catch {
      setError(true);
    }
  }

  async function commitDelete(id: string): Promise<void> {
    try {
      await chatsDelete(id);
      setActionsFor(null);
      await refresh();
      onDeleted(id);
    } catch {
      setError(true);
    }
  }

  // What the list is actually showing: the query narrows the roster by title.
  // Computed here rather than inside the render so the "filtered to nothing"
  // branch and the list read the same array — two `.filter()` calls would be two
  // chances for them to disagree about whether there is anything to show.
  //
  // The `All / This note` pair that used to narrow this further is GONE (owner,
  // 2026-12-04: "all ve this note ne işe yarıyor asla anlamadım"). It answered
  // "which conversations am I looking at", a question the row's own anchor glyph
  // already answers per row, and the run's scope — the thing the pair looked
  // like — is stated on the chat screen where it belongs.
  const q = query.trim().toLowerCase();
  const visible = (rows ?? []).filter((r) => q === "" || r.title.toLowerCase().includes(q));

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="ai-history-title"
      data-testid="ai.history-sheet"
      style={{
        ...(variant === "sidebar" ? SIDEBAR_SCRIM : SCRIM),
        // The scrim comes up under the drawer's slide.
        opacity: shown ? 1 : 0,
        transition: "opacity var(--duration-base) var(--ease-standard)",
      }}
      onClick={(e) => {
        // Scrim tap dismisses; taps inside the card must not bubble up to it.
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        style={{
          ...(variant === "sidebar" ? SIDEBAR_CARD : CARD),
          ...(variant === "sidebar"
            ? {
                // `--ease-emphasized` is `SidePanel`'s curve for the same journey.
                transform: shown ? "translateX(0)" : `translateX(${isRtl() ? "100%" : "-100%"})`,
                transition: "transform var(--duration-slow) var(--ease-emphasized)",
              }
            : {}),
        }}
      >
          {/* **Pinned: the title, the two actions and the search field do not
              scroll with the roster** (owner, 2026-12-05: "sidebarda search + close
              kısmı sticky olmalı mobilde"). They were the first children of the
              scroller, so on a long roster the search box and the way out of the
              drawer both left the screen, and the only exit left was pulling the list
              back down. The scrolling region now starts BELOW this header. */}
          <div data-testid="ai.history-header" style={HEADER}>
          {/* Title on the left, the two actions on the right: a full-width primary
              button under a heading started the list a third of the way down. */}
          <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", marginBottom: "var(--space-3)" }}>
            <h2 id="ai-history-title" data-testid="ai.history-title" style={{ ...TITLE, flex: 1, minWidth: 0 }}>
              {t("editor.chrome.rightPanel.aiChat.historyTitle")}
            </h2>
            <Button
              variant="ghost"
              full={false}
              data-testid="ai.history-new-chat"
              aria-label={t("editor.chrome.rightPanel.aiChat.newChat")}
              onClick={() => {
                onNew();
                onClose();
              }}
              data-quiet="true"
              style={SQUARE_ICON_BUTTON}
            >
              <Icon name="plus" size={20} />
            </Button>
            <Button
              variant="ghost"
              full={false}
              data-testid="ai.history-close"
              aria-label={t("common.close")}
              onClick={onClose}
              data-quiet="true"
              style={SQUARE_ICON_BUTTON}
            >
              <Icon name="x" size={20} />
            </Button>
          </div>
          {rows !== null && rows.length > 0 ? (
            // A search FIELD, drawn as one: a bare `<input>` came out as the
            // browser's own white box with no magnifier.
            <div style={SEARCH_FIELD}>
              <Icon name="search" size={16} color="var(--fg-3)" />
              <input
                type="search"
                data-testid="ai.history-search"
                aria-label={t("agent.hub.searchLabel")}
                placeholder={t("agent.hub.searchPlaceholder")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                style={SEARCH_INPUT}
              />
            </div>
          ) : null}
          </div>
          <div style={BODY} data-testid="ai.history-body">
          {/* **`EmptyState`, carrying the hub's copy** (myne-md/myne#867). Three
              states used to render three hand-written sentences here while the
              hub's rail rendered the same three facts in its own words: the two
              surfaces list the same conversations over the same store, so a
              reader who saw both read two vocabularies for one thing. The hub
              owns the copy and this sheet renders it, and the component is the
              app's zero state rather than a second one with the same words.

              `EmptyState` moved to `@myne/client-core` in this same change (it
              was desktop-only while its stylesheet was already shared), which is
              what lets the phone render it. `aiChat.historyError` stays in the
              catalog for the two transcript banners that still render it
              (`ConversationSurface`, mobile `AiChatFlow`); the empty and loading
              keys are the hub's now.

              The glyph is a NODE because each client owns its icon registry: the
              names below are this client's (`alert-triangle`,
              `message-square`), not the desktop's. Loading has no glyph at all,
              which is what "defer to the skeleton convention" looks like when
              the phone has no skeleton for a sheet. */}
          {error ? (
            <EmptyState
              variant="error"
              size="sm"
              glyph={<Icon name="alert-triangle" size={20} />}
              title={t("agent.hub.loadFailed")}
              testId="ai.history-error"
            />
          ) : null}
          {rows === null && !error ? (
            <EmptyState
              variant="loading"
              size="sm"
              title={t("agent.hub.loading")}
              testId="ai.history-loading"
            />
          ) : null}
          {rows !== null && rows.length === 0 ? (
            <EmptyState
              variant="firstRun"
              size="sm"
              glyph={<Icon name="message-square" size={20} />}
              title={t("agent.hub.emptyTitle")}
              body={t("agent.hub.emptyBody")}
              testId="ai.history-empty"
            />
          ) : null}
          {rows !== null && rows.length > 0 && visible.length === 0 ? (
            // **Filtered to nothing is NOT an empty vault** (the distinction the
            // desktop hub draws). It echoes what was typed (`noMatchBody` takes
            // the query) and offers the way back, which this sheet was NOT
            // doing: it rendered the title and dropped the body, so the one
            // sentence naming the fix never reached the phone.
            <EmptyState
              variant="filtered"
              size="sm"
              glyph={<Icon name="message-square" size={20} />}
              title={t("common.nomatches")}
              // The query is echoed by the SENTENCE rather than by the
              // component's own `query` prop, because `noMatchBody` already
              // interpolates it: passing both would print it twice.
              body={t("agent.hub.noMatchBody", { query })}
              action={
                <Button
                  variant="secondary"
                  full={false}
                  data-testid="ai.history-clear-search"
                  onClick={() => setQuery("")}
                >
                  {t("agent.hub.searchClear")}
                </Button>
              }
              testId="ai.history-no-match"
            />
          ) : null}
          {rows !== null && visible.length > 0 ? (
            // **The whole row is a touch target** (myne-md/myne#848), never the
            // control: the CONTROL is the title button inside it, because the row
            // also holds the three-dot trigger, and a `role="button"` on the row
            // would be a control inside a control that swallows the trigger's
            // name. This is `ViewsSheet`'s shape (and the note row's), and the
            // file is exempt in `tests/a11y-tappable.test.tsx::NOT_CONTROLS` with
            // that reason.
            <div data-testid="ai.conversation-list">
              {visible.map((row) => (
                <div
                  key={row.id}
                  data-testid="ai.conversation-row"
                  data-conversation-id={row.id}
                  data-active={row.id === activeId ? "true" : undefined}
                  onClick={() => onOpen(row.id)}
                  style={{
                    ...ROW,
                    // The menu is a child of this row, so the row has to be able
                    // to wrap for it to land BELOW the title line rather than
                    // beside it.
                    flexWrap: "wrap",
                    cursor: "pointer",
                    borderRadius: "var(--radius-1)",
                    paddingInline: "var(--space-2)",
                    // **The ACTIVE row is the marked one** (owner, 2026-12-04):
                    // the open conversation wears an accent wash and a heavier
                    // title, and every other row is plain. The old style tinted
                    // the row a step off the page, which read as a hover state
                    // that had got stuck.
                    background: row.id === activeId ? "var(--accent-soft)" : "transparent",
                  }}
                >
                  {/* What the conversation is about, as a glyph with an
                      accessible name: the same three kinds the desktop hub
                      draws. A conversation carries at most one anchor. */}
                  <span
                    // **`role="img"`** (myne-md/myne#848): an `aria-label` on a
                    // bare span is prohibited and axe drops the name with it,
                    // which is the same fix the desktop twin carries.
                    role="img"
                    aria-label={
                      row.folder !== undefined && row.folder !== ""
                        ? t("agent.hub.targetFolder")
                        : row.note_id !== undefined && row.note_id !== ""
                          ? t("agent.hub.targetNote")
                          : t("agent.hub.targetVault")
                    }
                    data-testid="ai.conversation-target"
                    data-target={
                      row.folder !== undefined && row.folder !== ""
                        ? "folder"
                        : row.note_id !== undefined && row.note_id !== ""
                          ? "note"
                          : "vault"
                    }
                    style={TARGET}
                  >
                    <Icon
                      name={
                        row.folder !== undefined && row.folder !== ""
                          ? "folder"
                          : row.note_id !== undefined && row.note_id !== ""
                            ? "file-text"
                            : "message-square"
                      }
                      size={16}
                    />
                  </span>
                  <button
                    type="button"
                    data-testid="ai.conversation-open"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpen(row.id);
                    }}
                    style={ROW_TITLE_BUTTON}
                  >
                    {row.title}
                  </button>
                  {row.note_id !== undefined && row.note_id !== "" ? (
                    // **The anchored row's chip, kept beside the glyph**
                    // (myne-md/myne#848). The glyph says the KIND for every row;
                    // the chip carries the note id the caller uses to open it,
                    // and it is what the user reads as "about this note" rather
                    // than as "about something".
                    //
                    // **`myne-pill`, not `myne-chiplet`** (myne-md/myne#867).
                    // `chiplet` is a fixed 40x28 COLOUR SWATCH with
                    // `overflow: hidden` (it is the theme swatch), so a text label
                    // inside it was cut off: the row read "On a" where it meant
                    // "On a note".
                    <span
                      className="myne-pill"
                      data-testid="ai.conversation-anchor"
                      data-note-id={row.note_id}
                    >
                      {t("agent.hub.anchorLabel")}
                    </span>
                  ) : null}
                  <span style={ROW_META}>
                    {formatRelativeTime(new Date(row.updated_at))}
                  </span>
                  <Button
                    variant="ghost"
                    full={false}
                    data-testid="ai.conversation-menu"
                    aria-label={t("agent.hub.menu")}
                    aria-expanded={actionsFor?.id === row.id}
                    onClick={(e) => {
                      e.stopPropagation();
                      // The row's actions are a sheet of their own, so the row
                      // never reflows around a menu (owner, 2026-12-04).
                      setPanel("menu");
                      setActionsFor(row);
                    }}
                    data-quiet="true"
                    style={MENU_TRIGGER}
                  >
                    <Icon name="more-horizontal" size={18} />
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {/* The row's actions, as a nested bottom sheet over this one: the menu,
          then the rename prompt, then the delete confirmation. `Sheet` renders
          its own scrim above the history card, and a click inside it does not
          reach the outer scrim (which only dismisses on a click whose TARGET is
          the scrim itself). */}
      {actionsFor !== null && (
        <Sheet
          onClose={() => {
            setActionsFor(null);
            setPanel("menu");
          }}
          padded={panel === "menu"}
        >
          {() =>
            panel === "menu" ? (
              <>
                <div
                  data-testid="ai.conversation-menu-title"
                  style={{ padding: "0 18px 12px", fontSize: 13, fontWeight: 600, color: "var(--fg-2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                >
                  {actionsFor.title}
                </div>
                <ActionRow
                  icon="edit"
                  label={t("common.rename")}
                  testId="ai.conversation-rename"
                  onClick={() => {
                    setDraft(actionsFor.title);
                    setPanel("rename");
                  }}
                />
                <ActionRowSeparator />
                <ActionRow
                  icon="trash"
                  label={t("editor.chrome.rightPanel.aiChat.historyDelete")}
                  testId="ai.conversation-delete"
                  danger
                  groupTop
                  onClick={() => setPanel("delete")}
                />
              </>
            ) : panel === "rename" ? (
              <>
                <div style={{ fontSize: 17, fontWeight: 600, color: "var(--fg-1)", textAlign: "center" }}>
                  {t("common.rename")}
                </div>
                <input
                  data-testid="ai.conversation-rename-input"
                  aria-label={t("common.rename")}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void commitRename(actionsFor.id);
                    if (e.key === "Escape") setPanel("menu");
                  }}
                  autoFocus
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  style={{ marginTop: 14, width: "100%", height: 48, border: "1px solid var(--line-2)", borderRadius: 8, background: "var(--bg-1)", padding: "0 14px", fontFamily: "var(--font-sans)", fontSize: 16, color: "var(--fg-1)", outline: "none", boxSizing: "border-box" }}
                />
                <div style={{ marginTop: 16, display: "flex", flexDirection: "column", gap: 10 }}>
                  <Button
                    variant="primary"
                    data-testid="ai.conversation-rename-confirm"
                    onClick={() => void commitRename(actionsFor.id)}
                  >
                    {t("common.rename")}
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => setPanel("menu")}
                  >
                    {t("common.cancel")}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <div data-testid="ai.conversation-delete-title" style={{ fontSize: 17, fontWeight: 600, color: "var(--fg-1)", textAlign: "center" }}>
                  {t("editor.chrome.rightPanel.aiChat.historyDeleteTitle")}
                </div>
                <div data-testid="ai.conversation-delete-body" style={{ marginTop: 8, fontSize: 14, lineHeight: 1.5, color: "var(--fg-3)", textAlign: "center" }}>
                  {t("editor.chrome.rightPanel.aiChat.historyDeleteBody")}
                </div>
                <div style={{ marginTop: 18, display: "flex", flexDirection: "column", gap: 10 }}>
                  <Button
                    variant="danger"
                    data-testid="ai.conversation-delete-confirm"
                    onClick={() => void commitDelete(actionsFor.id)}
                  >
                    {t("editor.chrome.rightPanel.aiChat.historyDelete")}
                  </Button>
                  <Button
                    variant="secondary"
                    data-testid="ai.conversation-delete-cancel"
                    onClick={() => setPanel("menu")}
                  >
                    {t("common.cancel")}
                  </Button>
                </div>
              </>
            )
          }
        </Sheet>
      )}
    </div>
  );
}
