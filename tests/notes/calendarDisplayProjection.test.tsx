// @vitest-environment jsdom
//
// The calendar surface draws a stored event where the READER is (#208).
//
// The model already carried the zone: a timed note says `start: 2026-12-09 19:30`
// and `timezone: Europe/Istanbul`, the range query returns it, and the reminder pass
// reads `startUtc`. The drawing was the part that disagreed with all of it: it put
// 19:30 on an axis counting BERLIN hours, which is two hours below where the event
// happens, and a month cell counted the stored date. This file proves the surface
// now consumes one projection: the block, the cell, the card and the form are all
// about the same event, and the card is where both clocks are visible at once.
//
// The display zone comes from the same seam `calendarAxisClocks` uses
// (`setDateTimeDisplay`), because that is the setting the pane reads.

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

let rangeRows: unknown[] = [];

/** 19:30 in Istanbul: 17:30 in Berlin, and 23:30 the day before for the next row. */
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

/** The same event, drawn for a reader who lives in Istanbul: nothing converts. */
const berlinEvent = {
  ...standup,
  noteId: "n2",
  title: "Design review",
  start: "2026-12-09 19:30",
  end: "2026-12-09 19:45",
  timezone: "Europe/Berlin",
};

/** 01:30 on the 9th in Istanbul is 23:30 on the 8th in Berlin. A point event, so
 *  the two dates are one cell apart rather than a span across a midnight. */
const afterMidnight = {
  ...standup,
  noteId: "n3",
  title: "Night deploy",
  start: "2026-12-09 01:30",
  end: null,
};

const rangeAnswer = { get rows() { return rangeRows; }, unreadable: [] as unknown[] };

vi.mock("../../src/notes/vaultIndices", async () => {
  const actual = await vi.importActual<typeof import("../../src/notes/vaultIndices")>(
    "../../src/notes/vaultIndices",
  );
  return { ...actual, vaultIndicesCalendarRange: async () => rangeAnswer };
});
vi.mock("../../src/notes/readNote", () => ({
  noteRead: async () => "---\nkind: event\nstart: 2026-12-09 19:30\ntimezone: Europe/Istanbul\n---\n\nStandup\n",
  isLiveNote: () => false,
}));
vi.mock("../../src/notes/createNote", () => ({
  noteCreate: async () => "new-note",
  normalizeFolderPath: (p: string) => p,
}));
vi.mock("../../src/notes/updateNote", () => ({ noteUpdate: async () => {} }));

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

const BERLIN = "Europe/Berlin";

async function renderPane(view: "day" | "month"): Promise<{ host: HTMLElement; cleanup: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <WorkspaceProvider initialState={emptyWorkspace("pane-1")}>
        <CalendarPane
          paneId="pane-1"
          item={calendarItem(view)}
          initialAnchor={{ year: 2026, month: 12, day: 9 }}
        />
      </WorkspaceProvider>,
    );
  });
  // The range read is a promise; the rows do not exist until it settles.
  await act(async () => {});
  return {
    host,
    cleanup: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const at = (host: HTMLElement, testId: string): HTMLElement | null =>
  host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

beforeEach(() => {
  taskFixture.rows = [];
  rangeRows = [standup];
  __resetDateTimeDisplayForTest();
  // 24-hour, so the assertion is about the CLOCK and not about the reader's time
  // format; the zone is the one the defect was reported in.
  setDateTimeDisplay({ ...DEFAULT_DISPLAY, timeFormat: "24h", timeZone: BERLIN });
});

afterEach(() => {
  __resetDateTimeDisplayForTest();
});

describe("an event whose zone is not the reader's", () => {
  it("sits at the hour the reader's clock shows, not at its stored clock", async () => {
    const { host, cleanup } = await renderPane("day");
    const block = at(host, "calendar.block")!;
    // 17:30 Berlin is minute 1050 of the axis; 19:30 would be 1170, and that is the
    // two-hour lie the issue reported.
    expect(block.getAttribute("data-start-minute")).toBe("1050");
    expect(block.getAttribute("data-end-minute")).toBe("1065");
    // The block's own clock is the tooltip's, which is the only place the exact
    // minute lives (the gutter can show hours only).
    expect(block.getAttribute("title")).toContain("17:30");
    expect(block.getAttribute("title")).toContain("17:45");
    cleanup();
  });

  it("belongs to the display zone's date, so a month cell agrees with the axis", async () => {
    // A day is a date plus a zone: this event is on the 9th in Istanbul and on the
    // 8th in Berlin, and the cell it is drawn in has to be the one the reader's
    // calendar calls that day.
    rangeRows = [afterMidnight];
    const { host, cleanup } = await renderPane("month");
    const eighth = host.querySelector<HTMLElement>('[data-testid="calendar.cell"][data-date="2026-12-08"]')!;
    const ninth = host.querySelector<HTMLElement>('[data-testid="calendar.cell"][data-date="2026-12-09"]')!;
    expect(at(eighth, "calendar.row")?.textContent).toContain("Night deploy");
    expect(at(ninth, "calendar.row")).toBeNull();
    // And the chip prints the clock the axis would place it at.
    expect(at(eighth, "calendar.row")?.textContent).toContain("23:30");
    cleanup();
  });

  it("reports the record's clock and zone first, and the reader's beside it", async () => {
    const { host, cleanup } = await renderPane("day");
    act(() => at(host, "calendar.row")!.click());

    // The note's own words: 19:30 in Istanbul, which is what a person checking
    // "what did I write" is looking for.
    expect(at(host, "calendar.view.when")?.textContent).toBe(
      "2026-12-09 · 19:30 – 19:45 · Europe/Istanbul",
    );
    // The same instant where the reader is, on its own line.
    expect(at(host, "calendar.view.displayWhen")?.textContent).toBe(
      "2026-12-09 · 17:30 – 17:45 · Europe/Berlin",
    );
    cleanup();
  });

  it("seeds the editor with the note's own clock, not the projected one", async () => {
    // The form is a WRITE, and a write is the event's own zone: seeding it with
    // 17:30 would turn saving an untouched event into a two-hour move.
    const { host, cleanup } = await renderPane("day");
    act(() => at(host, "calendar.row")!.click());
    act(() => at(host, "calendar.view.edit")!.click());

    expect(at(host, "calendar.form.startTime")?.getAttribute("data-value")).toBe("19:30");
    expect(at(host, "calendar.form.endTime")?.getAttribute("data-value")).toBe("19:45");
    expect(at(host, "calendar.form.timezone")).not.toBeNull();
    cleanup();
  });
});

describe("an event in the reader's own zone", () => {
  it("draws and reports exactly what it drew before, with no second line", async () => {
    rangeRows = [berlinEvent];
    const { host, cleanup } = await renderPane("day");
    const block = at(host, "calendar.block")!;
    // The identical-strings fast path, seen from the surface: 19:30 is minute 1170
    // because 19:30 is the record AND the drawing.
    expect(block.getAttribute("data-start-minute")).toBe("1170");
    expect(block.getAttribute("title")).toContain("19:30");

    act(() => at(host, "calendar.row")!.click());
    expect(at(host, "calendar.view.when")?.textContent).toBe(
      "2026-12-09 · 19:30 – 19:45 · Europe/Berlin",
    );
    // One fact, stated once: no second clock when the two zones agree.
    expect(at(host, "calendar.view.displayWhen")).toBeNull();
    cleanup();
  });
});
