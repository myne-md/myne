// The home surface (myne-md/myne#1074).
//
// ── What this surface is ────────────────────────────────────────────────────
// A composable board of widgets that answers "where was I, and what is due". The
// widgets render modules that already own their data; the surface owns only the
// ARRANGEMENT, which is a synced preference (`prefs.home_cards`) plus a
// device-local "open this on start" switch that now lives in Settings.
//
// ── A bento grid, not two column stacks ────────────────────────────────────
// The old layout ran two independent column stacks, which is masonry, and masonry
// leaves holes: a tall card on the left pushed everything beside it down and left
// dead space under the short one. This is a 12-column grid with quarter-step
// widths and DENSE auto-placement, so a card that does not fit the remaining
// columns is filled by the next one instead of leaving a gap.
//
// The stored `span` is still 1..=4 (a quarter, half, three quarters, or the full
// width) because the wire format must not change: a wider span is a row an older
// client DROPS, and a card that vanishes is worse than a coarse width step.
//
// ── Editing happens in place ───────────────────────────────────────────────
// No "arrange" screen: a drag handle, a corner to resize, a header menu and the
// keyboard (Space, arrows, Shift+arrows, Delete) all write the same array through
// `HomeLayoutContext`.
//
// ── No page title ──────────────────────────────────────────────────────────
// The `<h1>Home</h1>` above cards that are themselves titled was a label on a
// label, and it cost the first 64 pixels of the board.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "../../components/primitives/Icon";
import { IconButton } from "../../components/primitives/IconButton";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { dateTimeDisplay, formatCivilDate, todayIn } from "../../lib/datetimeFormat";
import { ribbonCommands } from "../ribbonCommands";
import { setHomeCards, type HomeCard } from "../../lib/prefs";
import { usePrefs } from "../../hooks/usePrefs";
import {
  HOME_CARD_GROUPS,
  HOME_GROUP_LABEL_KEY,
  HOME_MAX_ROWS,
  HOME_ROW_UNIT,
  homeCardSpec,
  minRowsOf,
  minSpanOf,
  resolveHomeCards,
  normalizeHomeCards,
  rowsOf,
  HOME_CARD_SPECS,
  DEFAULT_HOME_CARDS,
  bodyFloorOf,
} from "./homeCards";
import { HOME_CARD_DEFS } from "./cardBodies";
import { HomeLayoutContext, type HomeLayoutApi } from "./HomeLayoutContext";
import {
  addCard,
  insertCard,
  moveCard,
  removeCard,
  resizeCard,
  mergeCardOptions,
  resizeCardRows,
  sameArrangement,
  setCardOptions,
} from "./homeLayout";
import { dismissToast, toast } from "../../components/toast/toastStore";

/** The desktop grid's column count. A stored span of 1..4 means 3/6/9/12 of these. */
const COLUMNS = 12;

/** One quarter of the grid: the unit a stored span is expressed in. */
const SPAN_UNIT = COLUMNS / 4;

/** The gutter between two cards on both axes, as a number because the drag
 *  arithmetic needs it. */
const GRID_GAP = 16;

/** The width the board's usable columns are capped at; the grid is drawn wider and
 *  fades at its edges (owner, 2026-12-05). */
const BOARD_MAX_WIDTH = 1120;

/**
 * The widths below which the board re-flows to 6 and then to 2 columns.
 *
 * Measured on the surface's OWN box rather than the window: this surface can be a
 * narrow pane beside a note on a wide screen, and the story catalogue pins the
 * story's width while the browser window stays wide.
 *
 * Re-flowing is not re-arranging: the stored span is untouched, and a phone that
 * shows one column still shows the cards in the order the user chose.
 */
const TWO_COLUMN_PX = 560;
const SIX_COLUMN_PX = 900;

function columnsFor(width: number): number {
  if (width < TWO_COLUMN_PX) return 2;
  if (width < SIX_COLUMN_PX) return 6;
  return COLUMNS;
}

/** A stored span, mapped onto the columns available. Never zero. */
function spanFor(stored: number, columns: number): number {
  if (columns === COLUMNS) return Math.min(stored, 4) * SPAN_UNIT;
  if (columns === 6) {
    // Quarters become 1..6 of six, on odd counts so it reads bento, not binary.
    const mapped = [2, 3, 5, 6];
    return mapped[Math.min(Math.max(stored, 1), 4) - 1] ?? 6;
  }
  // Two columns: everything narrower than half takes one, the rest takes both.
  return stored >= 2 ? 2 : 1;
}

export function HomeSurface() {
  const { t } = useTranslation();
  const { prefs } = usePrefs();
  // Two lists, and the difference is load bearing: `stored` is what the codec
  // carries, `cards` is what the board draws. The draw list drops the widgets
  // waiting for the AI opt-in, so an edit built from it would write that row away
  // on every device. Every operation runs on `stored`; only the render filters.
  const stored = useMemo(
    () => normalizeHomeCards(prefs.home_cards ?? DEFAULT_HOME_CARDS),
    [prefs.home_cards],
  );
  const cards = useMemo(
    () => resolveHomeCards(stored, prefs.ai_enabled),
    [stored, prefs.ai_enabled],
  );

  // **Writes are a queue of OPERATIONS, not of precomputed lists.** A captured
  // list goes stale the moment another write lands; an operation (`cards => cards`)
  // has no base to go stale, so two quick edits compose instead of overwriting each
  // other and a card the host synced in meanwhile is carried rather than dropped.
  const host = useRef<readonly HomeCard[]>(stored);
  const live = useRef<readonly HomeCard[]>(stored);
  const confirmed = useRef<readonly HomeCard[]>(stored);
  // What the host had before the write in flight: the baseline the peer's list is
  // compared against (see `merge`).
  const sentFrom = useRef<readonly HomeCard[]>(stored);
  const queue = useRef<Array<(cards: readonly HomeCard[]) => HomeCard[]>>([]);
  const draining = useRef(false);
  // Ids this session removed: a peer's list can still carry one (its write
  // predates ours) and putting it back would reverse a deliberate removal.
  const removed = useRef<Set<string>>(new Set());
  // Cards put back with an undo: a peer snapshot that predates the undo must not
  // filter them out again. The entry goes once the host reports the card.
  const restored = useRef<Set<string>>(new Set());
  // Set when `stored` moves while a batch is running: that value did not come
  // from the list the batch started on, so it is another device's answer.
  const peer = useRef(false);

  // **Three-way merge of our unacknowledged edits onto the host's list.**
  //
  // `confirmed` is the last list the host took from us and `live` is that plus
  // every edit since, so a card in both shows which fields this session touched.
  // Each field we changed is replayed onto the peer's card, each field we did not
  // keeps the peer's newer value, a card the peer removed stays removed, and a
  // card the peer added is carried.
  const merge = (): readonly HomeCard[] => {
    // `host` differs from `confirmed` for one of two reasons: another device's
    // list arrived (`peer` is set), or our own write has not echoed back yet and
    // `host` is simply the list we started from. Only the first is a base.
    if (!peer.current) return live.current;
    const base = new Map(host.current.map((card) => [card.id, card]));
    const was = new Map(sentFrom.current.map((card) => [card.id, card]));
    const out: HomeCard[] = [];
    const seen = new Set<string>();
    // Our order first, because dragging a card is itself an edit.
    for (const mine of live.current) {
      if (removed.current.has(mine.id)) continue;
      const before = was.get(mine.id);
      const theirs = base.get(mine.id);
      if (theirs === undefined) {
        // The peer's list does not carry it. Keep it only if it is OURS: added by
        // this session, or put back by an undo. Otherwise the peer removed it.
        if (before !== undefined && !restored.current.has(mine.id)) continue;
        out.push(mine);
      } else if (before === undefined) {
        out.push(mine);
      } else {
        out.push({
          ...theirs,
          span: mine.span !== before.span ? mine.span : theirs.span,
          // KEY BY KEY: this session owns the options it changed and nothing else,
          // so a height resize and a peer's typed text survive each other.
          options: mergeCardOptions(mine, before, theirs),
        });
      }
      seen.add(mine.id);
    }
    for (const card of host.current) {
      if (seen.has(card.id) || removed.current.has(card.id)) continue;
      out.push(card);
    }
    return out;
  };

  useEffect(() => {
    host.current = stored;
    // The register clears only when the host hands back the list this session
    // wrote, which is the undo landing. Any other list that happens to carry the
    // id, such as a peer's arrangement taken before the undo, says nothing about
    // whether our write survived.
    if (sameArrangement(stored, confirmed.current)) {
      restored.current.clear();
      // Our own write came back, so it is the list the host now holds.
      sentFrom.current = stored;
    }
    // While a batch runs the host's answer is held for `merge` to build the next
    // base from, because adopting it here would discard the edits already sent.
    peer.current = true;
    if (draining.current) return;
    live.current = merge();
    peer.current = false;
    confirmed.current = stored;
    // The list just adopted IS what our next delta is measured against; leaving
    // the old baseline would replay our now-identical fields over a peer's later
    // change to the same card.
    sentFrom.current = live.current;
  }, [stored]);

  const drain = useCallback(async () => {
    if (draining.current) return;
    draining.current = true;
    try {
      while (queue.current.length > 0) {
        const batch = queue.current;
        queue.current = [];
        let next = merge();
        peer.current = false;
        for (const operation of batch) next = operation(next);
        if (sameArrangement(live.current, next) && sameArrangement(host.current, next)) continue;
        live.current = next;
        const before = confirmed.current;
        sentFrom.current = before;
        try {
          await setHomeCards(next);
          confirmed.current = next;
          // A peer's list that arrived during the write is not answered by that
          // write: the write carried the list from before it. Correct it now
          // rather than leaving the deleted card on the host until the next edit.
          if (peer.current) {
            const corrected = merge();
            peer.current = false;
            if (!sameArrangement(corrected, next)) {
              sentFrom.current = host.current;
              queue.current.unshift(() => [...corrected]);
            }
          }
        } catch (error: unknown) {
          // A refused write is not an edit that landed: the base returns to what
          // the host last confirmed, or one refusal would poison every later edit.
          live.current = confirmed.current;
          // **Unless a peer's list arrived while this write was in flight.** That
          // list is the host's real answer, and the batch was refused, so nothing of
          // ours survived it — but it arrives through `merge()`, which is the only
          // path that skips a card this session removed and keeps one it restored
          // with Undo. Adopting `host.current` raw resurrected a deletion and could
          // drop a rescued card on the next write (review finding, myne-md/myne#159).
          if (peer.current) {
            const adopted = merge();
            peer.current = false;
            live.current = adopted;
            confirmed.current = adopted;
            sentFrom.current = adopted;
          }
          // A locked slot means the session ended before the write: the person is
          // on the lock screen, where a toast about a board they can no longer see
          // is noise rather than information.
          if (!String(error).includes("SlotNotUnlocked")) {
            toast({
              message: t("notes.home.saveFailed"),
              variant: "error",
              testId: "home.save-failed",
            });
          }
        }
      }
    } finally {
      draining.current = false;
      // The echo reload of the write we just made arrives next, and it is our own
      // list rather than a peer's, so the host is re-read from the queue's answer.
      host.current = live.current;
    }
  }, [t]);

  const patch = useCallback(
    (operation: (current: readonly HomeCard[]) => HomeCard[]) => {
      queue.current.push(operation);
      void drain();
    },
    [drain],
  );

  // Indices in the drawn list are not indices in the stored one, so both ends of
  // a move are resolved by id.
  const moveTo = useCallback((current: readonly HomeCard[], fromId: string, toId: string) => {
    const from = current.findIndex((card) => card.id === fromId);
    const to = current.findIndex((card) => card.id === toId);
    return from < 0 || to < 0 ? [...current] : moveCard(current, from, to);
  }, []);

  // Every removal undo raised here, by the card it would put back: two removals
  // leave TWO live actions, both closing over this vault's cards.
  const undoToasts = useRef<Map<number, string>>(new Map());
  // The cards those undos would restore, so a reset can carry typed options.
  const removedCards = useRef<Map<string, HomeCard>>(new Map());

  // Removal is reversible rather than confirmed: the card may hold text the user
  // typed, and an undo carries that text back without a dialog in the way.
  const removeWithUndo = useCallback(
    (card: HomeCard) => {
      // The snapshot comes from the LIVE list, not from the render: a markdown
      // draft committed a moment ago is already in `latest`, and a stale card
      // would bring the undo back with the text from before it.
      // Resolved against the drawn list's SOURCE, which includes a peer snapshot
      // that has not been folded into `live` yet: the board draws `stored`, so a
      // card it shows must be removable.
      const source = merge();
      const at = source.findIndex((candidate) => candidate.id === card.id);
      const removing = source[at];
      if (at < 0 || removing === undefined) return;
      removed.current.add(removing.id);
      removedCards.current.set(removing.id, removing);
      patch((current) => removeCard(current, card.id));
      undoToasts.current.set(toast({
        message: t("notes.home.a11y.removed", {
          name: t(homeCardSpec(removing.kind)?.labelKey ?? "notes.home.cards.unknown"),
        }),
        action: {
          label: t("notes.list.undo"),
          onAction: () => {
            // An undo makes the removal never have happened: leaving the id in the
            // register would let the next peer snapshot filter the card straight
            // back out, so the restored card and its text would vanish on save.
            removed.current.delete(removing.id);
            removedCards.current.delete(removing.id);
            restored.current.add(removing.id);
            patch((current) => insertCard(current, removing, at));
          },
          testId: "home.card-undo",
        },
        testId: "home.card-removed",
      }), removing.id);
    },
    [patch, t],
  );

  // **The undo does not outlive the surface.** The toast store is app-wide and its
  // action closes over THIS vault's cards, so an Undo pressed after another vault
  // unlocked would write them into it. Both leaving paths unmount here.
  useEffect(() => {
    const raised = undoToasts.current;
    return () => {
      for (const id of raised.keys()) dismissToast(id);
      raised.clear();
    };
  }, []);

  // Reset destroys typed text in every options object.
  const resetWithUndo = useCallback(() => {
    // An emptied board is what reset exists to recover from: no early return, and
    // the undo's snapshot is then the empty list.
    const snapshot = merge().map((card) => ({ ...card }));
    patch(() => {
      removed.current.clear();
      restored.current.clear();
      // A reset restores the arrangement; text in a card it brings back is the user's.
      const before = removedCards.current;
      removedCards.current = new Map();
      return DEFAULT_HOME_CARDS.map((card) => {
        const mine = before.get(card.id);
        return mine?.options === undefined ? { ...card } : { ...card, options: mine.options };
      });
    });
    undoToasts.current.set(
      toast({
        message: t("notes.home.resetDone"),
        action: {
          label: t("notes.list.undo"),
          onAction: () => patch(() => snapshot),
          testId: "home.board-reset-undo",
        },
        testId: "home.board-reset",
      }),
      "",
    );
  }, [merge, patch, t]);

  // A re-added card must leave the removal register or later writes drop it.
  const addWithRegister = useCallback(
    (kind: string) => {
      patch((current) => {
        const next = addCard(current, kind);
        const added = next.find((card) => !current.some((before) => before.id === card.id));
        if (added !== undefined) {
          removed.current.delete(added.id);
          restored.current.delete(added.id);
          removedCards.current.delete(added.id);
        }
        return next;
      });
    },
    [patch],
  );

  const setOptions = useCallback(
    (id: string, options: Readonly<Record<string, string>>) => {
      patch((current) => setCardOptions(current, id, options));
    },
    [patch],
  );

  const layout: HomeLayoutApi = useMemo(
    () => ({ cards, patch, setOptions }),
    [cards, patch, setOptions],
  );

  // Measured, not windowed: see `columnsFor`.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const boardRef = useRef<HTMLDivElement | null>(null);
  const cardsRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(COLUMNS * 120);
  /** The first column rule's offset inside the full-width wrapper, the step
   *  between rules, and the band the RESTING board occupies in that wrapper -
   *  everything outside it is grid the board cannot use. Measured, because the
   *  cap is a `min(100%, …)`. */
  const [guides, setGuides] = useState<{
    offset: number;
    step: number;
    rowOffset: number;
    usableStart: number;
    usableEnd: number;
  } | null>(null);
  useEffect(() => {
    const el = rootRef.current;
    if (el === null) return;
    const observer = new ResizeObserver((entries) => {
      const measured = entries[0]?.contentRect.width ?? el.clientWidth;
      if (measured > 0) setWidth(measured);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const columns = columnsFor(width);
  useLayoutEffect(() => {
    const board = boardRef.current;
    const cardsEl = cardsRef.current;
    if (board === null || cardsEl === null) return;
    const boardRect = board.getBoundingClientRect();
    const gridRect = cardsEl.getBoundingClientRect();
    if (gridRect.width <= 0) {
      setGuides(null);
      return;
    }
    const column = (gridRect.width - GRID_GAP * (columns - 1)) / columns;
    const step = column + GRID_GAP;
    setGuides({
      // The middle of the first gutter, so no rule hides under a card.
      offset: gridRect.left - boardRect.left + step - GRID_GAP / 2,
      step,
      // Rows start where the first card does, so a rule marks the line a card sits on.
      rowOffset: gridRect.top - boardRect.top,
      // The columns a card may occupy: the capped board's own box. The rules go
      // on past it, because the grid IS the full pane's and the tone says where
      // content can land (owner, 2026-12-07).
      usableStart: gridRect.left - boardRect.left,
      usableEnd: gridRect.right - boardRect.left,
    });
  }, [columns, cards.length, width]);

  // ── Drag to reorder ─────────────────────────────────────────────────────
  // Pointer events rather than a drag library: the repo carries none, and the
  // behaviour needed is small and specific (a handle, a threshold, an index).
  const [dragging, setDragging] = useState<{ id: string; from: number; to: number } | null>(null);
  const dragRef = useRef<{ id: string; from: number; pointerId: number; moved: boolean } | null>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());

  const indexAt = useCallback((x: number, y: number): number => {
    // The hit test reads the DOM, because the answer IS where the cards are.
    let best = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const [id, el] of cardRefs.current) {
      const rect = el.getBoundingClientRect();
      const inRow = y >= rect.top - rect.height / 2 && y <= rect.bottom + rect.height / 2;
      const distance = Math.abs(x - (rect.left + rect.width / 2)) + (inRow ? 0 : Math.abs(y - (rect.top + rect.height / 2)));
      if (distance < bestDistance) {
        bestDistance = distance;
        best = cards.findIndex((card) => card.id === id);
      }
    }
    return best;
  }, [cards]);

  const onHandleDown = useCallback(
    (card: HomeCard, index: number) => (event: ReactPointerEvent<HTMLElement>) => {
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = { id: card.id, from: index, pointerId: event.pointerId, moved: false };
      setDragging({ id: card.id, from: index, to: index });
    },
    [],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (drag === null) return;
      drag.moved = true;
      const to = indexAt(event.clientX, event.clientY);
      if (to >= 0) setDragging((current) => (current === null ? current : { ...current, to }));
    },
    [indexAt],
  );

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      dragRef.current = null;
      setDragging(null);
      if (drag === null) return;
      if (event.currentTarget.hasPointerCapture(drag.pointerId)) {
        event.currentTarget.releasePointerCapture(drag.pointerId);
      }
      if (!drag.moved) return;
      const to = indexAt(event.clientX, event.clientY);
      const toId = cards[to]?.id;
      if (toId === undefined || to === drag.from) return;
      patch((current) => moveTo(current, drag.id, toId));
    },
    [indexAt, patch],
  );

  // ── Drag to resize: a ghost, never a re-layout ──────────────────────────
  // The GRID DOES NOT MOVE: a ghost follows the pointer over a column guide and the
  // span is written once on release. Re-flowing on every move threw the board
  // around (owner, 2026-12-02).
  //
  // **Two axes, one corner**: width in quarter steps, height in whole rows, both
  // written on release (owner, 2026-12-05).
  const [resize, setResize] = useState<{
    cardRect: { left: number; top: number; width: number; height: number };
    guide: { left: number; top: number; width: number; height: number; step: number; rowStep: number };
    id: string;
  } | null>(null);
  const resizeRef = useRef<{
    id: string;
    startX: number;
    startY: number;
    startWidth: number;
    startHeight: number;
    minWidth: number;
    maxWidth: number;
    minHeight: number;
    maxHeight: number;
    quarters: readonly number[];
    rowStep: number;
    pointerId: number;
    cardRect: { left: number; top: number; width: number; height: number };
    guide: { left: number; top: number; width: number; height: number; step: number; rowStep: number };
  } | null>(null);

  /** A stored span in pixels here: `spanFor` is the grid's mapping. */
  const spanWidth = useCallback(
    (grid: { width: number }, gap: number, span: number): number => {
      const column = (grid.width - gap * (columns - 1)) / columns;
      const rendered = spanFor(span, columns);
      return column * rendered + gap * (rendered - 1);
    },
    [columns],
  );

  const onCornerDown = useCallback(
    (card: HomeCard) => (event: ReactPointerEvent<HTMLElement>) => {
      const el = cardRefs.current.get(card.id);
      const gridEl = el?.parentElement ?? null;
      if (el === undefined || gridEl === null) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      const cardRect = el.getBoundingClientRect();
      const grid = gridEl.getBoundingClientRect();
      const gap = Number.parseFloat(getComputedStyle(gridEl).columnGap) || 0;
      const quarters = [1, 2, 3, 4].map((span) => spanWidth(grid, gap, span));
      const minSpan = minSpanOf(card.kind);
      const rowStep = HOME_ROW_UNIT + GRID_GAP;
      const at = {
        id: card.id,
        startX: event.clientX,
        startY: event.clientY,
        startWidth: cardRect.width,
        startHeight: cardRect.height,
        minWidth: quarters[minSpan - 1] ?? cardRect.width,
        maxWidth: quarters[3] ?? cardRect.width,
        minHeight: minRowsOf(card.kind) * rowStep - GRID_GAP,
        maxHeight: HOME_MAX_ROWS * rowStep - GRID_GAP,
        quarters,
        rowStep,
        pointerId: event.pointerId,
        cardRect: {
          left: cardRect.left,
          top: cardRect.top,
          width: cardRect.width,
          height: cardRect.height,
        },
        guide: {
          left: grid.left,
          top: grid.top,
          width: grid.width,
          height: grid.height,
          step: (grid.width + gap) / columns,
          rowStep,
        },
      };
      resizeRef.current = at;
      setResize({ cardRect: at.cardRect, guide: at.guide, id: card.id });
    },
    [spanWidth],
  );

  const onCornerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const drag = resizeRef.current;
    if (drag === null) return;
    const width = Math.max(
      drag.minWidth,
      Math.min(drag.maxWidth, drag.startWidth + (event.clientX - drag.startX)),
    );
    const height = Math.max(
      drag.minHeight,
      Math.min(drag.maxHeight, drag.startHeight + (event.clientY - drag.startY)),
    );
    setResize({
      cardRect: { ...drag.cardRect, width, height },
      guide: drag.guide,
      id: drag.id,
    });
  }, []);

  const onCornerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const drag = resizeRef.current;
      resizeRef.current = null;
      const preview = resize;
      setResize(null);
      if (drag === null) return;
      if (event.currentTarget.hasPointerCapture(drag.pointerId)) {
        event.currentTarget.releasePointerCapture(drag.pointerId);
      }
      if (preview === null) return;
      // The nearest quarter to where the pointer left it, inside the wire's range.
      const card = cards.find((candidate) => candidate.id === drag.id);
      if (card === undefined) return;
      const width = preview.cardRect.width;
      const floor = minSpanOf(card.kind);
      let span = floor;
      let best = Math.abs((drag.quarters[floor - 1] ?? 0) - width);
      for (let candidate = floor + 1; candidate <= 4; candidate += 1) {
        const delta = Math.abs((drag.quarters[candidate - 1] ?? 0) - width);
        if (delta < best) {
          best = delta;
          span = candidate;
        }
      }
      // Rows are counted, not measured: a height of H covers the row steps in H.
      const rows = Math.max(
        minRowsOf(card.kind),
        Math.min(HOME_MAX_ROWS, Math.round((preview.cardRect.height + GRID_GAP) / drag.rowStep)),
      );
      if (span === card.span && rows === rowsOf(card)) return;
      patch((current) => resizeCardRows(resizeCard(current, card.id, span), card.id, rows));
    },
    [cards, patch, resize],
  );

  // ── The keyboard gets the same operations ───────────────────────────────
  // An arrow MOVES the card; Shift+left/right resizes width, up/down height.
  const [announcement, setAnnouncement] = useState("");
  // A key that arranges is arranging too: held until the grip loses focus.
  const [keyboardArranging, setKeyboardArranging] = useState(false);
  const onHandleBlur = useCallback(() => setKeyboardArranging(false), []);
  const onHandleKey = useCallback(
    (card: HomeCard, index: number) => (event: React.KeyboardEvent<HTMLElement>) => {
      const label = t(homeCardSpec(card.kind)?.labelKey ?? "notes.home.cards.unknown");
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        const delta = event.key === "ArrowLeft" ? -1 : 1;
        if (event.shiftKey) {
          const span = Math.max(minSpanOf(card.kind), Math.min(4, card.span + delta));
          if (span === card.span) return;
          patch((current) => resizeCard(current, card.id, span));
          setKeyboardArranging(true);
          setAnnouncement(t("notes.home.a11y.resized", { name: label, width: span }));
          return;
        }
        const to = event.key === "ArrowLeft" ? Math.max(0, index - 1) : Math.min(cards.length - 1, index + 1);
        const toId = cards[to]?.id;
        if (to === index || toId === undefined) return;
        patch((current) => moveTo(current, card.id, toId));
        setKeyboardArranging(true);
        setAnnouncement(t("notes.home.a11y.moved", { name: label, position: to + 1 }));
        return;
      }
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? +1 : -1;
        const rows = Math.max(minRowsOf(card.kind), Math.min(HOME_MAX_ROWS, rowsOf(card) + delta));
        if (rows === rowsOf(card)) return;
        patch((current) => resizeCardRows(current, card.id, rows));
        setKeyboardArranging(true);
        setAnnouncement(t("notes.home.a11y.resizedHeight", { name: label, rows }));
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        removeWithUndo(card);
      }
    },
    [cards, moveTo, patch, removeWithUndo, t],
  );

  // ── Adding a widget: a right-click, and the page menu ──────────────────
  // The trailing "add a card" tile is gone (owner, 2026-12-02); the page menu
  // carries the same list, which keeps this reachable from the keyboard.
  const available = useMemo(
    () => HOME_CARD_SPECS.filter((spec) => spec.requiresAi !== true || prefs.ai_enabled),
    [prefs.ai_enabled],
  );

  const [menu, setMenu] = useState<{ x: number; y: number; cardId: string | null } | null>(null);
  const pageMenuAnchor = useRef<HTMLSpanElement | null>(null);

  const widgetItems = useMemo(
    (): ContextMenuItem[] =>
      HOME_CARD_GROUPS.map((group) => ({
        id: `group-${group}`,
        label: t(HOME_GROUP_LABEL_KEY[group]),
        // A group with nothing left in it (the AI widgets, with the opt-in off) is
        // not offered: an empty submenu is a dead end that says nothing.
        onSelect: () => {},
        children: available
          .filter((spec) => spec.group === group)
          .map((spec) => ({
            id: `add-${spec.kind}`,
            label: t(spec.labelKey),
            icon: spec.icon,
            onSelect: () => addWithRegister(spec.kind),
          })),
      })).filter((group) => group.children.length > 0),
    [addWithRegister, available, t],
  );

  const surfaceItems = useMemo(
    (): ContextMenuItem[] => [
      { id: "add-widget", label: t("notes.home.addWidget"), children: widgetItems, onSelect: () => {} },
      {
        id: "reset-board",
        label: t("notes.home.resetBoard"),
        destructive: true,
        onSelect: resetWithUndo,
      },
      {
        id: "settings",
        label: t("notes.home.openSettings"),
        group: "settings",
        icon: "settings",
        // The switch that decides whether "+" lands here left the board in #1074,
        // so the board points at it rather than pretending the setting is gone.
        onSelect: () => ribbonCommands.openHomeStart?.(),
      },
    ],
    [resetWithUndo, t, widgetItems],
  );

  const cardItems = useCallback(
    (card: HomeCard): ContextMenuItem[] => {
      const name = t(homeCardSpec(card.kind)?.labelKey ?? "notes.home.cards.unknown");
      // **No width or height rows**: the corner resizes and the title moves (owner,
      // 2026-12-05: "wider narrower olayını uçuralım komple, drag sistemi yeterli").
      return [
        { id: "add-widget", label: t("notes.home.addWidget"), children: widgetItems, onSelect: () => {} },
        {
          id: "remove",
          label: t("notes.home.removeCard", { name }),
          destructive: true,
          onSelect: () => removeWithUndo(card),
        },
        {
          id: "settings",
          label: t("notes.home.openSettings"),
          group: "settings",
          icon: "settings",
          onSelect: () => ribbonCommands.openHomeStart?.(),
        },
      ];
    },
    [patch, removeWithUndo, t, widgetItems],
  );

  const openPageMenu = useCallback(() => {
    const rect = pageMenuAnchor.current?.getBoundingClientRect();
    if (rect === undefined) return;
    setMenu({ x: rect.left, y: rect.bottom + 4, cardId: null });
  }, []);

  const onSurfaceContextMenu = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    // A field keeps its own menu: cut/copy/paste is not the board's business.
    if (target.closest("input, textarea, [contenteditable='true']") !== null) return;
    event.preventDefault();
    const owner = target.closest<HTMLElement>("[data-card-id]");
    setMenu({ x: event.clientX, y: event.clientY, cardId: owner?.dataset.cardId ?? null });
  }, []);

  const display = dateTimeDisplay(); // the reader's own `date_format`
  const today = formatCivilDate(todayIn(display), display);
  // Every state in which a card can land somewhere else: a held grip, a dragged
  // corner, and a key that just moved or resized a card.
  const arranging = dragging !== null || resize !== null || keyboardArranging;

  return (
    <HomeLayoutContext.Provider value={layout}>
      <div
        ref={rootRef}
        data-testid="home.surface"
        onContextMenu={onSurfaceContextMenu}
        // No padding: the page's margin lives inside, so the scrollbar sits
        // against the pane's edge (owner, 2026-12-02).
        style={{ height: "100%", overflowY: "auto" }}
      >
        {/* Full pane width, so the GRID can be drawn past the usable columns. */}
        <div ref={boardRef} style={{ position: "relative" }}>
          {/* The grid across the whole pane, fading at both edges. Only while the board
              is being ARRANGED: as a resting scaffold it drew rules under every card of
              a page nobody was moving (owner, 2026-12-09). */}
          {guides !== null && arranging && (
            <div
              aria-hidden="true"
              data-testid="home.grid-guides"
              className="myne-home__guides"
              style={
                {
                  position: "absolute",
                  inset: 0,
                  pointerEvents: "none",
                  "--home-column-step": `${guides.step}px`,
                  "--home-guide-offset": `${guides.offset}px`,
                  "--home-row-step": `${HOME_ROW_UNIT + GRID_GAP}px`,
                  "--home-row-guide-offset": `${guides.rowOffset}px`,
                  // The usable band's edges in the wrapper's own coordinates: a
                  // percentage would lie once the pane outgrows the capped board.
                  "--home-usable-start": `${guides.usableStart}px`,
                  "--home-usable-end": `${guides.usableEnd}px`,
                } as CSSProperties
              }
            />
          )}
          {/* A COLUMN, like a note, and capped: uncapped, four widgets spread over
              two metres of screen (owner, 2026-12-02). */}
          <div
            style={{
              position: "relative",
              maxWidth: `min(100%, ${BOARD_MAX_WIDTH}px)`,
              marginInline: "auto",
              padding: "var(--space-4) var(--space-5) var(--space-6)",
            }}
          >
        <div className="myne-home__page-head">
          <span className="myne-home__date">{today}</span>
          <span ref={pageMenuAnchor} style={{ display: "flex" }}>
            <IconButton
              icon="more-horizontal"
              label={t("notes.home.pageMenu")}
              onClick={openPageMenu}
              testId="home.page-menu"
            />
          </span>
        </div>

        {cards.length === 0 ? (
          <EmptyBoard />
        ) : (
          <div
            ref={cardsRef}
            data-testid="home.cards"
            style={{
              display: "grid",
              gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              // **Rows are a fixed unit**, so two cards end on the same line and a
              // body scrolls instead of pushing its neighbours (owner, 2026-12-05).
              gridAutoRows: `${HOME_ROW_UNIT}px`,
              // **Source order, not dense flow**: dense fills every hole and draws a
              // card dragged left on the right, which makes the drag unreadable
              // (owner, 2026-12-05). A hole is a hole the corner can close.
              gridAutoFlow: "row",
              gap: `${GRID_GAP}px`,
            }}
          >
            {cards.map((card, index) => {
              const isDragging = dragging?.id === card.id;
              const targetIndex = dragging === null ? -1 : dragging.to;
              return (
                <CardFrame
                  key={card.id}
                  card={card}
                  index={index}
                  span={spanFor(card.span, columns)}
                  rows={rowsOf(card)}
                  dragging={isDragging}
                  // The card being dragged dims and lifts; the rest stay put so the
                  // target position is readable while the pointer moves.
                  dropBefore={!isDragging && targetIndex === index}
                  refCallback={(el) => {
                    if (el === null) cardRefs.current.delete(card.id);
                    else cardRefs.current.set(card.id, el);
                  }}
                  onHandleDown={onHandleDown(card, index)}
                  onHandleKey={onHandleKey(card, index)}
                  onHandleBlur={onHandleBlur}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onCornerDown={onCornerDown(card)}
                  onCornerMove={onCornerMove}
                  onCornerUp={onCornerUp}
                  resizing={resize?.id === card.id}
                  onOpenMenu={(x, y) => setMenu({ x, y, cardId: card.id })}
                />
              );
            })}
          </div>
        )}

        {/* The guide and the ghost, over the board: nothing under them re-flows. */}
        {resize !== null && (
          <>
            <div
              className="myne-home__resize-guide"
              aria-hidden="true"
              data-testid="home.resize-guide"
              style={{
                left: resize.guide.left,
                top: resize.guide.top,
                width: resize.guide.width,
                height: resize.guide.height,
                ["--home-column-step" as string]: `${resize.guide.step}px`,
                ["--home-row-step" as string]: `${resize.guide.rowStep}px`,
              }}
            />
            <div
              className="myne-home__resize-ghost"
              aria-hidden="true"
              data-testid="home.resize-ghost"
              style={{
                left: resize.cardRect.left,
                top: resize.cardRect.top,
                width: resize.cardRect.width,
                height: resize.cardRect.height,
              }}
            />
          </>
        )}

        {menu !== null && (
          <ContextMenu
            x={menu.x}
            y={menu.y}
            items={
              menu.cardId === null
                ? surfaceItems
                : (() => {
                    const owner = cards.find((card) => card.id === menu.cardId);
                    return owner === undefined ? surfaceItems : cardItems(owner);
                  })()
            }
            onClose={() => setMenu(null)}
          />
        )}

        <div aria-live="polite" style={VISUALLY_HIDDEN}>
          {announcement}
        </div>
          </div>
        </div>
      </div>
    </HomeLayoutContext.Provider>
  );
}

const VISUALLY_HIDDEN: CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
};

/**
 * One widget: a title you can drag by, the body, and two corner affordances that
 * appear only when the pointer is IN that corner (owner, 2026-12-02).
 */
function CardFrame({
  card,
  index,
  span,
  rows,
  dragging,
  dropBefore,
  resizing,
  refCallback,
  onHandleDown,
  onHandleKey,
  onHandleBlur,
  onPointerMove,
  onPointerUp,
  onCornerDown,
  onCornerMove,
  onCornerUp,
  onOpenMenu,
}: {
  card: HomeCard;
  index: number;
  span: number;
  rows: number;
  dragging: boolean;
  dropBefore: boolean;
  resizing: boolean;
  refCallback: (el: HTMLDivElement | null) => void;
  onHandleDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onHandleKey: (event: React.KeyboardEvent<HTMLElement>) => void;
  onHandleBlur: () => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onCornerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onCornerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onCornerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onOpenMenu: (x: number, y: number) => void;
}) {
  const { t } = useTranslation();
  const def = HOME_CARD_DEFS[card.kind];
  const spec = homeCardSpec(card.kind);
  const name = t(spec?.labelKey ?? "notes.home.cards.unknown");
  const menuAnchor = useRef<HTMLSpanElement | null>(null);
  const headerless = spec?.headerless === true;
  void index;

  const grip = (
    <button
      type="button"
      className="myne-home__grip"
      onPointerDown={onHandleDown}
      // The grip CAPTURES the pointer, so move and up arrive here whether or
      // not the pointer stays over it.
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onKeyDown={onHandleKey}
      onBlur={onHandleBlur}
      aria-label={t("notes.home.a11y.moveHandle", { name })}
      data-testid={`home.card.handle.${card.id}`}
    >
      {spec !== undefined && <Icon name={spec.icon} size={13} />}
      {!headerless && (
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
      )}
    </button>
  );

  return (
    <section
      ref={refCallback}
      data-testid={`home.card.${card.id}`}
      data-kind={card.kind}
      data-group={spec?.group}
      // The right-click walks up to this: which widget is under the pointer.
      data-card-id={card.id}
      data-resizing={resizing ? "true" : undefined}
      // Headerless: the stylesheet reserves the corner controls' strip over the body
      // (review finding, myne-md/myne#159).
      data-headerless={headerless ? "true" : undefined}
      className="myne-home__card"
      data-dragging={dragging ? "true" : undefined}
      style={{
        gridColumn: `span ${span}`,
        gridRow: `span ${rows}`,
        // No dimming while dragging: the card has to read as PICKED UP, and a
        // translucent card is one you can see the grid rules through, which is
        // what made the drag look like a rendering fault (owner, 2026-12-07).
        // The lift is a surface and a shadow, both in the stylesheet.
        // A row span is a height: the body gives up what it cannot fit.
        minHeight: 0,
        // A ring rather than a shift while dragging: moving the widget under the
        // pointer is what the commit does, and doing both doubles the motion.
        boxShadow: dropBefore ? "0 0 0 1px var(--accent)" : undefined,
      }}
    >
      {headerless ? (
        // **No title row**: the body says what the widget is (owner, 2026-12-05),
        // so dragging moves to the grip the corner zone reveals.
        <span className="myne-home__zone myne-home__zone--lead">{grip}</span>
      ) : (
        <header className="myne-home__head">{grip}</header>
      )}
      <div
        className="myne-home__body"
        style={{
          fontSize: "var(--text-sm)",
          color: "var(--fg-1)",
          minWidth: 0,
          // A FLOOR only: the card's height is its row span (see `bodyFloorOf`).
          minHeight: Math.min(bodyFloorOf(card.kind), rows * HOME_ROW_UNIT - 32),
        }}
      >
        {def === undefined ? (
          <div style={{ color: "var(--fg-3)" }}>{t("notes.home.cards.pending")}</div>
        ) : (
          <def.Body card={card} />
        )}
      </div>

      {/* One reveal per corner: pointing at content never lights them up. */}
      <span ref={menuAnchor} className="myne-home__zone">
        {def?.HeaderAction !== undefined && <def.HeaderAction card={card} />}
        <IconButton
          icon="more-horizontal"
          label={t("notes.home.cardMenu.label")}
          iconSize={14}
          testId={`home.card.menu.${card.id}`}
          onClick={() => {
            const rect = menuAnchor.current?.getBoundingClientRect();
            if (rect === undefined) return;
            onOpenMenu(rect.right, rect.bottom + 4);
          }}
        />
      </span>
      <button
        type="button"
        className="myne-home__corner"
        onPointerDown={onCornerDown}
        onPointerMove={onCornerMove}
        onPointerUp={onCornerUp}
        aria-label={t("notes.home.a11y.resizeHandle", { name })}
        data-testid={`home.card.resize.${card.id}`}
      >
        <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
          <path d="M7 1 1 7M7 4.5 4.5 7" stroke="currentColor" strokeWidth="1" fill="none" />
        </svg>
      </button>
    </section>
  );
}

/**
 * An emptied board: one sentence, and how to put something on it.
 *
 * This is the one place the right-click has to be spelled out, because an empty
 * page has no widget to right-click and no trailing tile to press: a surface that
 * only says "empty" teaches nobody how to fill it.
 */
function EmptyBoard() {
  const { t } = useTranslation();
  return (
    <div className="myne-home__empty" data-testid="home.empty">
      <div style={{ fontSize: "var(--text-md)", color: "var(--fg-1)" }}>{t("notes.home.emptyTitle")}</div>
      <div>{t("notes.home.emptyBody")}</div>
      <div>{t("notes.home.emptyHint")}</div>
    </div>
  );
}
