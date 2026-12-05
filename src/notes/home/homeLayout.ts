// The home surface's edit operations, as pure functions plus one unit of state.
//
// ── Why an operations module ────────────────────────────────────────────────
// The surface, the card headers and the widget bodies all edit the SAME arranged
// list, always as "replace the whole array and write it": a widget that wrote its
// own array would be a second writer racing the surface's. So the surface owns the
// array and hands down `patch`, and the pure functions below are what `patch` is
// built from, which is also what makes them testable without a React tree.

import type { HomeCard } from "../../lib/prefs";
import { HOME_MAX_ROWS, homeCardSpec, minRowsOf, minSpanOf, newHomeCard, rowsOf } from "./homeCards";

/** Move the card at `from` to `to`, keeping everything else in order. */
export function moveCard(cards: readonly HomeCard[], from: number, to: number): HomeCard[] {
  if (from === to || from < 0 || to < 0 || from >= cards.length) return [...cards];
  const next = [...cards];
  const [moved] = next.splice(from, 1);
  if (moved === undefined) return [...cards];
  next.splice(Math.min(to, next.length), 0, moved);
  return next;
}

/** Set one card's width in quarter steps, clamped to the widget's own range. */
export function resizeCard(cards: readonly HomeCard[], id: string, span: number): HomeCard[] {
  return cards.map((card) => {
    if (card.id !== id) return card;
    const floor = minSpanOf(card.kind);
    const ceiling = 4;
    return { ...card, span: Math.max(floor, Math.min(ceiling, Math.round(span))) };
  });
}

/** Set one card's HEIGHT in rows, clamped to the widget's own range. It lands in the
 *  card's `options`, where an older build keeps it (see `rowsOf`). */
export function resizeCardRows(cards: readonly HomeCard[], id: string, rows: number): HomeCard[] {
  return cards.map((card) => {
    if (card.id !== id) return card;
    const floor = minRowsOf(card.kind);
    const clamped = Math.max(floor, Math.min(HOME_MAX_ROWS, Math.round(rows)));
    // The height it already has: no write, because a write is a sync.
    if (rowsOf(card) === clamped && card.options?.rows !== undefined) return card;
    return { ...card, options: { ...(card.options ?? {}), rows: String(clamped) } };
  });
}

/** Put a card back at `index`, clamped to the list's own bounds (the undo path). A
 *  card already carrying that id is REPLACED: a reset can re-establish the id while
 *  the undo lives, and two rows with one id is a card every edit acts on twice. */
export function insertCard(cards: readonly HomeCard[], card: HomeCard, index: number): HomeCard[] {
  const existing = cards.findIndex((candidate) => candidate.id === card.id);
  if (existing >= 0) return cards.map((candidate) => (candidate.id === card.id ? card : candidate));
  const at = Math.max(0, Math.min(index, cards.length));
  return [...cards.slice(0, at), card, ...cards.slice(at)];
}

/** Remove one card by id. */
export function removeCard(cards: readonly HomeCard[], id: string): HomeCard[] {
  return cards.filter((card) => card.id !== id);
}

/** Append a card of `kind` at its default width, with a fresh id. */
export function addCard(cards: readonly HomeCard[], kind: string): HomeCard[] {
  if (homeCardSpec(kind) === undefined) return [...cards];
  return [...cards, newHomeCard(kind, cards)];
}

/** Merge options into one card, replacing only the keys given. */
export function setCardOptions(
  cards: readonly HomeCard[],
  id: string,
  options: Readonly<Record<string, string>>,
): HomeCard[] {
  return cards.map((card) =>
    card.id === id ? { ...card, options: { ...(card.options ?? {}), ...options } } : card,
  );
}

/**
 * How far the pointer must travel, in pixels, to move one stored width step.
 *
 * The board reflows: at 12 columns a step is three columns, at 6 it is one or two,
 * at 2 it is one. Deriving the step from the CARD's own width and its mapped
 * column span keeps drag-to-resize honest at every breakpoint; a single
 * quarter-of-the-grid constant is only right on the widest one.
 */
export function spanStepPx(
  cardWidth: number,
  columns: number,
  span: number,
  spanColumns: (stored: number, columns: number) => number,
): number {
  const renderedColumns = spanColumns(span, columns);
  if (renderedColumns <= 0) return 1;
  const columnWidth = cardWidth / renderedColumns;
  const step = spanColumns(Math.min(4, span + 1), columns) - renderedColumns;
  return Math.max(columnWidth * Math.max(step, 1), 1);
}

/** Whether two cards carry the same options, as the codec spells them. */
export function sameOptions(a: HomeCard, b: HomeCard): boolean {
  const left = a.options ?? {};
  const right = b.options ?? {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if ((left[key] ?? "") !== (right[key] ?? "")) return false;
  }
  return true;
}

/**
 * One card's options after replaying ONLY the keys this session changed.
 *
 * The board's merge used to answer "ours or theirs" for the whole bag, which was
 * safe while a widget kept nothing there but its own text. A HEIGHT lives there
 * too now, so a resize on one device would replace the markdown a peer had just
 * typed (review finding, myne-md/myne#159). `mine - before` is this session's
 * delta; every other key takes the peer's newer value, and a removal stands.
 */
export function mergeCardOptions(
  mine: HomeCard,
  before: HomeCard,
  theirs: HomeCard,
): Readonly<Record<string, string>> | undefined {
  const ours = mine.options ?? {};
  const was = before.options ?? {};
  const keys = new Set([...Object.keys(ours), ...Object.keys(was)]);
  const untouched = [...keys].every((key) => (ours[key] ?? "") === (was[key] ?? ""));
  // Nothing of ours to replay: the peer's bag is the whole answer, by identity, so
  // an unchanged card compares equal and writes nothing.
  if (untouched) return theirs.options;
  const merged: Record<string, string> = { ...(theirs.options ?? {}) };
  for (const key of keys) {
    if ((ours[key] ?? "") === (was[key] ?? "")) continue;
    const value = ours[key];
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return Object.keys(merged).length === 0 ? undefined : merged;
}

/**
 * Whether two arrangements are the same, so a write is skipped when nothing
 * changed. Compared on the fields the codec carries: id, kind, span, options.
 */
export function sameArrangement(a: readonly HomeCard[], b: readonly HomeCard[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((card, index) => {
    const other = b[index];
    if (other === undefined) return false;
    if (card.id !== other.id || card.kind !== other.kind || card.span !== other.span) return false;
    return sameOptions(card, other);
  });
}
