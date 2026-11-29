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
// There is no "arrange" screen. A drag handle appears on the card you point at,
// the corner handle resizes it, the header's menu widens or removes it, and a
// trailing tile adds a widget. All of it writes the same array through
// `HomeLayoutContext`, and the keyboard gets the same operations (Space to pick
// up, arrows to move, Shift+arrows to resize, Delete to remove).
//
// ── No page title ──────────────────────────────────────────────────────────
// The surface had an `<h1>Home</h1>` above a row of cards that are themselves
// titled. The tab already says where you are, so the heading was a label on a
// label, and it cost the first 64 pixels of the board.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/primitives/Button";
import { MIN_TARGET } from "../../components/primitives/targetSize";
import { Icon } from "../../components/primitives/Icon";
import { setHomeCards, type HomeCard } from "../../lib/prefs";
import { usePrefs } from "../../hooks/usePrefs";
import {
  HOME_CARD_GROUPS,
  HOME_GROUP_LABEL_KEY,
  homeCardSpec,
  minSpanOf,
  resolveHomeCards,
  normalizeHomeCards,
  HOME_CARD_SPECS,
  DEFAULT_HOME_CARDS,
} from "./homeCards";
import { HOME_CARD_DEFS } from "./cardBodies";
import { HomeLayoutContext, type HomeLayoutApi } from "./HomeLayoutContext";
import {
  addCard,
  insertCard,
  moveCard,
  removeCard,
  resizeCard,
  sameArrangement,
  sameOptions,
  setCardOptions,
  spanStepPx,
} from "./homeLayout";
import { dismissToast, toast } from "../../components/toast/toastStore";

/** The desktop grid's column count. A stored span of 1..4 means 3/6/9/12 of these. */
const COLUMNS = 12;

/** One quarter of the grid: the unit a stored span is expressed in. */
const SPAN_UNIT = COLUMNS / 4;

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
    // 1..4 quarters become 1..6 of six columns: half steps land on odd counts so
    // the row still reads as bento rather than as a binary wide/narrow.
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

  // **Writes are a queue of OPERATIONS, not of precomputed lists.**
  //
  // A list captured when the edit was made goes stale the moment another write
  // lands, and a second edit inside one round trip would then write the first
  // away. An operation (a pure `cards => cards` function) has no base to go
  // stale: each one is applied to the freshest list when its turn comes, so two
  // quick edits compose instead of overwriting each other, and a card the host
  // synced in meanwhile is carried rather than dropped.
  const host = useRef<readonly HomeCard[]>(stored);
  const live = useRef<readonly HomeCard[]>(stored);
  const confirmed = useRef<readonly HomeCard[]>(stored);
  // The list the host had before the write now in flight. `confirmed` moves to the
  // list we SENT, which would hide our own delta from the merge, so the delta is
  // measured against this: what the peer's list is being compared with.
  const sentFrom = useRef<readonly HomeCard[]>(stored);
  const queue = useRef<Array<(cards: readonly HomeCard[]) => HomeCard[]>>([]);
  const draining = useRef(false);
  // Ids this session removed. A peer's arrangement can still carry one of them
  // (their write predates ours), and putting it back would reverse a removal the
  // person made on purpose.
  const removed = useRef<Set<string>>(new Set());
  // Cards this session put back with an undo. Their removal never happened, so a
  // peer snapshot that predates the undo must not filter them out again. The entry
  // goes once the host reports the card, which is the write landing.
  const restored = useRef<Set<string>>(new Set());
  // Set when `stored` moves while a batch is running: that value did not come
  // from the list the batch started on, so it is another device's answer.
  const peer = useRef(false);

  // **Three-way merge of our unacknowledged edits onto the host's list.**
  //
  // `confirmed` is the last list the host took from us and `live` is that plus
  // every edit made since, so a card in both is a chance to see exactly which
  // fields this session touched. The host's answer can move underneath that, and
  // a whole-list field must not answer it by writing our older view back: so each
  // field we changed is replayed onto the peer's card, each field we did NOT
  // change keeps the peer's newer value, a card the peer removed stays removed,
  // and a card the peer added is carried.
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
          options: sameOptions(mine, before) ? theirs.options : mine.options,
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

  // Every removal undo this surface has raised. A removal keeps its own undo for
  // six seconds, so two removals leave TWO live actions, and both close over this
  // vault's cards.
  const undoToasts = useRef<Set<number>>(new Set());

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
      patch((current) => removeCard(current, card.id));
      undoToasts.current.add(toast({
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
            restored.current.add(removing.id);
            patch((current) => insertCard(current, removing, at));
          },
          testId: "home.card-undo",
        },
        testId: "home.card-removed",
      }));
    },
    [patch, t],
  );

  // **The undo does not outlive the surface.** The toast store is app-wide and
  // its action closes over THIS vault's cards, so an Undo pressed after another
  // vault unlocked would write them into it. Dismissing on unmount takes the
  // action with it, and the lock and vault-switch paths both unmount here.
  useEffect(() => {
    const raised = undoToasts.current;
    return () => {
      for (const id of raised) dismissToast(id);
      raised.clear();
    };
  }, []);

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
  const [width, setWidth] = useState(COLUMNS * 120);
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

  // ── Drag to resize ──────────────────────────────────────────────────────
  const resizeRef = useRef<{ id: string; startX: number; startSpan: number; columnWidth: number } | null>(null);
  const [resizing, setResizing] = useState<{ id: string; span: number } | null>(null);

  const onResizeDown = useCallback(
    (card: HomeCard) => (event: ReactPointerEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      const el = cardRefs.current.get(card.id);
      if (el === undefined) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      resizeRef.current = {
        id: card.id,
        startX: event.clientX,
        startSpan: card.span,
        // The column width is what turns pixels into a stored span; read it from
        // the grid itself rather than recomputing what the CSS already decided.
        // One stored step at THIS breakpoint, read off the card's own width.
        columnWidth: spanStepPx(el.getBoundingClientRect().width, columns, card.span, spanFor),
      };
      setResizing({ id: card.id, span: card.span });
    },
    [columns],
  );

  const onResizeMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const resize = resizeRef.current;
    if (resize === null) return;
    const quarters = Math.round((event.clientX - resize.startX) / resize.columnWidth);
    const span = Math.max(1, Math.min(4, resize.startSpan + quarters));
    setResizing({ id: resize.id, span });
  }, []);

  const onResizeUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const resize = resizeRef.current;
      resizeRef.current = null;
      if (resize === null) {
        setResizing(null);
        return;
      }
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      const pending = resizing;
      setResizing(null);
      if (pending === null || pending.span === resize.startSpan) return;
      patch((current) => resizeCard(current, resize.id, pending.span));
    },
    [patch, resizing],
  );

  // ── The keyboard gets the same operations ───────────────────────────────
  const [announcement, setAnnouncement] = useState("");
  const onHandleKey = useCallback(
    (card: HomeCard, index: number) => (event: React.KeyboardEvent<HTMLElement>) => {
      const label = t(homeCardSpec(card.kind)?.labelKey ?? "notes.home.cards.unknown");
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        const to = event.key === "ArrowLeft" ? Math.max(0, index - 1) : Math.min(cards.length - 1, index + 1);
        const toId = cards[to]?.id;
        if (to === index || toId === undefined) return;
        patch((current) => moveTo(current, card.id, toId));
        setAnnouncement(t("notes.home.a11y.moved", { name: label, position: to + 1 }));
        return;
      }
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? +1 : -1;
        const span = Math.max(minSpanOf(card.kind), Math.min(4, card.span + delta));
        if (span === card.span) return;
        patch((current) => resizeCard(current, card.id, span));
        setAnnouncement(t("notes.home.a11y.resized", { name: label, width: span }));
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        removeWithUndo(card);
      }
    },
    [cards, moveTo, patch, removeWithUndo, t],
  );

  // ── Add a widget ────────────────────────────────────────────────────────
  const [pickerOpen, setPickerOpen] = useState(false);
  const available = useMemo(
    () => HOME_CARD_SPECS.filter((spec) => spec.requiresAi !== true || prefs.ai_enabled),
    [prefs.ai_enabled],
  );

  return (
    <HomeLayoutContext.Provider value={layout}>
      <div
        ref={rootRef}
        data-testid="home.surface"
        // The board scrolls; the add tile is part of the flow so it sits after the
        // last card rather than floating over one.
        style={{ height: "100%", overflowY: "auto", padding: "var(--space-4) var(--space-5) var(--space-6)" }}
      >
        {cards.length === 0 ? (
          <EmptyBoard onAdd={() => setPickerOpen(true)} />
        ) : (
          <div
            data-testid="home.cards"
            style={{
              display: "grid",
              gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              // **Dense flow is the hole fix.** A 2-span card that will not fit the
              // columns left over in a row is filled by the next card instead of
              // leaving a gap, which is what the old independent column stacks did.
              gridAutoFlow: "row dense",
              // **Equal heights across a row** (owner, 2026-11-27). Stretch is the
              // grid's default and it is the honest one: two cards side by side at
              // different heights read as a layout accident, and a row is the unit
              // the eye scans. `start` sized every card to its own content, which is
              // right for masonry and wrong for a board.
              gap: "var(--space-3)",
            }}
          >
            {cards.map((card, index) => {
              const isDragging = dragging?.id === card.id;
              const targetIndex = dragging === null ? -1 : dragging.to;
              const span = resizing?.id === card.id ? resizing.span : card.span;
              return (
                <CardFrame
                  key={card.id}
                  card={card}
                  index={index}
                  span={spanFor(span, columns)}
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
                  onPointerMove={(event) => {
                    onPointerMove(event);
                    onResizeMove(event);
                  }}
                  onPointerUp={(event) => {
                    onPointerUp(event);
                    onResizeUp(event);
                  }}
                  onResizeDown={onResizeDown(card)}
                  onWiden={() =>
                    patch((current) => resizeCard(current, card.id, card.span >= 4 ? minSpanOf(card.kind) : card.span + 1))
                  }
                  onNarrow={() =>
                    patch((current) => resizeCard(current, card.id, card.span - 1))
                  }
                  onRemove={() => removeWithUndo(card)}
                />
              );
            })}
          </div>
        )}

        {cards.length > 0 && (
          <div style={{ marginTop: "var(--space-3)" }}>
            <AddTile onOpen={() => setPickerOpen(true)} />
          </div>
        )}

        {pickerOpen && (
          <WidgetPicker
            available={available}
            onClose={() => setPickerOpen(false)}
            onAdd={(kind) => {
              patch((current) => addCard(current, kind));
              setPickerOpen(false);
            }}
          />
        )}

        {/* Reorder and resize are not visible events, so they are announced. */}
        <div aria-live="polite" style={VISUALLY_HIDDEN}>
          {announcement}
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

/** One widget: header, body, and the controls that only appear on the card you point at. */
function CardFrame({
  card,
  index,
  span,
  dragging,
  dropBefore,
  refCallback,
  onHandleDown,
  onHandleKey,
  onPointerMove,
  onPointerUp,
  onResizeDown,
  onWiden,
  onNarrow,
  onRemove,
}: {
  card: HomeCard;
  index: number;
  span: number;
  dragging: boolean;
  dropBefore: boolean;
  refCallback: (el: HTMLDivElement | null) => void;
  onHandleDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onHandleKey: (event: React.KeyboardEvent<HTMLElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onResizeDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onWiden: () => void;
  onNarrow: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const def = HOME_CARD_DEFS[card.kind];
  const spec = homeCardSpec(card.kind);
  const [menuOpen, setMenuOpen] = useState(false);
  void index;

  return (
    <section
      ref={refCallback}
      data-testid={`home.card.${card.id}`}
      data-kind={card.kind}
      style={{
        gridColumn: `span ${span}`,
        position: "relative",
        display: "flex",
        flexDirection: "column",
        gap: "var(--space-1)",
        padding: "var(--space-2) var(--space-3)",
        border: "1px solid var(--line-1)",
        borderRadius: "var(--radius-2)",
        background: "var(--bg-1)",
        opacity: dragging ? 0.6 : 1,
        // A ring rather than a shift while dragging: moving the card under the
        // pointer is what the commit does, and doing both doubles the motion.
        boxShadow: dropBefore ? "0 0 0 1px var(--accent)" : undefined,
        transition: "opacity var(--duration-fast) var(--ease-standard)",
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--space-2)",
          minHeight: 24,
          fontSize: "var(--text-sm)",
          color: "var(--fg-2)",
        }}
      >
        {/* The drag handle is a real button: the keyboard path and the pointer path
            are the same element, so there is no invisible third affordance. */}
        <Button
          variant="ghost"
          onPointerDown={onHandleDown}
          // The handle CAPTURES the pointer, so move and up arrive here whether
          // or not the pointer ever touches the resize corner. Binding them on
          // the corner alone lost every reorder: capture retargets the events to
          // the capturing element, which had no handler.
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onKeyDown={onHandleKey}
          aria-label={t("notes.home.a11y.moveHandle", {
            name: t(spec?.labelKey ?? "notes.home.cards.unknown"),
          })}
          data-testid={`home.card.handle.${card.id}`}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            // The FLOOR, not a style: the glyph inside stays 14, the target is the
            // published minimum (WCAG 2.2 AA SC 2.5.8, which PRODUCT.md commits to).
            ...MIN_TARGET,
            marginInlineStart: "calc(var(--space-2) * -1)",
            padding: 0,
            cursor: "grab",
            touchAction: "none",
            // Present but quiet: a handle at full contrast on every card turns the
            // board into a form. `:focus-visible` keeps it reachable by keyboard.
            opacity: 0.45,
          }}
        >
          <Icon name="more-vertical" size={14} />
        </Button>
        {spec !== undefined && <Icon name={spec.icon} size={14} />}
        <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {t(spec?.labelKey ?? "notes.home.cards.unknown")}
        </span>
        {def?.HeaderAction !== undefined && <def.HeaderAction card={card} />}
        <CardMenu
          open={menuOpen}
          onToggle={() => setMenuOpen((open) => !open)}
          card={card}
          onWiden={onWiden}
          onNarrow={onNarrow}
          onRemove={onRemove}
        />
      </header>
      <div style={{ fontSize: "var(--text-sm)", color: "var(--fg-1)", minWidth: 0 }}>
        {def === undefined ? (
          <div style={{ color: "var(--fg-3)" }}>{t("notes.home.cards.pending")}</div>
        ) : (
          <def.Body card={card} />
        )}
      </div>
      {/* The resize handle sits on the corner, which is where every grid editor
          puts it: the pointer travels the same direction as the edge it moves. */}
      <Button
        variant="ghost"
        onPointerDown={onResizeDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        aria-label={t("notes.home.a11y.resizeHandle", {
          name: t(spec?.labelKey ?? "notes.home.cards.unknown"),
        })}
        data-testid={`home.card.resize.${card.id}`}
        style={{
          position: "absolute",
          insetInlineEnd: 0,
          insetBlockEnd: 0,
          ...MIN_TARGET,
          cursor: "nwse-resize",
          touchAction: "none",
          display: "flex",
          alignItems: "flex-end",
          justifyContent: "flex-end",
          padding: "var(--space-1)",
        }}
      >
        <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
          <path d="M7 1 1 7M7 4.5 4.5 7" stroke="currentColor" strokeWidth="1" fill="none" />
        </svg>
      </Button>
    </section>
  );
}

function CardMenu({
  open,
  onToggle,
  card,
  onWiden,
  onNarrow,
  onRemove,
}: {
  open: boolean;
  onToggle: () => void;
  card: HomeCard;
  onWiden: () => void;
  onNarrow: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const floor = minSpanOf(card.kind);
  const menuRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(event.target as Node)) onToggle();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onToggle();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onToggle]);
  // A deliberately small menu: two sizes above and below, and remove. Anything
  // else a widget wants to change belongs to the widget, not to the arrangement.
  const item = (label: string, run: () => void, testId: string, disabled = false) => (
    <Button
      variant="ghost"
      disabled={disabled}
      onClick={() => {
        run();
        onToggle();
      }}
      data-testid={testId}
      style={{
        display: "block",
        width: "100%",
        textAlign: "start",
        padding: "var(--space-1) var(--space-2)",
        fontSize: "var(--text-sm)",
      }}
    >
      {label}
    </Button>
  );

  return (
    <span ref={menuRef} style={{ position: "relative", flexShrink: 0 }}>
      <Button
        variant="ghost"
        onClick={onToggle}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={t("notes.home.cardMenu.label")}
        data-testid={`home.card.menu.${card.id}`}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: 24,
          height: 24,
          padding: 0,
        }}
      >
        <Icon name="more-horizontal" size={14} />
      </Button>
      {open && (
        <div
          role="menu"
          data-testid={`home.card.menu-list.${card.id}`}
          style={{
            position: "absolute",
            insetInlineEnd: 0,
            insetBlockStart: 26,
            zIndex: 2,
            minWidth: 160,
            padding: "var(--space-1) 0",
            border: "1px solid var(--line-1)",
            borderRadius: "var(--radius-2)",
            background: "var(--bg-1)",
            boxShadow: "var(--shadow-3)",
          }}
        >
          {item(t("notes.home.cardMenu.wider"), onWiden, `home.card.menu.${card.id}.wider`, card.span >= 4)}
          {item(t("notes.home.cardMenu.narrower"), onNarrow, `home.card.menu.${card.id}.narrower`, card.span <= floor)}
          {item(t("common.remove"), onRemove, `home.card.menu.${card.id}.remove`)}
        </div>
      )}
    </span>
  );
}

/** The trailing tile: the way a widget gets onto the board. */
function AddTile({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <Button
      variant="ghost"
      onClick={onOpen}
      data-testid="home.add"
      style={{
        minHeight: 72,
        width: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: "var(--space-2)",
        // The dashed outline is what says "a place to add one", so it stays.
        border: "1px dashed var(--line-2)",
        background: "transparent",
        color: "var(--fg-3)",
        fontSize: "var(--text-sm)",
      }}
    >
      <Icon name="plus" size={14} />
      {t("notes.home.addCard")}
    </Button>
  );
}

function WidgetPicker({
  available,
  onAdd,
  onClose,
}: {
  available: readonly (typeof HOME_CARD_SPECS)[number][];
  onAdd: (kind: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div style={{ marginTop: "var(--space-3)" }}>
      <div
        data-testid="home.picker"
        style={{
          border: "1px solid var(--line-1)",
          borderRadius: "var(--radius-2)",
          background: "var(--bg-1)",
          padding: "var(--space-3) var(--space-4)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-3)" }}>
          <span style={{ fontSize: "var(--text-sm)", fontWeight: "var(--weight-semibold)" as unknown as number }}>
            {t("notes.home.addCard")}
          </span>
          <Button variant="ghost" onClick={onClose} data-testid="home.picker.close">
            {t("common.close")}
          </Button>
        </div>
        {HOME_CARD_GROUPS.map((group) => {
          const specs = available.filter((spec) => spec.group === group);
          if (specs.length === 0) return null;
          return (
            <div key={group} style={{ marginTop: "var(--space-3)" }}>
              <div
                style={{
                  fontSize: "var(--text-xs)",
                  textTransform: "uppercase",
                  letterSpacing: "0.06em",
                  color: "var(--fg-3)",
                  marginBottom: "var(--space-1)",
                }}
              >
                {t(HOME_GROUP_LABEL_KEY[group])}
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: "var(--space-1)" }}>
                {specs.map((spec) => (
                  <Button
                    key={spec.kind}
                    variant="ghost"
                    onClick={() => onAdd(spec.kind)}
                    data-testid={`home.picker.add.${spec.kind}`}
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: "var(--space-2)",
                      textAlign: "start",
                      padding: "var(--space-2)",
                    }}
                  >
                    <span style={{ display: "flex", color: "var(--fg-2)", marginTop: "var(--hairline)" }}>
                      <Icon name={spec.icon} size={14} />
                    </span>
                    <span style={{ minWidth: 0 }}>
                      <span style={{ display: "block", fontSize: "var(--text-sm)" }}>{t(spec.labelKey)}</span>
                      <span style={{ display: "block", fontSize: "var(--text-xs)", color: "var(--fg-3)" }}>
                        {t(spec.descriptionKey)}
                      </span>
                    </span>
                  </Button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** An emptied board: one sentence and the only control that helps. */
function EmptyBoard({ onAdd }: { onAdd: () => void }) {
  const { t } = useTranslation();
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "var(--space-3)",
        minHeight: 240,
        textAlign: "center",
      }}
    >
      <div style={{ fontSize: "var(--text-md)", color: "var(--fg-1)" }}>{t("notes.home.emptyTitle")}</div>
      <Button variant="primary" onClick={onAdd} data-testid="home.empty.add">
        {t("notes.home.addCard")}
      </Button>
    </div>
  );
}
