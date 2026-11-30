// Whether a proposed new note is a calendar event, and when it starts
// (myne-md/myne#71).
//
// An event IS a note: `kind: event` plus the frontmatter vocabulary of
// markdown-dialect §3.10. The host merges a leading frontmatter block out of a
// tool-written body into the note's real frontmatter
// (`core/src/plugins/notes/new_note_frontmatter.rs`), so a proposal can arrive
// carrying `kind: event` and land in the calendar rather than in the notes tree,
// where the notes tree will not list it (`decisions/clients/0800`).
//
// Until this module existed the review card called every proposal a plain note,
// so the user judged it as one and then could not find it. The row says what it
// is BEFORE the approval, which is the only moment a decision is still possible.
//
// **Read with the calendar's own reader, never a second parse.** A block this
// module accepted and the pane refused would be a promise the app breaks one
// click later, so the frontmatter slice comes from the dialect's locator and the
// fields from `readEventFromFmBody`, which is what the pane and the drag writer
// read.

import { readEventFromFmBody, type EventInstant } from "@myne/dialect/event";
import { locateFrontmatter } from "@myne/dialect/lezer/frontmatter";

/** A proposed note that declares itself an event. */
export interface ProposedEvent {
  /**
   * The start instant, or `null` when the block does not type.
   *
   * **`null` is a real state rather than a parse failure to hide.** The note will
   * still be created with those fields, and the calendar then shows it in its
   * unreadable group with the reason named (§3.10's preserve-don't-repair rule).
   * The card's job is only to stop calling it an ordinary note, so it names the
   * kind and leaves the reason to the surface that owns it.
   */
  readonly start: EventInstant | null;
  /** True when the start carries no time, which is §3.10's all-day event. */
  readonly allDay: boolean;
}

/** The event a proposed body declares, or `null` when it declares none. */
export function proposedEvent(body: string): ProposedEvent | null {
  const range = locateFrontmatter(body);
  if (range === null) return null;
  const read = readEventFromFmBody(body.slice(range.bodyStart, range.bodyEnd));
  if (read.state === "absent") return null;
  if (read.state === "unreadable") return { start: null, allDay: false };
  return { start: read.event.start, allDay: read.event.allDay };
}
