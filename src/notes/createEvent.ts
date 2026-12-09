// Calendar event creation (myne-md/myne#1037) - a thin desktop orchestrator over
// the existing `note_create` IPC, exactly like `createDrawing`.
//
// An event is a NOTE (`markdown-dialect.md` §3.10): `kind: event` plus a
// frontmatter vocabulary. So there is no event command, no event table and no
// event blob - the note envelope already carries all of it, encrypted, synced,
// backed up and searchable. The backend mints the UUIDv7 identity, which is what
// keeps an event rename-safe and inert to dragging.
//
// **The bytes are built here, not by a second writer.** Every field goes through
// the same surgery the editor uses (`patchTitleField`, `patchFrontmatterField`), so
// a note created by a cell click is byte-identical to one the user typed by hand,
// and the emitted form is the one `@myne/dialect` reads (`formatEventInstant`, a
// single space between date and time).

import {
  appendSkipDate,
  eventNoteBytes,
  planEvent,
  type EventContext,
  type EventNoteInput,
  type EventRefusal,
} from "@myne/dialect/event";
import { parseCivilDate } from "@myne/dialect/civilDate";
import { normalizeFolderPath } from "../dialect/folderPath";
import { patchFrontmatterField } from "../dialect/surgery";
import { calendarEventContext } from "../lib/prefs";
import { noteCreate } from "./createNote";

const decoder = new TextDecoder();

/** What a caller supplies when creating an event. */
export type NewEventInput = EventNoteInput & {
  /**
   * The event's stable identity, and the field an IMPORT sets.
   *
   * A hand-authored event leaves it out: `note_create` mints a UUIDv7 note id,
   * which is the identity that matters for rename safety and for a drag. An
   * `.ics` file carries its own `UID`, and keeping it is what let a later import
   * match instead of duplicate (myne-md/myne#1037).
   */
  readonly uid?: string | null;
  /**
   * The dates this series does not occur on, from an `EXDATE` an import read.
   *
   * Written through the same `skip:` field the pane writes (`0795`), so a calendar
   * exported from Myne and imported back keeps its cancellations instead of
   * resurrecting every week the user removed.
   */
  readonly skip?: readonly string[];
  readonly folder?: string | null;
};

/** A create-path refusal, carrying the planner's own vocabulary. */
export class EventPlanRefused extends Error {
  constructor(readonly refusal: EventRefusal) {
    super(`event refused (${refusal.label})`);
    this.name = "EventPlanRefused";
  }
}

/**
 * The plaintext a brand-new event is created with. Exported so a test can assert
 * the bytes without an IPC round trip: the shape IS the contract here.
 *
 * The planner runs first, so this builder never emits a timed event without a zone
 * or an event without a calendar. `skip:` is patched after, through the dialect's
 * own speller.
 */
export function buildEventNoteBytes(input: NewEventInput, context: EventContext): Uint8Array {
  const plan = planEvent(input, context);
  if (!plan.ok) throw new EventPlanRefused(plan.refusal);
  // The bytes come from the dialect now: this function and the phone's copy had
  // drifted (no `uid` on the phone, and a different field order), so the claim that
  // the two clients produce one note was false in one of them.
  let bytes = eventNoteBytes(plan.note);
  if (input.skip !== undefined && input.skip.length > 0) {
    // Sorted and de-duplicated by the dialect's own speller, so the bytes are a
    // function of the set rather than of the file's order.
    let skip: string | null = null;
    for (const date of input.skip) {
      const parsed = parseCivilDate(date);
      if (parsed === null) continue;
      skip = appendSkipDate(skip, parsed) ?? skip;
    }
    if (skip !== null) bytes = patchFrontmatterField(bytes, "skip", skip);
  }
  return bytes;
}

/**
 * Create an event note and return its `NoteId`.
 *
 * `folder` defaults to the VAULT ROOT, and that is the fix rather than an
 * omission (owner, 2026-11-08). A default of `Calendar/` created a folder
 * nobody asked for on the first event and then kept it alive through the
 * deliberate-folder registry even after every event in it was deleted, and
 * because `.ics` import already passed `null`, the two halves of one feature
 * filed the same note in two different places. `kind` is an event's identity,
 * so nothing needs a folder of its own: a caller that wants one names it.
 */
export async function createEvent(
  input: NewEventInput,
  context?: EventContext,
): Promise<string> {
  const folder = normalizeFolderPath(
    input.folder === undefined ? null : input.folder,
  );
  const ctx = context ?? (await calendarEventContext());
  let bytes = buildEventNoteBytes(input, ctx);
  // `folder:` through the same seam, never by string concatenation: the create
  // path and the move path must produce the same bytes for the same note.
  if (folder !== null) bytes = patchFrontmatterField(bytes, "folder", folder);
  return await noteCreate(decoder.decode(bytes), folder);
}
