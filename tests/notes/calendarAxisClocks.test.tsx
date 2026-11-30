// @vitest-environment jsdom
//
// The second clock ON THE HOUR AXIS (decisions/storage/0806, superseding 0797).
//
// The claim under test is the one the surface was rebuilt for: every hour label
// carries the device's own time under the reader's zone, on EVERY hour rather
// than only on the hours that happen to hold an event, and the event row itself
// carries no second clock at all. The old shape printed "09:00 · 06:00" once per
// event, which repeated one fact per row and told a reader nothing about the
// hours around it.
//
// The shift between the two clocks is derived here rather than hardcoded: the
// device's zone is whatever machine the suite runs on, so the assertion that
// holds everywhere is that the labels run one hour apart and are all offset from
// the axis by the SAME amount.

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
  allDay: false,
  occurrenceOf: null,
  occurrenceDate: null,
  conflicts: false,
  repeat: null,
  repeatUnrecognized: false,
};

const rangeAnswer = { get rows() { return rangeRows; }, unreadable: [] as unknown[] };

vi.mock("../../src/notes/vaultIndices", async () => {
  const actual = await vi.importActual<typeof import("../../src/notes/vaultIndices")>(
    "../../src/notes/vaultIndices",
  );
  return { ...actual, vaultIndicesCalendarRange: async () => rangeAnswer };
});
vi.mock("../../src/notes/readNote", () => ({
  noteRead: async () => "---\nkind: event\nstart: 2026-11-05 09:00\n---\n\nStandup\n",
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
  dateTimeDisplay,
  setDateTimeDisplay,
} from "../../src/lib/datetimeFormat";
import { axisDeviceClocks, deviceZone } from "../../src/lib/timeZones";

// The easternmost zone there is (UTC+14, no DST): every device on earth is west of
// it, so the shift between the two clocks is far from zero wherever the suite runs.
const READER_ZONE = "Pacific/Kiritimati";

async function renderPane(view: "day" | "week"): Promise<{ host: HTMLElement; cleanup: () => void }> {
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
  await act(async () => {});
  return {
    host,
    cleanup: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

interface AxisLabel {
  own: string;
  device: string | null;
}

function axisLabels(host: HTMLElement): AxisLabel[] {
  return [...host.querySelectorAll(".myne-calendar__hourlabel")].map((label) => ({
    own: label.querySelector(".myne-calendar__hourlabel-own")?.textContent ?? "",
    device: label.querySelector(".myne-calendar__hourlabel-device")?.textContent ?? null,
  }));
}

/** `09:00` or `9:00 AM` → minutes past midnight. */
function minutesOf(clock: string): number {
  const match = /^(\d{1,2}):(\d{2})(?:\s*([AP])M)?$/i.exec(clock.trim());
  if (match === null) throw new Error(`not a clock: ${clock}`);
  // A suffix means a 12-hour clock, where 12 is the first hour of its half; no
  // suffix means 24-hour, where 12 is noon.
  const raw = Number(match[1]);
  const hours = match[3] === undefined ? raw : (raw % 12) + (match[3].toUpperCase() === "P" ? 12 : 0);
  return hours * 60 + Number(match[2]);
}

beforeEach(() => {
  taskFixture.rows = [];
  rangeRows = [standup];
  __resetDateTimeDisplayForTest();
  setDateTimeDisplay({ ...DEFAULT_DISPLAY });
});

afterEach(() => {
  __resetDateTimeDisplayForTest();
});

describe("the second clock on the hour axis", () => {
  it("appears on every hour, not only on the hours that hold an event", async () => {
    setDateTimeDisplay({ ...dateTimeDisplay(), timeZone: READER_ZONE });
    const { host, cleanup } = await renderPane("day");
    const labels = axisLabels(host);

    expect(labels).toHaveLength(24);
    // The whole point: one event at 09:00, and 24 second clocks.
    expect(labels.filter((label) => label.device !== null)).toHaveLength(24);
    cleanup();
  });

  it("runs one hour apart and stays a constant distance from the axis", async () => {
    setDateTimeDisplay({ ...dateTimeDisplay(), timeZone: READER_ZONE });
    const { host, cleanup } = await renderPane("week");
    const labels = axisLabels(host);
    const own = labels.map((label) => minutesOf(label.own));
    const device = labels.map((label) => minutesOf(label.device!));

    const expected = axisDeviceClocks("2026-11-02", READER_ZONE, deviceZone());
    for (let index = 1; index < device.length; index += 1) {
      expect((device[index]! - device[index - 1]! + 1440) % 1440).toBe(60);
    }
    const shift = (device[0]! - own[0]! + 1440) % 1440;
    expect(shift).not.toBe(0);
    for (let index = 0; index < device.length; index += 1) {
      expect((device[index]! - own[index]! + 1440) % 1440).toBe(shift);
      // The same answer the module gives, so the pane is WIRED to it rather than
      // re-deriving a clock of its own. Compared as minutes: the module answers
      // 24-hour and the pane prints through the reader's time format.
      expect(minutesOf(labels[index]!.device!)).toBe(minutesOf(expected[index]!));
    }
    cleanup();
  });

  it("goes away when the setting is the device's own zone", async () => {
    const { host, cleanup } = await renderPane("day");
    const labels = axisLabels(host);
    expect(labels).toHaveLength(24);
    expect(labels.every((label) => label.device === null)).toBe(true);
    cleanup();
  });

  it("follows a setting written after the pane mounted", async () => {
    const { host, cleanup } = await renderPane("day");
    expect(axisLabels(host)[9]!.device).toBeNull();

    // Settings writes this from another screen while the calendar is open, so the
    // axis has to re-render from the store rather than from its own first read.
    act(() => setDateTimeDisplay({ ...dateTimeDisplay(), timeZone: READER_ZONE }));
    await act(async () => {});
    expect(axisLabels(host)[9]!.device).not.toBeNull();
    cleanup();
  });

  it("no longer prints a clock inside the event row", async () => {
    setDateTimeDisplay({ ...dateTimeDisplay(), timeZone: READER_ZONE });
    const { host, cleanup } = await renderPane("day");
    expect(host.querySelector('[data-testid="calendar.row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="calendar.row.home-clock"]')).toBeNull();
    expect(host.querySelector(".myne-calendar__home")).toBeNull();
    cleanup();
  });
});
