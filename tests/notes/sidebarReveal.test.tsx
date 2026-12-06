// @vitest-environment jsdom
//
// The sidebar follows the selected note (myne#76).
//
// Reported from use: searching in the command palette and landing on a note
// left the left sidebar wherever it was. Two gaps hid each other — a note
// inside a shut folder had no row to highlight, and a note below the
// virtualizer's window had no DOM node to scroll to — so the list could not
// have followed the selection even if something had asked it to.
//
// Three things are pinned, and they fail independently:
//
//   1. `revealScrollTarget` — the arithmetic that decides where a row lands and
//      whether it moves at all.
//   2. `useRevealSelectedNote` — the policy: when a reveal is owed, which
//      folder it opens, and that a hidden sidebar and a non-note tab are left
//      alone. Driven against the REAL hook, for the reason
//      `useRowOwnsTabStop` states one file over: `NoteList` has no provider
//      harness, and a host that reimplemented this effect would stay green with
//      the fix reverted.
//   3. `VirtualList.revealIndex` — that the handle actually moves the container
//      the rows scroll in.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createRef } from "react";
import {
  VirtualList,
  revealScrollTarget,
  type VirtualListHandle,
} from "../../src/notes/components/VirtualList";
import {
  focusIsOnNoteRow,
  rowIsInTreeViewport,
  useRevealSelectedNote,
} from "../../src/notes/components/NoteList";
import type { VisibleRow } from "../../src/notes/components/folderTreeRows";
import {
  noteRowDomId,
  type NoteRowSection,
} from "../../src/notes/components/NoteRow";

afterEach(cleanup);

const ROW = 52;

describe("revealScrollTarget: where a revealed row lands", () => {
  // Ten rows of 52px, a 300px viewport: rows 0..5 straddle the first screen.
  const offsets = Array.from({ length: 11 }, (_, i) => i * ROW);

  it("centres a row that is below the viewport", () => {
    // Row 8 spans 416..468. Centred in a 300px viewport: 416 - (300-52)/2.
    expect(
      revealScrollTarget({ offsets, index: 8, viewport: 300, scrollTop: 0 }),
    ).toBe(416 - 124);
  });

  it("centres a row that is above the viewport", () => {
    expect(
      revealScrollTarget({ offsets, index: 1, viewport: 300, scrollTop: 600 }),
    ).toBe(52 - 124 < 0 ? 0 : 52 - 124);
  });

  it("leaves a row alone when it is comfortably inside", () => {
    // Viewport 300 at scrollTop 400: rows 7.7..13.5. Row 9 (468..520) is well in.
    expect(
      revealScrollTarget({ offsets, index: 9, viewport: 300, scrollTop: 400 }),
    ).toBeNull();
  });

  it("moves a row that is cut off by the edge, even though it has pixels showing", () => {
    // `scrollIntoView({block:"nearest"})` calls this one revealed, which is the
    // case that reads as "where did my note go" (the tab strip made the same
    // call, myne-md/myne#913). Row 4 (208..260) is fully in, row 5 (260..312)
    // loses its bottom 12px to a 300px viewport at scrollTop 0.
    expect(
      revealScrollTarget({ offsets, index: 4, viewport: 300, scrollTop: 0 }),
    ).toBeNull();
    expect(
      revealScrollTarget({ offsets, index: 5, viewport: 300, scrollTop: 0 }),
    ).toBe(260 - 124);
  });

  it("does nothing without a viewport or a row", () => {
    expect(revealScrollTarget({ offsets, index: 3, viewport: 0, scrollTop: 0 })).toBeNull();
    expect(revealScrollTarget({ offsets, index: 99, viewport: 300, scrollTop: 0 })).toBeNull();
  });

  it("never scrolls above the top of the list", () => {
    expect(
      revealScrollTarget({ offsets, index: 0, viewport: 300, scrollTop: 900 }),
    ).toBe(0);
  });
});

/** A note row, the shape `flattenVisibleRows` produces. */
function noteRow(id: string, depth = 0): VisibleRow {
  return {
    kind: "note",
    key: `n-${id}`,
    id,
    depth,
    level: depth + 1,
    posInSet: 1,
    setSize: 1,
  } as VisibleRow;
}

function folderRow(key: string): VisibleRow {
  return {
    kind: "folder",
    key: `f-${key}`,
    node: { key, path: key, name: key },
    depth: 0,
    collapsed: false,
    empty: false,
    level: 1,
    posInSet: 1,
    setSize: 1,
  } as unknown as VisibleRow;
}

type HarnessProps = Parameters<typeof useRevealSelectedNote>[0];

function RevealHarness(props: HarnessProps) {
  useRevealSelectedNote(props);
  return null;
}

function revealOpts(overrides: Partial<HarnessProps> = {}) {
  const revealFolder = vi.fn();
  const revealIndex = vi.fn();
  const rows = [folderRow("A"), folderRow("A/B"), noteRow("n1", 2), noteRow("n2")];
  return {
    revealFolder,
    revealIndex,
    rows,
    opts: {
      selectedId: "n1",
      selectedFolder: "A/B",
      visible: true,
      noteHighlightActive: true,
      revealFolder,
      focusIsOnSelectedRow: () => false,
      rowsOf: () => rows,
      revealIndex,
      ...overrides,
    } as HarnessProps,
  };
}

describe("useRevealSelectedNote: when the sidebar owes a reveal", () => {
  it("opens the note's folder and scrolls its row into view", async () => {
    const { opts, revealFolder, revealIndex } = revealOpts();
    render(<RevealHarness {...opts} />);
    expect(revealFolder).toHaveBeenCalledWith("A/B");
    await waitFor(() => expect(revealIndex).toHaveBeenCalled());
    // The index of the NOTE row, not of its folder or of the first row.
    expect(revealIndex.mock.calls[0]?.[0]).toBe(2);
    // Smooth by default; `prefers-reduced-motion` is what switches it off.
    expect(revealIndex.mock.calls[0]?.[1]).toEqual({ behavior: "smooth" });
  });

  it("reveals a root note without opening anything", async () => {
    const { opts, revealFolder, revealIndex } = revealOpts({
      selectedId: "n2",
      selectedFolder: null,
    });
    render(<RevealHarness {...opts} />);
    expect(revealFolder).not.toHaveBeenCalled();
    await waitFor(() => expect(revealIndex.mock.calls[0]?.[0]).toBe(3));
  });

  it("does nothing behind a collapsed sidebar", async () => {
    const { opts, revealFolder, revealIndex } = revealOpts({ visible: false });
    render(<RevealHarness {...opts} />);
    expect(revealFolder).not.toHaveBeenCalled();
    await act(() => new Promise((resolve) => setTimeout(resolve, 40)));
    expect(revealIndex).not.toHaveBeenCalled();
  });

  it("reveals once the sidebar is opened", async () => {
    // The owner's ask: opening the sidebar has to land on the note that is
    // already open, not at the top of the tree.
    const { opts, revealFolder, revealIndex } = revealOpts({ visible: false });
    const { rerender } = render(<RevealHarness {...opts} />);
    expect(revealFolder).not.toHaveBeenCalled();
    rerender(<RevealHarness {...opts} visible />);
    expect(revealFolder).toHaveBeenCalledWith("A/B");
    await waitFor(() => expect(revealIndex.mock.calls[0]?.[0]).toBe(2));
  });

  it("leaves the sidebar alone while a non-note tab has focus", async () => {
    // The graph, a view or the attachment library: `selectedId` still holds the
    // last note, but no row renders as selected, so scrolling to one would make
    // the list move on its own.
    const { opts, revealFolder, revealIndex } = revealOpts({
      noteHighlightActive: false,
    });
    render(<RevealHarness {...opts} />);
    expect(revealFolder).not.toHaveBeenCalled();
    await act(() => new Promise((resolve) => setTimeout(resolve, 40)));
    expect(revealIndex).not.toHaveBeenCalled();
  });

  it("scrolls nothing when the note is not in the tree at all", async () => {
    const { opts, revealIndex } = revealOpts({ selectedId: "gone" });
    render(<RevealHarness {...opts} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 40)));
    expect(revealIndex).not.toHaveBeenCalled();
  });

  it("leaves the row alone when focus is already on that row", async () => {
    // The tree's arrow handler moves focus to the row it selects, and the
    // browser keeps a focused row visible with a minimal scroll. Centring on top
    // of that would turn one arrow press near the edge into a half-viewport
    // jump. The folder still opens: only the scroll is the tree's business.
    const { opts, revealFolder, revealIndex } = revealOpts({
      focusIsOnSelectedRow: () => true,
    });
    render(<RevealHarness {...opts} />);
    expect(revealFolder).toHaveBeenCalledWith("A/B");
    await act(() => new Promise((resolve) => setTimeout(resolve, 40)));
    expect(revealIndex).not.toHaveBeenCalled();
  });

  it("reveals when focus sits on a DIFFERENT row", async () => {
    // Home, End and PageUp/PageDown are the document handler's: it selects a
    // note across the whole list without moving focus, so the focused row still
    // names the previous note and the browser scrolls nothing. Suppressing the
    // reveal whenever a row holds focus would leave End with its selection
    // off-window, which is the failure this whole hook removes. The predicate
    // itself is `focusIsOnNoteRow`, covered against the real DOM below.
    const { opts, revealIndex } = revealOpts({
      focusIsOnSelectedRow: () => focusIsOnNoteRow("n2", document),
    });
    render(<RevealHarness {...opts} />);
    await waitFor(() => expect(revealIndex.mock.calls[0]?.[0]).toBe(2));
  });

  it("follows a later selection change", async () => {
    const { opts, revealIndex } = revealOpts();
    const { rerender } = render(<RevealHarness {...opts} />);
    await waitFor(() => expect(revealIndex).toHaveBeenCalledTimes(1));
    rerender(<RevealHarness {...opts} selectedId="n2" selectedFolder={null} />);
    await waitFor(() => expect(revealIndex.mock.calls[1]?.[0]).toBe(3));
  });
});

describe("focusIsOnNoteRow: the predicate the guard is made of", () => {
  /**
   * The rows the sidebar can produce for one note, built with the SAME id
   * helper production uses: a pinned note has a Favorites copy AND a tree copy,
   * and the reveal scrolls the tree one. `section` is what each case renders, so
   * a case can leave the tree row absent, which is the shape a predicate falling
   * back to the Favorites row would get wrong.
   */
  function renderRows(
    noteId: string,
    sections: readonly NoteRowSection[],
    extraNoteIds: readonly string[] = [],
  ): () => void {
    const host = document.createElement("div");
    const ids = [
      ...sections.map((section) => noteRowDomId(noteId, section)),
      ...extraNoteIds.map((id) => noteRowDomId(id, "tree")),
    ];
    host.innerHTML = ids.map((id) => `<div id="${id}" tabindex="-1"></div>`).join("");
    document.body.appendChild(host);
    return () => host.remove();
  }

  function focus(id: string): void {
    const row = document.getElementById(id);
    expect(row).not.toBeNull();
    (row as HTMLElement).focus();
  }

  it("is true only when the selected note's tree row has focus", () => {
    const cleanup = renderRows("n1", ["favorites", "tree"]);
    focus(noteRowDomId("n1", "tree"));
    expect(focusIsOnNoteRow("n1", document)).toBe(true);
    cleanup();
  });

  it("is false when a different note's tree row has focus", () => {
    // The Home/End shape: the selection moved, focus did not.
    const cleanup = renderRows("n1", ["tree"], ["n2"]);
    focus(noteRowDomId("n2", "tree"));
    expect(focusIsOnNoteRow("n1", document)).toBe(false);
    cleanup();
  });

  it("is false when only the Favorites copy exists and has focus", () => {
    // A pinned note in a folded folder: no tree row is rendered, so the reveal
    // must still run rather than being suppressed by the other copy of the row.
    const cleanup = renderRows("n1", ["favorites"]);
    focus(noteRowDomId("n1", "favorites"));
    expect(focusIsOnNoteRow("n1", document)).toBe(false);
    cleanup();
  });

  it("is false with no selection and with no row for it", () => {
    const cleanup = renderRows("n1", ["tree"]);
    focus(noteRowDomId("n1", "tree"));
    expect(focusIsOnNoteRow(null, document)).toBe(false);
    expect(focusIsOnNoteRow("gone", document)).toBe(false);
    cleanup();
  });
});

describe("VirtualList.revealIndex: the handle moves the container the rows scroll in", () => {
  const ITEMS = Array.from({ length: 40 }, (_, i) => `n${i}`);

  /** jsdom reports no layout at all, so the viewport and the scroll offset are
   *  installed by hand: without them the handle correctly does nothing. */
  function fakeViewport(node: HTMLElement, scrollTop: number, height: number) {
    Object.defineProperty(node, "clientHeight", { value: height, configurable: true });
    Object.defineProperty(node, "scrollTop", {
      value: scrollTop,
      writable: true,
      configurable: true,
    });
    const scrollTo = vi.fn();
    Object.defineProperty(node, "scrollTo", { value: scrollTo, configurable: true });
    return scrollTo;
  }

  it("scrolls a row below the window to the centre", () => {
    const ref = createRef<VirtualListHandle>();
    const { container } = render(
      <VirtualList ref={ref} items={ITEMS} renderItem={(i) => <span>{i}</span>} />,
    );
    const row = container.querySelector("[data-vrow-key]") as HTMLElement;
    const scroller = row.parentElement as HTMLElement;
    const scrollTo = fakeViewport(scroller, 0, 300);
    // Row 20 of 52px: 1040..1092, centred in 300 => 1040 - 124.
    act(() => ref.current?.revealIndex(20, { behavior: "smooth" }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 1040 - 124, behavior: "smooth" });
  });

  it("does not move when the row is already in view", () => {
    const ref = createRef<VirtualListHandle>();
    const { container } = render(
      <VirtualList ref={ref} items={ITEMS} renderItem={(i) => <span>{i}</span>} />,
    );
    const row = container.querySelector("[data-vrow-key]") as HTMLElement;
    const scroller = row.parentElement as HTMLElement;
    const scrollTo = fakeViewport(scroller, 1000, 300);
    // Rows 19..25 live in 1000..1300; row 20 is comfortably inside.
    act(() => ref.current?.revealIndex(20));
    expect(scrollTo).not.toHaveBeenCalled();
  });
});

describe("a row that is already on screen is never scrolled to (owner report, 2026-12-07)", () => {
  // Editing a note and letting it autosave sent the tree to the bottom and back,
  // on a row that was on screen the whole time. Whatever re-ran the reveal that
  // day, the rule now is the reader's: a row you can see must not be moved, and
  // the answer comes from the row's own box rather than from the offset table.
  function mountTreeRow(id: string, box: { top: number; bottom: number }) {
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    scroller.getBoundingClientRect = () =>
      ({ top: 0, bottom: 300, height: 300, left: 0, right: 200, width: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const row = document.createElement("div");
    row.id = noteRowDomId(id, "tree");
    row.getBoundingClientRect = () =>
      ({ top: box.top, bottom: box.bottom, height: box.bottom - box.top, left: 0, right: 200, width: 200, x: 0, y: box.top, toJSON: () => ({}) }) as DOMRect;
    scroller.appendChild(row);
    document.body.appendChild(scroller);
    return () => scroller.remove();
  }

  it("answers true for a row fully inside its scroller", () => {
    const clean = mountTreeRow("n1", { top: 40, bottom: 92 });
    expect(rowIsInTreeViewport("n1")).toBe(true);
    clean();
  });

  it("answers false for a row cut off by the edge, and for one with no box", () => {
    const cut = mountTreeRow("n1", { top: 280, bottom: 332 });
    expect(rowIsInTreeViewport("n1")).toBe(false);
    cut();
    // No row at all, and no layout (jsdom's zero-height rect): nothing is proven,
    // so the reveal's older path keeps its say.
    expect(rowIsInTreeViewport("gone")).toBe(false);
    const flat = mountTreeRow("n2", { top: 0, bottom: 0 });
    expect(rowIsInTreeViewport("n2")).toBe(false);
    flat();
  });

  it("does not call the reveal when the row is already visible", async () => {
    const clean = mountTreeRow("n1", { top: 40, bottom: 92 });
    const { opts, revealIndex } = revealOpts();
    render(<RevealHarness {...opts} />);
    // A frame is enough for the deferred path to have run if it were going to.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(revealIndex).not.toHaveBeenCalled();
    clean();
  });
});
