// @vitest-environment jsdom
//
// A proposed note that is a calendar event says so before it is approved
// (myne-md/myne#71).
//
// The two properties that are NOT cosmetic:
//
//   1. **The row names the kind.** An event note lands in the calendar and the
//      notes tree never lists it (`decisions/clients/0800`), so a row that calls
//      it a plain note sends the user looking in a list it cannot appear in. The
//      report that produced this test is exactly that, one click later.
//   2. **The start is printed, and an all-day event says it is all day.** An
//      event's meaning is its time, so a row showing the title alone leaves the
//      one field a misread body gets wrong unreviewed.
//
// **The negative case is asserted with the same weight as the positive one.** A
// marker on every proposal would pass the first assertion alone and would be
// wrong for every ordinary note, which is most of them.
//
// Keyed on the rendered testid rather than on `proposedEvent`'s return value: the
// failure this guards is a row that silently renders as a plain note, and nothing
// else in the tree compares the two.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { count?: number }) =>
      opts?.count !== undefined ? `${key}:${opts.count}` : key,
    i18n: { language: "en", resolvedLanguage: "en" },
  }),
}));

import type { ProposedNote } from "../../src/lib/agent-protocol";
import { AgentReview } from "../../src/screens/AgentReview";
import { setDateTimeDisplay } from "../../src/lib/datetimeFormat";
import {
  beginRun,
  clearAgentForLock,
  currentRunEpoch,
  settleStep,
} from "../../src/notes/agent/agentStore";

/** A 24-hour clock, so the assertion on the digits does not depend on the
 *  platform's CLDR data for "system". */
const CLOCK_24H = {
  dateFormat: "system",
  timeFormat: "24h",
  firstDayOfWeek: "monday",
  language: "en",
  timeZone: "UTC",
} as unknown as Parameters<typeof setDateTimeDisplay>[0];

function settleWith(newNotes: ProposedNote[]) {
  beginRun(null);
  settleStep(
    {
      view: {
        runId: "run-1",
        scopeTotal: 1,
        userGrants: 1,
        modelGrants: 0,
        cancelled: false,
      },
      proposal: { edits: [], newNotes, summary: "s" },
      end: { kind: "finished" },
      iterations: 1,
      notesRead: 0,
      charsOffDevice: null,
      excludedCount: 0,
      memoryUpdated: 0,
    },
    currentRunEpoch(),
  );
}

function mount() {
  render(
    <AgentReview
      onClose={() => {}}
      onNotesWritten={() => {}}
      titleOf={() => null}
      folderOf={() => null}
    />,
  );
}

const EVENT: ProposedNote = {
  title: "Rust Berlin",
  body: "---\nkind: event\nstart: 2027-01-21 19:00\n---\n\nMeetup.",
  folder: null,
};

const PLAIN: ProposedNote = {
  title: "Ordinary note",
  body: "Just text.",
  folder: null,
};

afterEach(() => {
  cleanup();
  clearAgentForLock();
});

describe("a proposed new note", () => {
  it("says it is an event, with its start, and leaves an ordinary note alone", () => {
    setDateTimeDisplay(CLOCK_24H);
    settleWith([EVENT, PLAIN]);
    mount();
    const rows = screen.getAllByTestId("agentReview.newNote");
    expect(rows).toHaveLength(2);
    const marker = screen.getByTestId("agentReview.newNoteEvent");
    expect(marker.textContent).toContain("agent.review.eventBadge");
    // The stored wall clock, unzoned: 19:00 means 19:00 (`markdown-dialect`
    // §3.8.3), so the digits are asserted rather than a rendered instant.
    expect(marker.textContent).toContain("19:00");
    // The year is stable across every locale's date ordering, which the exact
    // label is not.
    expect(marker.textContent).toContain("2027");
  });

  it("marks the ordinary note beside it as an ordinary note", () => {
    settleWith([EVENT, PLAIN]);
    mount();
    // One marker, not two, and it is not on the plain row's article.
    expect(screen.getAllByTestId("agentReview.newNoteEvent")).toHaveLength(1);
    const plainRow = screen
      .getAllByTestId("agentReview.newNote")
      .find((row) => row.textContent?.includes("Ordinary note"));
    expect(plainRow?.querySelector('[data-testid="agentReview.newNoteEvent"]')).toBeNull();
  });

  it("says an all-day event is all day rather than showing a clock", () => {
    setDateTimeDisplay(CLOCK_24H);
    settleWith([{ ...EVENT, body: "---\nkind: event\nstart: 2027-01-21\n---\n\n" }]);
    mount();
    const marker = screen.getByTestId("agentReview.newNoteEvent");
    expect(marker.textContent).toContain("calendar.allDay");
    expect(marker.textContent).not.toContain(":");
  });

  it("still names the kind when the block does not type", () => {
    // The note is created with those fields either way, and the calendar then
    // shows it in its unreadable group (§3.10 preserves rather than repairs), so
    // the row must not fall back to calling it an ordinary note. The reason is
    // the calendar's to state, not this row's.
    settleWith([{ ...EVENT, body: "---\nkind: event\nstart: tomorrow\n---\n\n" }]);
    mount();
    expect(screen.getByTestId("agentReview.newNoteEvent").textContent).toBe(
      "agent.review.eventBadge",
    );
  });

  it("is not an event when the block is not the leading one", () => {
    // A frontmatter block after prose is body text: the note lands with no
    // properties, so the row must not promise a calendar entry.
    settleWith([{ ...EVENT, body: "Intro line.\n\n---\nkind: event\nstart: 2027-01-21\n---\n" }]);
    mount();
    expect(screen.queryByTestId("agentReview.newNoteEvent")).toBeNull();
  });
});
