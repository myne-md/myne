// What the home board's "Today's tasks" widget shows (myne-md/myne#1074).
//
// ── Why this is not just a filter ───────────────────────────────────────────
// The dashboard asks a different question from the Tasks pane's Today tab. The
// pane answers "what is ON today", and `taskFilters` keeps that answer honest by
// refusing to fold the backlog into the word "today". A card that opens the day
// answers "what do I owe right now", which is today PLUS what is already late: a
// board that hides yesterday's unfinished work makes the person open a second
// surface to find the thing that is most overdue.
//
// So the two predicates are COMPOSED here and the shared ones are untouched: the
// card calls `matchesFilter(task, "today")` and `matchesFilter(task, "overdue")`,
// which is the only way a dashboard row and a pane row can never disagree about
// what either word means.
//
// ── Why it hides an empty task ──────────────────────────────────────────────
// A `- [ ]` with nothing after it is a task the person started and left, and the
// index keeps it (correctly: the Tasks pane must be able to show what is in the
// file). A one-line summary of the day cannot afford a row that says nothing, so
// a task whose text renders empty is dropped here, and only here.

import { displayTaskText } from "../taskDisplayText";
import { matchesFilter, sortTasks } from "../taskFilters";
import type { VaultTask } from "../taskIndex";

/**
 * A task's own sentence: the line's text with its embeds and links resolved, or a
 * note-task's title.
 *
 * ONE definition, because the row that draws a task and the filter that drops an
 * empty one have to agree on what a task says.
 */
export function taskText(task: VaultTask): string {
  return task.lineIndex === null ? (task.noteTitle ?? "") : displayTaskText(task.rawLine);
}

/**
 * The rows the card draws: open, readable, and due today or already late.
 *
 * `today` is `YYYY-MM-DD` in the reader's own zone, passed in rather than read
 * from the clock so the answer is testable at both boundaries.
 */
export function todaysTasks(tasks: readonly VaultTask[], today: string): VaultTask[] {
  const chosen = tasks.filter(
    (task) =>
      !task.completed &&
      taskText(task).trim() !== "" &&
      (matchesFilter(task, "today", today) || matchesFilter(task, "overdue", today)),
  );
  // The pane's own ordering: date, then priority, then source note. Overdue rows
  // therefore come first, which is the order the day is actually faced in.
  return sortTasks(chosen);
}
