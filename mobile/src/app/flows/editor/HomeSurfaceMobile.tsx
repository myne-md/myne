import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button, Icon } from "../../../components";
import { usePrefs } from "../../../lib/use-prefs";
import type { MobileHomeCard } from "../../../lib/prefs";
import type { VaultTask } from "../../../lib/tasks";
import { taskDescription } from "@myne/dialect/taskFieldWriter";
import type { SavedView } from "../../../lib/prefs";
import type { NoteEntry } from "./types";

/** The phone/tablet home surface (owner, 2026-11-27 round 2).
 *
 *  The desktop's Home is a grid of cards you arrange in a separate editing mode.
 *  On one column that editing mode is a second screen for something you do twice a
 *  year, so the phone's version is the SAME idea in the shape a hand can hold: a
 *  vertical stack of cards, each one a door, in the order the SYNCED arrangement
 *  names (`prefs.home_cards`, myne-md/myne#1074). There is no customize sheet and
 *  no device-local copy: the board you arranged on a computer is the board you
 *  get here, and re-arranging needs a pointer.
 *
 *  **Why every card carries real data.** The owner's reading of the desktop
 *  surface was "customize edilemez, çok restricted" — a screen of empty
 *  placeholders teaches nothing. Each card here is fed by data this client
 *  already has: the note list, the vault task index, starred notes, saved views.
 *  A card with nothing to say says so in one line and offers the action that
 *  fixes it, rather than pretending the feature is missing. */

/**
 * What an unarranged vault gets on a phone.
 *
 * The same kinds the desktop's default board leads with, minus the ones that need
 * a pointer (drag-to-resize) or a surface this client does not have. It is a
 * FALLBACK, not a second layout: the moment `prefs.home_cards` is written, this
 * list stops being consulted.
 */
const MOBILE_DEFAULT_ORDER: readonly string[] = [
  "quick-capture",
  "recent-notes",
  "todays-tasks",
  "calendar-agenda",
  "favorites",
  "saved-views",
  "writing-stats",
];

export interface HomeSurfaceProps {
  notes: readonly NoteEntry[];
  tasks: readonly VaultTask[];
  favouriteNotes: readonly NoteEntry[];
  views: readonly SavedView[];
  folderCount: number;
  onOpenNote: (id: string) => void;
  onNewNote: () => void;
  onNewDrawing: () => void;
  onOpenToday: () => void;
  onOpenTasks: () => void;
  onOpenViews: () => void;
  onOpenView: (view: SavedView) => void;
  onOpenAllNotes: () => void;
}

function HomeCardShell({ title, icon, children, action }: { title: string; icon: ReactNode; children: ReactNode; action?: ReactNode }) {
  return (
    <section
      style={{
        border: "1px solid var(--line-1)",
        borderRadius: 16,
        background: "var(--bg-2)",
        padding: "14px 16px 16px",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
        <span style={{ display: "flex", color: "var(--fg-3)", flex: "none" }}>{icon}</span>
        <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, letterSpacing: "0.02em", color: "var(--fg-2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {title}
        </span>
        {action}
      </div>
      {children}
    </section>
  );
}

// Rows render through the shared `Button` so press, focus and disabled states
// come from `.myne-btn`; the geometry it supplies is the 48/52pt action button,
// so each row overrides it back to a list row here instead of at the call sites.
const rowStyle = {
  display: "flex",
  alignItems: "center",
  justifyContent: "flex-start",
  gap: 10,
  width: "100%",
  minHeight: 0,
  height: "auto",
  border: "none",
  background: "transparent",
  color: "var(--fg-1)",
  fontFamily: "var(--font-sans)",
  fontSize: 15,
  fontWeight: "var(--weight-regular)",
  textAlign: "start" as const,
  padding: "7px 0",
  cursor: "pointer",
  minWidth: 0,
};

const emptyLine = { fontSize: 14, color: "var(--fg-3)", lineHeight: 1.5, margin: 0 };

const gi = { fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };

export function HomeSurfaceMobile({
  notes,
  tasks,
  favouriteNotes,
  views,
  folderCount,
  onOpenNote,
  onNewNote,
  onNewDrawing,
  onOpenToday,
  onOpenTasks,
  onOpenViews,
  onOpenView,
  onOpenAllNotes,
}: HomeSurfaceProps) {
  const { t } = useTranslation();
  const { prefs } = usePrefs();

  const recent = notes.slice(0, 4);
  const openTasks = tasks.filter((task) => !task.completed);
  const dueSoon = openTasks.filter((task) => task.due != null).slice(0, 4);

  const cards: Record<string, { title: string; icon: ReactNode; body: ReactNode }> = {
    "quick-capture": {
      title: t("notes.home.cards.quickCapture"),
      icon: (
        <svg width="17" height="17" viewBox="0 0 24 24"><path d="M12 20h9" {...gi} /><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z" {...gi} /></svg>
      ),
      body: (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Button
            variant="primary"
            full={false}
            onClick={onNewNote}
            style={{ height: 40, minHeight: 40, border: "none", borderRadius: 10, padding: "0 14px", fontSize: 15, fontWeight: 600, gap: 6 }}
          >
            <Icon name="plus" size={16} color="var(--accent-on)" strokeWidth={2.2} />
            {t("common.newnote")}
          </Button>
          <Button
            variant="ghost"
            full={false}
            onClick={onNewDrawing}
            style={{ height: 40, minHeight: 40, border: "1px solid var(--line-2)", borderRadius: 10, padding: "0 12px", fontSize: 15, fontWeight: 600, color: "var(--fg-2)", gap: 6 }}
          >
            {t("notes.newTab.createDrawing")}
          </Button>
          <Button
            variant="ghost"
            full={false}
            onClick={onOpenToday}
            style={{ height: 40, minHeight: 40, border: "1px solid var(--line-2)", borderRadius: 10, padding: "0 12px", fontSize: 15, fontWeight: 600, color: "var(--fg-2)", gap: 6 }}
          >
            {t("editor.nav.openToday")}
          </Button>
        </div>
      ),
    },
    "recent-notes": {
      title: t("notes.home.cards.recentNotes"),
      icon: <Icon name="file-text" size={17} color="var(--fg-3)" strokeWidth={1.7} />,
      body:
        recent.length === 0 ? (
          <p style={emptyLine}>{t("notes.home.cards.recentEmpty")}</p>
        ) : (
          <div>
            {recent.map((note) => (
              <Button key={note.id} type="button" variant="ghost" full={false} onClick={() => onOpenNote(note.id)} style={rowStyle}>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {note.title || t("common.untitled")}
                </span>
                <Icon name="chevron-right" size={15} color="var(--line-3)" strokeWidth={2} flip />
              </Button>
            ))}
          </div>
        ),
    },
    "todays-tasks": {
      title: t("notes.home.cards.todaysTasks"),
      icon: <Icon name="check" size={17} color="var(--fg-3)" strokeWidth={2} />,
      body: openTasks.length === 0 ? (
        <p style={emptyLine}>{t("notes.home.cards.tasksEmpty")}</p>
      ) : (
        <div>
          {openTasks.slice(0, 4).map((task) => (
            <Button key={`${task.noteId}-${task.lineIndex}`} type="button" variant="ghost" full={false} onClick={onOpenTasks} style={rowStyle}>
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {task.lineIndex === null ? (task.noteTitle ?? "") : taskDescription(task.rawLine)}
              </span>
            </Button>
          ))}
          <Button
            type="button"
            variant="ghost"
            full={false}
            onClick={onOpenTasks}
            style={{ ...rowStyle, color: "var(--accent)", fontSize: 14, fontWeight: 600, paddingTop: 4 }}
          >
            {t("notes.home.cards.openTaskList")}
          </Button>
        </div>
      ),
    },
    "calendar-agenda": {
      title: t("notes.home.cards.comingUp"),
      icon: <Icon name="clock" size={17} color="var(--fg-3)" strokeWidth={1.7} />,
      body:
        dueSoon.length === 0 ? (
          <p style={emptyLine}>{t("notes.home.cards.comingUpEmpty")}</p>
        ) : (
          <div>
            {dueSoon.map((task) => (
              <Button key={`${task.noteId}-${task.lineIndex}`} type="button" variant="ghost" full={false} onClick={onOpenTasks} style={rowStyle}>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{task.lineIndex === null ? (task.noteTitle ?? "") : taskDescription(task.rawLine)}</span>
                <span style={{ flex: "none", fontSize: 12, color: "var(--fg-3)" }}>{task.due}</span>
              </Button>
            ))}
          </div>
        ),
    },
    favorites: {
      title: t("notes.home.cards.favourites"),
      icon: <Icon name="star" size={17} color="var(--fg-3)" strokeWidth={1.7} />,
      body:
        favouriteNotes.length === 0 ? (
          <p style={emptyLine}>{t("notes.home.cards.favouritesEmpty")}</p>
        ) : (
          <div>
            {favouriteNotes.slice(0, 4).map((note) => (
              <Button key={note.id} type="button" variant="ghost" full={false} onClick={() => onOpenNote(note.id)} style={rowStyle}>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {note.title || t("common.untitled")}
                </span>
              </Button>
            ))}
          </div>
        ),
    },
    "saved-views": {
      title: t("notes.home.cards.savedViews"),
      icon: <Icon name="columns-2" size={17} color="var(--fg-3)" strokeWidth={1.7} />,
      body:
        views.length === 0 ? (
          <p style={emptyLine}>{t("notes.home.cards.viewsEmpty")}</p>
        ) : (
          <div>
            {views.slice(0, 4).map((view) => (
              <Button key={view.name} type="button" variant="ghost" full={false} onClick={() => onOpenView(view)} style={rowStyle}>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{view.name}</span>
              </Button>
            ))}
            <Button type="button" variant="ghost" full={false} onClick={onOpenViews} style={{ ...rowStyle, color: "var(--accent)", fontSize: 14, fontWeight: 600, paddingTop: 4 }}>
              {t("notes.home.cards.manageViews")}
            </Button>
          </div>
        ),
    },
    "writing-stats": {
      title: t("notes.home.cards.writing"),
      icon: <Icon name="edit" size={17} color="var(--fg-3)" strokeWidth={1.7} />,
      body: (
        <div style={{ display: "flex", gap: 18 }}>
          <div>
            <div style={{ fontSize: 22, fontWeight: 700, color: "var(--fg-1)" }}>{notes.length}</div>
            <div style={{ fontSize: 12, color: "var(--fg-3)" }}>{t("notes.home.cards.noteCount")}</div>
          </div>
          <div>
            <div style={{ fontSize: 22, fontWeight: 700, color: "var(--fg-1)" }}>{folderCount}</div>
            <div style={{ fontSize: 12, color: "var(--fg-3)" }}>{t("notes.home.cards.folderCount")}</div>
          </div>
          <div>
            <div style={{ fontSize: 22, fontWeight: 700, color: "var(--fg-1)" }}>{openTasks.length}</div>
            <div style={{ fontSize: 12, color: "var(--fg-3)" }}>{t("notes.home.cards.openTaskCount")}</div>
          </div>
        </div>
      ),
    },
  };

  /**
   * The synced arrangement, narrowed to what this client can draw.
   *
   * **One layout, every surface** (owner, 2026-11-27): the board the user arranged
   * on a computer is the board they get on the iPad and the phone, in the same
   * order. The phone renders the kinds it has bodies for and SKIPS the rest rather
   * than drawing a box it cannot fill, so a widget added on desktop does not turn
   * into an empty card here. It never writes the field: re-arranging needs a
   * pointer, and the desktop owns that.
   */
  const stored = prefs.home_cards;
  const ordered = (stored ?? MOBILE_DEFAULT_ORDER.map((kind) => ({ id: kind, kind, span: 1 })))
    .filter((card: MobileHomeCard) => cards[card.kind] !== undefined)
    .map((card: MobileHomeCard) => card.kind);

  return (
    // The column caps its width on a tablet: a card 900pt wide with one sentence
    // in it reads as a layout that lost its content, and the desktop's own home
    // has the same measure discipline.
    <div data-testid="home.surface-mobile" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", width: "100%", maxWidth: 720, margin: "0 auto" }}>

      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          // The last card must clear the docked tab bar, which sits OVER this
          // scroll area (`z-index: --z-dropdown + 1`): without the bottom inset
          // the final card scrolled under it and could not be reached.
          padding: "0 20px calc(24px + env(safe-area-inset-bottom, 0px))",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        {ordered.map((kind, index) => (
          <HomeCardShell key={`${kind}-${index}`} title={cards[kind]!.title} icon={cards[kind]!.icon}>
            {cards[kind]!.body}
          </HomeCardShell>
        ))}
        {notes.length === 0 && (
          <Button type="button" variant="ghost" full={false} onClick={onOpenAllNotes} style={{ ...rowStyle, color: "var(--accent)", justifyContent: "center", minHeight: 44 }}>
            {t("common.allnotes")}
          </Button>
        )}
      </div>

    </div>
  );
}
