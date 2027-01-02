// @vitest-environment jsdom
//
// The two gestures the hour axis gained (myne-md/myne#1037): dragging empty space
// to draw a range, and dragging an event's edge to move one instant.
//
// Why these need their own file rather than a line in `calendarDrag.test.ts`: that
// one proves the WRITE refuses and this one proves the SURFACE asks for the right
// write. A pane that computed the range from the wrong axis, or snapped to the
// wrong grain, would still pass every planner test - the plan is only as good as
// the minutes it is handed.
//
// The column's box is stubbed to 1px per minute, because jsdom computes no layout:
// with `height: 1440` the arithmetic in the pane is the identity, so a pointer at
// y=540 IS 09:00 and the assertion is about the mapping rather than about a rect.

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

let rangeRows: unknown[] = [];

const standup = {
  noteId: "n1",
  title: "Standup",
  folder: "Calendar/",
  calendar: "Work",
  start: "2026-11-05 09:00",
  end: "2026-11-05 09:30",
  timezone: "Europe/Berlin",
  allDay: false,
  occurrenceOf: null,
  occurrenceDate: null,
  conflicts: false,
  repeat: null,
  repeatUnrecognized: false,
};

const rangeAnswer = { get rows() { return rangeRows; }, unreadable: [] as unknown[] };
const rangeCalls = vi.hoisted(() => ({ current: [] as unknown[][] }));

const written: string[] = [];

vi.mock("../../src/notes/vaultIndices", async () => {
  const actual = await vi.importActual<typeof import("../../src/notes/vaultIndices")>(
    "../../src/notes/vaultIndices",
  );
  return {
    ...actual,
    vaultIndicesCalendarRange: async (...args: unknown[]) => {
      rangeCalls.current.push(args);
      return rangeAnswer;
    },
  };
});
vi.mock("../../src/notes/readNote", () => ({
  noteRead: async () =>
    "---\nkind: event\nstart: 2026-11-05 09:00\nend: 2026-11-05 09:30\ntimezone: Europe/Berlin\n---\n\nStandup\n",
  isLiveNote: () => false,
}));
vi.mock("../../src/notes/createNote", () => ({
  noteCreate: async () => "new-note",
  normalizeFolderPath: (p: string) => p,
}));
vi.mock("../../src/notes/updateNote", () => ({
  noteUpdate: async (_id: string, body: string) => {
    written.push(body);
  },
}));

// The vault's calendar settings: which calendars are switched off and what colour
// each one draws in. Mocked at the hook so a case can say "Work is hidden" without a
// prefs round trip through the platform seam.
const calendarSettings = vi.hoisted(() => ({ current: {} as Record<string, string> }));
vi.mock("../../src/hooks/usePrefs", () => ({
  usePrefs: () => ({ prefs: { calendar_settings: calendarSettings.current } }),
}));

const taskFixture = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock("../../src/notes/taskIndex", async (importActual) => {
  const actual = await importActual<typeof import("../../src/notes/taskIndex")>();
  return { ...actual, useLiveVaultTasks: () => taskFixture.rows };
});

import { CalendarPane } from "../../src/notes/components/CalendarPane";
import { WorkspaceProvider } from "../../src/notes/workspaceContext";
import { calendarItem, emptyWorkspace } from "../../src/notes/workspaceState";
import {
  DEFAULT_DISPLAY,
  __resetDateTimeDisplayForTest,
  setDateTimeDisplay,
} from "@myne/editor/host/lib/datetimeFormat";

async function renderPane(
  view: "day" | "week" = "day",
): Promise<{ host: HTMLElement; cleanup: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <WorkspaceProvider initialState={emptyWorkspace("pane-1")}>
        <CalendarPane
          paneId="pane-1"
          item={calendarItem(view)}
          initialAnchor={{ year: 2026, month: 11, day: 5 }}
        />
      </WorkspaceProvider>,
    );
  });
  // The pane's range read is a promise; the rows do not exist until it settles.
  await act(async () => {});
  // One pixel per minute, and 200 wide per column, so a pointer's y IS its minute
  // and its x names the day: jsdom computes no layout, so both are stubbed here.
  const columns = host.querySelectorAll<HTMLElement>(".myne-calendar__column");
  columns.forEach((column, index) => {
    const left = index * 200;
    column.getBoundingClientRect = () =>
      ({
        top: 0,
        left,
        bottom: 1440,
        right: left + 200,
        width: 200,
        height: 1440,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
  });
  return {
    host,
    cleanup: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

/** A pointer event at minute `minutes` past midnight, on `target`, at x `clientX`. */
function pointer(target: EventTarget, type: string, minutes: number, clientX = 0, pointerId = 1): void {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY: minutes,
        button: 0,
        pointerId,
      }),
    );
  });
}

beforeEach(() => {
  taskFixture.rows = [];
  calendarSettings.current = {};
  rangeCalls.current = [];
  written.length = 0;
  rangeRows = [];
  // The fixtures are zoned rows in Europe/Berlin, so their clocks are read in
  // that zone; the display zone is pinned to the same one so a gesture moves a
  // block with NO conversion (`calendarDisplayZone.test.ts` covers the conversion,
  // and `calendarDisplayDrag.test.tsx` the round trip through a differing zone).
  setDateTimeDisplay({ ...DEFAULT_DISPLAY, timeZone: "Europe/Berlin" });
});

afterEach(() => {
  __resetDateTimeDisplayForTest();
});

describe("dragging empty hour space", () => {
  it("draws the range, then opens the form in it", async () => {
    const { host, cleanup } = await renderPane();
    const nine = host.querySelector('[data-hour="9"]')!;

    pointer(nine, "pointerdown", 540);
    // The preview follows the pointer: 09:00 is where the press landed, 11:00 is
    // where the drag has reached, and both are quarter-hour snapped.
    pointer(window, "pointermove", 660);
    const ghost = host.querySelector('[data-testid="calendar.createSpan"]');
    expect(ghost).not.toBeNull();
    expect(ghost!.getAttribute("data-start-minute")).toBe("540");
    expect(ghost!.getAttribute("data-end-minute")).toBe("660");

    pointer(window, "pointerup", 660);
    expect(host.querySelector('[data-testid="calendar.createSpan"]')).toBeNull();

    // The form, in the range that was drawn - not at the pane's default hour.
    expect(host.querySelector('[data-testid="calendar.form"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="calendar.form.startDate"]')?.getAttribute("data-value")).toBe(
      "2026-11-05",
    );
    expect(host.querySelector('[data-testid="calendar.form.startTime"]')?.getAttribute("data-value")).toBe("09:00");
    expect(host.querySelector('[data-testid="calendar.form.endTime"]')?.getAttribute("data-value")).toBe("11:00");
    cleanup();
  });

  it("snaps a stray drag to a quarter hour and never draws an empty range", async () => {
    const { host, cleanup } = await renderPane();
    pointer(host.querySelector('[data-hour="9"]')!, "pointerdown", 540);
    // Four minutes is closer to 09:00 than to 09:15, and a drag that ends where it
    // began would be a zero-length event: both resolve to one snap unit.
    pointer(window, "pointermove", 544);
    expect(host.querySelector('[data-testid="calendar.createSpan"]')!.getAttribute("data-end-minute")).toBe("555");
    pointer(window, "pointerup", 544);
    expect(host.querySelector('[data-testid="calendar.form.endTime"]')?.getAttribute("data-value")).toBe("09:15");
    cleanup();
  });

  it("reads a drag UPWARD as the same range, the right way round", async () => {
    const { host, cleanup } = await renderPane();
    // Pressed at 11:00 and dragged to 09:00: the range is 09:00-11:00, not a
    // negative one and not "11:00 plus a snap unit".
    pointer(host.querySelector('[data-hour="11"]')!, "pointerdown", 660);
    pointer(window, "pointermove", 540);
    pointer(window, "pointerup", 540);

    expect(host.querySelector('[data-testid="calendar.form.startTime"]')?.getAttribute("data-value")).toBe("09:00");
    expect(host.querySelector('[data-testid="calendar.form.endTime"]')?.getAttribute("data-value")).toBe("11:00");
    cleanup();
  });

  it("opens the form at the minute a plain press landed on", async () => {
    const { host, cleanup } = await renderPane();
    const nine = host.querySelector('[data-hour="9"]')!;
    pointer(nine, "pointerdown", 540);
    pointer(window, "pointerup", 540);

    // A press that does not move is a TAP at that minute, and the one thing it
    // opens is the event form - there is no inline title field any more (owner,
    // 2026-11-11), so a tap and a drag differ in the range they seed, not in what
    // they open.
    expect(host.querySelector('[data-testid="calendar.form"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="calendar.form.startTime"]')?.getAttribute("data-value")).toBe("09:00");
    cleanup();
  });
});

describe("dragging an event's edge", () => {
  it("moves the end to the minute the pointer reached, and writes once", async () => {
    rangeRows = [standup];
    const { host, cleanup } = await renderPane();
    const grip = host.querySelector('[data-testid="calendar.block"] [data-edge="end"]')!;

    pointer(grip, "pointerdown", 570);
    pointer(window, "pointermove", 690);
    // The block follows the pointer while the write is still pending.
    expect(host.querySelector('[data-testid="calendar.block"]')!.getAttribute("data-end-minute")).toBe("690");

    pointer(window, "pointerup", 690);
    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]).toContain("end: 2026-11-05 11:30");
    // One write for the whole gesture, and the START is untouched.
    expect(written[0]).toContain("start: 2026-11-05 09:00");
    cleanup();
  });

  it("refuses an edge dragged past the other one instead of inverting the span", async () => {
    rangeRows = [standup];
    const { host, cleanup } = await renderPane();
    const grip = host.querySelector('[data-testid="calendar.block"] [data-edge="end"]')!;

    pointer(grip, "pointerdown", 570);
    pointer(window, "pointermove", 480); // 08:00, before the 09:00 start
    pointer(window, "pointerup", 480);

    // Nothing was written and the block still covers the note's own span: an
    // optimistic span left behind here would show an end the file does not carry.
    expect(written).toHaveLength(0);
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="calendar.block"]')!.getAttribute("data-end-minute")).toBe("570"),
    );
    cleanup();
  });

  it("restores the end and writes nothing when the platform cancels the drag", async () => {
    rangeRows = [standup];
    const { host, cleanup } = await renderPane();
    const grip = host.querySelector('[data-testid="calendar.block"] [data-edge="end"]')!;

    pointer(grip, "pointerdown", 570);
    pointer(window, "pointermove", 690);
    expect(host.querySelector('[data-testid="calendar.block"]')!.getAttribute("data-end-minute")).toBe("690");
    pointer(window, "pointercancel", 690);
    expect(host.querySelector('[data-testid="calendar.block"]')!.getAttribute("data-end-minute")).toBe("570");

    pointer(window, "pointermove", 720, 0, 1);
    pointer(window, "pointerup", 720, 0, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(written).toHaveLength(0);
    cleanup();
  });

  it("restores the end and writes nothing when the window blurs", async () => {
    rangeRows = [standup];
    const { host, cleanup } = await renderPane();
    const grip = host.querySelector('[data-testid="calendar.block"] [data-edge="end"]')!;

    pointer(grip, "pointerdown", 570);
    pointer(window, "pointermove", 690);
    expect(host.querySelector('[data-testid="calendar.block"]')!.getAttribute("data-end-minute")).toBe("690");
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(host.querySelector('[data-testid="calendar.block"]')!.getAttribute("data-end-minute")).toBe("570");

    pointer(window, "pointermove", 720, 0, 1);
    pointer(window, "pointerup", 720, 0, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(written).toHaveLength(0);
    cleanup();
  });
});

describe("dragging an event's body", () => {
  it("moves the whole span to the minute the pointer reached, and writes once", async () => {
    rangeRows = [standup];
    const { host, cleanup } = await renderPane();
    const block = host.querySelector<HTMLElement>('[data-testid="calendar.block"]')!;

    pointer(block, "pointerdown", 540);
    pointer(window, "pointermove", 600);
    // An hour later while the write is still pending: BOTH edges moved, because a
    // move is one shift and not two edits of a duration nobody touched. Re-queried
    // because the preview re-renders the block into a new node.
    const moved = host.querySelector<HTMLElement>('[data-testid="calendar.block"]')!;
    expect(moved.getAttribute("data-start-minute")).toBe("600");
    expect(moved.getAttribute("data-end-minute")).toBe("630");

    pointer(window, "pointerup", 600);
    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]).toContain("start: 2026-11-05 10:00");
    expect(written[0]).toContain("end: 2026-11-05 10:30");
    cleanup();
  });

  it("restores the block and writes nothing when the platform cancels the drag", async () => {
    rangeRows = [standup];
    const { host, cleanup } = await renderPane();
    const block = host.querySelector<HTMLElement>('[data-testid="calendar.block"]')!;

    pointer(block, "pointerdown", 540);
    pointer(window, "pointermove", 600);
    expect(host.querySelector('[data-testid="calendar.block"]')!.getAttribute("data-start-minute")).toBe("600");
    pointer(window, "pointercancel", 600);
    const restored = host.querySelector<HTMLElement>('[data-testid="calendar.block"]')!;
    expect(restored.getAttribute("data-start-minute")).toBe("540");
    expect(restored.getAttribute("data-end-minute")).toBe("570");

    pointer(window, "pointermove", 720, 0, 1);
    pointer(window, "pointerup", 720, 0, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(written).toHaveLength(0);
    cleanup();
  });

  it("restores the block and writes nothing when the window blurs", async () => {
    rangeRows = [standup];
    const { host, cleanup } = await renderPane();
    const block = host.querySelector<HTMLElement>('[data-testid="calendar.block"]')!;

    pointer(block, "pointerdown", 540);
    pointer(window, "pointermove", 600);
    expect(host.querySelector('[data-testid="calendar.block"]')!.getAttribute("data-start-minute")).toBe("600");
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    const restored = host.querySelector<HTMLElement>('[data-testid="calendar.block"]')!;
    expect(restored.getAttribute("data-start-minute")).toBe("540");
    expect(restored.getAttribute("data-end-minute")).toBe("570");

    pointer(window, "pointermove", 720, 0, 1);
    pointer(window, "pointerup", 720, 0, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(written).toHaveLength(0);
    cleanup();
  });

  it("ignores another pointer's moves and release during a drag", async () => {
    rangeRows = [standup];
    const { host, cleanup } = await renderPane();
    const block = host.querySelector<HTMLElement>('[data-testid="calendar.block"]')!;

    pointer(block, "pointerdown", 540);
    pointer(window, "pointermove", 600);
    pointer(window, "pointermove", 720, 0, 2);
    expect(host.querySelector('[data-testid="calendar.block"]')!.getAttribute("data-start-minute")).toBe("600");
    pointer(window, "pointerup", 720, 0, 2);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(written).toHaveLength(0);

    pointer(window, "pointerup", 600);
    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]).toContain("start: 2026-11-05 10:00");
    cleanup();
  });

  it("keeps the point that was grabbed under the pointer", async () => {    rangeRows = [standup];
    const { host, cleanup } = await renderPane();
    // Pressed 15 minutes INTO the block and dragged to 10:15: the start lands on
    // 10:00, not on 10:15 - grabbing a block near its bottom must not slide it.
    pointer(host.querySelector('[data-testid="calendar.block"]')!, "pointerdown", 555);
    pointer(window, "pointermove", 615);
    pointer(window, "pointerup", 615);

    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]).toContain("start: 2026-11-05 10:00");
    cleanup();
  });

  it("holds the platform's own long press off for the length of the drag", async () => {
    // A press that pauses on a block is a hold as far as the engine is concerned, so
    // the same caret the axis used to grow over the draft can appear over a drag. The
    // move and the resize gestures take it away with the same shared hold-off.
    rangeRows = [standup];
    const { host, cleanup } = await renderPane();
    pointer(host.querySelector('[data-testid="calendar.block"]')!, "pointerdown", 540);
    const held = new Event("contextmenu", { bubbles: true, cancelable: true });
    document.dispatchEvent(held);
    expect(held.defaultPrevented).toBe(true);
    pointer(window, "pointerup", 540);
    const after = new Event("contextmenu", { bubbles: true, cancelable: true });
    document.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
    cleanup();
  });

  it("carries the event into another day's column", async () => {
    rangeRows = [standup];
    const { host, cleanup } = await renderPane("week");
    const block = host.querySelector<HTMLElement>('[data-testid="calendar.block"]')!;
    const own = block.closest<HTMLElement>(".myne-calendar__column")!;
    const columns = [...host.querySelectorAll<HTMLElement>(".myne-calendar__column")];
    const next = columns[columns.indexOf(own) + 1];
    expect(next.getAttribute("data-date")).toBe("2026-11-06");

    pointer(block, "pointerdown", 540);
    // Same minute, one column to the right: the day follows the pointer's x.
    pointer(window, "pointermove", 540, next.getBoundingClientRect().left + 100);
    pointer(window, "pointerup", 540, next.getBoundingClientRect().left + 100);

    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]).toContain("start: 2026-11-06 09:00");
    expect(written[0]).toContain("end: 2026-11-06 09:30");
    cleanup();
  });

  it("refuses an occurrence with the two honest alternatives, and writes nothing", async () => {
    // An occurrence is an appearance of a series, not a note: there is no write a
    // move on it could perform, so the refusal has to arrive before any planner.
    rangeRows = [{ ...standup, occurrenceOf: "series-1", occurrenceDate: "2026-11-05" }];
    const { host, cleanup } = await renderPane();
    const block = host.querySelector<HTMLElement>('[data-testid="calendar.block"]')!;

    pointer(block, "pointerdown", 540);
    expect(host.querySelector('[data-testid="calendar.occurrenceRefused"]')).not.toBeNull();
    pointer(window, "pointermove", 600);
    pointer(window, "pointerup", 600);

    expect(written).toHaveLength(0);
    // And the gesture's own release does not dismiss the dialog it just opened:
    // the dialog covers the pointer at this point, and a backdrop click is a
    // dismissal route.
    expect(host.querySelector('[data-testid="calendar.occurrenceRefused"]')).not.toBeNull();
    cleanup();
  });
});


// ── The calendar a row belongs to ────────────────────────────────────────────
//
// Owner, 2026-11-10: an event's background should be its calendar's colour, and a
// calendar should be switchable off. Both are wiring, and wiring is what a unit test
// of the pure module cannot see.
describe("calendar colour and visibility", () => {
  it("paints the chip from its calendar's token, so the wash is the spine's colour", async () => {
    calendarSettings.current = { "colours.Work": "group-olive" };
    rangeRows = [standup];
    const { host, cleanup } = await renderPane();
    const chip = host.querySelector<HTMLElement>('[data-testid="calendar.row"]')!;
    // ONE variable: the stylesheet reads it for the spine and for the wash, so a
    // second value for the background is a difference that can only ever drift.
    expect(chip.style.getPropertyValue("--calendar-colour")).toBe("var(--group-olive, var(--fg-2))");
    cleanup();
  });

  it("draws no row at all for a calendar that is switched off", async () => {
    calendarSettings.current = { "hidden.Work": "1" };
    rangeRows = [standup];
    const { host, cleanup } = await renderPane();
    expect(host.querySelector('[data-testid="calendar.row"]')).toBeNull();
    // And the axis itself still renders: hiding a calendar must not empty the view.
    expect(host.querySelector('[data-hour="9"]')).not.toBeNull();
    cleanup();
  });
});


describe("the range read's zones", () => {
  it("asks in the display zone with the shared legacy default", async () => {
    calendarSettings.current = { default_timezone: "Europe/Berlin" };
    setDateTimeDisplay({ ...DEFAULT_DISPLAY, timeZone: "America/New_York" });
    const { cleanup } = await renderPane("day");
    const call = rangeCalls.current.at(-1) ?? [];
    expect(call[3]).toBe("America/New_York");
    expect(call[4]).toBe("Europe/Berlin");
    cleanup();
    __resetDateTimeDisplayForTest();
  });
});
