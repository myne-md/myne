// SPDX-License-Identifier: AGPL-3.0-only
//
// Creating a period note from its settings (myne#82).
//
// The seam exists because of one rule that used to live inside a palette
// command: **a template that does not resolve opens a blank note instead of
// failing the command.** The pointer can name a note another device trashed, or
// one this build never saw, and answering that with "the period note could not be
// opened" takes the whole feature away over a value the user can fix in Settings.
//
// Kept out of `Editor.tsx` so the rule is testable without a screen: the caller
// decides how to say it, this decides what happens.

import { createBlankNamedNote, createNoteFromTemplate } from "./newNoteFromTemplate";
import type { PeriodSettings } from "./dailyNote";

/** What a period open produced. */
export interface CreatedPeriodNote {
  /** The note that was created. */
  id: string;
  /**
   * Whether the template the settings named could not be used, so the note was
   * created blank instead. The caller states this to the user; the stored
   * pointer is left untouched, because a value another device may repair must
   * not be cleared by the one that could not read it.
   */
  templateMissing: boolean;
}

/**
 * Create this period's note: from its template when one is set and usable,
 * blank otherwise.
 *
 * A template is "usable" if instantiating it succeeds. That is deliberately the
 * only test: the id has already been checked for shape where it was read
 * (`noteIdOfTemplate`), and whether the note exists is a question only the note
 * store can answer, at the moment it is asked.
 */
export async function createPeriodNote(args: {
  settings: PeriodSettings;
  dateTitle: string;
  folder: string | null;
  now: Date;
  range: { start: Date; end: Date };
}): Promise<CreatedPeriodNote> {
  const { settings, dateTitle, folder, now, range } = args;
  if (settings.template === null) {
    return { id: await createBlankNamedNote(dateTitle, folder), templateMissing: false };
  }
  try {
    const id = await createNoteFromTemplate(settings.template, dateTitle, folder, now, range);
    return { id, templateMissing: false };
  } catch (error) {
    // **Logged, not swallowed** (review finding): the fallback is deliberate, but a
    // failure that produced a blank note has to be distinguishable in a bug report
    // from "no template was set". The id is in the message because it is the value
    // the user can act on; no note text is.
    if (import.meta.env.DEV) {
      // eslint-disable-next-line no-console
      console.warn(
        `[periodNote] template ${settings.template} did not instantiate; opened a blank note`,
        error,
      );
    }
    return { id: await createBlankNamedNote(dateTitle, folder), templateMissing: true };
  }
}
