// @vitest-environment jsdom
//
// A drag on the display axis, written into the note's own zone (#208).
//
// The gesture is drawn in one frame of reference and writes in another: a pointer
// at 18:00 is 18:00 on a BERLIN axis, the note says `timezone: Europe/Istanbul`, so
// the value that lands in the file is 20:00 and the zone field is untouched. Getting
// this backwards is not a cosmetic bug - it is a two-hour move to a time nobody
// dropped the block on, stored as if the user meant it.
//
// The second claim is the refusal: Berlin has no 02:30 on 2026-03-29, so a block
// dragged there writes NOTHING and says why, rather than writing the nearest clock
// that happens to exist.
//
// The column's box is stubbed to 1px per minute, as `calendarGestures` does, because
// jsdom computes no layout: a pointer at y=1080 IS 18:00.

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

let rangeRows: unknown[] = [];
/** The bytes `noteRead` answers with: the record the write is anchored against. */
let noteBody = "";
const written: string[] = [];

vi.mock("../../src/notes/vaultIndices", async () => {
  const actual = await vi.importActual<typeof import("../../src/notes/vaultIndices")>(
    "../../src/notes/vaultIndices",
  );
  return {
    ...actual,
    vaultIndicesCalendarRange: async () => ({ get rows() { return rangeRows; }, unreadable: [] }),
  };
});
vi.mock("../../src/notes/readNote", () => ({
  noteRead: async () => noteBody,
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
} from "../../src/lib/datetimeFormat";

/** 19:30 in Istanbul is 17:30 in Berlin: minute 1050 of the axis. */
const standup = {
  noteId: "n1",
  title: "Standup",
  folder: "Calendar/",
  calendar: "Work",
  start: "2026-12-09 19:30",
  end: "2026-12-09 19:45",
  timezone: "Europe/Istanbul",
  allDay: false,
  occurrenceOf: null,
  occurrenceDate: null,
  conflicts: false,
  repeat: null,
  repeatUnrecognized: false,
};

function noteOf(row: typeof standup): string {
  return `---\nkind: event\nstart: ${row.start}${row.end === null ? "" : `\nend: ${row.end}`}\ntimezone: ${row.timezone}\n---\n\n${row.title}\n`;
}

async function renderPane(anchor: { year: number; month: number; day: number }): Promise<{
  host: HTMLElement;
  cleanup: () => void;
}> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <WorkspaceProvider initialState={emptyWorkspace("pane-1")}>
        <CalendarPane paneId="pane-1" item={calendarItem("day")} initialAnchor={anchor} />
      </WorkspaceProvider>,
    );
  });
  await act(async () => {});
  // One pixel per minute and 200 wide, so a pointer's y IS its minute and its x
  // names the day.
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

/** A pointer event at minute `minutes` past midnight, on `target`. */
function pointer(target: EventTarget, type: string, minutes: number): void {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: 0,
        clientY: minutes,
        button: 0,
        pointerId: 1,
      }),
    );
  });
}

const at = (host: HTMLElement, testId: string): HTMLElement | null =>
  host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

beforeEach(() => {
  taskFixture.rows = [];
  rangeRows = [standup];
  noteBody = noteOf(standup);
  written.length = 0;
  __resetDateTimeDisplayForTest();
  setDateTimeDisplay({ ...DEFAULT_DISPLAY, timeFormat: "24h", timeZone: "Europe/Berlin" });
});

afterEach(() => {
  __resetDateTimeDisplayForTest();
});

describe("moving a block that lives in another zone", () => {
  it("writes the event's own clock, not the display clock it was dropped at", async () => {
    const { host, cleanup } = await renderPane({ year: 2026, month: 12, day: 9 });
    const block = at(host, "calendar.block")!;
    expect(block.getAttribute("data-start-minute")).toBe("1050"); // 17:30 Berlin

    pointer(block, "pointerdown", 1050);
    pointer(window, "pointermove", 1080); // 18:00 Berlin
    // The preview follows the pointer in DISPLAY coordinates, so the block stays
    // where the gesture is until the write lands.
    expect(at(host, "calendar.block")!.getAttribute("data-start-minute")).toBe("1080");

    pointer(window, "pointerup", 1080);
    await vi.waitFor(() => expect(written).toHaveLength(1));
    // 18:00 in Berlin is 20:00 in Istanbul, which is the clock the note records.
    expect(written[0]).toContain("start: 2026-12-09 20:00");
    // The duration moved with it, and the zone is the note's own, untouched.
    expect(written[0]).toContain("end: 2026-12-09 20:15");
    expect(written[0]).toContain("timezone: Europe/Istanbul");
    cleanup();
  });

  it("does the same for an edge, where only one instant moves", async () => {
    const { host, cleanup } = await renderPane({ year: 2026, month: 12, day: 9 });
    const grip = host.querySelector<HTMLElement>('[data-testid="calendar.block"] [data-edge="end"]')!;

    pointer(grip, "pointerdown", 1065); // 17:45 Berlin
    pointer(window, "pointermove", 1095); // 18:15 Berlin
    pointer(window, "pointerup", 1095);

    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]).toContain("start: 2026-12-09 19:30");
    expect(written[0]).toContain("end: 2026-12-09 20:15");
    cleanup();
  });
});

describe("dropping a block on a clock the event's zone does not have", () => {
  it("writes nothing and says why", async () => {
    // Berlin skips 02:00-03:00 on 2026-03-29. This event is 03:00-04:00 in Istanbul,
    // which is 01:00-02:00 on the Berlin axis: dragging it 90 minutes down lands its
    // start on 02:30, an hour Berlin does not have.
    const spring = { ...standup, start: "2026-03-29 03:00", end: "2026-03-29 04:00" };
    rangeRows = [spring];
    noteBody = noteOf(spring);
    const { host, cleanup } = await renderPane({ year: 2026, month: 3, day: 29 });
    const block = at(host, "calendar.block")!;
    expect(block.getAttribute("data-start-minute")).toBe("60"); // 01:00 Berlin

    pointer(block, "pointerdown", 60);
    pointer(window, "pointermove", 150); // 02:30 Berlin, which does not exist
    pointer(window, "pointerup", 150);

    await vi.waitFor(() => expect(at(host, "calendar.writeRefused")).not.toBeNull());
    expect(written).toHaveLength(0);
    // And the block is back on the record, not left where the gesture dropped it.
    await vi.waitFor(() =>
      expect(at(host, "calendar.block")!.getAttribute("data-start-minute")).toBe("60"),
    );
    cleanup();
  });
});

describe("a zone change between the read and the drop", () => {
  it("refuses instead of writing a clock computed in the old zone", async () => {
    // The row was drawn in Istanbul, but a sync pull changed the note to Berlin
    // while keeping the same `start` clock. That passes the start anchor, so only
    // the zone carried beside the gesture can tell the drag is now stale.
    noteBody = noteOf({ ...standup, timezone: "Europe/Berlin" });
    const { host, cleanup } = await renderPane({ year: 2026, month: 12, day: 9 });
    const block = at(host, "calendar.block")!;
    expect(block.getAttribute("data-start-minute")).toBe("1050"); // 17:30 Berlin

    pointer(block, "pointerdown", 1050);
    pointer(window, "pointermove", 1080); // 18:00 Berlin
    pointer(window, "pointerup", 1080);

    await vi.waitFor(() => expect(at(host, "calendar.writeRefused")).not.toBeNull());
    expect(written).toHaveLength(0);
    cleanup();
  });
});
