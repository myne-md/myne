// @vitest-environment jsdom
//
// The phone's calendar (myne-md/myne#1037).
//
// What is under test is the SCREEN's own behaviour against the host answer: the
// month it draws comes from the shared grid math (not re-tested here, it has its
// own suite), a day with events shows a dot, picking that day lists them, and a
// failed read says so instead of rendering an empty month that reads as "nothing
// planned".

import i18n from "@myne/i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const answer = { rows: [] as unknown[], unreadable: [] as unknown[] };
const failure = { on: false };

vi.mock("../../src/lib/calendar", () => ({
  vaultIndicesCalendarRange: async () => {
    if (failure.on) throw new Error("locked");
    return answer;
  },
}));

import { CalendarSurface } from "../../src/app/flows/CalendarSurface";
import { EventComposerSheet } from "../../src/app/flows/EventComposerSheet";
import { formatLocalDate } from "../../src/lib/localDateTime";

// Partial mock: `createEventNote` reaches `noteCreate`, and other modules in this
// graph (conflict copies, the list) import their own members from the same file, so
// replacing the whole module breaks them for a reason that has nothing to do with
// the subject here.
vi.mock("../../src/lib/notes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/notes")>();
  return {
    ...actual,
    noteCreate: vi.fn(async () => "note-id"),
    // The cancel path reads the series note and writes it back, so both halves are
    // mocked: a test that mocked only the write would exercise a read it never
    // supplied and pass on an empty body.
    noteRead: vi.fn(async () => ""),
    noteUpdate: vi.fn(async () => undefined),
  };
});

function projected(date: string, title: string, seriesId: string) {
  return {
    ...row(date, title),
    noteId: seriesId,
    occurrenceOf: seriesId,
    occurrenceDate: date,
  };
}

function row(date: string, title: string) {
  return {
    noteId: `note-${title}`,
    title,
    folder: "Calendar/",
    calendar: "work",
    start: `${date} 09:00`,
    end: null,
    allDay: false,
    occurrenceOf: null,
    occurrenceDate: null,
    conflicts: false,
    repeat: null,
    remind: null,
    repeatUnrecognized: false,
    uid: null,
  };
}

beforeEach(async () => {
  // **The month the screen draws comes from the clock, so the test fixes the clock.**
  // `CalendarSurface` anchors on `todayCivil(null)`, which reads the wall clock, and the
  // assertions below click a November 2026 cell: without this the suite goes red at 00:00
  // on the first of any month that is not November (myne-md/myne#89). `shouldAdvanceTime`
  // keeps testing-library's own waiting ticking, so `findBy*` still resolves.
  vi.useFakeTimers({ now: new Date("2026-11-20T09:00:00Z"), shouldAdvanceTime: true });
  TODAY = formatLocalDate(new Date());
  // The write assertions read `noteCreate`'s calls, so each case starts from an
  // empty record: `mock.calls[0]` otherwise belongs to whichever composer case ran
  // first, which is a green test measuring the previous test.
  vi.clearAllMocks();
  await i18n.changeLanguage("en");
  answer.rows = [];
  failure.on = false;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** The view switch is a dropdown since 2026-12-04: pick a view through the menu,
 *  the way a person does. */
async function pickView(name: "month" | "week" | "day"): Promise<void> {
  fireEvent.click(await screen.findByTestId("calendar.view-menu"));
  fireEvent.click(await screen.findByTestId(`calendar.view-${name}`));
}

/** A touch, without a real `Touch` object: React reads `event.touches`, and jsdom
 *  has no constructor for the platform type. */
function touch(x: number, y: number): { clientX: number; clientY: number } {
  return { clientX: x, clientY: y };
}

/** Both composer selectors are dropdowns since 2026-12-04: open the trigger, then
 *  pick the option. */
async function pickOption(triggerTestId: string, optionTestId: string): Promise<void> {
  fireEvent.click(await screen.findByTestId(triggerTestId));
  fireEvent.click(await screen.findByTestId(optionTestId));
}

describe("CalendarSurface", () => {
  it("draws a day with an event with a dot, and opens that day when it is picked", async () => {
    // A day is a doorway, not a selection: pressing it opens the day's own view,
    // where the hours are (owner, 2026-11-29), so the month never grows a list
    // under the grid.
    answer.rows = [row("2026-11-05", "Standup")];
    render(<CalendarSurface />);
    const cell = await screen.findByTestId("calendar.cell.2026-11-05");
    expect(screen.getByTestId("calendar.dot.2026-11-05")).toBeTruthy();
    fireEvent.click(cell);
    // The day view's date lives in the page title, not in a day-head strip: the
    // strip is the WEEK view's, and a lone day number over the hour grid said
    // nothing (2026-12-04).
    expect((await screen.findByTestId("calendar.heading")).textContent).toContain("5");
    expect(await screen.findByTestId("calendar.hours")).toBeTruthy();
    expect(await screen.findByTestId("calendar.chip.note-Standup")).toBeTruthy();
    expect(screen.queryByTestId("calendar.day-list")).toBeNull();
  });

  it("opens an empty day without inventing a list", async () => {
    answer.rows = [];
    render(<CalendarSurface />);
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    expect((await screen.findByTestId("calendar.heading")).textContent).toContain("5");
    expect(await screen.findByTestId("calendar.hours")).toBeTruthy();
    expect(screen.queryByTestId("calendar.day-empty")).toBeNull();
    expect(screen.queryByTestId("calendar.day-list")).toBeNull();
  });

  it("reports a failed read instead of an empty month", async () => {
    failure.on = true;
    render(<CalendarSurface />);
    expect(await screen.findByTestId("calendar.error")).toBeTruthy();
  });


  it("changes the period on a horizontal swipe, and only horizontally", async () => {
    render(<CalendarSurface />);
    const surface = await screen.findByTestId("calendar.surface");
    expect(screen.getByTestId("calendar.heading").textContent).toContain("November");

    // Downwards is a create-drag, not a swipe.
    fireEvent.touchStart(surface, { touches: [touch(200, 200)] });
    fireEvent.touchMove(surface, { touches: [touch(196, 320)] });
    expect(screen.getByTestId("calendar.heading").textContent).toContain("November");

    // Leftwards is the next period.
    fireEvent.touchStart(surface, { touches: [touch(300, 240)] });
    fireEvent.touchMove(surface, { touches: [touch(180, 244)] });
    expect(screen.getByTestId("calendar.heading").textContent).toContain("December");

    // One swipe moves one period, however far the finger keeps going.
    fireEvent.touchMove(surface, { touches: [touch(20, 244)] });
    expect(screen.getByTestId("calendar.heading").textContent).toContain("December");
    fireEvent.touchEnd(surface, { touches: [] });
  });

  it("reads a press right after a swipe as the swipe, not a tap", async () => {
    // jsdom cannot drive the create gesture on a slot (it needs a laid-out rect to
    // know which minute the finger is over), so the window that suppresses the
    // form is asserted here and the gesture itself is a device check.
    const { belongsToSwipe } = await import("../../src/app/flows/CalendarSurface");
    expect(belongsToSwipe(1_000, 1_100)).toBe(true);
    expect(belongsToSwipe(1_000, 1_499)).toBe(true);
    expect(belongsToSwipe(1_000, 1_500)).toBe(false);
    // A press long after the swipe is a press on its own.
    expect(belongsToSwipe(0, Date.now())).toBe(false);
  });

  it("pages the day on a swipe that starts on an hour slot", async () => {
    render(<CalendarSurface />);
    await screen.findByTestId("calendar.surface");
    await pickView("day");
    const slot = (await screen.findByTestId("calendar.surface")).querySelector(".myne-calendar__slot");
    expect(slot).toBeTruthy();
    const grid = await screen.findByTestId("calendar.timegrid");

    // A press that also paged: the create gesture sees a pointermove and would
    // otherwise read it as a drawn range.
    fireEvent.pointerDown(slot as Element, { button: 0, clientY: 300 });
    fireEvent.touchStart(slot as Element, { touches: [touch(300, 300)] });
    fireEvent.touchMove(slot as Element, { touches: [touch(180, 304)] });
    fireEvent.pointerMove(slot as Element, { clientY: 304 });
    fireEvent.pointerUp(slot as Element, {});
    fireEvent.touchEnd(slot as Element, { touches: [] });

    expect(grid.style.zoom).toBeDefined();
    expect(screen.getByTestId("calendar.subheading").textContent).toContain("November");
  });

  it("pinches the day's hour grid denser and back out", async () => {
    render(<CalendarSurface />);
    await screen.findByTestId("calendar.surface");
    await pickView("day");
    const grid = await screen.findByTestId("calendar.timegrid");
    expect(Number(grid.style.zoom)).toBe(1);

    fireEvent.touchStart(grid, { touches: [touch(100, 300), touch(200, 300)] });
    fireEvent.touchMove(grid, { touches: [touch(60, 300), touch(260, 300)] });
    expect(Number(grid.style.zoom)).toBeGreaterThan(1);

    // A pinch never changes the period it is zooming.
    expect(screen.getByTestId("calendar.subheading").textContent).toContain("November");

    fireEvent.touchStart(grid, { touches: [touch(60, 300), touch(260, 300)] });
    fireEvent.touchMove(grid, { touches: [touch(140, 300), touch(170, 300)] });
    expect(Number(grid.style.zoom)).toBeLessThan(1);
    fireEvent.touchEnd(grid, { touches: [] });
  });


  it("names the day in the title and the month under it", async () => {
    render(<CalendarSurface />);
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    await pickView("day");
    // Two lines (owner, 2026-12-04): the day is the title, the month is context.
    const heading = await screen.findByTestId("calendar.heading");
    expect(heading.textContent).not.toContain("November");
    expect(heading.textContent).toMatch(/[A-Za-z]+\s+5/);
    expect((await screen.findByTestId("calendar.subheading")).textContent).toBe("November");
  });

  it("abbreviates the weekday over each column in the week view", async () => {
    render(<CalendarSurface />);
    // Anchor the week on a known day first: the surface opens on today.
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    await pickView("week");
    // `WEEKDAYS` spells whole names ("thursday"), so a three-letter lookup found
    // nothing and the columns showed bare numbers (owner, 2026-12-04).
    const head = await screen.findByTestId("calendar.dayhead.2026-11-05");
    expect(head.textContent).toMatch(/[A-Za-z]/);
    expect(head.textContent).toContain("5");
  });

  it("carries no way out of its own", async () => {
    // The tab bar and the rail are the way back (owner, 2026-11-29: the Done button
    // was meaningless), so the surface must not spend a header row repeating them.
    answer.rows = [];
    render(<CalendarSurface />);
    await screen.findByTestId("calendar.heading");
    expect(screen.queryByTestId("calendar.close")).toBeNull();
  });
});

// ── The composer (writing, not just reading) ─────────────────────────────────
//
// A phone that can only READ the calendar is a calendar you cannot use from a
// phone, so the surface carries a "+" and a three-field composer. What is asserted
// here is the write: the note the composer produces, and the refusal to produce one
// from a time no reader could parse.
describe("EventComposerSheet", () => {
  it("creates the event on the day it was opened for, with the time it was given", async () => {
    const { noteCreate } = await import("../../src/lib/notes");
    const onCreated = vi.fn();
    render(<EventComposerSheet date="2026-11-05" onClose={() => undefined} onCreated={onCreated} />);
    fireEvent.change(screen.getByTestId("calendar.composer.title-field"), {
      target: { value: "Standup" },
    });
    fireEvent.click(screen.getByTestId("calendar.composer.create"));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    // The BYTES, not the input object: an event is a note, so the contract is what
    // lands in the file, and it has to be what the desktop writer emits too.
    const body = vi.mocked(noteCreate).mock.calls.at(-1)?.[0] as string;
    // The title lands in the FRONTMATTER, not as an H1: `patchTitleField` writes
    // the field the dialect reads, and this note has no body to carry a heading.
    expect(body).toMatch(/title: Standup/);
    expect(body).toMatch(/kind:\s*event/);
    expect(body).toMatch(/start:\s*2026-11-05 09:00/);
    // No `folder:` line and no `Calendar/` folder: an event lands at the vault
    // root unless the caller names a folder (owner, 2026-11-08). The assertion is
    // the ABSENCE, because a default that reappears here is a folder the user
    // never asked for and cannot get rid of while the deliberate-folder registry
    // remembers it.
    expect(body).not.toMatch(/folder:/);
  });

  it("writes the repeat phrase and the reminder lead the dialect spells", async () => {
    const { formatRecurrenceRule } = await import("@myne/dialect/recurrence");
    const { noteCreate } = await import("../../src/lib/notes");
    render(
      <EventComposerSheet date="2026-11-05" onClose={() => undefined} onCreated={() => undefined} />,
    );
    fireEvent.change(screen.getByTestId("calendar.composer.title-field"), {
      target: { value: "Standup" },
    });
    await pickOption("calendar.composer.repeat-trigger", "calendar.composer.repeat-weekly");
    await pickOption("calendar.composer.remind-trigger", "calendar.composer.remind-1h");
    fireEvent.click(screen.getByTestId("calendar.composer.create"));
    await waitFor(() => expect(vi.mocked(noteCreate)).toHaveBeenCalled());
    const body = vi.mocked(noteCreate).mock.calls.at(-1)?.[0] as string;
    // The phrase the composer offers IS the phrase the shared formatter emits for
    // that rule, so the two clients cannot spell one rule two ways.
    expect(body).toContain(`repeat: ${formatRecurrenceRule({ kind: "interval", unit: "week", count: 1 })}`);
    expect(body).toContain("remind: 1h");
  });

  it("refuses an unreadable time rather than writing one", async () => {
    render(
      <EventComposerSheet date="2026-11-05" onClose={() => undefined} onCreated={() => undefined} />,
    );
    fireEvent.change(screen.getByTestId("calendar.composer.title-field"), {
      target: { value: "Standup" },
    });
    fireEvent.change(screen.getByTestId("calendar.composer.start-field"), {
      target: { value: "9am" },
    });
    expect(await screen.findByTestId("calendar.composer.invalid")).toBeTruthy();
    expect(screen.getByTestId("calendar.composer.create")).toHaveProperty("disabled", true);
  });

  it("keeps the Now end on the same civil day after 23:00", () => {
    // At 23:30 the hour rolls into tomorrow, but the sheet's DAY field does not
    // move with it: writing 00:30 on today's date would make the end earlier
    // than the start, which every reader reports as end-before-start.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 29, 23, 30));
    try {
      render(
        <EventComposerSheet date="2026-11-29" onClose={() => undefined} onCreated={() => undefined} />,
      );
      fireEvent.change(screen.getByTestId("calendar.composer.title-field"), {
        target: { value: "Late" },
      });
      fireEvent.click(screen.getByTestId("calendar.composer.now"));
      expect((screen.getByTestId("calendar.composer.start-field") as HTMLInputElement).value).toBe("23:30");
      expect((screen.getByTestId("calendar.composer.end-field") as HTMLInputElement).value).toBe("23:59");
      expect(screen.getByTestId("calendar.composer.create")).toHaveProperty("disabled", false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an end before the start", () => {
    // The desktop form treats an inverted interval as its own refusal; the sheet
    // reaching the writer with one is how a user creates an event that no
    // calendar view can draw.
    render(
      <EventComposerSheet date="2026-11-29" onClose={() => undefined} onCreated={() => undefined} />,
    );
    fireEvent.change(screen.getByTestId("calendar.composer.title-field"), {
      target: { value: "Backwards" },
    });
    fireEvent.change(screen.getByTestId("calendar.composer.start-field"), {
      target: { value: "10:00" },
    });
    fireEvent.change(screen.getByTestId("calendar.composer.end-field"), {
      target: { value: "09:00" },
    });
    expect(screen.getByTestId("calendar.composer.endBeforeStart")).toBeTruthy();
    expect(screen.getByTestId("calendar.composer.create")).toHaveProperty("disabled", true);
  });
});

describe("cancelling one appearance", () => {
  it("writes the date onto the series note and re-reads", async () => {
    // The write path is shared with the desktop pane, so what this asserts is that
    // the phone reaches it with the SERIES id and the occurrence's own date rather
    // than with the series' start: getting that wrong cancels the first occurrence
    // every time, which looks like "skip does nothing" to the user.
    answer.rows = [projected("2026-11-05", "Standup", "standup")];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      "---\ntitle: Standup\nkind: event\nstart: 2026-11-03 09:15\nrepeat: every tuesday\n---\n\n",
    );
    render(<CalendarSurface />);
    // The day is opened first, then the appearance's own sheet: an appearance has no
    // legal drag, so its press is where cancel-this-one lives.
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    fireEvent.pointerDown(await screen.findByTestId("calendar.block"));
    fireEvent.click(await screen.findByTestId("calendar.occurrence.skip-open"));
    await waitFor(() => expect(vi.mocked(notes.noteUpdate)).toHaveBeenCalled());
    const [noteId, body] = vi.mocked(notes.noteUpdate).mock.calls.at(-1) ?? [];
    expect(noteId).toBe("standup");
    expect(body).toContain("skip: 2026-11-05");
  });
});

describe("the sheet's floor", () => {
  it("covers the whole screen while a sheet is open, so the sheet opens from the bottom edge", async () => {
    // The reported defect was a sheet that floated above the tab bar with a band of
    // page showing under it (owner, 2026-11-29). A docked sheet's bottom is its
    // container's bottom, and the container used to stop at the tab bar, so the fix
    // is the container: full screen while a sheet is up, one level above the bar.
    answer.rows = [projected("2026-11-05", "Standup", "standup")];
    render(<CalendarSurface />);
    const before = await screen.findByTestId("calendar.surface");
    expect(before.style.position).toBe("relative");
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    fireEvent.pointerDown(await screen.findByTestId("calendar.block"));
    await screen.findByTestId("calendar.occurrence-sheet");
    expect(screen.getByTestId("calendar.surface").style.position).toBe("fixed");
    expect(screen.getByTestId("calendar.surface").style.zIndex).toContain("--z-dropdown");
  });
});

describe("retiming one appearance", () => {
  it("writes the typed clock onto the series note and keeps the day", async () => {
    answer.rows = [projected("2026-11-05", "Standup", "standup")];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      "---\ntitle: Standup\nkind: event\nstart: 2026-11-03 09:15\nend: 2026-11-03 09:45\nrepeat: every tuesday\n---\n\n",
    );
    render(<CalendarSurface />);
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    fireEvent.pointerDown(await screen.findByTestId("calendar.block"));
    fireEvent.click(await screen.findByTestId("calendar.occurrence.retime-open"));
    fireEvent.change(await screen.findByTestId("calendar.retime.time-field"), {
      target: { value: "14:00" },
    });
    fireEvent.click(screen.getByTestId("calendar.retime.save"));
    await waitFor(() => expect(vi.mocked(notes.noteUpdate)).toHaveBeenCalled());
    const [noteId, body] = vi.mocked(notes.noteUpdate).mock.calls.at(-1) ?? [];
    expect(noteId).toBe("standup");
    expect(body).toContain("override: 2026-11-05 14:00");
    // The series' own start and end are untouched: only the one appearance moved.
    expect(body).toContain("start: 2026-11-03 09:15");
    expect(body).toContain("end: 2026-11-03 09:45");
  });
});

// ── The three views and the two gestures ─────────────────────────────────────
//
// A phone that only shows a month and lists a day is a calendar you cannot move an
// event on. These assert the axis: the same hour grid the desktop draws, a press on
// empty space that opens the form ON that minute, a drag of a block's body that
// reschedules it in ONE write, and a drag of its end that changes that instant.
//
// jsdom computes no layout, so a column's box is stubbed to one pixel per minute:
// with `height: 1440` a pointer at y=540 IS 09:00, and the assertion is about the
// mapping rather than about a rect.
/** The day the axis opens on: `todayCivil()` in the surface, so the tests agree. */
// **Assigned per test, not at module load.** The clock is frozen in `beforeEach`, and a
// module-level `new Date()` is read BEFORE that, so the day-view cases would anchor on
// the real today while the surface drew the frozen one. Same defect class as the
// hardcoded November cell (myne-md/myne#89), one variable over.
let TODAY = "";

function stubColumn(host: HTMLElement, date: string): HTMLElement {
  const column = host.querySelector<HTMLElement>(`[data-testid="calendar.cell.${date}"]`);
  if (column === null) throw new Error(`no column for ${date}`);
  column.getBoundingClientRect = () =>
    ({ top: 0, left: 0, bottom: 1440, right: 200, width: 200, height: 1440, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  return column;
}

function pointer(target: EventTarget, type: string, minutes: number): void {
  fireEvent.pointerDown;
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, cancelable: true, clientX: 100, clientY: minutes, button: 0, pointerId: 1 }),
  );
}

describe("choosing a view", () => {
  it("draws the hour axis for the day view, with a block over its own minutes", async () => {
    answer.rows = [{ ...row(TODAY, "Standup"), start: `${TODAY} 09:00`, end: `${TODAY} 10:30` }];
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    const block = await screen.findByTestId("calendar.block");
    // 09:00 is minute 540 and the block spans ninety of them, so it covers the
    // hour after nine instead of sitting inside the hour it starts in.
    expect(block.getAttribute("data-start-minute")).toBe("540");
    expect(block.getAttribute("data-end-minute")).toBe("630");
    expect(container.querySelector('[data-hour="9"]')).toBeTruthy();
  });

  it("shows all-day rows in the band above the axis, not at midnight", async () => {
    answer.rows = [{ ...row(TODAY, "Trip"), start: TODAY, end: null, allDay: true }];
    render(<CalendarSurface />);
    await pickView("week");
    expect(await screen.findByTestId("calendar.allday")).toBeTruthy();
    expect(screen.queryByTestId("calendar.block")).toBeNull();
  });
});

describe("creating from the axis", () => {
  it("opens the form on the hour that was tapped", async () => {
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    stubColumn(container, TODAY);
    // A press that does not move is a TAP: it opens the form at 14:00 rather than
    // asking for a drag on a phone keyboard-less surface.
    pointer(container.querySelector('[data-hour="14"]')!, "pointerdown", 840);
    pointer(window, "pointerup", 840);
    const startField = await screen.findByTestId("calendar.composer.start-field");
    expect((startField as HTMLInputElement).value).toBe("14:00");
  });

  it("opens the form over the RANGE a drag drew", async () => {
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    stubColumn(container, TODAY);
    pointer(container.querySelector('[data-hour="9"]')!, "pointerdown", 540);
    pointer(window, "pointermove", 660);
    pointer(window, "pointerup", 660);
    const startField = await screen.findByTestId("calendar.composer.start-field");
    const endField = screen.getByTestId("calendar.composer.end-field");
    expect((startField as HTMLInputElement).value).toBe("09:00");
    expect((endField as HTMLInputElement).value).toBe("11:00");
  });
});

describe("moving an event on the axis", () => {
  it("reschedules the whole span in one write, keeping its duration", async () => {
    answer.rows = [{ ...row(TODAY, "Standup"), start: `${TODAY} 09:00`, end: `${TODAY} 09:30` }];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      `---\ntitle: Standup\nkind: event\nstart: ${TODAY} 09:00\nend: ${TODAY} 09:30\n---\n\n`,
    );
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    stubColumn(container, TODAY);
    const block = await screen.findByTestId("calendar.block");
    // Pressed at the block's own start and dragged to 10:00: both edges move an
    // hour, so the event is 10:00-10:30 rather than a thirty-minute stretch.
    pointer(block, "pointerdown", 540);
    pointer(window, "pointermove", 600);
    pointer(window, "pointerup", 600);
    await waitFor(() => expect(vi.mocked(notes.noteUpdate)).toHaveBeenCalledTimes(1));
    const [, body] = vi.mocked(notes.noteUpdate).mock.calls.at(-1) ?? [];
    expect(body).toContain(`start: ${TODAY} 10:00`);
    expect(body).toContain(`end: ${TODAY} 10:30`);
  });

  it("moves one instant when an end grip is dragged", async () => {
    answer.rows = [{ ...row(TODAY, "Standup"), start: `${TODAY} 09:00`, end: `${TODAY} 09:30` }];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      `---\ntitle: Standup\nkind: event\nstart: ${TODAY} 09:00\nend: ${TODAY} 09:30\n---\n\n`,
    );
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    stubColumn(container, TODAY);
    const grip = (await screen.findByTestId("calendar.block")).querySelector('[data-edge="end"]')!;
    pointer(grip, "pointerdown", 570);
    pointer(window, "pointermove", 690);
    pointer(window, "pointerup", 690);
    await waitFor(() => expect(vi.mocked(notes.noteUpdate)).toHaveBeenCalledTimes(1));
    const [, body] = vi.mocked(notes.noteUpdate).mock.calls.at(-1) ?? [];
    expect(body).toContain(`end: ${TODAY} 11:30`);
    expect(body).toContain(`start: ${TODAY} 09:00`);
  });

  it("lets the DAY be typed, so a move is never drag-only", async () => {
    answer.rows = [{ ...row(TODAY, "Standup"), start: `${TODAY} 09:00`, end: `${TODAY} 09:30` }];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      `---\ntitle: Standup\nkind: event\nstart: ${TODAY} 09:00\nend: ${TODAY} 09:30\n---\n\n`,
    );
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    stubColumn(container, TODAY);
    pointer(await screen.findByTestId("calendar.block"), "pointerdown", 540);
    pointer(window, "pointerup", 540);
    const dateField = (await screen.findByTestId("calendar.composer.date-field")) as HTMLInputElement;
    // The sheet is the keyboard alternative to dragging a block to another day
    // (WCAG 2.5.7), so the field has to be there and to land in the write.
    expect(dateField.value).toBe(TODAY);
    fireEvent.change(dateField, { target: { value: "2026-12-01" } });
    fireEvent.click(screen.getByTestId("calendar.composer.create"));
    await waitFor(() => expect(vi.mocked(notes.noteUpdate)).toHaveBeenCalledTimes(1));
    const [, body] = vi.mocked(notes.noteUpdate).mock.calls.at(-1) ?? [];
    expect(body).toContain("start: 2026-12-01 09:00");
    expect(body).toContain("end: 2026-12-01 09:30");
  });

  it("opens the editor on a TAP, prefilled, and saves through the shared writer", async () => {
    answer.rows = [{ ...row(TODAY, "Standup"), start: `${TODAY} 09:00`, end: `${TODAY} 09:30` }];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      `---\ntitle: Standup\nkind: event\nstart: ${TODAY} 09:00\nend: ${TODAY} 09:30\n---\n\n`,
    );
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    stubColumn(container, TODAY);
    pointer(await screen.findByTestId("calendar.block"), "pointerdown", 540);
    pointer(window, "pointerup", 540);
    const titleField = (await screen.findByTestId("calendar.composer.title-field")) as HTMLInputElement;
    expect(titleField.value).toBe("Standup");
    fireEvent.change(titleField, { target: { value: "Standup with tea" } });
    fireEvent.click(screen.getByTestId("calendar.composer.create"));
    await waitFor(() => expect(vi.mocked(notes.noteUpdate)).toHaveBeenCalledTimes(1));
    const [noteId, body] = vi.mocked(notes.noteUpdate).mock.calls.at(-1) ?? [];
    expect(noteId).toBe("note-Standup");
    expect(body).toContain("title: Standup with tea");
  });
});
