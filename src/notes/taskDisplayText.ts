// The task line as a READER sees it, not as the file spells it.
//
// Moved out of `TaskListPanel` for its second caller (the home surface's task
// widget): the panel is a large interactive component and importing it for one
// pure string function would pull the whole pane into the home chunk.
//
// A task line is markdown, so it can carry `[[Writing with Markdown]]`, an
// `![[att:…|diagram.png]]` embed or a `[label](url)` link. A row that prints the
// delimiters is showing the note's bytes instead of its meaning - the home board
// did exactly that with an embed and put `![[att:0c5d…]]` in a task list.
//
// Display-only by construction: any write path is given the TASK, never this
// string, and row keys come from the raw line, so nothing here can re-key a row.

import { taskDescription } from "../dialect/taskFieldWriter";

export function displayTaskText(line: string): string {
  const target = (raw: string): string => raw.split("/").pop() ?? raw;
  return taskDescription(line)
    // Embeds first: `![[…]]` would otherwise be matched by the plain rule and
    // leave its `!` behind.
    .replace(/!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, t: string, alias?: string) => alias ?? target(t))
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, t: string, alias?: string) => alias ?? target(t))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
}
