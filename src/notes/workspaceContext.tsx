// `workspaceContext` - React Context wrapping the pure `workspaceState`
// model (MYND-166). Holds the pane tree + focused pane in a `useState`
// slot and exposes bound operations to the editor chrome, pane views, tab
// strips, and sidebar.
//
// Multi-pane (Task 4): the editor renders one live editor per leaf pane
// (`<PaneView>`), each owning its own content + autosave. Cross-pane
// concerns that the per-pane views can't own alone live here:
//  - the focused-pane pointer (drives the bottom bar's readouts),
//  - a flush registry so the chrome's lock / close / blur hooks can flush
//    EVERY pane's pending save, not just one.
//
// The structural tree ops (split / close-pane / open-to-side, the
// ≥1-leaf invariant, duplicate-forbid reveal) are the pure, unit-tested
// functions from `workspaceState`; this Context only binds them to the
// `useState` slot + a `crypto.randomUUID` id factory.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { DEFAULT_GRAPH_SETTINGS, encodeGraphSettings, type GraphSettings } from "./graphSettings";
import {
  DEFAULT_TASK_DISPLAY,
  encodeTaskDisplay,
  type TaskDisplaySettings,
} from "./taskDisplay";
import type { NoteId } from "./sidebarState";
import type { FlushOptions } from "./useAutosave";
import { openDetachedWindow } from "../lib/detachedWindow";
import {
  activeSlotState,
  allOpenItems,
  closePane as closePaneOp,
  closeTab as closeTabOp,
  collectLeaves,
  deleteSlot as deleteSlotOp,
  dropItemOnPane as dropItemOnPaneOp,
  emptyWorkspace,
  forceCloseTab as forceCloseTabOp,
  focusedLeaf,
  graphItem,
  calendarItem,
  homeItem,
  tasksItem,
  attachmentsItem,
  templatesItem,
  agentItem,
  agentViewToPersisted,
  AGENT_TAB_ID,
  listSlots,
  noteItem,
  openInFocusedTab,
  openInNewTab,
  openToSide as openToSideOp,
  renameSlot as renameSlotOp,
  saveAsSlot as saveAsSlotOp,
  setActiveSlotState,
  setActiveTab,
  setFocusedPane,
  setPinned as setPinnedOp,
  setItemViewMode as setItemViewModeOp,
  setCalendarViewState as setCalendarViewStateOp,
  setTaskViewState as setTaskViewStateOp,
  setAgentViewState as setAgentViewStateOp,
  resolveTaskView,
  taskViewToPersisted,
  splitPane,
  splitPaneWithItem as splitPaneWithItemOp,
  switchToSlot as switchToSlotOp,
  toggleStacked as toggleStackedOp,
  viewItem,
  wrapAsSingleSlot,
  type NamedWorkspaces,
  type SlotId,
  type ViewMode,
  type LeafPane,
  type PaneId,
  type SplitDirection,
  type ViewId,
  type PersistedAgentView,
  type WorkspaceItem,
  type WorkspaceNode,
  type WorkspaceSlot,
  type WorkspaceState,
} from "./workspaceState";
import type { TaskView } from "./taskView";
import type { CalendarView } from "./workspaceState";
import {
  clearRenameFlushHooks,
  registerRenameFlushHooks,
} from "./renameFlushHook";
import {
  canStepBack,
  canStepForward,
  reconcileHistories,
  type NavIntent,
  type PaneHistory,
} from "./paneHistory";

function newPaneId(): PaneId {
  return crypto.randomUUID();
}

/**
 * `flushAll` refused: at least one pane did not settle, so the disk does not
 * match the buffer and nothing may be written on top of it.
 *
 * A NAMED class rather than a bare `Error`, because five surfaces now inherit
 * this rejection and every one of them has to tell it apart from a backend
 * failure. They mean different things to the user and to the code: a backend
 * failure is reported by the backend's own tracing and is retryable, while this
 * one is the app declining, is the user's own unsaved text, and clears itself
 * the moment that save lands. A `catch {}` that attributes both to the same
 * cause either says nothing (four of the five did) or names a cause it has not
 * established (the fifth did).
 */
export class PanesNotSettledError extends Error {
  /** The panes that did not settle. Named, not counted: "2 panes" cannot be
   *  acted on, and which two decides whether the user is looking at a full
   *  disk, one bad note, or a pane they thought they had closed. */
  readonly panes: readonly PaneId[];

  constructor(panes: readonly PaneId[]) {
    super(
      `flushOpenPanes: ${panes.length} pane(s) did not settle (${panes.join(", ")}); ` +
        `refusing to report the disk as current`,
    );
    this.name = "PanesNotSettledError";
    this.panes = panes;
  }
}

/** True for the rejection {@link PanesNotSettledError} describes, across a
 *  module boundary and a `structuredClone`-free promise chain. `instanceof` is
 *  enough today (one bundle, one class identity) and the helper is what every
 *  call site uses, so a future transport change is one edit. */
export function isPanesNotSettled(err: unknown): err is PanesNotSettledError {
  return err instanceof PanesNotSettledError;
}

/**
 * Which sentence a caught rejection deserves: the app declined, or something
 * failed.
 *
 * Four surfaces were spelling `isPanesNotSettled(err) ? t(a) : t(b)` verbatim,
 * which is one distinction living in four places and a fifth surface away from
 * inventing a fifth key for it.
 *
 * It takes RESOLVED sentences rather than translation keys, the shape
 * `saveOutcomeMessage` established one commit earlier and for the same reason:
 * `check-i18n.mjs` matches a static quoted key, so a key passed as a string
 * drops out of the only check that proves it exists in the catalog. Both
 * sentences stay at the call site, where they can also stay SPECIFIC: the folder
 * rename can say the folder was left alone, which is more use than a neutral
 * sentence and is not true anywhere else.
 */
export function panesNotSettledMessage(
  err: unknown,
  sentences: { readonly unsettled: string; readonly failed: string },
): string {
  return isPanesNotSettled(err) ? sentences.unsettled : sentences.failed;
}

export type WorkspaceApi = {
  root: WorkspaceNode;
  focusedPaneId: PaneId;
  /** All leaves, left-to-right (render order). */
  leaves: LeafPane[];
  /** The focused leaf (drives the bottom bar's readouts). */
  focusedLeaf: LeafPane;

  // ── selection / open (always into the focused pane) ────────────
  /** Open in the focused pane's active tab (reuse) - or, if that pane has a
   *  pending "new tab", append into it; reveal if already open. */
  openInFocused: (id: NoteId) => void;
  /** Open in a NEW tab in the focused pane; reveal if open. */
  openNewTabInFocused: (id: NoteId) => void;
  /** Split the focused pane and open the note to the side; reveal if open. */
  openToSide: (id: NoteId) => void;

  // ── empty "new tab" chooser ────────────────────────────────────
  /** The pane currently showing the empty new-tab chooser, or `null`. */
  pendingNewTabPaneId: PaneId | null;
  /** The chooser, or `item` in a new tab when the caller knows what belongs there. */
  beginNewTab: (paneId: PaneId, item?: WorkspaceItem) => void;
  /** Dismiss the empty new-tab chooser. */
  cancelNewTab: () => void;

  /** Replace the ACTIVE slot's workspace (used to restore a persisted session). */
  restore: (state: WorkspaceState) => void;

  // ── named workspaces (slots) - N named layouts over one container (MYND-308) ──
  /** All slots in declaration order (drives the switcher list). */
  slots: WorkspaceSlot[];
  /** The active slot's id (the switcher's current selection + the MYP1 pointer). */
  activeWorkspaceId: SlotId;
  /** Replace the WHOLE container (used by the loader to apply a deserialized
   *  `{slots, activeId}` payload). */
  restoreContainer: (container: NamedWorkspaces) => void;
  /** "Save as…": clone the active slot under `name` and switch to the clone. */
  saveWorkspaceAs: (name: string) => void;
  /** Switch the active slot to `id` (no-op if unknown). */
  switchWorkspace: (id: SlotId) => void;
  /** Rename slot `id` (no-op if unknown). */
  renameWorkspace: (id: SlotId, name: string) => void;
  /** Delete slot `id` (deleting the last yields a fresh empty Default). */
  deleteWorkspace: (id: SlotId) => void;
  /** The CURRENT container - read live (ref-backed) so a persistence caller never
   *  sees a stale snapshot. Mirrors the `stateRef` discipline. */
  workspacesSnapshot: () => NamedWorkspaces;

  // ── sidebar folder-expand set (MYND-455) - container-level, window-global ──
  /** The persisted set of OPEN folder keys (stable reference; empty = collapsed).
   *  This is the SINGLE owner - the sidebar renders straight off it rather than
   *  mirroring it into local state, so the async restore just replaces it. */
  expandedFolders: readonly string[];
  /** Persist the sidebar folder-expand set (staged into the workspace blob on the
   *  next graceful-exit / coalesced flush). Empty clears it (omit-when-default).
   *  Takes an updater (like `setState`) so a caller can toggle against the live
   *  set without reading it first. */
  setExpandedFolders: (
    next: ReadonlySet<string> | ((prev: ReadonlySet<string>) => ReadonlySet<string>),
  ) => void;

  // ── graph pane settings (graph-connection-ux-polish task 5) - container-level, window-global ──
  /** The graph pane's device-local settings (defaults resolved - never
   *  partial). This is the SINGLE owner, like `expandedFolders`: the graph
   *  settings panel renders straight off it. */
  graphSettings: GraphSettings;
  /** Persist the graph pane settings (staged into the workspace blob on the
   *  next graceful-exit / coalesced flush). Reverting to all-defaults clears
   *  the field (omit-when-default). Takes an updater so a caller can toggle
   *  against the live value without reading it first. */
  setGraphSettings: (next: GraphSettings | ((prev: GraphSettings) => GraphSettings)) => void;

  // ── task-surface display (myne-md/myne#656 item 4) - container-level, window-global ──
  /** The task chip's device-local display settings (defaults resolved). */
  taskDisplay: TaskDisplaySettings;
  /** Persist the task display settings (staged into the workspace blob on the
   *  next graceful-exit / coalesced flush; all-default clears the field). */
  setTaskDisplay: (next: TaskDisplaySettings) => void;

  // ── back/forward history (focused pane; ephemeral, never persisted) ──
  /** Step the focused pane back to the previously viewed note (no-op when
   *  there is no history in that direction). */
  goBack: () => void;
  /** Step the focused pane forward (re-navigate after a back). */
  goForward: () => void;
  /** Whether the focused pane has a previous note to step back to. */
  canGoBack: boolean;
  /** Whether the focused pane has a note to step forward to. */
  canGoForward: boolean;

  // ── pane structure ─────────────────────────────────────────────
  /** Split the focused pane into a fresh empty pane and focus it. */
  splitFocused: (direction: SplitDirection) => void;
  /** Close a pane (no-op on the only leaf). */
  closePane: (paneId: PaneId) => void;
  /** Move focus to a pane. */
  focusPane: (paneId: PaneId) => void;

  // ── per-pane tab ops ───────────────────────────────────────────
  activateInPane: (paneId: PaneId, id: NoteId) => void;
  closeTabInPane: (paneId: PaneId, id: NoteId) => void;
  /** Close a note's tabs in EVERY pane - used when the note leaves the live tree
   *  (trash / archive) so no stale, still-editable buffer is left behind for an
   *  autosave to write back and silently un-trash / un-archive it (#219). */
  closeNoteEverywhere: (id: NoteId) => void;
  /** Pop `id` out into its own OS window and MOVE it there (SYNC-6): reveal or
   *  spawn the pop-out, then, only on success, close the note's main-window tabs
   *  so the two never autosave the same blob concurrently. No-op off desktop. */
  detachNote: (id: NoteId) => void;
  /** Record that `id` now lives in a pop-out (the Editor calls this after a
   *  successful detach), so a later open of it reveals the window, not a tab. */
  markDetached: (id: NoteId) => void;
  /** Forget that `id` was in a pop-out (the Editor calls this on the window's
   *  close/delete event), so opening it again opens a normal tab. */
  unmarkDetached: (id: NoteId) => void;
  /** Whether `id` is currently held in a pop-out on this device (drives the
   *  pop-out affordance's reveal-vs-spawn decision). */
  isDetached: (id: NoteId) => boolean;
  /** Drop a note onto a pane's tab strip (tab drag OR sidebar drag): an
   *  already-open note moves/reorders, a fresh one is inserted + activated. */
  dropNoteOnPane: (toPaneId: PaneId, id: NoteId, toIndex: number) => void;
  /** Drag-to-split: split `targetPaneId` along `direction` with `id` in a
   *  new leaf on `side` ("before" = left/top, "after" = right/bottom). */
  splitPaneWithNote: (
    targetPaneId: PaneId,
    direction: SplitDirection,
    side: "before" | "after",
    id: NoteId,
  ) => void;

  // ── saved-view (item) tab ops (MYND-274) ───────────────────────
  /** Open a saved view as a tab in the focused pane (reuse-active-slot, like
   *  `openInFocused`); reveal if already open. */
  openView: (viewId: ViewId) => void;
  /** Open the whole-vault graph as a tab in the focused pane (reuse-active-slot,
   *  like `openInFocused`). The graph is a singleton, so re-opening it reveals
   *  the existing tab (global duplicate-forbid) instead of making a second. */
  openGraph: () => void;
  /** Open (or reveal) the vault-wide task list - a singleton tab, like the
   *  graph, so calling twice reveals rather than duplicating (MYND-616). */
  openTasks: () => void;
  /** Open (or reveal) the calendar tab (myne-md/myne#1037). */
  openCalendar: () => void;
  openHome: () => void;
  /** Open (or reveal) the attachment-library tab (myne-md/myne#773). */
  openAttachments: () => void;
  /** Open (or reveal) the template-library tab (myne-md/myne#779). */
  openTemplates: () => void;
  /** Persist the task tab's view (filters + sort) WITH the tab.
   *  Session state, per tab, never a preference. */
  setTaskViewState: (paneId: PaneId, next: TaskView) => void;
  /** Set a calendar tab's zoom (myne-md/myne#1037). Per-tab session state. */
  setCalendarViewState: (paneId: PaneId, next: CalendarView) => void;
  /** The LAST task view, container-level, so closing and reopening the Tasks
   *  tab restores the filters (myne-md/myne#656 review). */
  taskView: TaskView;
  /** Whether the container carries an explicit task view. False on a vault
   *  written before the container-level field existed, where the panel falls
   *  back to the tab's own persisted view (myne-md/myne#656 review). */
  taskViewIsSet: boolean;
  /** Open (or reveal) the agent hub - a singleton tab like the graph and the
   *  task list, born on its Hub view (myne-md/myne#771). */
  openAgent: () => void;
  /** Open (or reveal) the agent tab on a note, in its Focus view. Without a
   *  note id the focused pane's open note is used. */
  openAgentOnNote: (noteId?: NoteId) => void;
  /** Persist the agent tab's view (Hub or Focus, and which note) WITH the tab.
   *  Session state, per tab, never a preference. */
  setAgentViewState: (paneId: PaneId, next: PersistedAgentView) => void;
  /** The focused pane's open note id, or `null`. The agent tab's Focus view and
   *  the "open agent on note" verb both need it. */
  focusedNoteId: NoteId | null;
  /** Activate any tab item (note or view) within a pane. */
  activateItemInPane: (paneId: PaneId, item: WorkspaceItem) => void;
  /** Close any tab item (note or view) within a pane. */
  closeItemInPane: (paneId: PaneId, item: WorkspaceItem) => void;
  /** Drop any tab item onto a pane's tab strip (tab drag): move/reorder an
   *  already-open item, or insert + activate a fresh one. */
  dropItemOnPane: (toPaneId: PaneId, item: WorkspaceItem, toIndex: number) => void;
  /** Drag-to-split with any tab item (note or view). */
  splitPaneWithItem: (
    targetPaneId: PaneId,
    direction: SplitDirection,
    side: "before" | "after",
    item: WorkspaceItem,
  ) => void;

  // ── tab-modes (MYND-319/320) ───────────────────────────────────
  /** Set the `pinned` flag on a tab item within a pane (tab-modes / MYND-320). */
  setItemPinned: (paneId: PaneId, item: WorkspaceItem, pinned: boolean) => void;
  /** Flip the per-leaf `stacked` layout flag of a pane (tab-modes / MYND-319). */
  toggleStackedInPane: (paneId: PaneId) => void;
  /** Flip the focused pane's `stacked` layout flag - the palette-action entry. */
  toggleStackedFocused: () => void;

  // ── reading-source-modes (MYND-299) ────────────────────────────
  /** Set the focused pane's active NOTE tab to a view mode (live/reading/source).
   *  No-op when the active tab is not a note. The Edit⇄Reading / live↔source
   *  toggles compute the target mode at the call site from `focusedLeaf`. */
  setFocusedTabViewMode: (mode: ViewMode) => void;
  /** Whether the side-by-side preview companion is open for a pane (MYND-299, ephemeral). */
  isCompanionOpen: (paneId: PaneId) => boolean;
  /** Toggle the side-by-side preview companion for a pane (MYND-299, ephemeral). */
  toggleCompanion: (paneId: PaneId) => void;

  // ── flush registry (one entry per live pane editor) ────────────
  /** Register this pane's flush. It resolves TRUE when the pane settled clean
   *  and FALSE when it did not, which is the only way `flushAll` can tell a
   *  save that failed from one that landed: every layer below swallows the
   *  rejection into that pane's `saveStatus`. */
  registerFlush: (
    paneId: PaneId,
    flush: (opts?: FlushOptions) => Promise<boolean>,
  ) => void;
  unregisterFlush: (paneId: PaneId) => void;
  /** Flush every registered pane editor's pending save (lock / close).
   *
   *  `forceBaseGuard` is the one-shot override the detached-window
   *  `notes://deleted` handler passes (myne-md/myne#839 follow-up): a
   *  cross-window trash/archive HAS changed disk, so the flush must declare its
   *  expected base even on a no-sync install, or a hashless last-write-wins
   *  flush resurrects the removed note. */
  flushAll: (opts?: FlushOptions) => Promise<void>;
  /** Flush only the pane(s) showing `id`, with the given options (myne-md/myne#839
   *  removal: guard the removed note's buffer before its pane closes, without
   *  force-guarding unrelated dirty panes the way `flushAll` would). */
  flushNote: (id: NoteId, opts?: FlushOptions) => Promise<void>;
};

/** Stable empty reference for `expandedFolders` when unset, so the sidebar's
 *  `Set` memo keys on a value that only changes when the container does. */
const EMPTY_EXPANDED: readonly string[] = [];

const WorkspaceContext = createContext<WorkspaceApi | null>(null);

export function WorkspaceProvider({
  children,
  initialState,
}: {
  children: ReactNode;
  /** Seed the pane tree for an isolated render (the story catalogue,
   *  myne-md/myne#845). Production callers pass nothing, so this is inert
   *  there. Read once at mount: the provider still owns every later
   *  transition. */
  initialState?: WorkspaceState;
}) {
  // Named workspaces (MYND-308 task 4): the live workspace is backed by a
  // `NamedWorkspaces` container (N named slots + an active pointer), but the
  // existing reducer surface is preserved EXACTLY - `state` is the active slot's
  // descriptor and `setState` edits that slot. Every existing reducer call site
  // (`setState((s) => op(s, …))`) keeps compiling and behaving identically.
  const [container, setContainer] = useState<NamedWorkspaces>(() =>
    wrapAsSingleSlot(initialState ?? emptyWorkspace(newPaneId())),
  );
  const state = activeSlotState(container);
  // The wrapped `setState` preserves BOTH the value form and the updater form,
  // applying either to the ACTIVE slot's descriptor via `setActiveSlotState`.
  const setState = useCallback(
    (u: WorkspaceState | ((s: WorkspaceState) => WorkspaceState)) =>
      setContainer((c) =>
        setActiveSlotState(
          c,
          typeof u === "function"
            ? (u as (s: WorkspaceState) => WorkspaceState)(activeSlotState(c))
            : u,
        ),
      ),
    [],
  );

  // Which pane (if any) is showing the empty "new tab" chooser (MYND-166).
  // Lifted here - NOT PaneView-local - so a sidebar click (which routes
  // through `openInFocused`) APPENDS into the pending new tab instead of
  // replacing the previously-active tab. Mirrored into a ref so the open ops
  // can read it synchronously inside their `setState` updaters.
  const [pendingNewTabPaneId, setPendingNewTabPaneIdState] =
    useState<PaneId | null>(null);
  const pendingRef = useRef<PaneId | null>(null);
  const setPending = useCallback((v: PaneId | null) => {
    pendingRef.current = v;
    setPendingNewTabPaneIdState(v);
  }, []);

  // Notes currently held in a detached (pop-out) OS window on THIS device
  // (SYNC-6: one note, one surface). A note in this set lives in its pop-out, not
  // in a main-window tab, so opening it in the main window must REVEAL the pop-out
  // rather than spawn a second autosaving surface over the same blob. A ref (not
  // state) because the open ops read it synchronously; the Editor keeps it in step
  // via markDetached (on a successful pop-out) and unmarkDetached (on the pop-out's
  // close/delete event). Empty on web/mobile, where nothing ever detaches.
  const detachedIdsRef = useRef<Set<NoteId>>(new Set());
  const markDetached = useCallback((id: NoteId) => {
    detachedIdsRef.current.add(id);
  }, []);
  const unmarkDetached = useCallback((id: NoteId) => {
    detachedIdsRef.current.delete(id);
  }, []);
  const isDetached = useCallback(
    (id: NoteId): boolean => detachedIdsRef.current.has(id),
    [],
  );
  // SYNC-6 reveal guard: if the note is in a pop-out, focus that window (the host
  // reveals an already-open note) instead of opening a second surface here.
  const revealIfDetached = useCallback((id: NoteId): boolean => {
    if (!detachedIdsRef.current.has(id)) return false;
    void openDetachedWindow(id).catch(() => {});
    return true;
  }, []);

  const openInFocused = useCallback(
    (id: NoteId) => {
      if (revealIfDetached(id)) return;
      const wasPending = pendingRef.current;
      setPending(null);
      setState((s) =>
        wasPending !== null && wasPending === s.focusedPaneId
          ? openInNewTab(s, noteItem(id)) // pending "new tab" → append, don't replace
          : openInFocusedTab(s, noteItem(id)),
      );
    },
    [setPending, revealIfDetached],
  );
  const openNewTabInFocused = useCallback(
    (id: NoteId) => {
      if (revealIfDetached(id)) return;
      setPending(null);
      setState((s) => openInNewTab(s, noteItem(id)));
    },
    [setPending, revealIfDetached],
  );
  const openToSide = useCallback(
    (id: NoteId) => {
      if (revealIfDetached(id)) return;
      setPending(null);
      setState((s) => openToSideOp(s, noteItem(id), newPaneId));
    },
    [setPending, revealIfDetached],
  );
  const splitFocused = useCallback((direction: SplitDirection) => {
    setState((s) => splitPane(s, s.focusedPaneId, direction, newPaneId));
  }, []);
  const closePane = useCallback((paneId: PaneId) => {
    setState((s) => closePaneOp(s, paneId));
  }, []);
  const focusPane = useCallback(
    (paneId: PaneId) => {
      setPending(null);
      setState((s) => setFocusedPane(s, paneId));
    },
    [setPending],
  );
  const restore = useCallback(
    (next: WorkspaceState) => {
      setState(next);
    },
    [setState],
  );
  // Named workspaces (MYND-308 task 4) - container-level operations. Each is a
  // thin `setContainer((c) => op(c, …))` over the pure container ops; the loader
  // uses `restoreContainer` to apply a deserialized payload, and the switcher UI
  // uses save-as / switch / rename / delete.
  const restoreContainer = useCallback((c: NamedWorkspaces) => {
    setContainer(c);
  }, []);
  const saveWorkspaceAs = useCallback((name: string) => {
    setContainer((c) => saveAsSlotOp(c, name));
  }, []);
  const switchWorkspace = useCallback((id: SlotId) => {
    setContainer((c) => switchToSlotOp(c, id));
  }, []);
  const renameWorkspace = useCallback((id: SlotId, name: string) => {
    setContainer((c) => renameSlotOp(c, id, name));
  }, []);
  const deleteWorkspace = useCallback((id: SlotId) => {
    setContainer((c) => deleteSlotOp(c, id));
  }, []);
  // MYND-455: the sidebar folder-expand set, owned at the container level.
  // Empty → drop the field (omit-when-default). Container ops spread `{...c}`,
  // so this survives slot switch/save/rename. The updater resolves against the
  // live container, so a toggle can never race a restore that lands mid-flight.
  const setExpandedFolders = useCallback(
    (next: ReadonlySet<string> | ((prev: ReadonlySet<string>) => ReadonlySet<string>)) => {
      setContainer((c) => {
        const resolved =
          typeof next === "function" ? next(new Set(c.expandedFolders ?? [])) : next;
        return { ...c, expandedFolders: resolved.size > 0 ? [...resolved] : undefined };
      });
    },
    [],
  );
  // graph-connection-ux-polish task 5: the graph pane's device-local settings,
  // owned at the container level (window-global, like `expandedFolders`
  // above). All-default → drop the field (omit-when-default, mirrors the
  // write-side check `serializeWorkspaces` also applies - kept in one place,
  // `encodeGraphSettings`, so the two can't drift).
  const setGraphSettings = useCallback(
    (next: GraphSettings | ((prev: GraphSettings) => GraphSettings)) => {
      setContainer((c) => {
        const prev = c.graphSettings ?? DEFAULT_GRAPH_SETTINGS;
        const resolved = typeof next === "function" ? next(prev) : next;
        return { ...c, graphSettings: encodeGraphSettings(resolved) ? resolved : undefined };
      });
    },
    [],
  );
  const setTaskDisplay = useCallback((next: TaskDisplaySettings) => {
    setContainer((c) => ({
      ...c,
      taskDisplay: encodeTaskDisplay(next) ? next : undefined,
    }));
  }, []);
  // Ref-backed live container so a persistence caller reading it never sees a
  // stale snapshot (mirrors `stateRef` below; the graceful-exit + coalesced-flush
  // paths in Editor.tsx call this from captured closures).
  const containerRef = useRef(container);
  containerRef.current = container;
  const workspacesSnapshot = useCallback(() => containerRef.current, []);
  const activateInPane = useCallback(
    (paneId: PaneId, id: NoteId) => {
      setPending(null);
      setState((s) => setFocusedPane(setActiveTab(s, paneId, noteItem(id)), paneId));
    },
    [setPending],
  );
  const closeTabInPane = useCallback(
    (paneId: PaneId, id: NoteId) => {
      setPending(null);
      setState((s) => closeTabOp(s, paneId, noteItem(id)));
    },
    [setPending],
  );
  // Close a note's tabs across every pane (#219). Leaf ids are stable across the
  // fold (closeTabOp only removes a tab, never renumbers panes); a pane without
  // the tab is a no-op, and the last-tab-of-the-only-leaf case leaves that pane
  // tabless (the empty-editor shell) per the workspace invariant - never a crash.
  //
  // Deliberately uses the UNGUARDED close (myne-md/myne#819): a PINNED tab must
  // not survive its note's deletion. `closeTab`'s pin guard exists to protect a
  // tab from an accidental close gesture; a deleted note is not that, and a
  // surviving pinned tab keeps a resident, editable autosave buffer that writes
  // the note back on the next keystroke.
  const closeNoteEverywhere = useCallback(
    (id: NoteId) => {
      setPending(null);
      setState((s) => {
        const leafIds = collectLeaves(s.root).map((l) => l.id);
        return leafIds.reduce(
          (acc, paneId) => forceCloseTabOp(acc, paneId, noteItem(id)),
          s,
        );
      });
    },
    [setPending],
  );
  // Pop `id` out into its own OS window and MOVE it there (SYNC-6: one note, one
  // surface). Opens (or reveals) the pop-out, and ONLY once the host confirms the
  // window is up drops the note's main-window tabs, so a popped-out note is never
  // a live main-window tab AND a live pop-out autosaving the same blob at once
  // (the concurrent-writer clobber, myne#681 / #678 task 5). If the spawn is
  // refused the tab is left in place: no move, and nothing is lost. No-op on
  // web/mobile, where the pop-out affordance is absent (has("detachedWindows")).
  const detachNote = useCallback(
    (id: NoteId) => {
      void openDetachedWindow(id)
        .then(() => {
          markDetached(id);
          closeNoteEverywhere(id);
        })
        .catch(() => {});
    },
    [markDetached, closeNoteEverywhere],
  );
  // Begin an empty "new tab" in `paneId` (focuses it + shows the chooser).
  const beginNewTab = useCallback(
    (paneId: PaneId, item?: WorkspaceItem) => {
      setState((s) => setFocusedPane(s, paneId));
      if (item !== undefined) {
        setPending(null);
        setState((s) => openInNewTab(s, item));
        return;
      }
      setPending(paneId);
    },
    [setPending],
  );
  const cancelNewTab = useCallback(() => setPending(null), [setPending]);
  const dropNoteOnPane = useCallback(
    (toPaneId: PaneId, id: NoteId, toIndex: number) => {
      setState((s) => dropItemOnPaneOp(s, toPaneId, noteItem(id), toIndex));
    },
    [],
  );
  const splitPaneWithNote = useCallback(
    (
      targetPaneId: PaneId,
      direction: SplitDirection,
      side: "before" | "after",
      id: NoteId,
    ) => {
      setState((s) =>
        splitPaneWithItemOp(s, targetPaneId, direction, side, noteItem(id), newPaneId),
      );
    },
    [],
  );

  // ── saved-view (item) tab ops (MYND-274) - operate on tagged items so a
  //    view tab is a first-class peer of a note tab. ───────────────────────
  const openView = useCallback(
    (viewId: ViewId) => {
      const wasPending = pendingRef.current;
      setPending(null);
      setState((s) =>
        wasPending !== null && wasPending === s.focusedPaneId
          ? openInNewTab(s, viewItem(viewId))
          : openInFocusedTab(s, viewItem(viewId)),
      );
    },
    [setPending],
  );
  /**
   * Open (or reveal) a SINGLETON tab. One implementation for every singleton
   * kind — the graph, the task list, the attachment library — because they were
   * three byte-identical copies differing only in which item they built
   * (myne-md/myne#773). The duplicate-forbid invariant does the "reveal, never a
   * second tab" half; what this owns is the pending-new-tab case, where the user
   * opened the "+" chooser and picking a surface must fill THAT tab rather than
   * replacing whatever was focused behind it.
   */
  const openSingleton = useCallback(
    (item: WorkspaceItem) => {
      const wasPending = pendingRef.current;
      setPending(null);
      setState((s) =>
        wasPending !== null && wasPending === s.focusedPaneId
          ? openInNewTab(s, item)
          : openInFocusedTab(s, item),
      );
    },
    [setPending],
  );
  const openGraph = useCallback(() => openSingleton(graphItem()), [openSingleton]);
  const openTasks = useCallback(() => openSingleton(tasksItem()), [openSingleton]);
  const openCalendar = useCallback(
    () => openSingleton(calendarItem()),
    [openSingleton],
  );
  const openHome = useCallback(() => openSingleton(homeItem()), [openSingleton]);
  const openAttachments = useCallback(
    () => openSingleton(attachmentsItem()),
    [openSingleton],
  );
  const openTemplates = useCallback(
    () => openSingleton(templatesItem()),
    [openSingleton],
  );
  const setCalendarViewState = useCallback(
    (paneId: PaneId, next: CalendarView) => {
      setState((s) => setCalendarViewStateOp(s, paneId, next));
    },
    [setState],
  );

  const setTaskViewState = useCallback(
    (paneId: PaneId, next: TaskView) => {
      setState((s) => setTaskViewStateOp(s, paneId, next));
      // Mirror to the container so a CLOSED-and-reopened Tasks tab restores the
      // filters instead of resetting them (myne-md/myne#656 review).
      setContainer((c) => ({ ...c, taskView: taskViewToPersisted(next) }));
    },
    [setContainer],
  );
  // ── the agent tab (myne-md/myne#771) ──────────────────────────────────────
  // The reveal, born on the Hub. A singleton like the graph and the task list,
  // so a second call reveals rather than duplicating. The PENDING VIEW is applied
  // here (rather than left in a module slot) because this is where the item is
  // built: the tab is born carrying the view the caller asked for.
  const openAgentInternal = useCallback(
    (view: PersistedAgentView | null) => {
      const wasPending = pendingRef.current;
      setPending(null);
      setState((s) => {
        // `agentViewToPersisted` decides whether there is anything to carry, so
        // the omit-when-default rule lives in ONE place rather than being
        // re-derived from a discriminator here. It returned `undefined` for
        // everything but a Focus-with-a-note when the tab had two views; now it
        // returns `undefined` only for a genuinely empty selection.
        const persisted = view === null ? undefined : agentViewToPersisted(view);
        const item: WorkspaceItem = persisted === undefined
          ? agentItem()
          : { kind: "agent", id: AGENT_TAB_ID, agentView: persisted };
        return wasPending !== null && wasPending === s.focusedPaneId
          ? openInNewTab(s, item)
          : openInFocusedTab(s, item);
      });
    },
    [setPending],
  );
  const openAgent = useCallback(() => openAgentInternal(null), [openAgentInternal]);
  const openAgentOnNote = useCallback(
    (noteId?: NoteId) => {
      // The caller (a palette action) passes the open note from its own
      // `CommandContext`. A call with no note still opens the tab — a
      // conversation about the vault rather than one note is a normal state
      // since the two views became one screen, and refusing here used to send
      // the user to a list with no way onward.
      if (noteId === undefined || noteId === "") {
        openAgentInternal(null);
        return;
      }
      openAgentInternal({ noteId });
    },
    [openAgentInternal],
  );
  const setAgentViewState = useCallback(
    (paneId: PaneId, next: PersistedAgentView) => {
      setState((s) => setAgentViewStateOp(s, paneId, next));
    },
    [],
  );
  const activateItemInPane = useCallback(
    (paneId: PaneId, item: WorkspaceItem) => {
      setPending(null);
      setState((s) => setFocusedPane(setActiveTab(s, paneId, item), paneId));
    },
    [setPending],
  );
  const closeItemInPane = useCallback(
    (paneId: PaneId, item: WorkspaceItem) => {
      setPending(null);
      setState((s) => closeTabOp(s, paneId, item));
    },
    [setPending],
  );
  const dropItemOnPane = useCallback(
    (toPaneId: PaneId, item: WorkspaceItem, toIndex: number) => {
      setState((s) => dropItemOnPaneOp(s, toPaneId, item, toIndex));
    },
    [],
  );
  const splitPaneWithItem = useCallback(
    (
      targetPaneId: PaneId,
      direction: SplitDirection,
      side: "before" | "after",
      item: WorkspaceItem,
    ) => {
      setState((s) =>
        splitPaneWithItemOp(s, targetPaneId, direction, side, item, newPaneId),
      );
    },
    [],
  );

  // ── tab-modes (MYND-319/320) - pin a tab + per-leaf stacked layout. ──
  const setItemPinned = useCallback(
    (paneId: PaneId, item: WorkspaceItem, pinned: boolean) => {
      setState((s) => setPinnedOp(s, paneId, item, pinned));
    },
    [],
  );
  const toggleStackedInPane = useCallback((paneId: PaneId) => {
    setState((s) => toggleStackedOp(s, paneId));
  }, []);
  const toggleStackedFocused = useCallback(() => {
    setState((s) => toggleStackedOp(s, s.focusedPaneId));
  }, []);

  // reading-source-modes (MYND-299): set the focused pane's active note tab to a
  // view mode. Toggle semantics (Edit⇄Reading, live↔source) are computed by the
  // caller from `focusedLeaf.activeTab.viewMode`; this just applies the target.
  const setFocusedTabViewMode = useCallback((mode: ViewMode) => {
    setState((s) => {
      const tab = focusedLeaf(s).activeTab;
      if (tab === null || tab.kind !== "note") return s;
      return setItemViewModeOp(s, s.focusedPaneId, tab, mode);
    });
  }, []);

  // reading-source-modes (MYND-299): side-by-side preview companion open-state,
  // EPHEMERAL per pane (never persisted - like back/forward history). Held here so
  // the focused pane's bottom-bar "Preview" toggle and that pane's own editor
  // share one source of truth. Only meaningful in source mode.
  const [companionPanes, setCompanionPanes] = useState<ReadonlySet<PaneId>>(
    () => new Set(),
  );
  const isCompanionOpen = useCallback(
    (paneId: PaneId) => companionPanes.has(paneId),
    [companionPanes],
  );
  const toggleCompanion = useCallback((paneId: PaneId) => {
    setCompanionPanes((prev) => {
      const next = new Set(prev);
      if (next.has(paneId)) next.delete(paneId);
      else next.add(paneId);
      return next;
    });
  }, []);

  // Flush registry. Refs, so no re-render. Keyed by paneId.
  const flushers = useRef<
    Map<PaneId, (opts?: FlushOptions) => Promise<boolean>>
  >(new Map());
  const registerFlush = useCallback(
    (
      paneId: PaneId,
      flush: (opts?: FlushOptions) => Promise<boolean>,
    ) => {
      flushers.current.set(paneId, flush);
    },
    [],
  );
  const unregisterFlush = useCallback((paneId: PaneId) => {
    flushers.current.delete(paneId);
  }, []);
  /**
   * Flush every pane, and REJECT when any of them did not settle.
   *
   * The rejection is the whole point and it used to be impossible. This
   * swallowed each flusher's rejection, and `useAutosave.fireSave` swallows one
   * too, into that pane's `saveStatus`. Two layers of swallow meant every
   * caller here, the folder rename, the inbound title rename, the frontmatter
   * writers and vim `:w`, was told the disk matched the buffer whether or not
   * it did. A pane whose `note_update` failed (storage full, an IPC error, a
   * conflict handler that threw) reported success, the caller read the STALE
   * disk bytes, patched a field and wrote, and the pane was left holding
   * unsaved text it then had to lose or conflict on.
   *
   * A pane's own error UI is still its own: this reports only WHETHER it
   * settled, so the caller can decline to write on top of it. Each flusher
   * answers with `!lastSaveFailed()` after its flush, which reads refs rather
   * than React state and so answers for the buffer as it is now. NOT
   * `!hasPendingWork()`: that is true after any save whose buffer moved on, so
   * it reported an ordinary success as "did not settle" and made this reject
   * after every normal save. The comment at the call site in `PaneView.tsx`
   * carries the measurement.
   */
  const flushAll = useCallback(async (opts?: FlushOptions) => {
    const settled = await Promise.all(
      [...flushers.current.entries()].map(([paneId, f]) =>
        f(opts).then(
          (ok) => (ok ? null : paneId),
          // A flusher that REJECTS outright did not settle either. Caught here
          // rather than left to `Promise.all` so one pane's failure does not
          // hide the others: every pane is awaited and every failing id reaches
          // the message below.
          () => paneId,
        ),
      ),
    );
    const unsettled = settled.filter((id): id is PaneId => id !== null);
    if (unsettled.length > 0) throw new PanesNotSettledError(unsettled);
  }, []);

  // WL-8 rename auto-update seam: expose the open-note set + flush-all to the
  // rename orchestrator, which runs in `SidebarStateProvider` (mounted ABOVE
  // this provider, so it can't read this context directly). `stateRef` keeps
  // the registered `openNoteIds` closure reading the latest pane tree without
  // re-registering on every state change; `flushAll` is stable.
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(() => {
    registerRenameFlushHooks({
      openNoteIds: () =>
        new Set(
          allOpenItems(stateRef.current)
            .filter((i) => i.kind === "note")
            .map((i) => i.id),
        ),
      flushOpenPanes: flushAll,
    });
    return () => clearRenameFlushHooks();
  }, [flushAll]);

  // Flush ONLY the pane(s) showing `id`. A removal (myne-md/myne#839) must
  // guard the removed note's own buffer before its pane closes, without the
  // `forceBaseGuard` override leaking onto unrelated dirty panes the way
  // `flushAll` would.
  const flushNote = useCallback(async (id: NoteId, opts?: FlushOptions) => {
    const paneIds = collectLeaves(stateRef.current.root)
      .filter((l) => l.activeTab?.kind === "note" && l.activeTab.id === id)
      .map((l) => l.id);
    const settled = await Promise.all(
      paneIds.map((paneId) => {
        const f = flushers.current.get(paneId);
        if (f === undefined) return Promise.resolve(null);
        return f(opts).then(
          (ok) => (ok ? null : paneId),
          () => paneId,
        );
      }),
    );
    const unsettled = settled.filter((x): x is PaneId => x !== null);
    if (unsettled.length > 0) throw new PanesNotSettledError(unsettled);
  }, []);

  // ── Back/forward navigation history (MYND-260) ─────────────────────
  // Per-pane, EPHEMERAL: held next to - never inside - the persisted pane
  // tree, so a browsing trail never lands in `vault.workspace` (design grill
  // 2026-06-01 Q1). A reconcile pass folds each pane's live `activeTab` into
  // its history on every workspace change; the `navIntentRef` lets a
  // back/forward step land as a cursor MOVE rather than a fresh visit.
  const [histories, setHistories] = useState<
    ReadonlyMap<PaneId, PaneHistory>
  >(() => new Map());
  const historiesRef = useRef(histories);
  historiesRef.current = histories;
  const navIntentRef = useRef<NavIntent>(null);

  useEffect(() => {
    const intent = navIntentRef.current;
    navIntentRef.current = null;
    setHistories((prev) =>
      reconcileHistories(prev, collectLeaves(state.root), intent),
    );
  }, [state]);

  // Step the FOCUSED pane along its history. The cursor target is re-activated
  // through the ordinary `openInFocusedTab` transition - which re-opens a note
  // that has since left the strip (the common sidebar-browse case) or reveals
  // one already open - so the content + sidebar selection follow for free.
  const stepHistory = useCallback((delta: -1 | 1) => {
    const paneId = stateRef.current.focusedPaneId;
    const h = historiesRef.current.get(paneId);
    if (h === undefined) return;
    const targetIndex = h.index + delta;
    if (targetIndex < 0 || targetIndex >= h.entries.length) return;
    const target = h.entries[targetIndex]!;
    navIntentRef.current = { paneId, targetIndex };
    setPending(null);
    setState((s) => openInFocusedTab(s, target));
  }, [setPending]);
  const goBack = useCallback(() => stepHistory(-1), [stepHistory]);
  const goForward = useCallback(() => stepHistory(1), [stepHistory]);

  const focusedHistory = histories.get(state.focusedPaneId);
  const canGoBack = canStepBack(focusedHistory);
  const canGoForward = canStepForward(focusedHistory);

  // Both are pure functions of the pane tree, and both allocate a fresh array
  // or object on every call. Called bare they made the `api` memo below (and
  // every one of its consumers) miss on EVERY render: `leaves` and `focused`
  // were new identities each pass, and both sit in that dep list, so the whole
  // `useWorkspace` fanout re-rendered even when the workspace had not changed.
  //
  // The deps name the fields each function actually reads rather than `state`,
  // whose identity moves for reasons the pane tree does not care about.
  // `collectLeaves` reads `root`; `focusedLeaf` is `findLeaf(root, focusedPaneId)`.
  const leaves = useMemo(() => collectLeaves(state.root), [state.root]);
  const focused = useMemo(
    () => focusedLeaf(state),
    [state.root, state.focusedPaneId],
  );
  // The focused pane's open note, or `null`. The agent tab's Focus view and the
  // "open agent on note" verb both read it (myne-md/myne#771).
  const focusedNoteId: NoteId | null =
    focused.activeTab !== null && focused.activeTab.kind === "note"
      ? focused.activeTab.id
      : null;
  // Stable identity for the staging-effect dep in Editor.tsx: resolveTaskView
  // builds a fresh object per call, so exposing its result directly would
  // re-fire staging on every render (myne-md/myne#656 review). Keyed on the
  // persisted container field, whose identity moves only when the view does.
  const resolvedTaskView = useMemo(
    () => resolveTaskView(container.taskView),
    [container.taskView],
  );
  const api = useMemo<WorkspaceApi>(
    () => ({
      root: state.root,
      focusedPaneId: state.focusedPaneId,
      leaves,
      focusedLeaf: focused,
      openInFocused,
      openNewTabInFocused,
      openToSide,
      pendingNewTabPaneId,
      beginNewTab,
      cancelNewTab,
      restore,
      slots: listSlots(container),
      activeWorkspaceId: container.activeId,
      expandedFolders: container.expandedFolders ?? EMPTY_EXPANDED,
      setExpandedFolders,
      graphSettings: container.graphSettings ?? DEFAULT_GRAPH_SETTINGS,
      setGraphSettings,
      taskDisplay: container.taskDisplay ?? DEFAULT_TASK_DISPLAY,
      setTaskDisplay,
      taskView: resolvedTaskView,
      taskViewIsSet: container.taskView !== undefined,
      restoreContainer,
      saveWorkspaceAs,
      switchWorkspace,
      renameWorkspace,
      deleteWorkspace,
      workspacesSnapshot,
      goBack,
      goForward,
      canGoBack,
      canGoForward,
      splitFocused,
      closePane,
      focusPane,
      activateInPane,
      closeTabInPane,
      closeNoteEverywhere,
      detachNote,
      markDetached,
      unmarkDetached,
      isDetached,
      dropNoteOnPane,
      splitPaneWithNote,
      openView,
      openGraph,
      openTasks,
      openCalendar,
      openHome,
      openAttachments,
      openTemplates,
      openAgent,
      openAgentOnNote,
      setAgentViewState,
      focusedNoteId,
      setTaskViewState,
      setCalendarViewState,
      activateItemInPane,
      closeItemInPane,
      dropItemOnPane,
      splitPaneWithItem,
      setItemPinned,
      toggleStackedInPane,
      toggleStackedFocused,
      setFocusedTabViewMode,
      isCompanionOpen,
      toggleCompanion,
      registerFlush,
      unregisterFlush,
      flushAll,
      flushNote,
    }),
    [
      state,
      container,
      leaves,
      focused,
      resolvedTaskView,
      openInFocused,
      openNewTabInFocused,
      openToSide,
      pendingNewTabPaneId,
      beginNewTab,
      cancelNewTab,
      restore,
      restoreContainer,
      saveWorkspaceAs,
      switchWorkspace,
      renameWorkspace,
      deleteWorkspace,
      workspacesSnapshot,
      setExpandedFolders,
      setGraphSettings,
      setTaskDisplay,
      goBack,
      goForward,
      canGoBack,
      canGoForward,
      splitFocused,
      closePane,
      focusPane,
      activateInPane,
      closeTabInPane,
      closeNoteEverywhere,
      detachNote,
      markDetached,
      unmarkDetached,
      isDetached,
      dropNoteOnPane,
      splitPaneWithNote,
      openView,
      openGraph,
      openTasks,
      openCalendar,
      openHome,
      openAttachments,
      openTemplates,
      setTaskViewState,
      setCalendarViewState,
      activateItemInPane,
      closeItemInPane,
      dropItemOnPane,
      splitPaneWithItem,
      setItemPinned,
      toggleStackedInPane,
      toggleStackedFocused,
      setFocusedTabViewMode,
      isCompanionOpen,
      toggleCompanion,
      registerFlush,
      unregisterFlush,
      flushAll,
      flushNote,
    ],
  );

  return (
    <WorkspaceContext.Provider value={api}>{children}</WorkspaceContext.Provider>
  );
}

/** Throws when used outside [`WorkspaceProvider`]. */
export function useWorkspace(): WorkspaceApi {
  const ctx = useContext(WorkspaceContext);
  if (ctx === null) {
    throw new Error("useWorkspace must be used inside <WorkspaceProvider>");
  }
  return ctx;
}

/**
 * The workspace API, or `null` when there is no provider. For a hook whose
 * OTHER behaviour is testable without a workspace and whose tab-closing is only
 * meaningful when panes exist (`useFolderManagement`, whose callers in the app
 * are always inside the provider but whose unit tests inject only `ctx`).
 * Prefer [`useWorkspace`] where a missing provider is a real bug.
 */
export function useWorkspaceOptional(): WorkspaceApi | null {
  return useContext(WorkspaceContext);
}
