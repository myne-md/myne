// The home board's "Today's tasks" rows (myne-md/myne#1074).
//
// The card used to draw every open task in the vault — undated ones included — which
// is why it listed things that were not due and rows with no text at all (owner,
// 2026-12-05: "bu doğru çalışmıyor, task sistemini doğru okuduğundan emin ol").
// What it draws now: due on the given day, or already late, with something to read.
//
// The predicates under test are the SHARED ones. These cases pin the composition,
// because that is the part the widget owns.

import { describe, expect, it } from "vitest";
import { todaysTasks } from "../../src/notes/home/todaysTasks";
import type { VaultTask } from "../../src/notes/taskIndex";

function task(over: Partial<VaultTask> & { rawLine?: string }): VaultTask {
  return {
    noteId: "n1",
    noteTitle: "Note",
    noteFolder: null,
    lineIndex: 0,
    rawLine: "- [ ] something",
    completed: false,
    oversized: false,
    ...over,
  };
}

const TODAY = "2026-12-05";

describe("todaysTasks", () => {
  it("keeps what is due today and what is late, and nothing else", () => {
    const rows = todaysTasks(
      [
        task({ rawLine: "- [ ] due today", due: TODAY }),
        task({ rawLine: "- [ ] late", due: "2026-12-01" }),
        task({ rawLine: "- [ ] tomorrow", due: "2026-12-06" }),
        task({ rawLine: "- [ ] undated" }),
        task({ rawLine: "- [ ] done today", due: TODAY, completed: true }),
      ],
      TODAY,
    );
    expect(rows.map((row) => row.rawLine)).toEqual(["- [ ] late", "- [ ] due today"]);
  });

  it("treats a reminder as the date when there is no due date", () => {
    // The date axis is the pane's: due, else remind. A reminder-only task that is
    // due today belongs on the card, and this is the case that would silently drop
    // out if the card compared `due` alone.
    const rows = todaysTasks([task({ rawLine: "- [ ] ring", remind: TODAY })], TODAY);
    expect(rows).toHaveLength(1);
  });

  it("drops a task with nothing to read", () => {
    const rows = todaysTasks(
      [
        task({ rawLine: "- [ ]   ", due: TODAY }),
        task({ rawLine: "- [ ] real work", due: TODAY }),
      ],
      TODAY,
    );
    expect(rows.map((row) => row.rawLine)).toEqual(["- [ ] real work"]);
  });

  it("draws a note-task by its title, and only when the note is the whole task", () => {
    const rows = todaysTasks(
      [
        task({ lineIndex: null, rawLine: "", noteTitle: "Fix the roof", due: TODAY }),
        task({ lineIndex: null, rawLine: "", noteTitle: "Nobody dated this" }),
      ],
      TODAY,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.noteTitle).toBe("Fix the roof");
  });

  it("orders the day the way the Tasks pane does: earliest first", () => {
    const rows = todaysTasks(
      [
        task({ noteId: "b", rawLine: "- [ ] today", due: TODAY }),
        task({ noteId: "a", rawLine: "- [ ] old", due: "2026-11-20" }),
      ],
      TODAY,
    );
    expect(rows.map((row) => row.rawLine)).toEqual(["- [ ] old", "- [ ] today"]);
  });
});
