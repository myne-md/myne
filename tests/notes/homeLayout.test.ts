// The home board's edit operations, as pure functions (myne-md/myne#1074).
//
// Every one of these replaces the whole arranged list, so the properties worth
// pinning are the ones a partial write would break: order preserved around a move,
// a width clamped to the widget's own range, and "nothing changed" producing no
// write at all.

import { describe, expect, it } from "vitest";
import type { HomeCard } from "../../src/lib/prefs";
import {
  HOME_MAX_ROWS,
  normalizeHomeCards,
  resolveHomeCards,
  rowsOf,
} from "../../src/notes/home/homeCards";
import {
  addCard,
  insertCard,
  spanStepPx,
  moveCard,
  removeCard,
  mergeCardOptions,
  resizeCard,
  resizeCardRows,
  sameArrangement,
  setCardOptions,
} from "../../src/notes/home/homeLayout";

const card = (id: string, kind: string, span = 1, options?: Record<string, string>): HomeCard =>
  options === undefined ? { id, kind, span } : { id, kind, span, options };

describe("moveCard", () => {
  it("moves one card and keeps every other in order", () => {
    const cards = [card("a", "favorites"), card("b", "saved-views"), card("c", "storage")];
    expect(moveCard(cards, 0, 2).map((c) => c.id)).toEqual(["b", "c", "a"]);
    expect(moveCard(cards, 2, 0).map((c) => c.id)).toEqual(["c", "a", "b"]);
  });

  it("is a no-op for an out-of-range move", () => {
    const cards = [card("a", "favorites")];
    expect(moveCard(cards, 0, 0).map((c) => c.id)).toEqual(["a"]);
    expect(moveCard(cards, 5, 0).map((c) => c.id)).toEqual(["a"]);
  });
});

describe("resizeCard", () => {
  it("clamps to the quarter grid", () => {
    const cards = [card("a", "favorites", 1)];
    expect(resizeCard(cards, "a", 9)[0]?.span).toBe(4);
    expect(resizeCard(cards, "a", 0)[0]?.span).toBe(1);
  });

  it("honours a widget's own floor", () => {
    // `start-chat` is the widest widget and declares a two-quarter floor: a chat
    // bar at a quarter width is a column of one letter per line.
    const cards = [card("chat", "start-chat", 4)];
    expect(resizeCard(cards, "chat", 1)[0]?.span).toBe(2);
  });

  it("leaves other cards alone", () => {
    const cards = [card("a", "favorites", 1), card("b", "storage", 2)];
    const next = resizeCard(cards, "b", 3);
    expect(next[0]?.span).toBe(1);
    expect(next[1]?.span).toBe(3);
  });
});

describe("addCard and removeCard", () => {
  it("adds at the widget's default width with a fresh id", () => {
    const next = addCard([], "storage");
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ id: "storage", kind: "storage", span: 1 });
  });

  it("gives a second card of one kind its own id", () => {
    // Two markdown blocks are a legitimate arrangement, so the id cannot be the
    // kind: `kind` picks the renderer, `id` identifies the card.
    const next = addCard(addCard([], "markdown"), "markdown");
    expect(next.map((c) => c.id)).toEqual(["markdown", "markdown-2"]);
  });

  it("refuses a kind this build does not know", () => {
    expect(addCard([], "no-such-widget")).toHaveLength(0);
  });

  it("removes by id and nothing else", () => {
    const cards = [card("a", "favorites"), card("b", "storage")];
    expect(removeCard(cards, "a").map((c) => c.id)).toEqual(["b"]);
  });
});

describe("setCardOptions", () => {
  it("merges into one card and leaves its siblings untouched", () => {
    const cards = [card("m", "markdown", 2, { align: "center" }), card("s", "storage")];
    const next = setCardOptions(cards, "m", { markdown: "Be water." });
    expect(next[0]?.options).toEqual({ align: "center", markdown: "Be water." });
    expect(next[1]?.options).toBeUndefined();
  });
});

describe("sameArrangement", () => {
  it("sees no change when only the object identity differs", () => {
    const a = [card("m", "markdown", 2, { markdown: "x" })];
    const b = [card("m", "markdown", 2, { markdown: "x" })];
    expect(sameArrangement(a, b)).toBe(true);
  });

  it("sees a change in order, width and options", () => {
    const base = [card("a", "favorites", 1), card("b", "storage", 2)];
    expect(sameArrangement(base, [base[1]!, base[0]!])).toBe(false);
    expect(sameArrangement(base, resizeCard(base, "a", 2))).toBe(false);
    expect(sameArrangement(base, setCardOptions(base, "a", { markdown: "y" }))).toBe(false);
  });
});

describe("insertCard", () => {
  it("puts a removed card back where it was", () => {
    const cards = [card("a", "favorites"), card("c", "storage")];
    expect(insertCard(cards, card("b", "saved-views"), 1).map((c) => c.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("clamps an index the list no longer has", () => {
    expect(insertCard([], card("a", "favorites"), 4).map((c) => c.id)).toEqual(["a"]);
    expect(insertCard([card("a", "favorites")], card("b", "storage"), -1).map((c) => c.id)).toEqual([
      "b",
      "a",
    ]);
  });
});

describe("renamed kind tokens", () => {
  it("reads a token an older build wrote", () => {
    // `kind` is persisted and synced, so a rename is a migration, not a rename.
    const stored = [card("files", "recent-files"), card("folders", "reference-sets")];
    expect(normalizeHomeCards(stored).map((c) => c.kind)).toEqual(["files-preview", "folders"]);
    expect(resolveHomeCards(stored, true).map((c) => c.kind)).toEqual(["files-preview", "folders"]);
  });

  it("leaves a kind this build does not know alone", () => {
    expect(normalizeHomeCards([card("x", "future-kind")])[0]?.kind).toBe("future-kind");
  });
});

describe("spanStepPx", () => {
  // The breakpoints the board reflows at: 12 columns (a step is three columns),
  // 6 and 2. A fixed quarter-of-the-grid constant is only right on the widest.
  const spanFor = (stored: number, columns: number): number => {
    if (columns === 12) return Math.min(stored, 4) * 3;
    if (columns === 6) return [2, 3, 5, 6][Math.min(Math.max(stored, 1), 4) - 1] ?? 6;
    return stored >= 2 ? 2 : 1;
  };

  it("needs one column's travel per step on a six-column grid", () => {
    // A span-1 card renders two of six columns, so it is a third of the row wide:
    // one step must be 1200 / 6 = 200 px, not the 300 that 1200/4 would give.
    expect(spanStepPx(400, 6, 1, spanFor)).toBe(200);
  });

  it("needs half the row per step on the two-column grid", () => {
    // Span 1 fills the row there, and the next step is the whole row: one step is
    // the pane width, which is the most a pointer inside it can travel.
    expect(spanStepPx(600, 2, 1, spanFor)).toBe(600);
  });

  it("needs a quarter of the row on the twelve-column grid", () => {
    expect(spanStepPx(300, 12, 1, spanFor)).toBe(300);
  });

  it("never returns zero for a card narrower than its step", () => {
    expect(spanStepPx(0, 12, 1, spanFor)).toBeGreaterThan(0);
  });
});

describe("resizeCardRows", () => {
  it("writes the height into the card's options, where an older build keeps it", () => {
    // A new top-level member of the wire shape would be dropped by an older build's
    // next save; `options` is opaque to the codec, so the height survives it.
    const [grown] = resizeCardRows([card("a", "favorites")], "a", 5);
    expect(grown?.options?.rows).toBe("5");
    expect(rowsOf(grown!)).toBe(5);
  });

  it("clamps to the widget's own range", () => {
    const [floor] = resizeCardRows([card("a", "graph")], "a", 1);
    expect(rowsOf(floor!)).toBe(3);
    const [ceiling] = resizeCardRows([card("a", "graph")], "a", 99);
    expect(rowsOf(ceiling!)).toBe(HOME_MAX_ROWS);
  });

  it("keeps a widget's other options", () => {
    const [marked] = resizeCardRows([card("a", "markdown", 2, { markdown: "hello" })], "a", 4);
    expect(marked?.options).toEqual({ markdown: "hello", rows: "4" });
  });

  it("leaves a card whose height did not change untouched, so no write is queued", () => {
    const before = card("a", "favorites", 1, { rows: "4" });
    const [after] = resizeCardRows([before], "a", 4);
    expect(after).toBe(before);
  });
});

describe("rowsOf", () => {
  it("falls back to the widget's own starting height", () => {
    expect(rowsOf(card("a", "graph"))).toBe(4);
    expect(rowsOf(card("a", "storage"))).toBe(2);
  });

  it("ignores a stored value this build cannot use", () => {
    expect(rowsOf(card("a", "storage", 1, { rows: "banana" }))).toBe(2);
  });

  it("keeps an unknown kind drawable at the floor", () => {
    expect(rowsOf(card("a", "kind-from-the-future"))).toBe(2);
  });
});

describe("mergeCardOptions", () => {
  const marked = (text: string, extra: Record<string, string> = {}) =>
    card("a", "markdown", 2, { markdown: text, ...extra });

  it("keeps a peer's text when this session only changed the height", () => {
    // Review finding (myne-md/myne#159): the board merged `options` as ONE bag, so a
    // height resize replaced a peer's typed text with the copy this device held.
    const merged = mergeCardOptions(
      marked("my draft", { rows: "4" }),
      marked("my draft"),
      marked("their newer line"),
    );
    expect(merged).toEqual({ markdown: "their newer line", rows: "4" });
  });

  it("keeps this session's text when the peer only changed the height", () => {
    const merged = mergeCardOptions(
      marked("mine now"),
      marked("mine before"),
      marked("mine before", { rows: "6" }),
    );
    expect(merged).toEqual({ markdown: "mine now", rows: "6" });
  });

  it("returns the peer's bag untouched when this session changed nothing", () => {
    const theirs = marked("their line");
    // Identity matters: an unchanged card must compare equal so no write happens.
    expect(mergeCardOptions(marked("old"), marked("old"), theirs)).toBe(theirs.options);
  });

  it("drops a key this session removed instead of resurrecting the peer's copy", () => {
    const merged = mergeCardOptions(
      card("a", "markdown", 2, { rows: "3" }),
      card("a", "markdown", 2, { markdown: "gone", rows: "3" }),
      card("a", "markdown", 2, { markdown: "their line", rows: "9" }),
    );
    // The removal stands, and `rows` — which this session never touched — takes the
    // peer's newer value.
    expect(merged).toEqual({ rows: "9" });
  });

  it("is undefined when every key is gone", () => {
    expect(
      mergeCardOptions(
        card("a", "markdown", 2),
        card("a", "markdown", 2, { markdown: "gone" }),
        card("a", "markdown", 2, { markdown: "gone" }),
      ),
    ).toBeUndefined();
  });
});
