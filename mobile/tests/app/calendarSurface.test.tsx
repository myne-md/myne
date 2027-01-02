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
import en from "@myne/locales-en";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const answer = { rows: [] as unknown[], unreadable: [] as unknown[] };
const failure = { on: false };
/** The windows the surface asked the host for, in order: the strip needs three
 *  pages' worth of rows, and only the request says which pages those are. */
const asked: { start: string; end: string }[] = [];

vi.mock("../../src/lib/calendar", () => ({
  vaultIndicesCalendarRange: async (start: string, end: string) => {
    if (failure.on) throw new Error("locked");
    asked.push({ start, end });
    // **A host answers for the window it was asked for.** Returning every row
    // regardless is what would let a page with an EMPTY neighbour window still
    // draw blocks, so the neighbour assertions below would pass on the bug this
    // suite exists to catch: the strip previewing a page it never read.
    const from = start.slice(0, 10);
    const to = end.slice(0, 10);
    const rows = answer.rows.filter((candidate) => {
      const day = (candidate as { start: string }).start.slice(0, 10);
      return day >= from && day <= to;
    });
    return { rows, unreadable: answer.unreadable };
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
  asked.length = 0;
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

  it("does not repeat the clock inside the block the axis already timed", async () => {
    // Owner, 2026-12-05: "saati de yazmaya hiç gerek yok". The disagreement to
    // avoid is between clients: desktop's block stopped printing it, so this one
    // must too, and the exact minutes stay on the block's tooltip.
    answer.rows = [row("2026-11-05", "Standup")];
    render(<CalendarSurface />);
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    const chip = await screen.findByTestId("calendar.chip.note-Standup");
    expect(chip.querySelector(".myne-calendar__time")).toBeNull();
    const block = screen.getByTestId("calendar.block");
    expect(block.getAttribute("title")).toContain("09:00");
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


  it("turns the page on a drag past a quarter of the width, and only horizontally", async () => {
    render(<CalendarSurface />);
    const surface = await screen.findByTestId("calendar.surface");
    expect(screen.getByTestId("calendar.heading").textContent).toContain("Nov");

    // Downwards is a create-drag, not a swipe.
    fireEvent.touchStart(surface, { touches: [touch(200, 200)] });
    fireEvent.touchMove(surface, { touches: [touch(196, 320)] });
    expect(screen.getByTestId("calendar.heading").textContent).toContain("Nov");

    // A leftwards drag MOVES the strip and does not turn the page yet: the
    // pointer follows the finger and the neighbour is on screen (owner,
    // 2026-12-04: the old code swapped the period on the first 56 pixels).
    fireEvent.touchStart(surface, { touches: [touch(300, 240)] });
    fireEvent.touchMove(surface, { touches: [touch(180, 244)] });
    expect(screen.getByTestId("calendar.heading").textContent).toContain("Nov");
    expect((await screen.findByTestId("calendar.strip")).style.transform).toContain("-120px");

    // Releasing past a quarter of the page (a 390pt phone falls back to 320 here)
    // hands the anchor to December.
    fireEvent.touchEnd(surface, { touches: [] });
    await waitFor(() => expect(screen.getByTestId("calendar.heading").textContent).toContain("Dec"));
  });

  it("springs back when the drag was too short to mean anything", async () => {
    render(<CalendarSurface />);
    const surface = await screen.findByTestId("calendar.surface");
    expect(screen.getByTestId("calendar.heading").textContent).toContain("Nov");

    // 30px of drift is not a page turn: the strip returns and the period stays.
    fireEvent.touchStart(surface, { touches: [touch(300, 240)] });
    fireEvent.touchMove(surface, { touches: [touch(270, 244)] });
    fireEvent.touchEnd(surface, { touches: [] });
    await waitFor(() => expect(screen.getByTestId("calendar.strip").style.transform).toContain("+ 0px"));
    expect(screen.getByTestId("calendar.heading").textContent).toContain("Nov");
  });

  it("turns to the page the finger dragged towards in a right-to-left locale", async () => {
    // FINDING 1 (owner round, D7). The three pages are flex children, so an RTL
    // document lays them out from the RIGHT: the page physically to the right of the
    // middle one is the PREVIOUS one. Judged on the sign of the travel alone, the
    // strip revealed that page and then committed to the other one, so the drag
    // showed one month and landed on another.
    document.documentElement.dir = "rtl";
    try {
      render(<CalendarSurface />);
      const surface = await screen.findByTestId("calendar.surface");
      const strip = await screen.findByTestId("calendar.strip");
      // At rest the middle page is on screen, and in RTL that is the MIRRORED
      // offset: `-33.3333%` carried it a whole track to the left of the pager.
      expect(strip.style.transform).toContain("33.3333%");
      expect(strip.style.transform).not.toContain("-33.3333%");
      expect(screen.getByTestId("calendar.heading").textContent).toContain("Nov");

      // The same leftward drag that means "December" in an LTR locale means
      // "October" here, and the strip slides towards the page it lands on.
      fireEvent.touchStart(surface, { touches: [touch(300, 240)] });
      fireEvent.touchMove(surface, { touches: [touch(180, 244)] });
      fireEvent.touchEnd(surface, { touches: [] });
      await waitFor(() => expect(screen.getByTestId("calendar.heading").textContent).toContain("Oct"));
    } finally {
      document.documentElement.dir = "";
    }
  });

  it("draws the neighbour it is sliding towards", async () => {
    render(<CalendarSurface />);
    await screen.findByTestId("calendar.surface");
    const strip = await screen.findByTestId("calendar.strip");
    // Three pages, one on screen, and both neighbours are OUT of the a11y tree
    // and the tab order until the drag commits.
    const pages = [...strip.children] as HTMLElement[];
    expect(pages).toHaveLength(3);
    expect(pages[0].hasAttribute("inert")).toBe(true);
    expect(pages[1].hasAttribute("inert")).toBe(false);
    expect(pages[2].hasAttribute("inert")).toBe(true);
  });

  it("reads the neighbour pages, so the drag previews a page instead of a blank one", async () => {
    // FINDING 2 (owner round, D7). The strip draws the page either side of the
    // anchor, and the finger slides that page into view BEFORE committing to it.
    // Both neighbours used to be drawn from the anchor's own window: a week or day
    // neighbour had no rows at all and a month neighbour lost every day outside the
    // current grid, so the preview was empty paper.
    //
    // The clock is frozen on 2026-11-20, so the anchor's week is 16-22 November and
    // the page to its right is 23-29.
    answer.rows = [row("2026-11-25", "Sprint")];
    render(<CalendarSurface />);
    await screen.findByTestId("calendar.surface");
    await pickView("week");
    const pages = [...(await screen.findByTestId("calendar.strip")).children] as HTMLElement[];
    // The block on the third page is SCENERY (no test id, out of the a11y tree), so
    // it is counted by class: it must be drawn, and it must not be on the live page.
    await waitFor(() => expect(pages[2]!.querySelectorAll(".myne-calendar__block")).toHaveLength(1));
    expect(pages[1]!.querySelectorAll(".myne-calendar__block")).toHaveLength(0);
    // And the read that produced it spans three pages rather than one.
    expect(asked.at(-1)!.start).toBe("2026-11-09");
    expect(asked.at(-1)!.end).toBe("2026-11-29 23:59");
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
    const headingBefore = screen.getByTestId("calendar.heading").textContent;

    // A press that also paged: the create gesture sees a pointermove and would
    // otherwise read it as a drawn range.
    fireEvent.pointerDown(slot as Element, { button: 0, clientY: 300 });
    fireEvent.touchStart(slot as Element, { touches: [touch(300, 300)] });
    fireEvent.touchMove(slot as Element, { touches: [touch(150, 304)] });
    fireEvent.pointerMove(slot as Element, { clientY: 304 });
    fireEvent.pointerUp(slot as Element, {});
    fireEvent.touchEnd(slot as Element, { touches: [] });

    // The axis is drawn at a LENGTH now, never a zoom (the pinch test below says
    // why), and the page it moved to is the next DAY: the month under the title
    // stays November, the day it names does not.
    expect((grid as HTMLElement).style.zoom).toBe("");
    await waitFor(() =>
      expect(screen.getByTestId("calendar.heading").textContent).not.toBe(headingBefore),
    );
  });

  it("pinches the day's hour rows taller and back down, never the type", async () => {
    render(<CalendarSurface />);
    await screen.findByTestId("calendar.surface");
    await pickView("day");
    const grid = await screen.findByTestId("calendar.timegrid");
    const hourOf = (el: HTMLElement) => Number.parseFloat(el.style.getPropertyValue("--m-calendar-hour"));
    expect(hourOf(grid)).toBe(48);

    fireEvent.touchStart(grid, { touches: [touch(100, 300), touch(200, 300)] });
    fireEvent.touchMove(grid, { touches: [touch(60, 300), touch(260, 300)] });
    // The HOUR gets taller; `zoom` — which scaled the labels with it and dragged
    // WKWebView's own page zoom along — is gone.
    expect(hourOf(grid)).toBeGreaterThan(48);
    expect(grid.style.zoom).toBe("");

    // A pinch never changes the period it is resizing.
    expect(screen.getByTestId("calendar.subheading").textContent).toContain("November");

    fireEvent.touchStart(grid, { touches: [touch(60, 300), touch(260, 300)] });
    fireEvent.touchMove(grid, { touches: [touch(140, 300), touch(170, 300)] });
    expect(hourOf(grid)).toBeLessThan(48);
    fireEvent.touchEnd(grid, { touches: [] });
  });

  it("never shrinks the hour rows into a gap under the last row", async () => {
    render(<CalendarSurface />);
    await screen.findByTestId("calendar.surface");
    await pickView("day");
    const grid = await screen.findByTestId("calendar.timegrid");
    const hourOf = (el: HTMLElement) => Number.parseFloat(el.style.getPropertyValue("--m-calendar-hour"));
    Object.defineProperty(grid, "clientHeight", { configurable: true, value: 720 });

    // A tall axis needs 30px rows for 24 of them to reach the bottom (ceil(720/24)).
    fireEvent.touchStart(grid, { touches: [touch(100, 300), touch(600, 300)] });
    fireEvent.touchMove(grid, { touches: [touch(300, 300), touch(350, 300)] });
    expect(hourOf(grid)).toBe(30);
    fireEvent.touchEnd(grid, { touches: [] });

    const { minimumHourHeightPx } = await import("../../src/app/flows/CalendarSurface");
    expect(minimumHourHeightPx(720)).toBe(30);
    expect(minimumHourHeightPx(600)).toBe(25);
    expect(minimumHourHeightPx(480)).toBe(24);
    expect(minimumHourHeightPx(0)).toBe(24);
  });

  it("raises the hour floor when the axis grows with no new pinch", async () => {
    render(<CalendarSurface />);
    await screen.findByTestId("calendar.surface");
    await pickView("day");
    const grid = await screen.findByTestId("calendar.timegrid");
    const hourOf = (el: HTMLElement) => Number.parseFloat(el.style.getPropertyValue("--m-calendar-hour"));

    // Pinch down to the unlaid-out floor (jsdom reports no height, so 24).
    fireEvent.touchStart(grid, { touches: [touch(100, 300), touch(600, 300)] });
    fireEvent.touchMove(grid, { touches: [touch(300, 300), touch(310, 300)] });
    expect(hourOf(grid)).toBe(24);
    fireEvent.touchEnd(grid, { touches: [] });

    Object.defineProperty(grid, "clientHeight", { configurable: true, value: 720 });
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(hourOf(grid)).toBe(30));
  });

  it("gives the calendar header the same gutter on both sides on every view", async () => {
    render(<CalendarSurface />);
    await screen.findByTestId("calendar.surface");
    for (const view of ["month", "week", "day"] as const) {
      if (view !== "month") await pickView(view);
      const heading = screen.getByTestId("calendar.heading");
      const header = heading.closest("div") as HTMLElement;
      const start = header.style.paddingInlineStart || header.style.paddingInline;
      const end = header.style.paddingInlineEnd || header.style.paddingInline;
      expect(start).toBe(end);
      expect(start).toContain("var(--space-4)");
    }
  });

  it("keeps the minute under the fingers, measured from where the hours begin", async () => {
    // The day strip is pinned inside the scrolling box and does not scale with the
    // hours, so the ratio is taken about the strip's bottom edge. Measuring from the
    // box's own top drifts by `pinned * (ratio - 1)`: across 24px to 120px rows
    // that is more than an hour, which is the invariant the gesture states.
    const { pinchedScrollTop } = await import("../../src/app/flows/CalendarSurface");
    const from = { scrollTop: 0, anchorY: 300, pinnedHeight: 40 };
    // The finger stays 300px from the box's top, so the minute under it is 260px
    // into the hours; doubling those pixels puts that minute at 560 and the box
    // has to scroll 260 for it to stay under the finger. Measuring from the box's
    // top instead answers 300, which is 40px - one strip height of drift.
    expect(pinchedScrollTop(from, 2)).toBe(260);
    // Nothing scaled, nothing moves.
    expect(pinchedScrollTop(from, 1)).toBe(0);
    // A pinch with no pinned strip above it is the plain ratio it used to be.
    expect(pinchedScrollTop({ ...from, pinnedHeight: 0 }, 2)).toBe(300);
  });

  it("does not pinch at all in the month view", async () => {
    render(<CalendarSurface />);
    const surface = await screen.findByTestId("calendar.surface");
    expect(screen.getByTestId("calendar.heading").textContent).toContain("Nov");

    // The month grid has no hour axis, so the gesture is not this surface's: no
    // density change. `touch-action: pan-y` stays for the surface's own
    // two-finger arbitration; page zoom is blocked natively (`ios_chrome.rs`)
    // and by the viewport meta, not by this property.
    fireEvent.touchStart(surface, { touches: [touch(100, 300), touch(200, 300)] });
    fireEvent.touchMove(surface, { touches: [touch(60, 300), touch(260, 300)] });
    expect(screen.getByTestId("calendar.heading").textContent).toContain("Nov");
    expect(surface.style.touchAction).toBe("pan-y");
  });


  it("names the day in the title and the month under it", async () => {
    render(<CalendarSurface />);
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    await pickView("day");
    // Two lines (owner, 2026-12-04): the day is the title, the month is context.
    const heading = await screen.findByTestId("calendar.heading");
    expect(heading.textContent).not.toContain("Nov");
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

  it("offers the vault's calendars instead of asking for a name", async () => {
    // Owner, 2026-12-07: "orada dropdown olacak diğerleri gibi, var olan takvimleri
    // seçmek için". A free-text field asked a user to re-spell a name the vault
    // already knows, and one letter wrong is a second calendar with no colour.
    const { noteCreate } = await import("../../src/lib/notes");
    render(
      <EventComposerSheet
        date="2026-11-05"
        calendars={["Personal", "Work"]}
        onClose={() => undefined}
        onCreated={() => undefined}
      />,
    );
    fireEvent.change(screen.getByTestId("calendar.composer.title-field"), {
      target: { value: "Standup" },
    });
    await pickOption("calendar.composer.calendar-trigger", "calendar.composer.calendar-Work");
    fireEvent.click(screen.getByTestId("calendar.composer.create"));
    await waitFor(() => expect(vi.mocked(noteCreate)).toHaveBeenCalled());
    expect(vi.mocked(noteCreate).mock.calls.at(-1)?.[0] as string).toContain("calendar: Work");
  });

  it("still takes a new calendar's name through the picker", async () => {
    // The list is a shortcut, not a fence: a vault with no calendars yet, or one
    // the user is deliberately starting, needs the name field back.
    const { noteCreate } = await import("../../src/lib/notes");
    render(
      <EventComposerSheet date="2026-11-05" onClose={() => undefined} onCreated={() => undefined} />,
    );
    fireEvent.change(screen.getByTestId("calendar.composer.title-field"), {
      target: { value: "Standup" },
    });
    await pickOption("calendar.composer.calendar-trigger", "calendar.composer.calendar-new");
    fireEvent.change(screen.getByTestId("calendar.composer.calendar-field"), {
      target: { value: "Sprint" },
    });
    fireEvent.click(screen.getByTestId("calendar.composer.create"));
    await waitFor(() => expect(vi.mocked(noteCreate)).toHaveBeenCalled());
    expect(vi.mocked(noteCreate).mock.calls.at(-1)?.[0] as string).toContain("calendar: Sprint");
  });

  it("says Save event, in the words the desktop dialog uses", () => {
    render(
      <EventComposerSheet date="2026-11-05" onClose={() => undefined} onCreated={() => undefined} />,
    );
    expect(screen.getByTestId("calendar.composer.create").textContent).toBe("Save event");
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
    const block = await screen.findByTestId("calendar.block");
    pointer(block, "pointerdown", 540);
    pointer(window, "pointerup", 540);
    fireEvent.click(await screen.findByTestId("calendar.occurrence.skip-open"));
    await waitFor(() => expect(vi.mocked(notes.noteUpdate)).toHaveBeenCalled());
    const [noteId, body] = vi.mocked(notes.noteUpdate).mock.calls.at(-1) ?? [];
    expect(noteId).toBe("standup");
    expect(body).toContain("skip: 2026-11-05");
  });

  it("keeps the occurrence sheet closed when a scroll cancels the press", async () => {
    answer.rows = [projected("2026-11-05", "Standup", "standup")];
    render(<CalendarSurface />);
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    const block = await screen.findByTestId("calendar.block");
    pointer(block, "pointerdown", 540);
    pointer(window, "pointercancel", 540);
    // A cancelled pointer must drop its listener: a late pointerup with the same
    // pointerId must not open the sheet after the browser abandoned the tap.
    pointer(window, "pointerup", 540);
    expect(screen.queryByTestId("calendar.occurrence-sheet")).toBeNull();
  });

  it("keeps the occurrence sheet closed when the pointer moves past the slop", async () => {
    answer.rows = [projected("2026-11-05", "Standup", "standup")];
    render(<CalendarSurface />);
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    const block = await screen.findByTestId("calendar.block");
    pointer(block, "pointerdown", 540);
    pointer(window, "pointermove", 560);
    pointer(window, "pointerup", 560);
    expect(screen.queryByTestId("calendar.occurrence-sheet")).toBeNull();
  });

  it("keeps the occurrence sheet closed when the window blurs", async () => {
    answer.rows = [projected("2026-11-05", "Standup", "standup")];
    render(<CalendarSurface />);
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    const block = await screen.findByTestId("calendar.block");
    pointer(block, "pointerdown", 540);
    fireEvent(window, new Event("blur"));
    pointer(window, "pointerup", 540);
    expect(screen.queryByTestId("calendar.occurrence-sheet")).toBeNull();
  });

  it("opens the occurrence sheet on a stationary tap", async () => {
    answer.rows = [projected("2026-11-05", "Standup", "standup")];
    render(<CalendarSurface />);
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    const block = await screen.findByTestId("calendar.block");
    pointer(block, "pointerdown", 540);
    pointer(window, "pointerup", 540);
    expect(await screen.findByTestId("calendar.occurrence-sheet")).toBeTruthy();
  });
});

describe("the sheet's floor", () => {
  it("stays in its own column while a sheet is open, so the month cannot resize", async () => {
    // This surface used to become a fixed full-screen overlay whenever one of its
    // sheets was up, "so the sheet opens from the bottom edge". The sheet layer
    // already outranks the tab bar (`--z-modal`), and all the fixed branch did was
    // widen the surface to the window — which resized the month's columns every
    // time the view menu opened and snapped them back on close (owner, 2026-12-04:
    // "month rowlarının genişliği artıp azalıyor sheet açılıp kapanırken").
    answer.rows = [projected("2026-11-05", "Standup", "standup")];
    render(<CalendarSurface />);
    const before = await screen.findByTestId("calendar.surface");
    expect(before.style.position).toBe("relative");
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    const block = await screen.findByTestId("calendar.block");
    pointer(block, "pointerdown", 540);
    pointer(window, "pointerup", 540);
    await screen.findByTestId("calendar.occurrence-sheet");
    expect(screen.getByTestId("calendar.surface").style.position).toBe("relative");
    expect(screen.getByTestId("calendar.surface").style.zIndex).toBe("");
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
    const block = await screen.findByTestId("calendar.block");
    pointer(block, "pointerdown", 540);
    pointer(window, "pointerup", 540);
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

describe("write failure wording", () => {
  it("reports a skip refusal as a failed cancellation", async () => {
    answer.rows = [projected("2026-11-05", "Standup", "standup")];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      "---\ntitle: Standup\nkind: event\nstart: 2026-11-03 09:15\nrepeat: every tuesday\n---\n\n",
    );
    vi.mocked(notes.noteUpdate).mockRejectedValueOnce({ kind: "BaseMismatch" });
    render(<CalendarSurface />);
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    const block = await screen.findByTestId("calendar.block");
    pointer(block, "pointerdown", 540);
    pointer(window, "pointerup", 540);
    fireEvent.click(await screen.findByTestId("calendar.occurrence.skip-open"));
    const alert = await screen.findByTestId("calendar.skipFailed");
    expect(alert.textContent).toBe(en.calendar.skipFailed);
    expect(screen.queryByTestId("calendar.writeRefused")).toBeNull();
  });

  it("reports a move refusal with its own reason, not the skip wording", async () => {
    answer.rows = [{ ...row(TODAY, "Standup"), start: `${TODAY} 09:00`, end: `${TODAY} 09:30` }];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      `---\ntitle: Standup\nkind: event\nstart: ${TODAY} 09:00\nend: ${TODAY} 09:30\ntimezone: Europe/Berlin\n---\n\n`,
    );
    vi.mocked(notes.noteUpdate).mockRejectedValueOnce({ kind: "BaseMismatch" });
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    stubColumn(container, TODAY);
    const block = await screen.findByTestId("calendar.block");
    pointer(block, "pointerdown", 540);
    pointer(window, "pointermove", 600);
    pointer(window, "pointerup", 600);
    const alert = await screen.findByTestId("calendar.writeRefused");
    expect(alert.textContent).toBe(en.calendar.refused["base-mismatch"]);
    expect(screen.queryByTestId("calendar.skipFailed")).toBeNull();
  });

  it("reports a retime refusal with its own reason, not the skip wording", async () => {
    answer.rows = [projected("2026-11-05", "Standup", "standup")];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      "---\ntitle: Standup\nkind: event\nstart: 2026-11-03 09:15\nend: 2026-11-03 09:45\nrepeat: every tuesday\n---\n\n",
    );
    vi.mocked(notes.noteUpdate).mockRejectedValueOnce({ kind: "BaseMismatch" });
    render(<CalendarSurface />);
    fireEvent.click(await screen.findByTestId("calendar.cell.2026-11-05"));
    const block = await screen.findByTestId("calendar.block");
    pointer(block, "pointerdown", 540);
    pointer(window, "pointerup", 540);
    fireEvent.click(await screen.findByTestId("calendar.occurrence.retime-open"));
    fireEvent.change(await screen.findByTestId("calendar.retime.time-field"), {
      target: { value: "14:00" },
    });
    fireEvent.click(screen.getByTestId("calendar.retime.save"));
    const alert = await screen.findByTestId("calendar.writeRefused");
    expect(alert.textContent).toBe(en.calendar.refused["base-mismatch"]);
    expect(screen.getByTestId("calendar.retime-sheet").contains(alert)).toBe(true);
    expect(screen.queryByTestId("calendar.skipFailed")).toBeNull();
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
  // EVERY page draws the anchor's date in one of its three columns, and the slot
  // the test presses lives in the middle page: stubbing only the first match
  // (the previous month's page) left the pressed column with a zero rect, and
  // `minuteAt` answered null.
  const columns = [...host.querySelectorAll<HTMLElement>(`[data-testid="calendar.cell.${date}"]`)];
  if (columns.length === 0) throw new Error(`no column for ${date}`);
  for (const column of columns) {
    column.getBoundingClientRect = () =>
      ({ top: 0, left: 0, bottom: 1440, right: 200, width: 200, height: 1440, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  }
  return columns[Math.floor(columns.length / 2)]!;
}

/** The hour slot on the page that is ON SCREEN: the strip draws three pages, and
 *  the first match in document order is the previous month's. */
function liveSlot(host: HTMLElement, hour: number): HTMLElement {
  const slots = [...host.querySelectorAll<HTMLElement>(`.myne-calendar__slot[data-hour="${hour}"]`)];
  if (slots.length === 0) throw new Error(`no slot for hour ${hour}`);
  return slots[Math.floor(slots.length / 2)]!;
}

function pointer(target: EventTarget, type: string, minutes: number, pointerId = 1): void {
  fireEvent.pointerDown;
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, cancelable: true, clientX: 100, clientY: minutes, button: 0, pointerId }),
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

  it("marks the current minute on today's column, as a line", async () => {
    // The phone drew no marker at all until the owner asked for it ("mobilde
    // anlık saat gözükmüyor çizgi olarak"), and the axis is read for "where is
    // now" more than for anything else on it. The clock is pinned in `beforeEach`
    // and the axis zone is the device's, so the assertion ties the marker's own
    // printed clock to the position it sits at rather than to a hard-coded hour.
    render(<CalendarSurface />);
    await pickView("day");
    const line = await screen.findByTestId("calendar.now");
    const [hour, minute] = (line.textContent ?? "").split(":").map(Number);
    expect(Number.isFinite(hour) && Number.isFinite(minute)).toBe(true);
    expect(line.style.top).toBe(`${(((hour ?? 0) * 60 + (minute ?? 0)) / 1440) * 100}%`);
  });

  it("keeps the day strip and the axis in one scrolling box", async () => {
    // The shared `.myne-calendar__timegrid` owns the vertical scroll on both
    // clients, so the phone's strip has to pin inside it like the desktop pane's:
    // left as a sibling it scrolled out of the columns it names.
    const { container } = render(<CalendarSurface />);
    await pickView("week");
    const box = await screen.findByTestId("calendar.timegrid");
    const heads = box.querySelector(".myne-calendar__heads");
    expect(heads).not.toBeNull();
    expect(heads?.querySelector(".myne-calendar__days")).not.toBeNull();
    expect(box.querySelector('[data-testid="calendar.hours"]')?.parentElement).toBe(box);
    container.remove();
  });

  it("draws the marker once, on the live page only", async () => {
    // The strip renders three pages at a time; a marker drawn per page would put
    // "now" on a neighbour's columns as well, so the class is counted directly
    // rather than through the live testid.
    const { container } = render(<CalendarSurface />);
    await pickView("week");
    await screen.findByTestId("calendar.now");
    expect(container.querySelectorAll(".myne-calendar__now")).toHaveLength(1);
  });
});

describe("creating from the axis", () => {
  it("creates nothing on a tap", async () => {
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    stubColumn(container, TODAY);
    // Owner, 2026-12-07: "tıklama kısmı çok hassas, burda tıklarken event
    // oluşturmamalı". The axis is a scroll surface as well as a target, so a press
    // that does not become a hold has to leave nothing behind it.
    pointer(liveSlot(container, 14), "pointerdown", 840);
    pointer(window, "pointerup", 840);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByTestId("calendar.composer.start-field")).toBeNull();
  });

  it("opens a half-hour draft on a hold, resized by the same hold", async () => {
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    stubColumn(container, TODAY);
    pointer(liveSlot(container, 9), "pointerdown", 540);
    // The hold is fake-timed here the way a thumb would spend it: a real 400ms
    // press, then the same press dragged to 11:00 before it lifts.
    await new Promise((resolve) => setTimeout(resolve, 450));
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
      `---\ntitle: Standup\nkind: event\nstart: ${TODAY} 09:00\nend: ${TODAY} 09:30\ntimezone: Europe/Berlin\n---\n\n`,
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
      `---\ntitle: Standup\nkind: event\nstart: ${TODAY} 09:00\nend: ${TODAY} 09:30\ntimezone: Europe/Berlin\n---\n\n`,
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

  it("restores the block and writes nothing when a scroll cancels the move", async () => {
    answer.rows = [{ ...row(TODAY, "Standup"), start: `${TODAY} 09:00`, end: `${TODAY} 09:30` }];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      `---\ntitle: Standup\nkind: event\nstart: ${TODAY} 09:00\nend: ${TODAY} 09:30\ntimezone: Europe/Berlin\n---\n\n`,
    );
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    stubColumn(container, TODAY);
    const block = await screen.findByTestId("calendar.block");
    pointer(block, "pointerdown", 540);
    pointer(window, "pointermove", 600);
    await waitFor(() =>
      expect(screen.getByTestId("calendar.block").getAttribute("data-start-minute")).toBe("600"),
    );
    pointer(window, "pointercancel", 600);
    await waitFor(() => {
      expect(screen.getByTestId("calendar.block").getAttribute("data-start-minute")).toBe("540");
      expect(screen.getByTestId("calendar.block").getAttribute("data-end-minute")).toBe("570");
    });
    pointer(window, "pointermove", 720, 1);
    pointer(window, "pointerup", 720, 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(vi.mocked(notes.noteUpdate)).not.toHaveBeenCalled();
  });

  it("restores the block and writes nothing when the window blurs", async () => {
    answer.rows = [{ ...row(TODAY, "Standup"), start: `${TODAY} 09:00`, end: `${TODAY} 09:30` }];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      `---\ntitle: Standup\nkind: event\nstart: ${TODAY} 09:00\nend: ${TODAY} 09:30\ntimezone: Europe/Berlin\n---\n\n`,
    );
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    stubColumn(container, TODAY);
    const block = await screen.findByTestId("calendar.block");
    pointer(block, "pointerdown", 540);
    pointer(window, "pointermove", 600);
    await waitFor(() =>
      expect(screen.getByTestId("calendar.block").getAttribute("data-start-minute")).toBe("600"),
    );
    fireEvent(window, new Event("blur"));
    await waitFor(() => {
      expect(screen.getByTestId("calendar.block").getAttribute("data-start-minute")).toBe("540");
      expect(screen.getByTestId("calendar.block").getAttribute("data-end-minute")).toBe("570");
    });
    pointer(window, "pointermove", 720, 1);
    pointer(window, "pointerup", 720, 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(vi.mocked(notes.noteUpdate)).not.toHaveBeenCalled();
  });

  it("restores the end and writes nothing when a scroll cancels the resize", async () => {
    answer.rows = [{ ...row(TODAY, "Standup"), start: `${TODAY} 09:00`, end: `${TODAY} 09:30` }];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      `---\ntitle: Standup\nkind: event\nstart: ${TODAY} 09:00\nend: ${TODAY} 09:30\ntimezone: Europe/Berlin\n---\n\n`,
    );
    const { container } = render(<CalendarSurface />);
    await pickView("day");
    stubColumn(container, TODAY);
    const grip = (await screen.findByTestId("calendar.block")).querySelector('[data-edge="end"]')!;
    pointer(grip, "pointerdown", 570);
    pointer(window, "pointermove", 690);
    await waitFor(() =>
      expect(screen.getByTestId("calendar.block").getAttribute("data-end-minute")).toBe("690"),
    );
    pointer(window, "pointercancel", 690);
    await waitFor(() =>
      expect(screen.getByTestId("calendar.block").getAttribute("data-end-minute")).toBe("570"),
    );
    pointer(window, "pointermove", 720, 1);
    pointer(window, "pointerup", 720, 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(vi.mocked(notes.noteUpdate)).not.toHaveBeenCalled();
  });

  it("lets the DAY be typed, so a move is never drag-only", async () => {
    answer.rows = [{ ...row(TODAY, "Standup"), start: `${TODAY} 09:00`, end: `${TODAY} 09:30` }];
    const notes = await import("../../src/lib/notes");
    vi.mocked(notes.noteRead).mockResolvedValue(
      `---\ntitle: Standup\nkind: event\nstart: ${TODAY} 09:00\nend: ${TODAY} 09:30\ntimezone: Europe/Berlin\n---\n\n`,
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
      `---\ntitle: Standup\nkind: event\nstart: ${TODAY} 09:00\nend: ${TODAY} 09:30\ntimezone: Europe/Berlin\n---\n\n`,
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

describe("paging settles and the pagers slide", () => {
  it("turns the page exactly once on a drag, with no second slide afterwards", async () => {
    // Owner, 2026-12-05: "bırakınca sanki 1 kere daha kayıyormuş gibi". The commit
    // animates the REMAINDER of the page and swaps the anchor when the slide lands,
    // then re-centres without a transition, so the strip moves once.
    render(<CalendarSurface />);
    const surface = await screen.findByTestId("calendar.surface");
    const strip = await screen.findByTestId("calendar.strip");
    expect(screen.getByTestId("calendar.heading").textContent).toContain("Nov");

    fireEvent.touchStart(surface, { touches: [touch(300, 240)] });
    fireEvent.touchMove(surface, { touches: [touch(180, 244)] });
    fireEvent.touchEnd(surface, { touches: [] });

    await waitFor(() => expect(screen.getByTestId("calendar.heading").textContent).toContain("Dec"));
    // The re-centre is INVISIBLE: no transition while it happens.
    await waitFor(() => expect(strip.style.transition).toContain("none"));
    expect(strip.style.transform).toContain("+ 0px");
  });

  it("slides the same track when a pager is pressed", async () => {
    // The arrows used to swap the anchor instantly while the drag animated: two
    // motions for one navigation.
    render(<CalendarSurface />);
    await screen.findByTestId("calendar.surface");
    const strip = await screen.findByTestId("calendar.strip");
    expect(strip.style.transform).toContain("+ 0px");

    fireEvent.click(screen.getByTestId("calendar.next"));
    // The slide starts from the middle page and animates (a transition, not a jump).
    await waitFor(() => expect(strip.style.transform).not.toContain("+ 0px"));
    await waitFor(() => expect(screen.getByTestId("calendar.heading").textContent).toContain("Dec"));
    await waitFor(() => expect(strip.style.transform).toContain("+ 0px"));
  });
});
