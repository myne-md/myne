// The agent-memory roster read and the personality draft, shared by the two
// clients that show them (myne-md/myne#697).
//
// **Why this is here and not in either panel.** The desktop settings panel and
// the phone's `MemorySheet` are deliberately separate surfaces: the phone recuts
// the layout with file-local primitives and its own touch conventions. What they
// do NOT differ in is the read: list the roster, read every entry's text, read
// the personality. That is four statements and one loop, and it was written
// twice, which meant a fix to "an unreadable entry is named, not dropped" had to
// be made in two files or the two clients would quietly disagree about what the
// store contains. `check-duplication.mjs` found the copy; this module removes the
// reason for it to exist. The two panels keep their own state, their own copy and
// their own testids.
//
// Nothing here touches React, so both a webview and a native webview can call it,
// and the platform seams (`src/lib/memory` and `mobile/src/lib/memory`) stay
// where they are: this takes those functions as arguments rather than importing
// one client's IPC layer.

/** The row shape both clients' `memoryList` answers. Structural on purpose: the
 *  generic below keeps each caller's own row type, `origin` and all. */
export interface MemoryRosterRow {
  id: string;
  quarantined: boolean;
}

/**
 * Read the whole roster in one pass.
 *
 * An entry whose text cannot be read is REPORTED, never silently dropped
 * (§9.25.3 report-don't-empty): it lands in `failedIds`, the panel renders "still
 * stored, delete it here" for it, and the entry stays in `rows` so a save cannot
 * be taken as the roster being that short.
 *
 * A failure of the LIST read or of the personality read throws. The caller must
 * show the failure rather than an empty roster: an unreadable store rendered as
 * empty would let the next save persist that emptiness over real records.
 */
export async function loadMemoryRoster<Row extends MemoryRosterRow>(deps: {
  memoryList: () => Promise<{ rows: Row[]; cap: number }>;
  memoryRead: (id: string) => Promise<string>;
  personalityRead: () => Promise<readonly { text: string }[]>;
}): Promise<{
  rows: Row[];
  cap: number;
  texts: Record<string, string>;
  failedIds: ReadonlySet<string>;
  personalityDraft: string;
}> {
  const view = await deps.memoryList();
  const texts: Record<string, string> = {};
  const failedIds = new Set<string>();
  for (const row of view.rows) {
    try {
      texts[row.id] = await deps.memoryRead(row.id);
    } catch {
      failedIds.add(row.id);
    }
  }
  const directives = await deps.personalityRead();
  return {
    rows: view.rows,
    cap: view.cap,
    texts,
    failedIds,
    // One instruction per line, which is the editor's own contract.
    personalityDraft: directives.map((d) => d.text).join("\n"),
  };
}

/**
 * The personality editor's text back into directives: one per non-blank line,
 * trimmed, stamped with the moment the save happened. Blank lines are dropped
 * rather than stored as empty standing instructions.
 */
export function personalityDraftToDirectives(
  draft: string,
  updatedAt: number,
): { text: string; updated_at: number }[] {
  return draft
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => ({ text: line, updated_at: updatedAt }));
}
