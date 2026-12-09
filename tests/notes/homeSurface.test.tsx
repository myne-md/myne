// @vitest-environment jsdom
//
// The home surface's board and its in-place editing (myne-md/myne#1074).
//
// What is under test is the WIRING and the properties that make the board
// trustworthy: the stored arrangement is drawn as given, a kind this build does
// not know is kept rather than dropped, every edit writes the WHOLE list, the
// keyboard produces the same writes as the pointer, and the AI gate removes a card
// without touching the stored row.
//
// The widgets' own data is NOT under test: each one renders the module that owns
// it, and those modules have their own tests.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { getToasts, resetToasts } from "../../src/components/toast/toastStore";
import { afterEach, describe, expect, it, vi } from "vitest";

const en = ((await import("../../locales/en/common.json")).default ?? {}) as Record<
  string,
  unknown
>;

interface PrefsStub {
  home_cards: { id: string; kind: string; span: number; options?: Record<string, string> }[] | null;
  home_open_on_start: boolean;
  favorites: string[];
  saved_views: unknown[];
  ai_enabled: boolean;
}

const prefsState = vi.hoisted(() => ({
  current: {
    home_cards: null as unknown,
    home_open_on_start: false,
    favorites: [] as string[],
    saved_views: [] as unknown[],
    ai_enabled: false,
  },
}));
// A promise, like the real setter: the board attaches a refusal handler to it,
// so a mock returning `undefined` tests a shape the app never produces.
const setHomeCards = vi.hoisted(() =>
  vi.fn(async (_cards: { id: string; kind: string; span: number }[]) => undefined),
);

vi.mock("react-i18next", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-i18next")>();
  return {
    ...real,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});
vi.mock("../../src/hooks/usePrefs", () => ({
  usePrefs: () => ({ prefs: prefsState.current, loaded: true }),
}));
vi.mock("../../src/lib/prefs", () => ({
  setHomeCards,
  setHomeOpenOnStart: vi.fn(),
  // The task rows write through the shared task writer, which reads the prefs
  // module at import time (`conflictCopy` does), so the mock has to carry it
  // even though no test asserts on it.
  prefsRead: vi.fn(),
}));

// The widgets read the modules that own their data; the board's own contract is
// what this suite is about.
vi.mock("../../src/notes/workspaceContext", () => ({
  useWorkspace: () => ({
    openInFocused: vi.fn(),
    openTasks: vi.fn(),
    openCalendar: vi.fn(),
    openAttachments: vi.fn(),
    openGraph: vi.fn(),
    openAgent: vi.fn(),
    openView: vi.fn(),
    openTemplates: vi.fn(),
  }),
}));
vi.mock("../../src/notes/sidebarState", () => ({
  useSelectedNoteOptional: () => null,
  // `useLiveVaultTasks` reads the live-note cache through this one, and the task
  // widget is in the default board, so the mock carries it.
  useSelectedNote: () => ({ cache: new Map() }),
}));
vi.mock("../../src/notes/taskIndex", () => ({
  useLiveVaultTasks: () => [],
}));
vi.mock("../../src/notes/toggleTask", () => ({
  toggleTaskSwallowingRefusal: vi.fn(),
}));
vi.mock("../../src/notes/indexNonce", () => ({ useIndexNonce: () => 0 }));
vi.mock("../../src/notes/resolverNotes", () => ({
  useResolverNotes: () => [],
  useLiveResolverNotes: () => [],
}));
vi.mock("../../src/notes/vaultIndices", () => ({
  byTag: () => Promise.resolve([]),
  tagTree: () => Promise.resolve([]),
}));
vi.mock("../../src/notes/graphAdapter", () => ({
  loadWholeVaultGraph: () => Promise.resolve({ nodes: [], edges: [] }),
}));
vi.mock("../../src/notes/graphAdapter", () => ({
  loadWholeVaultGraph: () => Promise.resolve({ nodes: [], edges: [] }),
}));
vi.mock("../../src/hooks/useLiveCalendarEvents", () => ({
  useLiveCalendarEvents: () => [],
}));
vi.mock("../../src/hooks/useSyncStatus", () => ({
  useSyncStatus: () => ({ status: { state: "disabled" }, syncNow: vi.fn(), busy: false }),
}));
vi.mock("../../src/lib/attachments", () => ({
  catalogList: () => Promise.resolve([]),
  attachmentUnusedList: () => Promise.resolve([]),
}));
vi.mock("../../src/lib/chats", () => ({
  chatsList: () => Promise.resolve([]),
}));
vi.mock("../../src/notes/createNote", () => ({
  createNote: () => Promise.resolve("new-id"),
}));

import { HomeSurface } from "../../src/notes/home/HomeSurface";
import { DEFAULT_HOME_CARDS, HOME_CARD_SPECS } from "../../src/notes/home/homeCards";
import { HOME_CARD_DEFS } from "../../src/notes/home/cardBodies";

/** A row of the board's own context menu, by `data-item-id`. */
function menuRow(id: string): HTMLElement {
  const found = screen
    .getAllByTestId("notes.context-menu-item")
    .find((el) => el.getAttribute("data-item-id") === id);
  if (found === undefined) throw new Error(`no menu row ${id}`);
  return found;
}

/**
 * Resize a card's WIDTH from the keyboard: Shift+Right on its drag handle.
 *
 * These tests used to click the menu's "Wider" row. The owner removed it (2026-12-05,
 * "wider narrower olayını uçuralım komple, drag sistemi yeterli"), so the same edit is
 * driven through the keyboard path — the corner drag is a pointer gesture jsdom
 * cannot deliver.
 */
function widen(id: string): void {
  fireEvent.keyDown(screen.getByTestId(`home.card.handle.${id}`), {
    key: "ArrowRight",
    shiftKey: true,
  });
}

/** Resize a card's HEIGHT by one row from the keyboard (Down on its drag handle). */
function grow(id: string): void {
  fireEvent.keyDown(screen.getByTestId(`home.card.handle.${id}`), { key: "ArrowDown" });
}

const EMPTY_PREFS: PrefsStub = {
  home_cards: null,
  home_open_on_start: false,
  favorites: [],
  saved_views: [],
  ai_enabled: false,
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  // The toast store is module scope: a removal in one case leaves an undo whose
  // action belongs to a component the next case has already unmounted.
  resetToasts();
  prefsState.current = { ...EMPTY_PREFS };
});

describe("the board", () => {
  it("draws the default layout when the vault has never been arranged", () => {
    render(<HomeSurface />);
    expect(screen.getByTestId("home.cards")).toBeTruthy();
    // Every default card is on the board, and nothing was written: a vault that
    // never touched home stays byte-identical.
    for (const card of DEFAULT_HOME_CARDS) {
      expect(screen.getByTestId(`home.card.${card.id}`)).toBeTruthy();
    }
    expect(setHomeCards).not.toHaveBeenCalled();
  });

  it("has no page title and no arrange mode", () => {
    render(<HomeSurface />);
    // The heading was a label on a label: the tab already says where you are.
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    expect(screen.queryByTestId("home.arrange")).toBeNull();
  });

  it("keeps a kind this build does not know and says so", () => {
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "future", kind: "future-kind", span: 1 }],
    };
    render(<HomeSurface />);
    const card = screen.getByTestId("home.card.future");
    expect(card.textContent).toContain("notes.home.cards.unknown");
    expect(card.textContent).toContain("notes.home.cards.pending");
  });

  it("keeps a real empty state when the board has no cards, with a way back", () => {
    prefsState.current = { ...EMPTY_PREFS, home_cards: [] };
    render(<HomeSurface />);
    // The empty state says how to fill the page, because the trailing add tile is
    // gone: a surface that only says "empty" teaches nobody the right-click.
    const empty = screen.getByTestId("home.empty");
    expect(empty.textContent).toContain("notes.home.emptyHint");
  });

  it("hides a widget that needs the AI opt-in without touching the stored row", () => {
    prefsState.current = {
      ...EMPTY_PREFS,
      ai_enabled: false,
      home_cards: [
        { id: "agent-prompt", kind: "agent-prompt", span: 2 },
        { id: "favorites", kind: "favorites", span: 1 },
      ],
    };
    render(<HomeSurface />);
    // Filtered out of the DRAW, not out of the stored list: turning the opt-in
    // back on brings the card back.
    expect(screen.queryByTestId("home.card.agent-prompt")).toBeNull();
    expect(screen.getByTestId("home.card.favorites")).toBeTruthy();
    expect(setHomeCards).not.toHaveBeenCalled();
  });
});

describe("in-place editing", () => {
  it("moves a card with the arrow keys and writes the whole list", async () => {
    render(<HomeSurface />);
    const first = DEFAULT_HOME_CARDS[0];
    fireEvent.keyDown(screen.getByTestId(`home.card.handle.${first.id}`), { key: "ArrowRight" });
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    const written = setHomeCards.mock.calls[0][0] as { id: string }[];
    expect(written[0].id).toBe(DEFAULT_HOME_CARDS[1].id);
    expect(written[1].id).toBe(first.id);
    expect(written).toHaveLength(DEFAULT_HOME_CARDS.length);
  });

  it("widens a card from the menu", async () => {
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "favorites", kind: "favorites", span: 1 }],
    };
    render(<HomeSurface />);
    widen("favorites");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    expect((setHomeCards.mock.calls[0][0] as { span: number }[])[0].span).toBe(2);
  });

  it("removes a card from the menu, leaving a real empty state", async () => {
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "favorites", kind: "favorites", span: 1 }],
    };
    render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.menu.favorites"));
    fireEvent.click(menuRow("remove"));
    // The write is the assertion: the mock store does not re-render, and the
    // empty board itself is covered by its own case above.
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledWith([]));
  });

  it("adds a widget from the right-click menu, on the surface itself", async () => {
    prefsState.current = { ...EMPTY_PREFS, home_cards: [] };
    render(<HomeSurface />);
    fireEvent.contextMenu(screen.getByTestId("home.surface"), { clientX: 12, clientY: 12 });
    fireEvent.mouseEnter(menuRow("add-widget"));
    fireEvent.mouseEnter(menuRow("group-state"));
    fireEvent.click(menuRow("add-storage"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    const written = setHomeCards.mock.calls[0][0] as { kind: string; id: string }[];
    expect(written).toHaveLength(1);
    expect(written[0]?.kind).toBe("storage");
  });

  it("adds a widget from the page menu, so the keyboard can reach it too", async () => {
    prefsState.current = { ...EMPTY_PREFS, home_cards: [] };
    render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.page-menu"));
    fireEvent.mouseEnter(menuRow("add-widget"));
    fireEvent.mouseEnter(menuRow("group-capture"));
    fireEvent.click(menuRow("add-quick-capture"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    const written = setHomeCards.mock.calls[0][0] as { kind: string }[];
    expect(written[0]?.kind).toBe("quick-capture");
  });

  it("writes the gated row back when the board is edited with the opt-in off", async () => {
    // The draw list drops the gated card; the WRITE must not. Building it from the
    // draw list turned an unrelated resize into permanent loss of that widget on
    // every device.
    prefsState.current = {
      ...EMPTY_PREFS,
      ai_enabled: false,
      home_cards: [
        { id: "agent-prompt", kind: "agent-prompt", span: 2 },
        { id: "favorites", kind: "favorites", span: 1 },
      ],
    };
    render(<HomeSurface />);
    widen("favorites");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    const written = setHomeCards.mock.calls[0][0] as { id: string; span: number }[];
    expect(written.map((c) => c.id)).toEqual(["agent-prompt", "favorites"]);
    expect(written[1]?.span).toBe(2);
  });

  it("commits a pointer reorder from the handle that captured the pointer", async () => {
    // Capture retargets move and up to the handle, so the handlers must be there:
    // bound on the resize corner alone, every drag ended with nothing written.
    prefsState.current = { ...EMPTY_PREFS, home_cards: [DEFAULT_HOME_CARDS[0], DEFAULT_HOME_CARDS[1]] };
    const first = DEFAULT_HOME_CARDS[0]!;
    const second = DEFAULT_HOME_CARDS[1]!;
    render(<HomeSurface />);
    for (const [index, card] of [first, second].entries()) {
      const el = screen.getByTestId(`home.card.${card.id}`);
      el.getBoundingClientRect = () =>
        ({ left: index * 100, right: index * 100 + 100, top: 0, bottom: 100, width: 100, height: 100, x: index * 100, y: 0 }) as DOMRect;
    }
    const handle = screen.getByTestId(`home.card.handle.${first.id}`);
    Object.assign(handle, {
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      hasPointerCapture: () => true,
    });
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 50, clientY: 50 });
    // The card in the hand is marked, not dimmed: the drag reads as LIFTED OFF the
    // grid (a surface and a shadow, both in the stylesheet), and an inline
    // `opacity` here would put the grid rules back through it (owner, 2026-12-07).
    const lifted = screen.getByTestId(`home.card.${first.id}`);
    expect(lifted.getAttribute("data-dragging")).toBe("true");
    expect(lifted.style.opacity).toBe("");
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 150, clientY: 50 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 150, clientY: 50 });
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    const written = setHomeCards.mock.calls[0][0] as { id: string }[];
    expect(written[0]?.id).toBe(second.id);
    expect(written[1]?.id).toBe(first.id);
  });

  it("draws the grid rules only while a card is being arranged", () => {
    // The rules are a scaffold for the edit, not decoration for the page: they drew
    // under every card of a board nobody was moving (owner, 2026-12-09).
    prefsState.current = { ...EMPTY_PREFS, home_cards: [DEFAULT_HOME_CARDS[0], DEFAULT_HOME_CARDS[1]] };
    const first = DEFAULT_HOME_CARDS[0]!;
    // jsdom computes no layout and the guide geometry is MEASURED, so without a stub
    // rect there would be no grid to assert about in either state.
    const measured = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0 }) as DOMRect;
    try {
      render(<HomeSurface />);
      expect(screen.queryByTestId("home.grid-guides")).toBeNull();

      const handle = screen.getByTestId(`home.card.handle.${first.id}`);
      Object.assign(handle, {
        setPointerCapture: vi.fn(),
        releasePointerCapture: vi.fn(),
        hasPointerCapture: () => true,
      });
      fireEvent.pointerDown(handle, { pointerId: 1, clientX: 20, clientY: 20 });
      expect(screen.queryByTestId("home.grid-guides")).not.toBeNull();
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 20, clientY: 20 });
      expect(screen.queryByTestId("home.grid-guides")).toBeNull();

      // The corner is the other way a card moves, so it raises the grid too.
      const corner = screen.getByTestId(`home.card.resize.${first.id}`);
      Object.assign(corner, {
        setPointerCapture: vi.fn(),
        releasePointerCapture: vi.fn(),
        hasPointerCapture: () => true,
      });
      fireEvent.pointerDown(corner, { pointerId: 1, clientX: 400, clientY: 144 });
      expect(screen.queryByTestId("home.grid-guides")).not.toBeNull();
      fireEvent.pointerUp(corner, { pointerId: 1, clientX: 400, clientY: 144 });
      expect(screen.queryByTestId("home.grid-guides")).toBeNull();

      // A KEY that arranges is arranging too, and it stops when the grip loses focus.
      fireEvent.keyDown(handle, { key: "ArrowRight" });
      expect(screen.queryByTestId("home.grid-guides")).not.toBeNull();
      fireEvent.focusOut(handle);
      expect(screen.queryByTestId("home.grid-guides")).toBeNull();
    } finally {
      Element.prototype.getBoundingClientRect = measured;
    }
  });

  it("builds the next edit on an arrangement that arrived mid-write", async () => {
    // Another device's list lands while a write is in flight. It is drawn, so the
    // next save has to carry it; building on our own optimistic list would drop
    // its cards on every device.
    let release!: () => void;
    setHomeCards.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "a", kind: "favorites", span: 1 }],
    };
    const view = render(<HomeSurface />);
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    // The peer's arrangement: the same card plus one they added.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 2 },
        { id: "peer", kind: "storage", span: 1 },
      ],
    };
    view.rerender(<HomeSurface />);
    widen("peer");
    release();
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    const written = setHomeCards.mock.calls[1]![0] as { id: string; span: number }[];
    expect(written.map((card) => card.id)).toEqual(["a", "peer"]);
    expect(written[1]?.span).toBe(2);
  });

  it("keeps a peer's typed text when this device only resized the card", async () => {
    // Review finding (myne-md/myne#159): the merge answered "ours or theirs" for the
    // WHOLE options bag, so a height resize on one device replaced the markdown the
    // other device had just typed.
    let release!: () => void;
    setHomeCards.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "m", kind: "markdown", span: 2, options: { markdown: "mine" } }],
    };
    const view = render(<HomeSurface />);
    // Our edit in flight: the height.
    grow("m");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    // The peer's list lands: their text, the old height.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "m", kind: "markdown", span: 2, options: { markdown: "theirs" } }],
    };
    view.rerender(<HomeSurface />);
    // A second edit closes the window and forces the merge.
    widen("m");
    release();
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    const written = setHomeCards.mock.calls[1]![0] as {
      options?: Record<string, string>;
    }[];
    expect(written[0]?.options).toEqual({ markdown: "theirs", rows: "3" });
  });

  it("adopts a peer's list that arrives while a REFUSED write is in flight", async () => {
    // Review finding (myne-md/myne#159): the refusal path reset the live list but
    // left the peer's arrival out, so the next edit merged against a stale base and
    // wrote the peer's cards away.
    let reject!: () => void;
    setHomeCards.mockImplementationOnce(
      () =>
        new Promise<undefined>((_resolve, fail) => {
          reject = () => fail(new Error("InvalidValue"));
        }),
    );
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "a", kind: "favorites", span: 1 }],
    };
    const view = render(<HomeSurface />);
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    // The peer's list lands, and OUR write is then refused.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "peer", kind: "storage", span: 1 },
      ],
    };
    view.rerender(<HomeSurface />);
    reject();
    await waitFor(() => expect(getToasts().some((t) => t.testId === "home.save-failed")).toBe(true));
    // The next edit must carry the peer's card rather than write it away.
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    const written = setHomeCards.mock.calls[1]![0] as { id: string }[];
    expect(written.map((card) => card.id)).toEqual(["a", "peer"]);
  });

  it("does not resurrect a card this session removed when a refused write races a peer", async () => {
    // The refusal path adopts the peer's list through `merge()`, which is what skips
    // a card this session deleted: adopting it raw put the deleted card back on the
    // next write (review finding, myne-md/myne#159).
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "b", kind: "storage", span: 1 },
      ],
    };
    const view = render(<HomeSurface />);
    // An unconfirmed removal, then an edit whose write is refused.
    fireEvent.click(screen.getByTestId("home.card.menu.b"));
    fireEvent.click(menuRow("remove"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    let reject!: () => void;
    setHomeCards.mockImplementationOnce(
      () =>
        new Promise<undefined>((_resolve, fail) => {
          reject = () => fail(new Error("InvalidValue"));
        }),
    );
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    // The peer's list still carries "b", and the resize is refused.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 2 },
        { id: "b", kind: "storage", span: 1 },
      ],
    };
    view.rerender(<HomeSurface />);
    reject();
    await waitFor(() => expect(getToasts().some((t) => t.testId === "home.save-failed")).toBe(true));
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(3));
    const written = setHomeCards.mock.calls[2]![0] as { id: string }[];
    expect(written.map((card) => card.id)).toEqual(["a"]);
  });

  it("removes a card that only the peer snapshot carries", async () => {
    // The board draws `stored`, so a card that arrived mid-write is on screen and
    // must be removable; resolving only against the local list made Remove a
    // silent no-op exactly when the two diverged.
    let release!: () => void;
    setHomeCards.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "a", kind: "favorites", span: 1 }],
    };
    const view = render(<HomeSurface />);
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 2 },
        { id: "peer", kind: "storage", span: 1 },
      ],
    };
    view.rerender(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.menu.peer"));
    fireEvent.click(menuRow("remove"));
    release();
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    const written = setHomeCards.mock.calls[1]![0] as { id: string }[];
    expect(written.map((card) => card.id)).toEqual(["a"]);
  });

  it("honours a removal that arrived mid-write instead of writing the card back", async () => {
    // The arrangement is one whole-list value, so rebuilding the base from our own
    // optimistic copy would reinstate a card the user deleted on another device,
    // markdown and all, on every device that syncs afterwards.
    let release!: () => void;
    setHomeCards.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "gone", kind: "storage", span: 1 },
      ],
    };
    const view = render(<HomeSurface />);
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "a", kind: "favorites", span: 2 }],
    };
    view.rerender(<HomeSurface />);
    widen("a");
    release();
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    const written = setHomeCards.mock.calls[1]![0] as { id: string }[];
    expect(written.map((card) => card.id)).toEqual(["a"]);
  });

  it("corrects the write it already sent when a peer removal lands during it", async () => {
    // The in-flight write carries the list from before the peer's answer. Without
    // the correction the deleted card, markdown and all, stays on the host until
    // the person happens to edit the board again.
    let release!: () => void;
    setHomeCards.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "gone", kind: "storage", span: 1 },
      ],
    };
    const view = render(<HomeSurface />);
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "a", kind: "favorites", span: 2 }],
    };
    view.rerender(<HomeSurface />);
    release();
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    const corrected = setHomeCards.mock.calls[1]![0] as { id: string; span: number }[];
    expect(corrected.map((card) => card.id)).toEqual(["a"]);
    expect(corrected[0]?.span).toBe(2);
  });

  it("keeps a span this session set when a peer snapshot still carries the old one", async () => {
    // The merge replays our own cards, not only the ones with new ids: a snapshot
    // taken before our edit must not put the old span, or the old markdown text,
    // back on the next save.
    let release!: () => void;
    setHomeCards.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "a", kind: "favorites", span: 1 }],
    };
    const view = render(<HomeSurface />);
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "peer", kind: "storage", span: 1 },
      ],
    };
    view.rerender(<HomeSurface />);
    release();
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    const corrected = setHomeCards.mock.calls[1]![0] as { id: string; span: number }[];
    expect(corrected.find((card) => card.id === "a")?.span).toBe(2);
    expect(corrected.map((card) => card.id)).toContain("peer");
  });

  it("keeps an undone card when a peer snapshot arrives afterwards", async () => {
    // The undo makes the removal never have happened, so the id must leave the
    // register: otherwise the next peer snapshot filters the restored card, and
    // the text the person just rescued, out of the base.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "b", kind: "storage", span: 1 },
      ],
    };
    const view = render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.menu.b"));
    fireEvent.click(menuRow("remove"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    getToasts()
      .filter((item) => item.testId === "home.card-removed")
      .at(-1)
      ?.action?.onAction();
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "peer", kind: "storage", span: 1 },
      ],
    };
    view.rerender(<HomeSurface />);
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(3));
    const written = setHomeCards.mock.calls[2]![0] as { id: string }[];
    expect(written.map((card) => card.id)).toContain("b");
  });

  it("keeps a peer's edit to a card this session did not touch", async () => {
    // The delta is per FIELD, not per card: replaying our copy wholesale would send
    // the peer's span, or the markdown text in their options, back to the old
    // value on every device behind us.
    let release!: () => void;
    setHomeCards.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "b", kind: "storage", span: 1 },
      ],
    };
    const view = render(<HomeSurface />);
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "b", kind: "storage", span: 4 },
      ],
    };
    view.rerender(<HomeSurface />);
    release();
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    const corrected = setHomeCards.mock.calls[1]![0] as { id: string; span: number }[];
    expect(corrected.find((card) => card.id === "a")?.span).toBe(2);
    expect(corrected.find((card) => card.id === "b")?.span).toBe(4);
  });

  it("keeps an undone card when a peer list without it arrives", async () => {
    // A peer that never saw the removal hands back a list without the card, which
    // must not be read as "the undo never landed": only our own write coming back
    // clears that.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "b", kind: "storage", span: 1 },
      ],
    };
    const view = render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.menu.b"));
    fireEvent.click(menuRow("remove"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    getToasts()
      .filter((item) => item.testId === "home.card-removed")
      .at(-1)
      ?.action?.onAction();
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "a", kind: "favorites", span: 1 }],
    };
    view.rerender(<HomeSurface />);
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(3));
    const written = setHomeCards.mock.calls[2]![0] as { id: string }[];
    expect(written.map((card) => card.id)).toContain("b");
  });

  it("returns to the last confirmed list when a write is refused", async () => {
    // A refusal is ordinary (a card past the option budget). Advancing the write
    // base to the refused list would make every later edit refuse too.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "b", kind: "storage", span: 1 },
      ],
    };
    setHomeCards.mockRejectedValueOnce(new Error("InvalidValue"));
    render(<HomeSurface />);
    fireEvent.keyDown(screen.getByTestId("home.card.handle.a"), { key: "ArrowRight" });
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    const second = setHomeCards.mock.calls[1]![0] as { id: string; span: number }[];
    // Built on the STORED order, not on the refused move, and carrying the resize.
    expect(second.map((card) => card.id)).toEqual(["a", "b"]);
    expect(second[0]?.span).toBe(2);
  });

  it("builds the second of two quick edits on the first, not on the stale render", async () => {
    // The write is asynchronous and the mock store does not re-render, which is
    // exactly the window a real round trip opens: the resize would otherwise be
    // computed from the pre-move list and write the move away.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "b", kind: "storage", span: 1 },
      ],
    };
    render(<HomeSurface />);
    fireEvent.keyDown(screen.getByTestId("home.card.handle.a"), { key: "ArrowRight" });
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    const written = setHomeCards.mock.calls[1]![0] as { id: string; span: number }[];
    expect(written.map((card) => card.id)).toEqual(["b", "a"]);
    expect(written[1]?.span).toBe(2);
  });

  it("draws the chat widget without a title row, and keeps its drag handle", async () => {
    // "Start a chat" over a field that says "Ask about your vault" was the same fact
    // twice, so the widget is headerless and the grip moves into the corner zone
    // (owner, 2026-12-05). It still has to be draggable, which is what the handle is.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "start-chat", kind: "start-chat", span: 4, options: {} }],
    };
    render(<HomeSurface />);
    const card = screen.getByTestId("home.card.start-chat");
    expect(card.querySelector("header")).toBeNull();
    expect(screen.getByTestId("home.card.handle.start-chat")).toBeTruthy();
    // The flag the stylesheet keys on to reserve the corner controls' strip: without
    // it the invisible zone sat over the composer's send button (review finding,
    // myne-md/myne#159).
    expect(card.getAttribute("data-headerless")).toBe("true");
  });

  it("leaves a titled card's body at the top of its card", async () => {
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "a", kind: "favorites", span: 1 }],
    };
    render(<HomeSurface />);
    expect(screen.getByTestId("home.card.a").getAttribute("data-headerless")).toBeNull();
  });

  it("offers no width or height rows in the card menu", async () => {
    // Drag and the corner are the whole width/height model (owner, 2026-12-05). A
    // menu row for either was a coarser second control for one job.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "a", kind: "favorites", span: 1 }],
    };
    render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.menu.a"));
    const ids = screen
      .getAllByTestId("notes.context-menu-item")
      .map((el) => el.getAttribute("data-item-id"));
    expect(ids).toEqual(["add-widget", "remove", "settings"]);
  });

  it("grows a card downward from its corner, and can shrink it back", async () => {
    // A card is a rectangle: the corner drag has to carry the height as well as the
    // width (owner, 2026-12-05). jsdom reports zero-sized boxes, so the grid and the
    // card are given a geometry and the row step the board uses.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "a", kind: "storage", span: 1, options: { rows: "2" } }],
    };
    render(<HomeSurface />);
    const el = screen.getByTestId("home.card.a");
    // Two rows: 2 × 64 plus the 16px gutter between them.
    el.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 400, height: 144, right: 400, bottom: 144, x: 0, y: 0 }) as DOMRect;
    const grid = el.parentElement!;
    grid.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 1200, height: 400, right: 1200, bottom: 400, x: 0, y: 0 }) as DOMRect;
    const corner = screen.getByTestId("home.card.resize.a");
    Object.assign(corner, {
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      hasPointerCapture: () => true,
    });
    fireEvent.pointerDown(corner, { pointerId: 1, clientX: 400, clientY: 144 });
    fireEvent.pointerMove(corner, { pointerId: 1, clientX: 400, clientY: 230 });
    fireEvent.pointerUp(corner, { pointerId: 1, clientX: 400, clientY: 230 });
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    const grown = setHomeCards.mock.calls[0]![0] as { options?: Record<string, string> }[];
    // +86px is one row step past two rows: three rows.
    expect(grown[0]?.options?.rows).toBe("3");
  });

  it("widens a card from its corner, so the pointer path writes a span too", async () => {
    // The corner is the surface's own resize affordance, and only its HEIGHT path
    // was pinned. The width is what a split-pane dashboard actually edits, so the
    // same gesture has to land the nearest quarter-span rather than nothing.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "a", kind: "storage", span: 1, options: { rows: "2" } }],
    };
    render(<HomeSurface />);
    const el = screen.getByTestId("home.card.a");
    // A stored span of 1 is a QUARTER of a 1200px board: three of its twelve
    // columns, so the card is 300px wide at the left edge.
    el.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 144, right: 300, bottom: 144, x: 0, y: 0 }) as DOMRect;
    const grid = el.parentElement!;
    grid.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 1200, height: 400, right: 1200, bottom: 400, x: 0, y: 0 }) as DOMRect;
    const corner = screen.getByTestId("home.card.resize.a");
    Object.assign(corner, {
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      hasPointerCapture: () => true,
    });
    fireEvent.pointerDown(corner, { pointerId: 1, clientX: 300, clientY: 144 });
    // +250px leaves the quarter (300) nearer the half (600) than the
    // three-quarter width (900), so the release snaps to span 2.
    fireEvent.pointerMove(corner, { pointerId: 1, clientX: 550, clientY: 144 });
    fireEvent.pointerUp(corner, { pointerId: 1, clientX: 550, clientY: 144 });
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    const grown = setHomeCards.mock.calls[0]![0] as { span: number; options?: Record<string, string> }[];
    expect(grown[0]?.span).toBe(2);
    // The height stayed where it was: one axis per gesture.
    expect(grown[0]?.options?.rows).toBe("2");
  });

  it("resizes height from the keyboard, without touching the width", async () => {
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "a", kind: "storage", span: 2, options: { rows: "2" } }],
    };
    render(<HomeSurface />);
    grow("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    const written = setHomeCards.mock.calls[0]![0] as {
      span: number;
      options?: Record<string, string>;
    }[];
    expect(written[0]?.options?.rows).toBe("3");
    expect(written[0]?.span).toBe(2);
  });

  it("saves a markdown draft while it is being typed, before any blur", async () => {
    // The leaving paths drop the slot before the surface unmounts, so a write
    // started at unmount is refused: the draft has to reach disk while the
    // session is still open.
    vi.useFakeTimers();
    try {
      prefsState.current = {
        ...EMPTY_PREFS,
        home_cards: [{ id: "markdown", kind: "markdown", span: 2, options: { markdown: "" } }],
      };
      render(<HomeSurface />);
      fireEvent.click(screen.getByTestId("home.card.markdown.view"));
      fireEvent.change(screen.getByTestId("home.card.markdown.input"), {
        target: { value: "Be water, my friend." },
      });
      vi.advanceTimersByTime(600);
      await Promise.resolve();
      expect(setHomeCards).toHaveBeenCalledTimes(1);
      const written = setHomeCards.mock.calls[0]![0] as { options?: Record<string, string> }[];
      expect(written[0]?.options?.markdown).toBe("Be water, my friend.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps characters typed after a save was dispatched, when the reload lands", async () => {
    // The debounced save bumps the prefs nonce, so `stored` changes underneath a
    // live textarea: syncing it into the draft would delete what was typed next.
    vi.useFakeTimers();
    try {
      prefsState.current = {
        ...EMPTY_PREFS,
        home_cards: [{ id: "markdown", kind: "markdown", span: 2, options: { markdown: "" } }],
      };
      const view = render(<HomeSurface />);
      fireEvent.click(screen.getByTestId("home.card.markdown.view"));
      const input = screen.getByTestId("home.card.markdown.input") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "Be water." } });
      vi.advanceTimersByTime(600);
      await Promise.resolve();
      expect(setHomeCards).toHaveBeenCalledTimes(1);
      // More typing, then the save's own reload arrives.
      fireEvent.change(input, { target: { value: "Be water, my friend." } });
      prefsState.current = {
        ...EMPTY_PREFS,
        home_cards: [{ id: "markdown", kind: "markdown", span: 2, options: { markdown: "Be water." } }],
      };
      view.rerender(<HomeSurface />);
      expect((screen.getByTestId("home.card.markdown.input") as HTMLTextAreaElement).value).toBe(
        "Be water, my friend.",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the draft across blur and re-entry, before the save's reload lands", async () => {
    // On the blur edge the save is only DISPATCHED, so `stored` still holds the
    // old value: resetting the draft there loses the newest text, and a quick
    // re-entry then edits the stale line back over the newer one.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "markdown", kind: "markdown", span: 2, options: { markdown: "" } }],
    };
    render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.markdown.view"));
    const input = screen.getByTestId("home.card.markdown.input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Be water." } });
    fireEvent.blur(input);
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId("home.card.markdown.view"));
    expect((screen.getByTestId("home.card.markdown.input") as HTMLTextAreaElement).value).toBe(
      "Be water.",
    );
  });

  it("ignores an older save's reload that lands after newer text was dispatched", async () => {
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "markdown", kind: "markdown", span: 2, options: { markdown: "" } }],
    };
    const view = render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.markdown.view"));
    let input = screen.getByTestId("home.card.markdown.input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "v1" } });
    fireEvent.blur(input);
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    // A newer draft, dispatched; then the FIRST write's reload arrives late.
    fireEvent.click(screen.getByTestId("home.card.markdown.view"));
    input = screen.getByTestId("home.card.markdown.input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "v2, newer" } });
    fireEvent.blur(input);
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "markdown", kind: "markdown", span: 2, options: { markdown: "v1" } }],
    };
    view.rerender(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.markdown.view"));
    expect((screen.getByTestId("home.card.markdown.input") as HTMLTextAreaElement).value).toBe(
      "v2, newer",
    );
  });

  it("takes the removal's undo with it when the surface unmounts", async () => {
    // The toast store is app-wide and the action closes over THIS vault's cards,
    // so an undo that outlives the surface can write them into the next vault.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "favorites", kind: "favorites", span: 1 }],
    };
    const { unmount } = render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.menu.favorites"));
    fireEvent.click(menuRow("remove"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    expect(getToasts().some((item) => item.testId === "home.card-removed")).toBe(true);
    unmount();
    expect(getToasts().some((item) => item.testId === "home.card-removed")).toBe(false);
  });

  it("takes EVERY stacked removal undo with it, not just the newest", async () => {
    // Each removal keeps its own six-second undo, so two removals leave two live
    // actions, and both close over this vault's cards.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "b", kind: "storage", span: 1 },
      ],
    };
    const { unmount } = render(<HomeSurface />);
    for (const id of ["a", "b"]) {
      fireEvent.click(screen.getByTestId(`home.card.menu.${id}`));
      fireEvent.click(menuRow("remove"));
    }
    await waitFor(() =>
      expect(getToasts().filter((item) => item.testId === "home.card-removed")).toHaveLength(2),
    );
    unmount();
    expect(getToasts().some((item) => item.testId === "home.card-removed")).toBe(false);
  });

  it("undoes a removal with the text that was committed a moment before it", async () => {
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "markdown", kind: "markdown", span: 2, options: { markdown: "" } }],
    };
    render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.markdown.view"));
    const input = screen.getByTestId("home.card.markdown.input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Be water." } });
    fireEvent.blur(input);
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId("home.card.menu.markdown"));
    fireEvent.click(menuRow("remove"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    // The undo row is the toast's action; the snapshot must carry the draft.
    const removed = getToasts()
      .filter((item) => item.testId === "home.card-removed")
      .at(-1);
    expect(removed?.action).toBeDefined();
    removed?.action?.onAction();
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(3));
    const restored = setHomeCards.mock.calls[2]![0] as { options?: Record<string, string> }[];
    expect(restored[0]?.options?.markdown).toBe("Be water.");
  });

  it("resets the board under an undo that restores the typed text", async () => {
    // Reset replaces every card in one write, and text lives in a card's options:
    // one menu click must not be able to destroy what a removal cannot.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "markdown", kind: "markdown", span: 2, options: { markdown: "Be water." } }],
    };
    render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.page-menu"));
    fireEvent.click(menuRow("reset-board"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    const reset = getToasts()
      .filter((item) => item.testId === "home.board-reset")
      .at(-1);
    expect(reset?.action).toBeDefined();
    reset?.action?.onAction();
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    const restored = setHomeCards.mock.calls[1]![0] as {
      id: string;
      options?: Record<string, string>;
    }[];
    expect(restored.map((card) => card.id)).toEqual(["markdown"]);
    expect(restored[0]?.options?.markdown).toBe("Be water.");
  });

  it("resets an emptied board back to the default arrangement", async () => {
    // The empty board is the state reset exists to recover from, so the command
    // must still write the defaults and still offer its undo.
    prefsState.current = { ...EMPTY_PREFS, home_cards: [] };
    render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.page-menu"));
    fireEvent.click(menuRow("reset-board"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    const written = setHomeCards.mock.calls[0]![0] as unknown[];
    expect(written.length).toBeGreaterThan(0);
    expect(
      getToasts().filter((item) => item.testId === "home.board-reset").at(-1)?.action,
    ).toBeDefined();
  });

  it("carries the typed text of the default note-to-self card through a reset", async () => {
    // The card the reset brings back under the same id ("markdown" is in
    // DEFAULT_HOME_CARDS) must carry the line typed into it before the removal:
    // this is the exact path that lost it, so it is pinned end to end.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "markdown", kind: "markdown", span: 2, options: { markdown: "Be water." } }],
    };
    render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.menu.markdown"));
    fireEvent.click(menuRow("remove"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId("home.page-menu"));
    fireEvent.click(menuRow("reset-board"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    const written = setHomeCards.mock.calls[1]![0] as {
      id: string;
      options?: Record<string, string>;
    }[];
    expect(written.map((card) => card.id)).toContain("markdown");
    expect(written.find((card) => card.id === "markdown")?.options?.markdown).toBe("Be water.");
  });

  it("keeps every removal undo live across a reset and replaces, never duplicates", async () => {
    // The reset re-establishes ids, so a live removal undo returns to a board that
    // already has that card: it must replace it, not add a second row with one id.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "storage", kind: "storage", span: 1 },
        { id: "custom", kind: "markdown", span: 1, options: { markdown: "Be water." } },
      ],
    };
    render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.menu.storage"));
    fireEvent.click(menuRow("remove"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId("home.card.menu.custom"));
    fireEvent.click(menuRow("remove"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId("home.page-menu"));
    fireEvent.click(menuRow("reset-board"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(3));
    const live = getToasts().filter((item) => item.testId === "home.card-removed");
    expect(live).toHaveLength(2);
    for (const item of live) item.action?.onAction();
    // The two writes may coalesce, so the assertion is on the last list, not a count.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const last = setHomeCards.mock.calls.at(-1)!;
    expect(setHomeCards.mock.calls.length).toBeGreaterThanOrEqual(4);
    const written = last[0] as { id: string }[];
    const ids = written.map((card) => card.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("custom");
  });

  it("keeps a widget that was removed and then added back", async () => {
    // The removal register filtered the id out of every later write, so adding the
    // same kind back minted the same id and the card silently went away on save.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [
        { id: "a", kind: "favorites", span: 1 },
        { id: "storage", kind: "storage", span: 1 },
      ],
    };
    render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.menu.storage"));
    fireEvent.click(menuRow("remove"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId("home.page-menu"));
    fireEvent.mouseEnter(menuRow("add-widget"));
    fireEvent.mouseEnter(menuRow("group-state"));
    fireEvent.click(menuRow("add-storage"));
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(2));
    // Any later write reads the register too: a move is the cheapest one to drive.
    widen("a");
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(3));
    const written = setHomeCards.mock.calls[2]![0] as { kind: string }[];
    expect(written.map((card) => card.kind)).toContain("storage");
  });

  it("commits a markdown draft when the card unmounts with the textarea focused", async () => {
    // A lock, a vault switch or a quit unmounts the surface while the textarea is
    // focused, and a focused element that is removed emits no `blur`: without a
    // flush on unmount the line the user typed is gone with no write.
    prefsState.current = {
      ...EMPTY_PREFS,
      home_cards: [{ id: "markdown", kind: "markdown", span: 2, options: { markdown: "" } }],
    };
    const { unmount } = render(<HomeSurface />);
    fireEvent.click(screen.getByTestId("home.card.markdown.view"));
    fireEvent.change(screen.getByTestId("home.card.markdown.input"), {
      target: { value: "Be water." },
    });
    unmount();
    await waitFor(() => expect(setHomeCards).toHaveBeenCalledTimes(1));
    const written = setHomeCards.mock.calls[0][0] as { options?: Record<string, string> }[];
    expect(written[0]?.options?.markdown).toBe("Be water.");
  });

  it("offers no AI widget in the add menu while the opt-in is off", () => {
    prefsState.current = { ...EMPTY_PREFS, home_cards: [] };
    render(<HomeSurface />);
    fireEvent.contextMenu(screen.getByTestId("home.surface"), { clientX: 8, clientY: 8 });
    fireEvent.mouseEnter(menuRow("add-widget"));
    // The group with nothing left in it is not offered at all, rather than offered
    // empty: a widget behind the consent gate is not a widget you can pick.
    expect(screen.queryByText("notes.home.groups.ai")).toBeNull();
    expect(menuRow("group-state")).toBeTruthy();
  });
});

describe("the registry and the renderers agree", () => {
  it("gives every declared kind a renderer", () => {
    for (const spec of HOME_CARD_SPECS) {
      expect(HOME_CARD_DEFS[spec.kind], `${spec.kind} has no renderer`).toBeDefined();
    }
  });

  it("names every key it renders in the English catalog", () => {
    const keys = [
      "notes.home.addCard",
      "notes.home.emptyTitle",
      "notes.home.cards.unknown",
      "notes.home.cards.unknownNote",
      "notes.home.cards.pending",
      "notes.home.cardMenu.label",
      "common.remove",
      "notes.home.a11y.moveHandle",
      "notes.home.a11y.resizeHandle",
      "notes.home.a11y.moved",
      "notes.home.a11y.resized",
      "notes.home.a11y.resizedHeight",
      "notes.home.a11y.removed",
    ];
    for (const spec of HOME_CARD_SPECS) {
      keys.push(spec.labelKey, spec.descriptionKey);
    }
    for (const key of keys) {
      const value = key.split(".").reduce<unknown>((acc, part) => {
        if (acc && typeof acc === "object" && part in acc) {
          return (acc as Record<string, unknown>)[part];
        }
        return undefined;
      }, en);
      expect(typeof value, `${key} is missing from locales/en/common.json`).toBe("string");
    }
  });
});
