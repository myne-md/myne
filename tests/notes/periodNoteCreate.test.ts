// SPDX-License-Identifier: AGPL-3.0-only
//
// The period-note create rule (myne#82): a template that does not resolve opens a
// blank note instead of failing the command. The trigger is real: `periodic_notes
// ["weekly.template"]` can hold a value that is not a note id at all, because a
// run that could not reach the weekly template wrote a line of its body into the
// pointer instead.
import { beforeEach, describe, expect, it, vi } from "vitest";

const createNoteFromTemplate = vi.fn();
const createBlankNamedNote = vi.fn();

vi.mock("../../src/notes/newNoteFromTemplate", () => ({
  createNoteFromTemplate: (...args: unknown[]) => createNoteFromTemplate(...args),
  createBlankNamedNote: (...args: unknown[]) => createBlankNamedNote(...args),
}));

import { createPeriodNote } from "../../src/notes/periodNoteCreate";

const TEMPLATE = "0198c0de-0000-7000-8000-0000000000e1";
const args = {
  dateTitle: "2026-W49",
  folder: "Weekly/",
  now: new Date(2026, 11, 1, 9, 0),
  range: { start: new Date(2026, 10, 30), end: new Date(2026, 11, 6) },
};

describe("createPeriodNote", () => {
  beforeEach(() => {
    createNoteFromTemplate.mockReset();
    createBlankNamedNote.mockReset();
    createBlankNamedNote.mockResolvedValue("blank-id");
  });

  it("creates from the template when one is set and usable", async () => {
    createNoteFromTemplate.mockResolvedValue("from-template");
    const out = await createPeriodNote({
      ...args,
      settings: { folder: "Weekly/", format: null, template: TEMPLATE },
    });
    expect(out).toEqual({ id: "from-template", templateMissing: false });
    expect(createNoteFromTemplate).toHaveBeenCalledWith(
      TEMPLATE,
      args.dateTitle,
      args.folder,
      args.now,
      args.range,
    );
    expect(createBlankNamedNote).not.toHaveBeenCalled();
  });

  it("creates a blank note when no template is set", async () => {
    const out = await createPeriodNote({
      ...args,
      settings: { folder: "Weekly/", format: null, template: null },
    });
    expect(out).toEqual({ id: "blank-id", templateMissing: false });
    expect(createNoteFromTemplate).not.toHaveBeenCalled();
  });

  it("falls back to a blank note and says so when the template does not resolve", async () => {
    // A pointer another device trashed, or one written by the bug.
    createNoteFromTemplate.mockRejectedValue(new Error("note not found"));
    const out = await createPeriodNote({
      ...args,
      settings: { folder: "Weekly/", format: null, template: TEMPLATE },
    });
    expect(out).toEqual({ id: "blank-id", templateMissing: true });
    expect(createBlankNamedNote).toHaveBeenCalledWith(args.dateTitle, args.folder);
  });
});
