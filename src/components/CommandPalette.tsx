// Global command palette modal — MYND-86 + MYND-40.
//
// Keyboard-first entry point. The `palette.toggle` command opens it — default
// `Cmd/Ctrl+K` or `Cmd/Ctrl+P` (both toggle the same palette), rebindable via
// Settings → Hotkeys like any other window command. As you type, results appear
// in two fixed sections:
// COMMANDS (the typed action registry, frontend fuzzy — instant) and NOTES
// (backend full-text `note_search`, BM25, debounced). Arrow keys navigate across
// both sections, Enter runs the highlighted row (run a command / open a note),
// Esc dismisses, backdrop click dismisses. An empty query shows the command
// list; note results appear once you type.
//
// A note hit that matched only in the body carries a "↳ matched in body"
// marker (from the backend `matched_in` field) so a title that doesn't contain
// the query is never a mystery. Per-keystroke note search is debounced +
// generation-guarded (a stale response never overwrites a fresher one).

import { recordCommandRun } from "../lib/commandRecency";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { COMMAND_ACTIONS, fuzzyFilter } from "../commands";
import { setRibbonItems } from "../lib/prefs";
import { resolveRibbonItems, ribbonEligibleIds } from "../notes/ribbonItems";
import { Icon } from "./primitives/Icon";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useOverlayInert } from "../hooks/useOverlayInert";
import { Keycaps } from "./primitives/Keycaps";
import type {
  ActionVisibility,
  CommandAction,
  CommandContext,
} from "../commands";
import type { NoteId } from "../notes/sidebarState";
import { catalogList, type CatalogEntry } from "../lib/attachments";
import {
  searchNotes,
  shouldApplyNoteSearchResult,
  extractMatchSnippet,
  type MatchSnippet,
} from "../notes/searchNotes";
import { noteRead } from "../notes/readNote";
import { requestRevealMatch } from "../notes/views/revealMatchSignal";
import { parseQuery, queryHasOperators } from "../notes/queryParser";
import { runOperatorSearch } from "../notes/searchQuery";
import {
  completeOperator,
  completeValue,
  searchOperatorSuggestions,
  searchValueSuggestions,
} from "../notes/searchSuggest";
import { tagTree } from "../notes/vaultIndices";
import { tagRows } from "../notes/tagBrowser";
import { listFolderPaths } from "../notes/listFolderPaths";
import { useRunViewContext } from "../notes/views/useRunViewContext";
import type { NoteMatchedIn, NoteSearchResult } from "../types/note-search-result";

const BACKDROP_STYLE: CSSProperties = {
  position: "fixed",
  inset: 0,
  background: "var(--scrim)",
  display: "flex",
  alignItems: "flex-start",
  justifyContent: "center",
  paddingTop: "12vh",
  zIndex: 1500,
};

const MODAL_STYLE: CSSProperties = {
  width: 520,
  maxHeight: "60vh",
  background: "var(--paper, #faf8f3)",
  border: "1px solid var(--line-2)",
  borderRadius: "var(--radius-3, 8px)",
  boxShadow: "var(--shadow-3, 0 16px 48px rgba(0,0,0,0.18))",
  display: "flex",
  flexDirection: "column",
  fontFamily: "var(--font-sans)",
  overflow: "hidden",
};

const INPUT_STYLE: CSSProperties = {
  width: "100%",
  // Reset WebKit's default text-input focus underline (which renders as
  // a thick accent-blue line below the field). `outline: none` alone is
  // not enough on macOS WebKit; `appearance: none` removes the platform
  // styling layer too.
  appearance: "none",
  WebkitAppearance: "none",
  border: 0,
  borderBottom: "1px solid var(--line-1, #e3e2dd)",
  background: "transparent",
  outline: "none",
  boxShadow: "none",
  fontFamily: "var(--font-sans)",
  fontSize: 15,
  color: "var(--fg-1)",
  padding: "14px 16px",
};

/**
 * The combobox wiring's two ids (myne-md/myne#728, task 5).
 *
 * The palette is an input over a filtered list, which is a combobox: the input
 * keeps focus while the arrows move a highlight inside the list, so the moving
 * selection is only conveyed by `aria-activedescendant`. Without it a screen
 * reader announces nothing as the user arrows down a list of twenty commands.
 *
 * The pairing also removes an axe finding rather than suppressing one: a
 * `role="listbox"` referenced by a `role="combobox"` through `aria-controls`
 * is a combobox popup, and `scrollable-region-focusable` deliberately does not
 * match one (axe-core `scrollableRegionFocusableMatches`). That rule was one of
 * the four ids in the E2E baseline task 17 drains.
 */
const LIST_ID = "palette-results";

/** Stable per-row id, so `aria-activedescendant` can name the highlighted row. */
function paletteOptionId(index: number): string {
  return `palette-option-${index}`;
}

const LIST_STYLE: CSSProperties = {
  flex: 1,
  overflowY: "auto",
  padding: 6,
};

// Operator autocomplete strip (#207/#208 discoverability) — sits between the
// input and the results, shown while a partial operator is being typed. Tab
// completes the first (highlighted) one; a click completes any.
const SUGGEST_LIST_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 2,
  padding: "6px 6px 8px",
  borderBottom: "1px solid var(--line-1)",
};
const SUGGEST_ROW_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "baseline",
  gap: "var(--space-2)",
  padding: "6px 10px",
  border: 0,
  borderRadius: "var(--radius-1, 3px)",
  cursor: "pointer",
  textAlign: "start",
  width: "100%",
  fontFamily: "var(--font-sans)",
};
const SUGGEST_OP_STYLE: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: "var(--text-sm)",
  color: "var(--accent)",
  fontWeight: "var(--weight-semibold)",
};
const SUGGEST_HINT_STYLE: CSSProperties = {
  fontSize: "var(--text-sm)",
  color: "var(--fg-3)",
  flex: 1,
};
const SUGGEST_KEY_STYLE: CSSProperties = {
  fontSize: "var(--text-xs)",
  color: "var(--fg-3)",
  border: "1px solid var(--line-2)",
  borderRadius: "var(--radius-1, 3px)",
  padding: "0 4px",
};

const ROW_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  padding: "8px 10px",
  borderRadius: "var(--radius-1, 3px)",
  cursor: "pointer",
  fontSize: "var(--text-sm)",
  color: "var(--fg-1)",
};

const ROW_SELECTED_STYLE: CSSProperties = {
  ...ROW_STYLE,
  // The active-row highlight uses the accent-soft tint (the same convention as
  // the sidebar's open-note row) — NOT `--paper-2`, which collapses to the modal
  // background on AMOLED (both are `#000000`), making the keyboard selection
  // invisible. accent-soft stays visible on every theme.
  background: "var(--accent-soft)",
};

const ROW_DISABLED_STYLE: CSSProperties = {
  ...ROW_STYLE,
  color: "var(--fg-3)",
  cursor: "not-allowed",
};

const CATEGORY_STYLE: CSSProperties = {
  fontSize: "var(--text-xs)",
  color: "var(--fg-3)",
  fontWeight: "var(--weight-medium)",
  marginInlineEnd: "auto",
};

const HINT_STYLE: CSSProperties = {
  fontSize: "var(--text-xs)",
  color: "var(--fg-3)",
  fontFamily: "var(--font-mono)",
};

// Archived-note badge in the NOTES section (MYND-331) — a quiet right-aligned
// icon + label, distinct from the mono body-match hint.
const ARCHIVED_BADGE_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "var(--space-1)",
  fontSize: "var(--text-xs)",
  color: "var(--fg-3)",
  flexShrink: 0,
};

// Section divider label ("Commands" / "Notes"). Shown only when BOTH sections
// have rows, so a single-section list stays unlabeled.
const SECTION_LABEL_STYLE: CSSProperties = {
  fontSize: 10,
  fontWeight: "var(--weight-semibold)",
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  color: "var(--fg-3)",
  padding: "8px 10px 4px",
};

const EMPTY_STYLE: CSSProperties = {
  padding: "20px 16px",
  fontSize: "var(--text-sm)",
  color: "var(--fg-3)",
  textAlign: "center",
};

const PIN_ERROR_STYLE: CSSProperties = {
  padding: "8px 16px",
  fontFamily: "var(--font-sans)",
  fontSize: "var(--text-sm)",
  color: "var(--danger)",
};

// One-line match-context snippet under a note-body result (so the user sees
// WHAT matched, not just "matched in body"). Mono + muted; the matched span
// lifts to full foreground with a soft highlight.
const SNIPPET_STYLE: CSSProperties = {
  fontSize: "var(--text-xs)",
  color: "var(--fg-3)",
  fontFamily: "var(--font-mono)",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
  lineHeight: 1.5,
};
const SNIPPET_MATCH_STYLE: CSSProperties = {
  color: "var(--fg-1)",
  background: "var(--highlight, rgba(240, 220, 120, 0.28))",
  borderRadius: 2,
  padding: "0 1px",
};

/** Cap on how many visible body-hits get a client-side snippet per search — each
 *  is one `note_read` decrypt, so this bounds the per-query cost. */
const SNIPPET_FETCH_CAP = 8;

export type CommandPaletteProps = {
  open: boolean;
  onClose: () => void;
  ctx: CommandContext;
  /**
   * Predicate identifying notes in the vault trash (MYND-133). When provided,
   * trashed note IDs are dropped from the NOTES search section — the BM25 index
   * still matches a trashed note's body, so this is the exclusion gate. Omitted
   * (e.g. in isolation tests) → no filtering. Wired by `CommandPaletteHost`
   * from the sidebar cache's value-strict `trashed:` marker.
   */
  isTrashed?: (noteId: string) => boolean;
  /**
   * Predicate identifying notes that are templates (MYND-186). When provided,
   * template note IDs are dropped from the NOTES search section — the BM25 index
   * still matches a template's body, so this is the exclusion gate (the inverse-
   * visibility twin of `isTrashed`). Omitted → no template filtering. Wired by
   * the Editor from the sidebar cache's value-strict `template:` flag.
   */
  isTemplate?: (noteId: string) => boolean;
  /**
   * Predicate identifying archived notes (MYND-331). Unlike `isTrashed` /
   * `isTemplate`, this does NOT filter — archived notes stay in search results
   * (archive ≠ soft-trash) — it only flags them so the row renders an archive
   * badge. Omitted → no badge. Wired from the sidebar cache's `archived:` marker.
   */
  isArchived?: (noteId: string) => boolean;
};

type Row =
  | { kind: "action"; action: CommandAction; visibility: ActionVisibility }
  | {
      kind: "note";
      id: NoteId;
      title: string;
      matchedIn: NoteMatchedIn;
      archived: boolean;
      // MYND-448a: set when this row is an EMBEDDED attachment's content hit (its
      // own search doc). `id` is still the embedding note — opening the row opens
      // that note; the badge tells the user the match was inside an attachment.
      attachmentId: string | null;
    }
  | {
      /**
       * A FILE, matched by its own filename (myne-md/myne#1075).
       *
       * **Files are searched here rather than in a second field** because one
       * question — "where is that slide?" — should not need two boxes. They are
       * matched client-side against the catalog's filenames, which is the only
       * field the catalog carries; the extracted text is searched by the NOTES
       * section already, as an embedded-attachment hit on the note that embeds it.
       */
      kind: "file";
      id: string;
      filename: string;
      folder: string;
      /**
       * The note this file is embedded in, when one of the note hits named it.
       *
       * `null` means no note in the current results references it, which is a
       * real answer and the reason this row exists at all: a file no note
       * references must still appear (the plan's acceptance criterion).
       */
      usedInTitle: string | null;
      usedInNoteId: NoteId | null;
    };

/**
 * Trailing debounce for the note-search dispatch (MYND-40): coalesces a
 * keystroke burst into one IPC per typing pause. ~120ms sits below the
 * ~100-150ms "instant" perception band, so the NOTES section still feels live
 * while cutting per-keystroke IPC. Flushed immediately on Enter.
 */
const NOTE_SEARCH_DEBOUNCE_MS = 120;

/** How many file rows the FILES section shows. A pointer, not a list. */
const MAX_FILE_ROWS = 5;

export function CommandPalette({
  open,
  onClose,
  ctx,
  isTrashed,
  isTemplate,
  isArchived,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  // Highlighted autocomplete suggestion (#207/#208). Arrows move it while the
  // suggestion strip is open; Enter/Tab complete it.
  const [suggestIndex, setSuggestIndex] = useState(0);
  // Which side the arrow keys are on while the strip is open. The strip and the
  // result list are ONE vertical list to the keyboard: ArrowDown off the last
  // suggestion lands on the first result, ArrowUp off the first result goes
  // back to the strip. It used to trap the arrows in the strip, so with a
  // single suggestion ("section:" for a bare "s") Up and Down cycled one row
  // and no result was reachable from the keyboard at all.
  const [inSuggest, setInSuggest] = useState(true);
  // Backend full-text results for the NOTES section (MYND-40). Populated by the
  // search effect below; empty while the query is empty.
  const [noteHits, setNoteHits] = useState<NoteSearchResult[]>([]);
  // The attachment catalog, read ONCE per open rather than per keystroke: it is
  // a decrypt of one blob, and a per-keystroke read would be a per-keystroke
  // decrypt for a list that changes only when a file is imported.
  const [catalog, setCatalog] = useState<readonly CatalogEntry[] | null>(null);
  // Client-side match-context snippets keyed by note id (only for body hits —
  // the index stores no body text, so each snippet is a `note_read` decrypt of a
  // VISIBLE result, generation-guarded by the effect's `cancelled` flag).
  const [snippets, setSnippets] = useState<Map<string, MatchSnippet>>(new Map());
  // Value-suggestion pools for the operator autocomplete (#207/#208): tag names
  // (for `tag:`) and folder paths (for `path:`), fetched once per open.
  const [tagPool, setTagPool] = useState<string[]>([]);
  const [folderPool, setFolderPool] = useState<string[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // The scrollable results container — used to keep the keyboard-selected row in
  // view as arrow nav walks past the fold (without it, the highlight can move to
  // a row below the visible area and read as "nothing happening").
  const listRef = useRef<HTMLDivElement>(null);
  // Carve-out modal: trap focus directly (not via ModalShell, which would
  // strip the input + arrow/Enter list navigation). Initial focus is the
  // search input. MYND-93.
  const modalRef = useRef<HTMLDivElement>(null);
  // The rest of the page goes INERT while this is open (myne-md/myne#728).
  // The focus trap above contains Tab; it does not stop a screen reader's
  // virtual cursor reading the page behind, and `aria-modal` is an assertion
  // some assistive technology ignores. Registered on the BACKDROP, which is
  // the whole overlay: registering the card would inert the backdrop it is in.
  const backdropRef = useRef<HTMLDivElement>(null);
  useOverlayInert(backdropRef, open);
  useFocusTrap(modalRef, { enabled: open, initialFocusRef: inputRef });
  // Monotonic dispatch counter for the note-search generation-guard (MYND-40):
  // each query dispatch claims the next value; only the latest-dispatched
  // response is applied (see `shouldApplyNoteSearchResult`).
  const latestSearchSeq = useRef(0);
  // Pending trailing-debounce timer for the note-search dispatch; cleared on
  // each query change and flushed on Enter.
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Operator-query wiring (MYND-303/307). The Saved Views run-context is the
  // single source of the live working set + leaf resolvers (tag/path/file/task/
  // property), reused verbatim so a palette query and a saved view resolve the
  // SAME way. An operator-free query never touches this — it keeps the exact
  // BM25 `note_search` path below.
  const viewCtx = useRunViewContext();
  const operatorDeps = useMemo(
    () => ({
      liveIds: viewCtx.liveIds,
      resolvers: viewCtx.resolvers,
      search: searchNotes,
      titleFor: (id: string) => viewCtx.rowFor(id).title,
      recencyFallback: viewCtx.recencyFallback,
    }),
    [viewCtx],
  );

  // Operator + value autocomplete (#207/#208). A partial operator token surfaces
  // the matching operators (`tag:`, `path:`…); a `<op>:<partial>` token surfaces
  // matching tag/folder VALUES. Both complete on Tab / click. Empty for a
  // plain-text query — no clutter on the common case.
  const suggestions = useMemo<
    Array<{ key: string; display: string; hint: string | undefined; next: string }>
  >(() => {
    const ops = searchOperatorSuggestions(query);
    if (ops.length > 0) {
      return ops.map((o) => ({
        key: `op:${o.op}`,
        display: `${o.op}:`,
        hint: t(o.hintKey),
        next: completeOperator(query, o.op),
      }));
    }
    const vals = searchValueSuggestions(query, { tags: tagPool, folders: folderPool });
    if (vals !== null) {
      return vals.values.map((v) => ({
        key: `val:${vals.op}:${v}`,
        display: `${vals.op}:${v}`,
        hint: undefined,
        next: completeValue(query, vals.op, v),
      }));
    }
    return [];
  }, [query, tagPool, folderPool, t]);

  // Reset state every time the palette opens.
  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIndex(0);
      setNoteHits([]);
      // Focus input on next tick (after mount + portal append).
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  // The value-suggestion pools (myne-md/myne#81: the FOLDER half below loads only
  // once a folder operator is typed). Best-effort: a locked vault leaves a pool
  // empty, so operator-NAME suggestions still work (#207/#208).
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void tagTree().then(
      (nodes) => {
        if (!cancelled) setTagPool(tagRows(nodes).map((r) => r.display));
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [open]);

  const wantsFolderPool = open && query.includes("folder:");
  useEffect(() => {
    if (!wantsFolderPool) return;
    let cancelled = false;
    void listFolderPaths().then(
      (fs) => {
        if (!cancelled) setFolderPool(fs.map((f) => f.path));
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [wantsFolderPool]);

  // Dispatch one backend full-text search for `q`, applying its result ONLY if
  // it is still the latest (generation-guard, MYND-40) — Tauri invoke is not
  // cancelable, so an earlier query's late response is dropped rather than
  // overwriting fresher results.
  const runNoteSearch = useCallback(
    (q: string) => {
      const seq = (latestSearchSeq.current += 1);
      // A plain query asks for the exact pass first and retries the folded one
      // only when THIS palette's own trashed/template filter leaves nothing: a
      // discarded exact hit must not suppress the folded pass (myne-md/myne#170).
      const visible = (hits: NoteSearchResult[]) =>
        hits.filter(
          (h) => !(isTrashed?.(h.note_id) ?? false) && !(isTemplate?.(h.note_id) ?? false),
        );
      const plain = async (): Promise<NoteSearchResult[]> => {
        const exact = await searchNotes(q, "exact");
        return visible(exact).length > 0 ? exact : await searchNotes(q, "folded");
      };
      // An operator/boolean/phrase query parses to a `FilterNode` and resolves
      // through the shared engine + ranker; a plain query keeps the untouched
      // BM25 path (no regression for the common case, MYND-303/307).
      const dispatch = queryHasOperators(q)
        ? runOperatorSearch(parseQuery(q), operatorDeps)
        : plain();
      void dispatch
        .then((hits) => {
          if (shouldApplyNoteSearchResult(seq, latestSearchSeq.current)) {
            setNoteHits(hits);
          }
        })
        .catch(() => {
          if (shouldApplyNoteSearchResult(seq, latestSearchSeq.current)) {
            setNoteHits([]);
          }
        });
    },
    [operatorDeps, isTrashed, isTemplate],
  );

  // Debounced NOTES-section search. A ~120ms trailing timer coalesces a
  // keystroke burst into one IPC per typing pause; the cleanup clears the
  // pending timer on every query change so only the last keystroke's timer
  // survives. An empty query searches nothing (the NOTES section is empty until
  // you type; COMMANDS still show). Composes with the generation-guard in
  // `runNoteSearch`. Enter flushes the timer (see `flushNoteSearch`).
  useEffect(() => {
    if (!open) return;
    if (query.trim() === "") {
      setNoteHits([]);
      return;
    }
    const timer = setTimeout(() => {
      searchTimer.current = null;
      runNoteSearch(query);
    }, NOTE_SEARCH_DEBOUNCE_MS);
    searchTimer.current = timer;
    return () => {
      clearTimeout(timer);
      searchTimer.current = null;
    };
  }, [open, query, runNoteSearch]);

  // Flush a pending debounced search immediately — the Enter handler calls this
  // so a fast "type then Enter" fires the search now instead of waiting out the
  // remaining debounce window.
  const flushNoteSearch = useCallback(() => {
    if (searchTimer.current !== null) {
      clearTimeout(searchTimer.current);
      searchTimer.current = null;
      runNoteSearch(query);
    }
  }, [query, runNoteSearch]);

  // Fetch match-context snippets for the visible body-hits (see `snippets`). The
  // BM25 index carries no body text, so each snippet is a `note_read` of a shown
  // result — capped, and dropped if the query/results change mid-flight
  // (`cancelled`). Attachment-content hits are excluded (their text isn't the
  // note body); title-only hits need no snippet (the term is in the title).
  useEffect(() => {
    const q = query.trim();
    if (!open || q === "" || noteHits.length === 0) {
      setSnippets(new Map());
      return;
    }
    const bodyHits = noteHits
      .filter(
        (h) =>
          (h.attachment_id ?? null) === null &&
          h.matched_in.body &&
          !(isTrashed?.(h.note_id) ?? false) &&
          !(isTemplate?.(h.note_id) ?? false),
      )
      .slice(0, SNIPPET_FETCH_CAP);
    if (bodyHits.length === 0) {
      setSnippets(new Map());
      return;
    }
    let cancelled = false;
    void Promise.all(
      bodyHits.map(async (h) => {
        try {
          const snip = extractMatchSnippet(await noteRead(h.note_id), q);
          return snip !== null ? ([h.note_id, snip] as const) : null;
        } catch {
          return null;
        }
      }),
    ).then((pairs) => {
      if (cancelled) return;
      const next = new Map<string, MatchSnippet>();
      for (const p of pairs) if (p !== null) next.set(p[0], p[1]);
      setSnippets(next);
    });
    return () => {
      cancelled = true;
    };
  }, [open, query, noteHits, isTrashed, isTemplate]);

  // The attachment catalog, read once per open (myne-md/myne#1075). A failed read
  // leaves the FILES section empty rather than failing the palette: a search box
  // that refuses to open because a blob could not be decrypted is worse than one
  // that answers the notes it can.
  useEffect(() => {
    if (!open) {
      setCatalog(null);
      return;
    }
    let cancelled = false;
    void catalogList()
      .then((rows) => {
        if (!cancelled) setCatalog(rows);
      })
      .catch(() => {
        if (!cancelled) setCatalog([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Unified row list (MYND-40): COMMANDS (frontend fuzzy over the visible action
  // registry) followed by NOTES (backend full-text hits, only while the query is
  // non-empty). Scores are NOT mixed across sections — each is sorted by its own
  // engine and the sections render in a fixed order, so a command never competes
  // with a BM25 note score. Arrow nav iterates this flat list across both
  // sections; section labels are injected at render time and are not selectable.
  const { rows, commandCount, noteCount } = useMemo(() => {
    const visibleActions: Array<{
      action: CommandAction;
      visibility: ActionVisibility;
    }> = [];
    for (const action of COMMAND_ACTIONS) {
      const v = action.visibility(ctx);
      if (v === "hidden") continue;
      visibleActions.push({ action, visibility: v });
    }
    const candidates = visibleActions.map((e) => ({
      item: e,
      haystacks: [e.action.label, e.action.id, e.action.category ?? ""],
    }));
    const commandRows: Row[] = fuzzyFilter(candidates, query).map(
      (m): Row => ({
        kind: "action",
        action: m.item.action,
        visibility: m.item.visibility,
      }),
    );

    const noteRows: Row[] =
      query.trim() === ""
        ? []
        : noteHits
            // Exclude trashed notes (MYND-133) and templates (MYND-186) from
            // search results. The Rust BM25 index still matches their bodies
            // (trashing / templating is a content edit), so the sidebar's
            // value-strict `trashed:` / `template:` markers — surfaced via the
            // `isTrashed` / `isTemplate` predicates — are the filter; restore /
            // convert-to-note re-includes the note.
            .filter(
              (h) =>
                !(isTrashed?.(h.note_id) ?? false) &&
                !(isTemplate?.(h.note_id) ?? false),
            )
            .map(
              (h): Row => ({
                kind: "note",
                id: h.note_id,
                title: h.title === "" ? t("common.untitled") : h.title,
                matchedIn: h.matched_in,
                // Archived notes STAY in search (archive ≠ soft-trash) — flagged
                // for the badge, not filtered out (MYND-331).
                archived: isArchived?.(h.note_id) ?? false,
                // MYND-448a: a hit on an embedded attachment's content links to
                // the same note but is badged distinctly. Normalize a missing
                // field (older payload / test fixture) to null so the body-match
                // hint still renders for a plain note hit.
                attachmentId: h.attachment_id ?? null,
              }),
            );

    // The FILES section (myne-md/myne#1075): a case-insensitive substring match
    // on the filename, capped so the section stays a pointer rather than a list.
    // A note hit that matched INSIDE an attachment already carries that
    // attachment's id, so "used in" costs nothing here: it is read off the hits
    // the NOTES section already returned.
    const needle = query.trim().toLowerCase();
    const usedBy = new Map<string, NoteSearchResult>();
    for (const hit of noteHits) {
      if (hit.attachment_id !== null && !usedBy.has(hit.attachment_id)) {
        usedBy.set(hit.attachment_id, hit);
      }
    }
    const fileRows: Row[] =
      needle.length < 2 || catalog === null
        ? []
        : catalog
            .filter((row) => row.filename.toLowerCase().includes(needle))
            .slice(0, MAX_FILE_ROWS)
            .map((row): Row => {
              const hit = usedBy.get(row.id);
              return {
                kind: "file",
                id: row.id,
                filename: row.filename,
                folder: (row as { folder?: string }).folder ?? "",
                usedInTitle: hit === undefined ? null : hit.title,
                usedInNoteId: hit === undefined ? null : hit.note_id,
              };
            });

    // `commandCount` and `noteCount` are the fixed boundaries between the three
    // sections in the flat list (commands, then notes, then files) — used for
    // section labels without re-scanning `rows`.
    return {
      rows: [...commandRows, ...noteRows, ...fileRows],
      commandCount: commandRows.length,
      noteCount: noteRows.length,
    };
  }, [query, ctx, noteHits, catalog, isTrashed, isTemplate, isArchived, t]);

  // Left-ribbon pin state (myne-md/myne#699). The rail and this palette read the
  // same `ribbon_items` pref, so a pin here shows up there with no extra wiring;
  // the write bumps the prefs nonce, which re-reads and re-renders this palette.
  const ribbonEligible = useMemo(() => ribbonEligibleIds(), []);
  const ribbonPinned = useMemo(
    () => resolveRibbonItems(ctx.prefs.ribbon_items, ribbonEligible),
    [ctx.prefs.ribbon_items, ribbonEligible],
  );
  const pinnedSet = useMemo(() => new Set(ribbonPinned), [ribbonPinned]);
  // A failed pin write changes nothing (the palette reads the same live prefs
  // as the rail, so only a successful write re-renders), which reads as
  // "nothing happened" unless it is said out loud. The Appearance roster is
  // not open to say it, so the palette carries its own one-line error.
  const [pinError, setPinError] = useState<string | null>(null);
  const togglePin = useCallback(
    (id: string) => {
      const next = pinnedSet.has(id)
        ? ribbonPinned.filter((x) => x !== id)
        : [...ribbonPinned, id];
      void setRibbonItems(next).then(
        () => setPinError(null),
        () => setPinError(t("commandPalette.pinError")),
      );
    },
    [pinnedSet, ribbonPinned, t],
  );

  // Clamp selected index when row count changes.
  useEffect(() => {
    if (selectedIndex >= rows.length) {
      setSelectedIndex(Math.max(0, rows.length - 1));
    }
  }, [rows.length, selectedIndex]);

  // Keep the keyboard-selected row scrolled into view (block: "nearest" so it
  // only scrolls when the row is actually outside the visible band). Guarded on
  // the method itself — jsdom (test env) doesn't implement scrollIntoView.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (el !== null && el !== undefined && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [selectedIndex, rows.length]);

  // A pointer over a row moves the same cursor the arrow keys move, so what is
  // highlighted and what Enter activates are always the same row. Hovering the
  // operator-suggestion strip leaves it first, because that strip owns its own
  // cursor and a hover in the results means the user is looking at the results.
  const onRowHover = useCallback(
    (index: number) => {
      if (inSuggest) setInSuggest(false);
      setSelectedIndex((prev) => (prev === index ? prev : index));
    },
    [inSuggest],
  );

  const close = useCallback(() => {
    setQuery("");
    setSelectedIndex(0);
    onClose();
  }, [onClose]);

  /**
   * `viaKey` is threaded rather than assumed, and it reaches exactly one action.
   *
   * `trash.empty` opens a dialog whose Enter destroys note keys, and it opens
   * DURING the Enter keydown that selected this row, so the key may still be
   * down when the dialog's own listener starts. The dialog refuses Enter until a
   * keyup when it is told a key opened it. Telling it unconditionally is wrong
   * the other way: a row that was clicked leaves no key to release, so the first
   * Enter would be eaten on a dialog that has to answer the first press.
   */
  const runRow = useCallback(
    async (row: Row, viaKey: boolean) => {
      if (row.kind === "action") {
        if (row.visibility === "disabled") return;
        close();
        recordCommandRun(row.action.id);
        try {
          await row.action.run({ ...ctx, activatedByKey: viaKey });
        } catch {
          /* action failure surfaces via the action's own UX (toast / banner) */
        }
      } else if (row.kind === "file") {
        // **The file opens where it lives.** A file embedded in a note opens that
        // note, because that is where you can act on it; a file no note references
        // opens the library, which is the only surface that can show it at all.
        close();
        try {
          if (row.usedInNoteId !== null) {
            await ctx.onSelectNote(row.usedInNoteId);
          } else {
            ctx.onOpenAttachments();
          }
        } catch {
          /* selection failure surfaces via the host's own UX */
        }
      } else {
        close();
        try {
          await ctx.onSelectNote(row.id);
          // MYND-448b: after the note opens, scroll the editor to the first
          // literal occurrence of the query and select it (graceful no-op when
          // the hit was stem-only, i.e. no term occurs literally).
          const q = query.trim();
          if (q !== "") requestRevealMatch(row.id, q);
        } catch {
          /* selection failure surfaces via sidebar UX */
        }
      }
    },
    [ctx, close, query],
  );

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      // While the autocomplete strip is open (#207/#208), Arrow/Tab/Enter drive
      // the SUGGESTIONS, not the results below — the user is picking an operator
      // or a tag/folder value. Enter on a no-op completion (the token already IS
      // the value) falls through to run the search instead.
      if (suggestions.length > 0) {
        const last = suggestions.length - 1;
        if (e.key === "ArrowDown" && inSuggest) {
          e.preventDefault();
          if (suggestIndex >= last && rows.length > 0) {
            setInSuggest(false);
            setSelectedIndex(0);
          } else {
            setSuggestIndex((i) => Math.min(i + 1, last));
          }
          return;
        }
        if (e.key === "ArrowUp" && inSuggest) {
          e.preventDefault();
          setSuggestIndex((i) => Math.max(i - 1, 0));
          return;
        }
        if (e.key === "ArrowUp" && !inSuggest && selectedIndex === 0) {
          e.preventDefault();
          setInSuggest(true);
          setSuggestIndex(last);
          return;
        }
        const active = suggestions[Math.min(suggestIndex, last)];
        // Tab completes from either side: the strip's own hint promises it.
        if (e.key === "Tab") {
          e.preventDefault();
          setQuery(active.next);
          setSuggestIndex(0);
          setInSuggest(true);
          return;
        }
        if (e.key === "Enter" && inSuggest && active.next !== query) {
          e.preventDefault();
          setQuery(active.next);
          setSuggestIndex(0);
          return;
        }
        // Enter on a no-op completion falls through to run the highlighted result.
      }
      // Alt+P toggles the highlighted row's ribbon pin (myne-md/myne#699): the
      // keyboard path, so pinning is not mouse-only. `e.code` rather than
      // `e.key`, because on macOS Option+P reports key "π" and would otherwise
      // both miss the toggle and type a character into the query. A
      // non-eligible or note row is a no-op rather than an error.
      if (e.altKey && e.code === "KeyP") {
        e.preventDefault();
        const row = rows[selectedIndex];
        if (row?.kind === "action" && row.action.ribbon !== undefined) {
          togglePin(row.action.id);
        }
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((i) => (rows.length === 0 ? 0 : (i + 1) % rows.length));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((i) =>
          rows.length === 0 ? 0 : (i - 1 + rows.length) % rows.length,
        );
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        // Fire any pending debounced search now (don't make selection wait the
        // remaining window); then act on the current selection.
        flushNoteSearch();
        const row = rows[selectedIndex];
        if (row !== undefined) void runRow(row, true);
        return;
      }
    },
    [rows, selectedIndex, runRow, close, flushNoteSearch, suggestions, suggestIndex, inSuggest, query, togglePin],
  );

  const onBackdropClick = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (e.target === e.currentTarget) close();
    },
    [close],
  );

  if (!open) return null;

  // Label the sections only when both are present — a single-section list reads
  // cleaner unlabeled. The flat `rows` list is `[...commands, ...notes]`, so the
  // NOTES section starts at index `commandCount`.
  // Three sections now, so the labels appear when more than one is present.
  const noteStart = commandCount;
  const fileStart = commandCount + noteCount;
  const showSectionLabels =
    [commandCount > 0, noteCount > 0, rows.length > fileStart].filter(Boolean).length > 1;

  return (
    <div ref={backdropRef} style={BACKDROP_STYLE} onClick={onBackdropClick} role="presentation">
      <div
        ref={modalRef}
        style={MODAL_STYLE}
        role="dialog"
        aria-label={t("commandPalette.dialogLabel")}
        data-testid="palette.dialog"
      >
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSelectedIndex(0);
            setSuggestIndex(0);
            setInSuggest(true);
          }}
          onKeyDown={onKeyDown}
          placeholder={t("commandPalette.searchPlaceholder")}
          aria-label={t("commandPalette.searchPlaceholder")}
          // Combobox (myne#728, task 5), the `SettingsSearch` pattern.
          // `aria-controls` is set only while there is something to control,
          // so the reference never dangles.
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={rows.length > 0}
          aria-controls={rows.length > 0 ? LIST_ID : undefined}
          // Named only while the index still points at a rendered row. A
          // clamp would be fiction: in the one frame where the rows have
          // shrunk (an async note-search result landing) and the clamping
          // effect has not run yet, NO row carries `aria-selected`, so naming
          // the last one would claim a highlight that is not on screen.
          aria-activedescendant={
            selectedIndex < rows.length ? paletteOptionId(selectedIndex) : undefined
          }
          style={INPUT_STYLE}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          data-testid="palette.input"
        />
        {suggestions.length > 0 && (
          <div style={SUGGEST_LIST_STYLE} data-testid="palette.operator-suggestions">
            {suggestions.map((s, i) => {
              const active = inSuggest && i === Math.min(suggestIndex, suggestions.length - 1);
              return (
                <button
                  key={s.key}
                  type="button"
                  style={{
                    ...SUGGEST_ROW_STYLE,
                    background: active ? "var(--paper-3)" : "transparent",
                  }}
                  data-testid="palette.operator-suggestion"
                  data-active={active ? "true" : "false"}
                  onMouseEnter={() => {
                    setSuggestIndex(i);
                    setInSuggest(true);
                  }}
                  // onMouseDown, not onClick: fires before the input blurs, so the
                  // caret + query survive the completion.
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setQuery(s.next);
                    setSuggestIndex(0);
                    inputRef.current?.focus();
                  }}
                >
                  <span style={SUGGEST_OP_STYLE}>{s.display}</span>
                  {s.hint !== undefined && (
                    <span style={SUGGEST_HINT_STYLE}>{s.hint}</span>
                  )}
                  {active && (
                    <span style={{ ...SUGGEST_KEY_STYLE, marginInlineStart: "auto" }}>
                      {t("commandPalette.operatorHint")}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
        <div
          id={LIST_ID}
          style={LIST_STYLE}
          role="listbox"
          // Named (myne#728, task 4). A listbox with no name announces as
          // "list box" and nothing else; the dialog's own name does not carry
          // down to it. The results are commands AND notes, so the name says
          // both rather than borrowing the dialog's.
          aria-label={t("commandPalette.resultsLabel")}
          ref={listRef}
        >
          {rows.length === 0 ? null : (
            rows.map((row, i) => {
              // Inject a section label before the first command row and before
              // the first note row (only when both sections are present).
              const label = !showSectionLabels
                ? null
                : i === 0 && commandCount > 0
                  ? t("commandPalette.sectionCommands")
                  : i === noteStart && noteCount > 0
                    ? t("commandPalette.sectionNotes")
                    : i === fileStart && rows.length > fileStart
                      ? t("commandPalette.sectionFiles")
                      : null;
              const key =
                row.kind === "action"
                  ? row.action.id
                  : row.kind === "file"
                    ? `file:${row.id}`
                    : // MYND-448a: disambiguate a note-body row from its
                      // attachment-content row(s) — both carry the same note id.
                      `note:${row.id}:${row.attachmentId ?? ""}`;
              return (
                <Fragment key={key}>
                  {label !== null && (
                    <div style={SECTION_LABEL_STYLE}>{label}</div>
                  )}
                  {renderRow(
                    row,
                    i,
                    i === selectedIndex && !(suggestions.length > 0 && inSuggest),
                    runRow,
                    onRowHover,
                    t,
                    row.kind === "note" && row.attachmentId === null
                      ? snippets.get(row.id)
                      : undefined,
                    row.kind === "action" ? pinnedSet.has(row.action.id) : false,
                    togglePin,
                  )}
                </Fragment>
              );
            })
          )}
        </div>
        {rows.length === 0 && (
          // Announced (myne#728): typing a query that matches nothing is a
          // state change the user has to be told about, and a silent list is
          // indistinguishable from a list still loading.
          //
          // OUTSIDE the listbox, and that placement is the whole point. A
          // `role="listbox"` may own only `option` and `group` children, so a
          // roled child of any other kind is an `aria-required-children`
          // violation - the very rule this branch removes from the axe
          // baseline. A child with NO role is descended through and costs
          // nothing; `role="status"` is collected and rejected. The listbox
          // stays mounted and empty so the combobox's `aria-controls` and
          // `aria-activedescendant` wiring keeps pointing at something real.
          <div style={EMPTY_STYLE} role="status">
            {t("common.nomatches")}
          </div>
        )}
        {pinError !== null && (
          <div style={PIN_ERROR_STYLE} role="alert" data-testid="palette.pin-error">
            {pinError}
          </div>
        )}
      </div>
    </div>
  );
}

function renderRow(
  row: Row,
  index: number,
  selected: boolean,
  runRow: (row: Row, viaKey: boolean) => void | Promise<void>,
  /** Move the keyboard cursor onto the row the pointer is over (owner report,
   *  2026-12-07: a list this long read as unpickable because nothing under the
   *  pointer ever highlighted). The operator-suggestion rows above already work
   *  this way; this is the same rule for the results. */
  onHover: (index: number) => void,
  t: (key: string, options?: Record<string, unknown>) => string,
  snippet: MatchSnippet | undefined,
  pinned: boolean,
  togglePin: (id: string) => void,
) {
  const isDisabled = row.kind === "action" && row.visibility === "disabled";
  const baseStyle = isDisabled
    ? ROW_DISABLED_STYLE
    : selected
      ? ROW_SELECTED_STYLE
      : ROW_STYLE;
  // A note row carrying a snippet stacks title-line over snippet-line (column);
  // every other row stays the single centred flex row.
  const style =
    snippet !== undefined
      ? { ...baseStyle, flexDirection: "column" as const, alignItems: "stretch" as const, gap: 3 }
      : baseStyle;
  // Keystroke hint for an enabled action row. The canonical binding renders as
  // keycaps (SYNC-3, #184 — legible per-key caps, not a cramped mono run); the
  // hand-typed `kbd` literal is a text fallback only, for the rare action with no
  // `defaultBinding` chord.
  const actionBinding =
    row.kind === "action" && !isDisabled ? row.action.defaultBinding : undefined;
  const kbdFallback =
    row.kind === "action" && !isDisabled && actionBinding === undefined
      ? row.action.kbd
      : undefined;
  return (
    <div
      style={style}
      id={paletteOptionId(index)}
      role="option"
      aria-selected={selected}
      aria-disabled={isDisabled}
      data-row-index={index}
      data-testid="palette.option"
      data-kind={row.kind}
      data-action-id={row.kind === "action" ? row.action.id : undefined}
      data-note-id={row.kind === "note" ? row.id : undefined}
      // `mousemove`, not `mouseenter`: a wheel scroll that slides rows under a
      // resting pointer must not steal the cursor from the keyboard.
      onMouseMove={() => onHover(index)}
      onMouseDown={(e) => {
        e.preventDefault();
        if (!isDisabled) void runRow(row, false);
      }}
    >
      {row.kind === "action" ? (
        <>
          <span style={{ flex: 1 }}>{row.action.label}</span>
          {row.action.category !== undefined && (
            <span style={CATEGORY_STYLE}>{row.action.category}</span>
          )}
          {/* Left-ribbon pin toggle (myne-md/myne#699): only ribbon-eligible
              actions show it, and a disabled action offers nothing to pin.

              A MOUSE affordance, outside the accessibility tree, and the
              real-render axe gate is what settled it (myne-md/myne#728). It
              was a focusable `<button>` inside a `role="option"`, and
              `option` is one of ARIA's children-presentational roles, so
              that is `nested-interactive`: 19 nodes on a normal palette.
              The rule was in the axe baseline task 17 deleted, so the
              deletion is what surfaced it rather than anything new here.

              There is no DOM shape that keeps a focusable control inside a
              listbox option, the same bind the per-tab close is in. The
              keyboard path is not lost, which is why this is the right
              trade: Settings, Appearance, Customize ribbon is a full
              keyboard-operable roster of the same pins, and the rail itself
              has a right-click menu. */}
          {!isDisabled && row.action.ribbon !== undefined && (
            <span
              aria-hidden="true"
              title={pinned ? t("commandPalette.unpin") : t("commandPalette.pin")}
              data-testid="palette.pin"
              data-command-id={row.action.id}
              data-pinned={pinned ? "true" : "false"}
              onMouseDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
                togglePin(row.action.id);
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                border: 0,
                background: "transparent",
                color: pinned ? "var(--accent)" : "var(--fg-3)",
                cursor: "pointer",
              }}
            >
              <Icon name="pin" size={16} />
            </span>
          )}
          {isDisabled && row.action.disabledHint !== undefined && (
            <span style={HINT_STYLE}>{row.action.disabledHint}</span>
          )}
          {actionBinding !== undefined && <Keycaps chord={actionBinding} />}
          {kbdFallback !== undefined && <span style={HINT_STYLE}>{kbdFallback}</span>}
        </>
      ) : row.kind === "file" ? (
        <>
          <div
            style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", width: "100%" }}
            data-file-id={row.id}
          >
            <span style={{ flexShrink: 0, color: "var(--fg-3)" }}>
              <Icon name="paperclip" size={12} />
            </span>
            <span
              style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            >
              {row.filename}
            </span>
            {/* **Where it is used.** A file embedded in a note names that note,
                because that is where it can be acted on; a file no note
                references says so rather than staying silent, which is the
                difference between "unused" and "we did not look". */}
            <span style={HINT_STYLE} data-testid="palette.file-used-in">
              {row.usedInTitle === null
                ? t("commandPalette.fileUnused")
                : t("commandPalette.fileUsedIn", { title: row.usedInTitle })}
            </span>
            {row.folder !== "" && (
              <span style={HINT_STYLE}>{row.folder.replace(/\/$/, "")}</span>
            )}
          </div>
        </>
      ) : (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", width: "100%" }}>
            <span
              style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            >
              {row.title}
            </span>
            {/* Archived marker (MYND-331): an archived note still appears in search
                (archive ≠ soft-trash) — a small badge tells the user why it is not
                in the working tree. */}
            {row.archived && (
              <span
                style={ARCHIVED_BADGE_STYLE}
                data-testid="palette.archived-badge"
                title={t("commandPalette.archivedBadgeTitle")}
              >
                <Icon name="archive" size={12} />
                {t("commandPalette.archivedBadge")}
              </span>
            )}
            {/* MYND-448a: an embedded-attachment content hit — the query matched
                inside a file embedded in this note, not the note's own text. A
                paperclip badge distinguishes it from a body hit; opening the row
                still opens the embedding note. Takes precedence over the body-match
                hint (an attachment doc's "body" is the extracted file text). */}
            {row.attachmentId !== null ? (
              <span
                style={ARCHIVED_BADGE_STYLE}
                data-testid="palette.attachment-badge"
                title={t("commandPalette.matchedInAttachmentTitle")}
              >
                <Icon name="paperclip" size={12} />
                {t("commandPalette.matchedInAttachment")}
              </span>
            ) : (
              /* Body-only match (MYND-40): shown only when there is no inline
                 snippet below (a stem-only hit the client-side snippet couldn't
                 locate literally) — otherwise the snippet itself IS the "why". */
              snippet === undefined &&
              row.matchedIn.body &&
              !row.matchedIn.title && (
                <span style={HINT_STYLE}>{t("commandPalette.matchedInBody")}</span>
              )
            )}
          </div>
          {/* The match-context snippet (client-side; body hits only) — the
              matched span lifts to full foreground so "what matched" is obvious. */}
          {snippet !== undefined && (
            <div style={SNIPPET_STYLE} data-testid="palette.snippet">
              {snippet.before}
              <mark style={SNIPPET_MATCH_STYLE}>{snippet.match}</mark>
              {snippet.after}
            </div>
          )}
        </>
      )}
    </div>
  );
}
