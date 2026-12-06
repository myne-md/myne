// The home surface's widget registry (myne-md/myne#1074).
//
// ── One registry, and it is the only place a widget is declared ─────────────
// The catalogue is the list below; the renderers live in `cardBodies`. A kind
// that is not here cannot be in an arrangement, and a kind that IS in an
// arrangement but not here renders as an inert row rather than disappearing (the
// codec keeps an unknown id on purpose; see `protocol::home_layout`).
//
// ── A widget never owns its data ────────────────────────────────────────────
// Every renderer calls the module that already answers its question
// (`recentNoteIds`, the task index, the calendar range, the attachment catalog,
// the chats roster). A widget with its own query is a second answer to a question
// the app already answers, and the two drift the first time only one is touched.
//
// ── A widget is not a plugin ────────────────────────────────────────────────
// The set is CLOSED. `PRODUCT.md` keeps any plugin API out of the product, so
// this catalogue is the vocabulary: adding a widget is a code change with a
// renderer, not a manifest a third party ships. The `options` member makes a
// widget configurable; it does not make it authorable.
//
// ── Width is a quarter of the surface ──────────────────────────────────────
// The desktop grid is 12 columns and a stored `span` of 1..=4 means a quarter,
// half, three quarters or the full width. That keeps the wire format unchanged
// (`MAX_HOME_CARD_SPAN = 4`), which matters: a wider span would be a row an older
// client silently DROPS, and a card that vanishes on an older build is worse than
// a coarse width step.

import type { IconName } from "../../lib/icons";
import type { HomeCard } from "../../lib/prefs";

/** The groups the add-widget picker sorts by. */
export type HomeCardGroup = "capture" | "navigate" | "time" | "state" | "files" | "ai";

/** What a widget is, as far as the surface is concerned. */
export interface HomeCardSpec {
  /** The wire token an arrangement stores. Stable forever. */
  kind: string;
  /** The widget's title, in the app's voice. */
  labelKey: string;
  /** One line for the picker: what this shows, not what it is called. */
  descriptionKey: string;
  /** The glyph in the header, the picker row and the empty tile. */
  icon: IconName;
  /** Which group of the picker it belongs to. */
  group: HomeCardGroup;
  /** The width it takes when added, in quarter steps (1..=4). */
  defaultSpan: number;
  /** The narrowest it may be resized to. Defaults to 1. */
  minSpan?: number;
  /**
   * Hidden (and strippable) when the AI opt-in is off. A widget that needs a
   * provider must not be offered to a vault that has none: the AI gate is a
   * consent gate, not a preference.
   */
  requiresAi?: boolean;
  /** Drawn WITHOUT a title row: the body says what the widget is, and dragging moves
   *  to the corner grip the card reveals on hover (owner, 2026-12-05). */
  headerless?: boolean;
  /** The options a freshly added card carries. */
  defaultOptions?: Readonly<Record<string, string>>;
}

/** The groups, in the order the picker lists them. */
export const HOME_CARD_GROUPS: readonly HomeCardGroup[] = [
  "capture",
  "navigate",
  "time",
  "files",
  "state",
  "ai",
];

export const HOME_GROUP_LABEL_KEY: Readonly<Record<HomeCardGroup, string>> = {
  capture: "notes.home.groups.capture",
  navigate: "notes.home.groups.navigate",
  time: "notes.home.groups.time",
  state: "notes.home.groups.state",
  files: "notes.home.groups.files",
  ai: "notes.home.groups.ai",
};

/**
 * Every widget kind this build can draw.
 *
 * Ordered by group, then by how often a person reaches for it, and the order here
 * is the order the picker offers: what you write, where you go, what is due, what
 * is on disk, what the vault knows about itself, and the one surface that needs
 * consent.
 */
export const HOME_CARD_SPECS: readonly HomeCardSpec[] = [
  // ── Capture: the top of the surface, and the reason it exists ────────────
  {
    kind: "start-chat",
    labelKey: "notes.home.cards.startChat",
    descriptionKey: "notes.home.cards.startChatHint",
    icon: "message-square",
    group: "capture",
    defaultSpan: 4,
    minSpan: 2,
    // The composer IS the widget: a heading over it said the same fact twice.
    headerless: true,
  },
  {
    kind: "quick-capture",
    labelKey: "notes.home.cards.quickCapture",
    descriptionKey: "notes.home.cards.quickCaptureHint",
    icon: "pencil",
    group: "capture",
    // Two quarters: a field and its button in one quarter is a field with no room
    // to show what you typed.
    defaultSpan: 2,
  },
  {
    kind: "markdown",
    labelKey: "notes.home.cards.markdown",
    descriptionKey: "notes.home.cards.markdownHint",
    icon: "quote",
    group: "capture",
    defaultSpan: 2,
  },
  {
    kind: "templates",
    labelKey: "notes.home.cards.templates",
    descriptionKey: "notes.home.cards.templatesHint",
    icon: "copy",
    group: "capture",
    defaultSpan: 1,
  },

  // ── Navigate: what you were doing, and what you keep reaching for ────────
  {
    kind: "recent-notes",
    labelKey: "notes.home.cards.recentNotes",
    descriptionKey: "notes.home.cards.recentNotesHint",
    icon: "file-text",
    group: "navigate",
    defaultSpan: 2,
  },
  {
    kind: "favorites",
    labelKey: "notes.home.cards.favorites",
    descriptionKey: "notes.home.cards.favoritesHint",
    icon: "hash",
    group: "navigate",
    defaultSpan: 1,
  },
  {
    kind: "saved-views",
    labelKey: "notes.home.cards.savedViews",
    descriptionKey: "notes.home.cards.savedViewsHint",
    icon: "layout-grid",
    group: "navigate",
    defaultSpan: 1,
  },
  {
    kind: "folders",
    labelKey: "notes.home.cards.referenceSets",
    descriptionKey: "notes.home.cards.referenceSetsHint",
    icon: "folder",
    group: "navigate",
    defaultSpan: 1,
  },
  {
    kind: "graph",
    labelKey: "notes.home.cards.graph",
    descriptionKey: "notes.home.cards.graphHint",
    icon: "share-2",
    group: "navigate",
    defaultSpan: 2,
    minSpan: 2,
  },

  // ── Time: what is due ────────────────────────────────────────────────────
  {
    kind: "todays-tasks",
    labelKey: "notes.home.cards.todaysTasks",
    descriptionKey: "notes.home.cards.todaysTasksHint",
    icon: "list-todo",
    group: "time",
    defaultSpan: 2,
  },
  {
    kind: "calendar-agenda",
    labelKey: "notes.home.cards.calendarAgenda",
    descriptionKey: "notes.home.cards.calendarAgendaHint",
    icon: "calendar",
    group: "time",
    defaultSpan: 2,
  },

  // ── Files: previews, not filenames ───────────────────────────────────────
  {
    kind: "files-preview",
    labelKey: "notes.home.cards.recentFiles",
    descriptionKey: "notes.home.cards.recentFilesHint",
    icon: "paperclip",
    group: "files",
    defaultSpan: 2,
    minSpan: 2,
  },
  {
    kind: "unused-files",
    labelKey: "notes.home.cards.unusedFiles",
    descriptionKey: "notes.home.cards.unusedFilesHint",
    icon: "archive",
    group: "files",
    defaultSpan: 1,
  },

  // ── State: what the vault knows about itself ─────────────────────────────
  {
    kind: "writing-stats",
    labelKey: "notes.home.cards.writingStats",
    descriptionKey: "notes.home.cards.writingStatsHint",
    icon: "columns-2",
    group: "state",
    defaultSpan: 1,
  },
  {
    kind: "storage",
    labelKey: "notes.home.cards.storage",
    descriptionKey: "notes.home.cards.storageHint",
    icon: "hard-drive",
    group: "state",
    defaultSpan: 1,
  },
  {
    kind: "sync-status",
    labelKey: "notes.home.cards.syncStatus",
    descriptionKey: "notes.home.cards.syncStatusHint",
    icon: "refresh-cw",
    group: "state",
    defaultSpan: 1,
  },

  // ── AI: behind the consent gate ──────────────────────────────────────────
  {
    kind: "agent-prompt",
    labelKey: "notes.home.cards.agentPrompt",
    descriptionKey: "notes.home.cards.agentPromptHint",
    icon: "bot",
    group: "ai",
    defaultSpan: 2,
    requiresAi: true,
  },
];

/**
 * The codec's per-option value bound (`MAX_HOME_CARD_OPTION_VALUE_LEN`), in bytes:
 * the host refuses the WHOLE batch for one oversized value, so free text going into
 * a card's `options` checks this first or loses the edit with no clue why.
 */
export const HOME_CARD_OPTION_VALUE_MAX_BYTES = 1024;

const BY_KIND = new Map(HOME_CARD_SPECS.map((spec) => [spec.kind, spec]));

/**
 * Kind tokens an older build persisted for a widget that has since been renamed.
 *
 * `kind` is written into `vault.prefs` and synced, so renaming one is a migration:
 * a vault arranged before the change holds the old token and would draw an inert
 * row without this. The read path rewrites it, so the next save persists the new.
 */
const LEGACY_KINDS: Readonly<Record<string, string>> = {
  "reference-sets": "folders",
  "recent-files": "files-preview",
};

/** The kind this build draws for a stored token, following the rename map. */
function normalizeKind(kind: string): string {
  return LEGACY_KINDS[kind] ?? kind;
}

/** The spec for a kind, or `undefined` for a kind this build does not know. */
export function homeCardSpec(kind: string): HomeCardSpec | undefined {
  return BY_KIND.get(normalizeKind(kind));
}

/** The same arrangement with every renamed kind token rewritten. */
export function normalizeHomeCards(cards: readonly HomeCard[]): readonly HomeCard[] {
  return cards.map((card) => {
    const kind = normalizeKind(card.kind);
    return kind === card.kind ? card : { ...card, kind };
  });
}

/** A widget's narrowest width, honouring `minSpan`. */
export function minSpanOf(kind: string): number {
  return homeCardSpec(kind)?.minSpan ?? 1;
}

/**
 * The default surface, resolved at render and written nowhere until the first
 * edit (`prefs.home_cards === null` means this list).
 *
 * The order is the argument: the composer opens the page, then what you were doing
 * beside what is due, then the vault's own picture, then the small facts. Rows fill
 * quarters, so the board reads as a page rather than as a grid with holes in it.
 *
 * Temporary: this arrangement is under review on the owner's vault and goes back
 * to the previous default once the review lands.
 */
export const DEFAULT_HOME_CARDS: readonly HomeCard[] = [
  { id: "start-chat", kind: "start-chat", span: 4, options: {} },
  { id: "recent-notes", kind: "recent-notes", span: 2, options: {} },
  { id: "todays-tasks", kind: "todays-tasks", span: 2, options: {} },
  { id: "graph", kind: "graph", span: 2, options: {} },
  { id: "files-preview", kind: "files-preview", span: 2, options: {} },
  { id: "quick-capture", kind: "quick-capture", span: 1, options: {} },
  { id: "calendar-agenda", kind: "calendar-agenda", span: 2, options: {} },
  { id: "favorites", kind: "favorites", span: 1, options: {} },
  { id: "markdown", kind: "markdown", span: 2, options: { markdown: "" } },
  { id: "folders", kind: "folders", span: 1, options: {} },
  { id: "writing-stats", kind: "writing-stats", span: 1, options: {} },
  { id: "storage", kind: "storage", span: 1, options: {} },
  { id: "sync-status", kind: "sync-status", span: 1, options: {} },
];

/**
 * The arrangement to draw: the stored one, or the default when there is none.
 *
 * A widget that needs the AI opt-in is filtered OUT here rather than in the
 * renderer: a gated card left in the list would occupy a grid cell with nothing
 * in it, which reads as a broken widget instead of an absent one. The stored row
 * is untouched, so turning the opt-in back on brings the card back.
 */
export function resolveHomeCards(
  stored: readonly HomeCard[] | null,
  aiEnabled: boolean,
): readonly HomeCard[] {
  const cards = normalizeHomeCards(stored ?? DEFAULT_HOME_CARDS);
  if (aiEnabled) return cards;
  return cards.filter((card) => homeCardSpec(card.kind)?.requiresAi !== true);
}

/**
 * A fresh id for a card of this kind.
 *
 * Two cards of one kind are a legitimate arrangement (a second recent-notes card
 * scoped elsewhere, a second markdown block), so the id cannot be the kind alone:
 * `kind` identifies the renderer and `id` identifies the card, which is exactly
 * the distinction the codec's comment draws.
 */
function freshId(kind: string, taken: readonly HomeCard[]): string {
  const used = new Set(taken.map((card) => card.id));
  if (!used.has(kind)) return kind;
  for (let n = 2; ; n += 1) {
    const candidate = `${kind}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** A card as the picker would add it. */
export function newHomeCard(kind: string, taken: readonly HomeCard[]): HomeCard {
  const spec = homeCardSpec(kind);
  return {
    id: freshId(kind, taken),
    kind,
    span: spec?.defaultSpan ?? 1,
    options: { ...(spec?.defaultOptions ?? {}) },
  };
}

/** Body height reserved before the first read; a floor (owner, 2026-12-02). */
const BODY_FLOOR_PX: Readonly<Record<string, number>> = {
  "start-chat": 112,
  "quick-capture": 28,
  markdown: 44,
  templates: 28,
  "recent-notes": 60,
  favorites: 60,
  "saved-views": 60,
  folders: 60,
  graph: 148,
  "todays-tasks": 60,
  "calendar-agenda": 60,
  "files-preview": 84,
  "unused-files": 40,
  "writing-stats": 28,
  storage: 28,
  "sync-status": 44,
  "agent-prompt": 28,
};

/** The reserved height for a widget body, or 0 for a kind this build cannot draw. */
export function bodyFloorOf(kind: string): number {
  return BODY_FLOOR_PX[kind] ?? 0;
}

/**
 * The unit a card's HEIGHT is expressed in, in pixels: width was always a grid step
 * and height was the widget's own content, which is why the board read as stacked
 * blocks rather than as a grid (owner, 2026-12-05).
 */
export const HOME_ROW_UNIT = 64;

/** The tallest a card may be dragged, in rows. */
export const HOME_MAX_ROWS = 10;

/** The shortest a card may be dragged, in rows: a header and one line of content. */
export const HOME_MIN_ROWS = 2;

/** Where each widget's height starts, and its own floor. A side table like
 *  `BODY_FLOOR_PX`: height is a property of the drawing, not of the widget. */
const ROWS_BY_KIND: Readonly<Record<string, { initial: number; floor: number }>> = {
  "start-chat": { initial: 3, floor: 2 },
  "quick-capture": { initial: 3, floor: 2 },
  markdown: { initial: 2, floor: 2 },
  templates: { initial: 2, floor: 2 },
  "recent-notes": { initial: 3, floor: 2 },
  favorites: { initial: 3, floor: 2 },
  "saved-views": { initial: 2, floor: 2 },
  folders: { initial: 2, floor: 2 },
  graph: { initial: 4, floor: 3 },
  "todays-tasks": { initial: 3, floor: 2 },
  "calendar-agenda": { initial: 3, floor: 2 },
  "files-preview": { initial: 4, floor: 2 },
  "unused-files": { initial: 2, floor: 2 },
  "writing-stats": { initial: 2, floor: 2 },
  storage: { initial: 2, floor: 2 },
  "sync-status": { initial: 2, floor: 2 },
  "agent-prompt": { initial: 2, floor: 2 },
};

/**
 * A card's height in rows: what the person dragged it to, or the widget's own
 * starting height.
 *
 * The value lives in `options`, not in a new top-level member, ON PURPOSE: an older
 * build keeps `options` opaque, so a height survives it, while a new member would be
 * dropped by that build's next write.
 */
export function rowsOf(card: HomeCard): number {
  const entry = ROWS_BY_KIND[homeCardSpec(card.kind)?.kind ?? card.kind];
  const floor = Math.max(HOME_MIN_ROWS, entry?.floor ?? HOME_MIN_ROWS);
  const raw = card.options?.rows;
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  const rows = Number.isFinite(parsed) ? parsed : (entry?.initial ?? HOME_MIN_ROWS);
  return Math.max(floor, Math.min(HOME_MAX_ROWS, rows));
}

/** The narrowest a card of this kind may be drawn, in rows. */
export function minRowsOf(kind: string): number {
  return Math.max(HOME_MIN_ROWS, ROWS_BY_KIND[homeCardSpec(kind)?.kind ?? kind]?.floor ?? HOME_MIN_ROWS);
}
