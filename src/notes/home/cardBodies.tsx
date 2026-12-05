// The home surface's widget bodies (myne-md/myne#1074).
//
// ── The one rule ────────────────────────────────────────────────────────────
// **A widget never owns its data.** Every body here reads the module that already
// answers its question and renders a bounded summary plus one way deeper. A widget
// with its own query is a second answer, and the two drift the first time only one
// of them is touched.
//
// ── Density is the design ───────────────────────────────────────────────────
// A widget is scanned, not read: no sentence explaining what it is, no footer
// button repeating the header, and an empty state no longer than its fact.

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Checkbox } from "../../components/primitives/Checkbox";
import { Icon } from "../../components/primitives/Icon";
import { IconButton } from "../../components/primitives/IconButton";
import { Input } from "../../components/primitives/Input";
import { Skeleton } from "../../components/primitives/Skeleton";
import { Tooltip } from "../../components/primitives/Tooltip";
import { AttachmentThumbnail } from "../../components/attachments/AttachmentThumbnail";
import {
  attachmentUnusedList,
  catalogList,
  type CatalogEntry,
} from "../../lib/attachments";
import { chatsList, type ConversationListRow } from "../../lib/chats";
import { seedComposer } from "../ai/composerSeed";
import { syncStatusView } from "../../lib/sync-status-view";
import { usePrefs } from "../../hooks/usePrefs";
import { HOME_CARD_OPTION_VALUE_MAX_BYTES } from "./homeCards";
import { useSyncStatus } from "../../hooks/useSyncStatus";
import { useLiveCalendarEvents } from "../../hooks/useLiveCalendarEvents";
import { liveCache, useSelectedNoteOptional } from "../sidebarState";
import { toggleTaskSwallowingRefusal } from "../toggleTask";
import { useLiveVaultTasks, type VaultTask } from "../taskIndex";
import { useLocalToday } from "../useLocalToday";
import { dateTimeDisplay } from "../../lib/datetimeFormat";
import { taskText, todaysTasks } from "./todaysTasks";
import { useWorkspace } from "../workspaceContext";
import { createNote } from "../createNote";
import { recentNoteIds } from "../recentNotes";
import type { HomeCard } from "../../lib/prefs";

import { useHomeLayout } from "./HomeLayoutContext";
import { useGraphStage } from "./graphPreview";
import { showAttachmentLightbox } from "../../editor/attachments/lightbox";
import { attachmentUrl } from "../attachmentRef";
import { kindOf } from "../../components/attachments/format";

// The graph's own canvas, loaded on demand: it carries d3 and the layout worker,
// and a board that is never scrolled this far should not pay for them.
const GraphCanvas = lazy(() => import("../components/GraphCanvas"));

/** How many rows a widget shows before it stops being a summary. */
const MAX_ROWS = 5;

/** What one widget contributes to the surface. */
export interface HomeCardDef {
  /** The body: everything under the widget's header. */
  Body: (props: { card: HomeCard }) => ReactElement;
  /** The header's trailing control, for a widget with somewhere deeper to go: in
   *  the header, not in a footer button under the content. */
  HeaderAction?: (props: { card: HomeCard }) => ReactElement | null;
}

/**
 * A row: the label, and optionally what it is, in the app's voice.
 *
 * Not a ghost button: that variant carries a permanent fill, so a column of rows
 * read as a column of hovered boxes (owner, 2026-12-02). The wash is the row's
 * own, on `:hover` only. The label is the button and the row is the band.
 */
function Row({
  label,
  note,
  onClick,
  testId,
  leading,
}: {
  label: string;
  note?: string;
  onClick?: () => void;
  testId?: string;
  leading?: ReactNode;
}) {
  return (
    <div className="myne-home__row" data-clickable={onClick === undefined ? undefined : "true"}>
      {leading}
      {onClick === undefined ? (
        <span className="myne-home__row-label">{label}</span>
      ) : (
        <button
          type="button"
          className="myne-home__row-label"
          onClick={onClick}
          data-testid={testId}
        >
          {label}
        </button>
      )}
      {note !== undefined && <span className="myne-home__note">{note}</span>}
    </div>
  );
}

/**
 * One task: a box you can tick, the sentence, and when it is due. The box is what
 * makes it a task list; it writes through the same toggle the Tasks screen uses.
 */
function TaskRow({ task }: { task: VaultTask }) {
  const ws = useWorkspace();
  const text = taskText(task);
  return (
    <div
      className="myne-home__row"
      data-clickable="true"
      data-done={task.completed ? "true" : undefined}
      data-testid={`home.card.task.${task.noteId}.${task.lineIndex ?? "note"}`}
    >
      <Checkbox
        checked={task.completed}
        onChange={() => void toggleTaskSwallowingRefusal(task, ws.flushAll)}
        ariaLabel={text}
      />
      <button type="button" className="myne-home__row-label" onClick={() => ws.openInFocused(task.noteId)}>
        {text}
      </button>
      {task.due !== undefined && <span className="myne-home__note">{task.due}</span>}
    </div>
  );
}


/** One factual line: what the widget would show, or how little there is. */
function Empty({ text }: { text: string }) {
  return (
    <div style={{ fontSize: "var(--text-sm)", color: "var(--fg-3)", lineHeight: 1.5 }}>{text}</div>
  );
}

/** Rows are on their way: draw their shape rather than an "empty" that lies. */
function RowsSkeleton({ lines }: { lines: number }) {
  return <Skeleton lines={lines} testId="home.card.loading" />;
}

/** A number and its noun: the shape most of the state widgets reduce to. */
function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div style={{ display: "flex", alignItems: "baseline", gap: "var(--space-2)" }}>
      <span
        style={{
          fontFamily: "var(--font-sans)",
          fontSize: "var(--text-lg)",
          fontWeight: "var(--weight-semibold)" as unknown as number,
          color: "var(--fg-1)",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {value}
      </span>
      <span style={{ fontSize: "var(--text-xs)", color: "var(--fg-3)" }}>{label}</span>
    </div>
  );
}

/** Byte size, in the units a person thinks in. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** Titles, the live note count and whether the cache answered: an empty title map
 *  is not an unloaded one, because untitled notes carry no `title:`. */
function useTitles(): { titles: ReadonlyMap<string, string>; notes: number; ready: boolean } {
  const ctx = useSelectedNoteOptional();
  const { prefs } = usePrefs();
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    if (ctx === null) return;
    const next = new Map<string, string>();
    for (const [id, record] of ctx.cache) {
      if (record.title !== null && record.title !== undefined) next.set(id, record.title);
    }
    setTitles(next);
  }, [ctx]);
  // The live working set, not the title map: trashed, archived and template rows
  // are not note counts.
  const notes = ctx === null ? 0 : liveCache(ctx.cache, prefs.archived_folders ?? []).size;
  // No context at all (a story host, a plain surface) is ready: it will never fill.
  return { titles, notes, ready: ctx === null || ctx.cache.size > 0 };
}

/**
 * A read that ends in an answer, a refusal, or nothing yet. "Nothing there" and
 * "the vault would not tell us" are different facts: a membership-bearing vault
 * refuses the unused list outright, and "0 files" would state what it declined.
 */
type CatalogRead =
  | { kind: "loading" }
  | { kind: "rows"; rows: readonly CatalogEntry[] }
  | { kind: "refused" };

/** One read of a catalog command, once per mount, as a three-way state. */
function useCatalogRead(list: () => Promise<readonly CatalogEntry[]>): CatalogRead {
  const [read, setRead] = useState<CatalogRead>({ kind: "loading" });
  useEffect(() => {
    let cancelled = false;
    void list()
      .then((entries) => {
        if (!cancelled) setRead({ kind: "rows", rows: entries });
      })
      .catch(() => {
        if (!cancelled) setRead({ kind: "refused" });
      });
    return () => {
      cancelled = true;
    };
  }, [list]);
  return read;
}

/** The attachment catalog, the command the library uses. */
function useCatalog(): CatalogRead {
  return useCatalogRead(catalogList);
}

/** Draw a catalog-backed body, or the line that says which non-answer it is. */
function CatalogBody({
  read,
  children,
}: {
  read: CatalogRead;
  children: (rows: readonly CatalogEntry[]) => ReactElement;
}) {
  const { t } = useTranslation();
  // A skeleton rather than the word "Loading": the rows arrive into an outline
  // instead of pushing the widgets below them down the page.
  if (read.kind === "loading") return <RowsSkeleton lines={3} />;
  // A membership-bearing or `NTV6` vault refuses these reads by design, and
  // "nothing here" is then a claim the host declined to make.
  if (read.kind === "refused") return <Empty text={t("notes.home.cards.unavailable")} />;
  return children(read.rows);
}

// ── Capture ─────────────────────────────────────────────────────────────────

/**
 * The chat bar as the centred composer (owner, 2026-12-02): widest field in the
 * widget, Enter sends, past conversations as plain rows underneath.
 *
 * It seeds the composer rather than sending: the composer owns the consent gates,
 * and a widget that sent on its own would be a second path around them.
 */
function StartChatBody({ card }: { card: HomeCard }) {
  void card;
  const { t } = useTranslation();
  const ws = useWorkspace();
  const [text, setText] = useState("");
  const [recent, setRecent] = useState<readonly ConversationListRow[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void chatsList()
      .then((rows) => {
        if (!cancelled) setRecent([...rows].sort((a, b) => b.updated_at - a.updated_at).slice(0, 4));
      })
      .catch(() => {
        if (!cancelled) setRecent([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const start = useCallback(() => {
    const prompt = text.trim();
    if (prompt === "") {
      ws.openAgent();
      return;
    }
    ws.openAgent();
    // The composer picks this up on mount and clears it, so a later visit to the
    // agent surface does not resurrect a prompt the user already spent.
    seedComposer(prompt);
    setText("");
  }, [text, ws]);

  return (
    <>
      <form
        className="myne-home__composer"
        onSubmit={(event) => {
          event.preventDefault();
          start();
        }}
      >
        <span className="myne-home__composer-field">
          <span style={{ display: "flex", color: "var(--fg-3)", flexShrink: 0 }}>
            <Icon name="bot" size={16} />
          </span>
          <Input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={t("notes.home.cards.startChatPlaceholder")}
            aria-label={t("notes.home.cards.startChatPlaceholder")}
            data-testid="home.card.start-chat.input"
            style={{ flex: 1, minWidth: 0, border: "none", background: "transparent" }}
          />
          {/* A glyph, quiet until there is something to send. */}
          <button
            type="submit"
            className="myne-home__send"
            data-ready={text.trim() === "" ? undefined : "true"}
            disabled={text.trim() === ""}
            aria-label={t("notes.home.cards.startChatGo")}
            data-testid="home.card.start-chat.go"
          >
            <Icon name="arrow-right" size={15} />
          </button>
        </span>
      </form>
      {recent === null ? (
        <RowsSkeleton lines={2} />
      ) : recent.length === 0 ? null : (
        <div style={{ marginTop: "var(--space-2)" }}>
          <div
            style={{
              fontSize: "var(--text-xs)",
              color: "var(--fg-3)",
              marginBottom: "var(--space-1)",
            }}
          >
            {t("notes.home.cards.recentChats")}
          </div>
          {recent.map((row) => (
            <Row
              key={row.id}
              label={row.title}
              note={relativeDay(row.updated_at, t)}
              onClick={() => ws.openAgent()}
              testId={`home.card.start-chat.row.${row.id}`}
            />
          ))}
        </div>
      )}
    </>
  );
}

/** "today" / "yesterday" / a date. The stamp is Unix MILLISECONDS
 *  (`now_unix_millis`); scaling it again dated every row in the year 58868. */
function relativeDay(millis: number, t: (key: string) => string): string {
  const then = new Date(millis);
  const now = new Date();
  const day = 24 * 60 * 60 * 1000;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfThen = new Date(then.getFullYear(), then.getMonth(), then.getDate()).getTime();
  const diff = Math.round((startOfToday - startOfThen) / day);
  if (diff === 0) return t("notes.home.cards.today");
  if (diff === 1) return t("notes.home.cards.yesterday");
  return then.toLocaleDateString();
}

/**
 * Quick capture: one line becomes a note.
 *
 * It creates through `createNote` with the typed line as the STARTING TITLE, which
 * is the same helper "+ New note" calls, so the note this makes is
 * indistinguishable from one made anywhere else.
 */
function QuickCaptureBody({ card }: { card: HomeCard }) {
  void card;
  const { t } = useTranslation();
  const ws = useWorkspace();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);

  const capture = useCallback(() => {
    const title = text.trim();
    if (title === "" || busy) return;
    setBusy(true);
    void createNote(null, title)
      .then((id) => {
        setText("");
        ws.openInFocused(id);
      })
      .finally(() => setBusy(false));
  }, [busy, text, ws]);

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        capture();
      }}
      className="myne-home__field"
    >
      {/* A line on the page: glyph, field, Enter. The "Capture" button said what
          the placeholder already says. */}
      <span style={{ display: "flex", color: "var(--fg-3)", flexShrink: 0 }}>
        <Icon name="plus" size={14} />
      </span>
      <Input
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={t("notes.home.cards.quickCapturePlaceholder")}
        aria-label={t("notes.home.cards.quickCapturePlaceholder")}
        data-testid="home.card.quick-capture.input"
        style={{ flex: 1, minWidth: 0, border: "none", background: "transparent" }}
      />
    </form>
  );
}

/**
 * The markdown block: a line, a quote, a reminder. Plain text in the card's own
 * `options.markdown` (encrypted, synced, bounded at 1 KiB), so a block is editable
 * without a second write path into the vault.
 */
function MarkdownBody({ card }: { card: HomeCard }) {
  const { t } = useTranslation();
  const { setOptions } = useHomeLayout();
  const stored = card.options?.markdown ?? "";
  const [draft, setDraft] = useState(stored);
  const [editing, setEditing] = useState(false);

  // The value dispatched and not yet echoed back: while it is set, `stored` is an
  // OLDER write, so adopting it would put older text in the textarea.
  const awaiting = useRef<string | null>(null);

  const dispatch = useCallback(
    (value: string) => {
      // Folded BEFORE it is sent and before it is remembered: the codec normalises
      // every string to NFC, so a sentinel holding the decomposed form would never
      // meet its own echo and the sync would stay latched.
      const folded = value.normalize("NFC");
      awaiting.current = folded;
      setOptions(card.id, { markdown: folded });
    },
    [card.id, setOptions],
  );

  useEffect(() => {
    if (awaiting.current !== null) {
      // Landed: the loop closes and later external changes are adopted again.
      if (stored === awaiting.current) awaiting.current = null;
      return;
    }
    if (editing || stored === draft) return;
    setDraft(stored);
    // `editing` is NOT a dependency: on the editing-to-view edge the save has
    // only been dispatched, so `stored` still holds the previous value and
    // re-running there would reset the draft to it.
  }, [draft, editing, stored]);

  // The codec's bound, checked HERE because the host refuses the whole batch for
  // one oversized value: committing and letting the write fail would discard the
  // text the user just typed without saying which block was too long.
  const bytes = new TextEncoder().encode(draft).length;
  const overLimit = bytes > HOME_CARD_OPTION_VALUE_MAX_BYTES;

  const commit = useCallback(() => {
    if (overLimit) return;
    setEditing(false);
    if (draft.normalize("NFC") === stored) return;
    dispatch(draft);
  }, [dispatch, draft, overLimit, stored]);

  // Saved while typing, not only on blur: the leaving paths drop the slot before
  // the surface unmounts, so a cleanup-started write is refused.
  useEffect(() => {
    if (!editing || draft.normalize("NFC") === stored || overLimit) return;
    const timer = setTimeout(() => dispatch(draft), 500);
    return () => clearTimeout(timer);
  }, [dispatch, draft, editing, overLimit, stored]);

  const commitRef = useRef(commit);
  commitRef.current = commit;
  useEffect(() => () => commitRef.current(), []);

  if (!editing) {
    return (
      <button
        type="button"
        className="myne-home__quote"
        data-empty={stored === "" ? "true" : undefined}
        onClick={() => setEditing(true)}
        data-testid="home.card.markdown.view"
      >
        {stored === "" ? t("notes.home.cards.markdownPlaceholder") : stored}
      </button>
    );
  }

  return (
    <div>
      <textarea
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        autoFocus
        rows={Math.max(1, draft.split("\n").length)}
        placeholder={t("notes.home.cards.markdownPlaceholder")}
        aria-label={t("notes.home.cards.markdown")}
        aria-describedby={overLimit ? "home.card.markdown.limit" : undefined}
        data-testid="home.card.markdown.input"
        data-over-limit={overLimit ? "true" : undefined}
        className="myne-home__quote-input"
      />
      {overLimit && (
        <div
          id="home.card.markdown.limit"
          role="status"
          data-testid="home.card.markdown.over-limit"
          style={{ marginTop: "var(--space-1)", fontSize: "var(--text-xs)", color: "var(--fg-2)" }}
        >
          {t("notes.home.cards.markdownTooLong", {
            bytes,
            max: HOME_CARD_OPTION_VALUE_MAX_BYTES,
          })}
        </div>
      )}
    </div>
  );
}

function TemplatesBody({ card }: { card: HomeCard }) {
  void card;
  const { t } = useTranslation();
  const ws = useWorkspace();
  return (
    <Row
      label={t("notes.home.cards.templatesAction")}
      onClick={() => ws.openTemplates()}
      testId="home.card.templates.open"
    />
  );
}

// ── Navigate ────────────────────────────────────────────────────────────────

/** Note ids as rows: the shape recent notes and favorites both draw. */
function NoteRows({ ids }: { ids: readonly string[] }) {
  const { t } = useTranslation();
  const ws = useWorkspace();
  const { titles, ready } = useTitles();
  // Titles resolve a tick after mount; drawing "Untitled" first is a pop-in, and
  // the outline keeps the rows from changing height when the names land.
  if (!ready) return <RowsSkeleton lines={Math.min(ids.length, MAX_ROWS)} />;
  return (
    <>
      {ids.map((id) => (
        <Row
          key={id}
          label={titles.get(id) ?? t("common.untitled")}
          onClick={() => ws.openInFocused(id)}
          testId={`home.card.row.${id}`}
        />
      ))}
    </>
  );
}

function RecentNotesBody({ card }: { card: HomeCard }) {
  void card;
  const { t } = useTranslation();
  const ids = recentNoteIds().slice(0, MAX_ROWS);
  if (ids.length === 0) return <Empty text={t("notes.home.cards.recentNotesEmpty")} />;
  return <NoteRows ids={ids} />;
}

function FavoritesBody({ card }: { card: HomeCard }) {
  void card;
  const { t } = useTranslation();
  const { prefs } = usePrefs();
  const ids = prefs.favorites.slice(0, MAX_ROWS);
  if (ids.length === 0) return <Empty text={t("notes.home.cards.favoritesEmpty")} />;
  return <NoteRows ids={ids} />;
}

function SavedViewsBody({ card }: { card: HomeCard }) {
  void card;
  const { t } = useTranslation();
  const ws = useWorkspace();
  const { prefs } = usePrefs();
  const views = prefs.saved_views.slice(0, MAX_ROWS);
  if (views.length === 0) return <Empty text={t("notes.home.cards.savedViewsEmpty")} />;
  return (
    <>
      {views.map((view) => (
        <Row key={view.id} label={view.name} onClick={() => ws.openView(view.id)} />
      ))}
    </>
  );
}

function FoldersBody({ card }: { card: HomeCard }) {
  void card;
  return <CatalogBody read={useCatalog()}>{(rows) => <FolderRows rows={rows} />}</CatalogBody>;
}

function FolderRows({ rows }: { rows: readonly CatalogEntry[] }) {
  const { t } = useTranslation();
  const ws = useWorkspace();
  // A folder is one namespace for typed notes and imported files, so the widget
  // counts what each folder holds rather than inventing a second grouping
  // (myne-md/myne#1075).
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.folder === "") continue;
    counts.set(row.folder, (counts.get(row.folder) ?? 0) + 1);
  }
  const folders = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_ROWS);
  if (folders.length === 0) return <Empty text={t("notes.home.cards.referenceSetsEmpty")} />;
  return (
    <>
      {folders.map(([folder, count]) => (
        <Row
          key={folder}
          label={folder.replace(/\/$/, "")}
          note={t("notes.home.cards.fileCount", { count })}
          onClick={() => ws.openAttachments()}
        />
      ))}
    </>
  );
}

function GraphBody({ card }: { card: HomeCard }) {
  void card;
  const { t } = useTranslation();
  const ws = useWorkspace();
  const stage = useGraphStage();
  if (stage === null) {
    return <Skeleton style={{ height: 220 }} testId="home.card.graph.loading" />;
  }
  const notes = stage.model.nodes.filter((node) => node.kind !== "tag").length;
  if (notes === 0) return <Empty text={t("notes.home.cards.graphHint")} />;
  return (
    <>
      {/* The graph pane's own renderer, at board size, with the pane's colours. A
          click opens the pane, where the camera and the filters live. */}
      <div className="myne-home__graph">
        <Suspense fallback={<Skeleton style={{ height: 220 }} />}>
          <GraphCanvas
            model={stage.model}
            nodeColors={stage.colors}
            ariaLabel={t("notes.home.cards.graphLabel", { count: notes })}
            onNodeClick={() => ws.openGraph()}
            nodeSize={ws.graphSettings.nodeSize}
            nodeSizeStrength={ws.graphSettings.nodeSizeStrength}
            lineThickness={ws.graphSettings.lineThickness}
            forceCenterStrength={ws.graphSettings.forceCenterStrength}
            forceRepelStrength={ws.graphSettings.forceRepelStrength}
            forceLinkStrength={ws.graphSettings.forceLinkStrength}
            forceLinkDistance={ws.graphSettings.forceLinkDistance}
          />
        </Suspense>
      </div>
      <div style={{ fontSize: "var(--text-xs)", color: "var(--fg-3)" }}>
        {t("notes.home.cards.graphCount", { count: notes })}
      </div>
    </>
  );
}

// ── Time ────────────────────────────────────────────────────────────────────

function TodaysTasksBody({ card }: { card: HomeCard }) {
  void card;
  const { t } = useTranslation();
  const tasks = useLiveVaultTasks();
  // The hook, not `todayLocal(new Date())`: the surface can stay open across midnight.
  const today = useLocalToday(dateTimeDisplay().timeZone);
  // The shared predicates, composed: due today plus already late (see
  // `todaysTasks`), never a second reading of the task index.
  const open = useMemo(() => todaysTasks(tasks, today), [tasks, today]);
  if (open.length === 0) return <Empty text={t("notes.home.cards.todaysTasksEmpty")} />;
  return (
    <>
      {open.slice(0, MAX_ROWS).map((task) => (
        <TaskRow key={`${task.noteId}:${task.lineIndex ?? "note"}`} task={task} />
      ))}
    </>
  );
}

function CalendarAgendaBody({ card }: { card: HomeCard }) {
  void card;
  const { t } = useTranslation();
  const ws = useWorkspace();
  const { titles, ready } = useTitles();
  // An occurrence carries its note and start, not a title: titles live in the
  // cache, the same place a tab label reads them.
  const events = useLiveCalendarEvents(7).slice(0, MAX_ROWS);
  if (events.length === 0) return <Empty text={t("notes.home.cards.calendarAgendaEmpty")} />;
  if (!ready) return <RowsSkeleton lines={events.length} />;
  return (
    <>
      {events.map((event) => (
        <Row
          key={`${event.noteId}:${event.start}`}
          label={titles.get(event.noteId) ?? t("common.untitled")}
          note={event.start.slice(0, 10)}
          onClick={() => ws.openInFocused(event.noteId)}
        />
      ))}
    </>
  );
}

// ── Files: previews, not filenames ──────────────────────────────────────────

function FilesPreviewBody({ card }: { card: HomeCard }) {
  void card;
  return <CatalogBody read={useCatalog()}>{(rows) => <FileThumbnails rows={rows} />}</CatalogBody>;
}

function FileThumbnails({ rows }: { rows: readonly CatalogEntry[] }) {
  const { t } = useTranslation();
  const ws = useWorkspace();
  if (rows.length === 0) return <Empty text={t("notes.home.cards.recentFilesEmpty")} />;
  // Images first, then the rest: a board of previews is read by looking, and a
  // pdf or a zip crowds out the pictures it sits beside.
  const newest = [...rows]
    .sort((a, b) => {
      const image = Number(b.content_type.startsWith("image/")) - Number(a.content_type.startsWith("image/"));
      return image !== 0 ? image : b.created_at - a.created_at;
    })
    .slice(0, 6);
  return (
    <div data-testid="home.card.files-preview.grid" className="myne-home__files">
      {newest.map((row) => {
        const kind = kindOf(row.content_type);
        const previewable = kind === "image" || kind === "pdf";
        return (
        <Tooltip key={row.id} label={row.filename}>
        <button
          type="button"
          className="myne-home__file"
          // Clicking a picture opens THE PICTURE: the library is where a file
          // lives, not what a person asked for when they pointed at it (owner,
          // 2026-12-02). A type with no viewer falls back to the library, which is
          // the only place it can be acted on.
          onClick={() =>
            previewable
              ? showAttachmentLightbox({
                  url: attachmentUrl(row.id),
                  alt: row.filename,
                  kind: kind === "pdf" ? "pdf" : "image",
                  id: row.id,
                })
              : ws.openAttachments()
          }
          aria-label={row.filename}
        >
          {/* `cover`: the picture fills the square, and the name rides on it on
              hover rather than in a caption that wraps through the next tile. */}
          <AttachmentThumbnail
            id={row.id}
            contentType={row.content_type}
            filename={row.filename}
            size={72}
            fit="cover"
          />
          <span className="myne-home__file-name">{row.filename}</span>
        </button>
        </Tooltip>
        );
      })}
    </div>
  );
}

function UnusedFilesBody({ card }: { card: HomeCard }) {
  void card;
  return (
    <CatalogBody read={useCatalogRead(attachmentUnusedList)}>
      {(rows) => <UnusedFiles rows={rows} />}
    </CatalogBody>
  );
}

function UnusedFiles({ rows }: { rows: readonly CatalogEntry[] }) {
  const { t } = useTranslation();
  const ws = useWorkspace();
  return (
    <>
      <Stat value={String(rows.length)} label={t("notes.home.cards.filesShort")} />
      <Row
        label={t("notes.home.cards.unusedFilesAction")}
        onClick={() => ws.openAttachments()}
        testId="home.card.unused-files.open"
      />
    </>
  );
}

// ── State ───────────────────────────────────────────────────────────────────

function WritingStatsBody({ card }: { card: HomeCard }) {
  void card;
  const { t } = useTranslation();
  const { prefs } = usePrefs();
  const { notes } = useTitles();
  // No skeleton gate: an empty vault is also a vault with no notes.
  return (
    <Metric
      value={String(notes)}
      unit={t("notes.home.cards.notesShort")}
      note={t("notes.home.cards.statFavorites", { count: prefs.favorites.length })}
    />
  );
}

/** One number read at a glance: figure, unit, and a second fact under it. */
function Metric({ value, unit, note }: { value: string; unit?: string; note?: string }) {
  return (
    <>
      <div className="myne-home__metric">
        <span className="myne-home__metric-value">{value}</span>
        {unit !== undefined && <span className="myne-home__metric-unit">{unit}</span>}
      </div>
      {note !== undefined && <div className="myne-home__metric-note">{note}</div>}
    </>
  );
}

function StorageBody({ card }: { card: HomeCard }) {
  void card;
  return <CatalogBody read={useCatalog()}>{(rows) => <Storage rows={rows} />}</CatalogBody>;
}

function Storage({ rows }: { rows: readonly CatalogEntry[] }) {
  const { t } = useTranslation();
  // The catalog's `size` is what the vault carries: the only storage figure this
  // surface can state without asking the filesystem what it does not own.
  const bytes = rows.reduce((sum, row) => sum + (row.size ?? 0), 0);
  return (
    <Metric
      value={formatBytes(bytes)}
      unit={t("notes.home.cards.filesShort")}
      note={t("notes.home.cards.fileCount", { count: rows.length })}
    />
  );
}

function SyncStatusBody({ card }: { card: HomeCard }) {
  void card;
  const { t } = useTranslation();
  const { status, syncNow, busy } = useSyncStatus();
  // One mapping for every client: the sentence the sync panel shows (#1027). A
  // missing or unknown status is normalised to null: a widget that crashes the
  // board over a shape it does not know is worse than one that says nothing.
  const view = syncStatusView(status ?? null, t) ?? null;
  if (view === null) return <Empty text={t("notes.home.cards.syncStatusHint")} />;
  return (
    <div className="myne-home__row" data-clickable="true">
      <span
        style={{
          width: 8,
          height: 8,
          borderRadius: "50%",
          background: view.dotColor,
          flexShrink: 0,
        }}
      />
      <span className="myne-home__row-label">{view.label}</span>
      {view.syncNowUseful && (
        // Revealed by the row's hover, so the resting state is one fact rather
        // than a fact and a button competing for the same line.
        <button
          type="button"
          className="myne-home__row-action"
          onClick={() => void syncNow()}
          disabled={busy}
          data-testid="home.card.sync-status.now"
        >
          {t("notes.home.cards.syncNow")}
        </button>
      )}
    </div>
  );
}

// ── AI ──────────────────────────────────────────────────────────────────────

function AgentPromptBody({ card }: { card: HomeCard }) {
  void card;
  const { t } = useTranslation();
  const ws = useWorkspace();
  return (
    <Row
      label={t("notes.home.cards.agentPromptAction")}
      onClick={() => ws.openAgent()}
      testId="home.card.agent-prompt.open"
    />
  );
}

// ── Registry ────────────────────────────────────────────────────────────────

/** One opener per kind that has somewhere deeper to go. */
function openAction(kind: string, ws: ReturnType<typeof useWorkspace>, labels: {
  tasks: string;
  calendar: string;
  files: string;
  agent: string;
  graph: string;
}): { label: string; run: () => void } | null {
  switch (kind) {
    case "todays-tasks":
      return { label: labels.tasks, run: () => ws.openTasks() };
    case "calendar-agenda":
      return { label: labels.calendar, run: () => ws.openCalendar() };
    case "files-preview":
    case "folders":
    case "unused-files":
      return { label: labels.files, run: () => ws.openAttachments() };
    case "agent-prompt":
    case "start-chat":
      return { label: labels.agent, run: () => ws.openAgent() };
    case "graph":
      return { label: labels.graph, run: () => ws.openGraph() };
    default:
      return null;
  }
}

/**
 * The header's trailing control for a widget, when it has one.
 *
 * Icon-only with the label as its accessible name: the header is already the
 * widget's title row, and a second line of text beside it would be the footer
 * button this design just removed.
 */
function CardHeaderAction({ card }: { card: HomeCard }) {
  const { t } = useTranslation();
  const ws = useWorkspace();
  const action = openAction(card.kind, ws, {
    tasks: t("notes.home.cards.openTasks"),
    calendar: t("notes.home.cards.openCalendar"),
    files: t("notes.home.cards.openFiles"),
    agent: t("notes.home.cards.openAgent"),
    graph: t("notes.home.cards.openGraph"),
  });
  if (action === null) return null;
  return (
    <IconButton
      icon="chevron-right"
      label={action.label}
      onClick={action.run}
      testId={`home.card.open.${card.id}`}
    />
  );
}

/** The renderer for a card kind, or `undefined` for a kind this build cannot draw. */
export const HOME_CARD_DEFS: Readonly<Record<string, HomeCardDef>> = {
  // No header action on the chat widget: the composer sends to the agent, and a
  // chevron beside it repeated that (owner, 2026-12-02).
  "start-chat": { Body: StartChatBody },
  "quick-capture": { Body: QuickCaptureBody },
  markdown: { Body: MarkdownBody },
  templates: { Body: TemplatesBody },
  "recent-notes": { Body: RecentNotesBody },
  favorites: { Body: FavoritesBody },
  "saved-views": { Body: SavedViewsBody },
  folders: { Body: FoldersBody, HeaderAction: CardHeaderAction },
  graph: { Body: GraphBody, HeaderAction: CardHeaderAction },
  "todays-tasks": { Body: TodaysTasksBody, HeaderAction: CardHeaderAction },
  "calendar-agenda": { Body: CalendarAgendaBody, HeaderAction: CardHeaderAction },
  "files-preview": { Body: FilesPreviewBody, HeaderAction: CardHeaderAction },
  "unused-files": { Body: UnusedFilesBody, HeaderAction: CardHeaderAction },
  "writing-stats": { Body: WritingStatsBody },
  storage: { Body: StorageBody },
  "sync-status": { Body: SyncStatusBody },
  "agent-prompt": { Body: AgentPromptBody, HeaderAction: CardHeaderAction },
};

export type { HomeCard };
