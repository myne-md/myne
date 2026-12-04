// @vitest-environment node
//
// A pane that mounts with a note already active must not render a document
// before that note's body exists (myne-md/myne#1071).
//
// # The failure this pins
//
// `loading` used to start at `false`, so the pane's FIRST paint showed the
// editor with an empty document; the body arrived afterwards from the note read
// the mount effect starts. A reader who pressed into that empty editor put a
// selection anchor at position 0, and the release — after the body had been
// applied underneath the gesture — extended it to the clicked point. The note
// then opened with everything from its first character to the click selected and
// scrolled to the top.
//
// # Why the rule is the assertion and not the component
//
// The window is one React commit wide, which no test can reliably land inside;
// what CAN be asserted is the decision that removes the window — a pane with an
// active note starts in the loading state, and a pane with no note does not
// (a loading flash on every split would be a regression of its own).
//
// # Why it imports `paneStartsLoading`
//
// This spec used to define its own `startsLoading`, so it tested its own copy:
// `useState<boolean>(activeId !== null)` could be changed back to
// `useState(false)` — reopening the bug in full — and this file stayed green.
// The predicate now lives in `src/notes/paneLoading.ts` and `PaneView.tsx` calls
// it, so the assertion is against the code the app runs.

import { describe, expect, it } from "vitest";
import { paneStartsLoading } from "../../src/notes/paneLoading";

describe("a pane's first paint", () => {
  it("does not show a document for a note whose body has not been read yet", () => {
    expect(paneStartsLoading("019f6248-dd00-76e0-8f9f-68e2bb06d9c9")).toBe(true);
  });

  it("does not flash a loader when no note is open", () => {
    expect(paneStartsLoading(null)).toBe(false);
  });
});
