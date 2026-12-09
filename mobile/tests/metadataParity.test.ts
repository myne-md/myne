// The metadata-first list must say exactly what the body-derived list said.
// myne-md/myne#184 acceptance: the tag tree, graph and lifecycle flags are
// identical to the body-derived output on a fixture vault, including the
// trashed / archived / template / conflict cases. This drives the real
// extractor and the real summary adapters over the same bodies, so a divergence
// in either reader fails here rather than on a device.

import { describe, expect, it } from "vitest";
import { frontmatterBody, readNoteFlags, readNoteFolder, noteFlagsFromSummary } from "../src/lib/note-organize";
import { deriveTitleSnippet } from "../src/lib/note-title";
import { readUpdatedFromFmBody } from "../src/dialect/surgery";
import { buildTagIndex, buildTagIndexFromSummaries } from "../src/lib/tags";
import { clientEdges } from "../src/lib/backend-graph";
import { extractRecord } from "../src/lib/indices-extract";
import type { VaultNoteSummary } from "../src/lib/vault-indices";

const NOTES: Record<string, string> = {
  plain: `---\ntitle: Plain note\nfolder: Work/\nupdated: 2026-12-01T10:00:00Z\n---\n\n# Plain note\n\nBody with a [[Archive me]] link and #inline-tag.\n`,
  trashed: `---\ntitle: Trashed note\ntrashed: 2026-12-02T09:30:00Z\n---\n\n# Trashed\n\nOld text.\n`,
  archived: `---\ntitle: Archived note\narchived: 2026-12-02T09:35:00Z\n---\n\n# Archived\n\nParked.\n`,
  template: `---\ntitle: Meeting template\ntemplate: true\n---\n\n# {{title}}\n\n## Agenda\n- \n`,
  conflict: `---\ntitle: Conflict copy\nconflict: true\nconflict_of: plain\nupdated: 2026-12-03T08:00:00Z\n---\n\n# Conflict copy\n\nBoth sides.\n`,
  event: `---\ntitle: Standup\nkind: event\nupdated: 2026-12-04T07:15:00Z\n---\n\n# Standup\n`,
  tagged: `---\ntitle: Tagged note\nfolder: Areas/Health/\ntags: [kitap, area/project]\nupdated: 2026-12-05T11:45:00Z\n---\n\n# Tagged note\n\n#günlük and #area/project again, with [[Plain note]] and ![[Drawing 1]].\n`,
  source: `---\ntitle: Bookmark\nsource: https://example.com/a\n---\n\n# Bookmark\n`,
};

function corpus() {
  const ids = Object.keys(NOTES);
  const bodies = new Map(ids.map((id) => [id, NOTES[id]]));
  const notes = ids.map((id) => {
    const { title, snippet } = deriveTitleSnippet(NOTES[id]);
    return { id, title, snippet };
  });
  const records = new Map(
    ids.map((id) => {
      const entry = notes.find((n) => n.id === id)!;
      return [id, extractRecord(id, entry.title, readNoteFolder(NOTES[id]), NOTES[id])];
    }),
  );
  const summaries = new Map<string, VaultNoteSummary>(
    ids.map((id) => {
      const record = records.get(id)!;
      return [
        id,
        {
          noteId: id,
          title: record.title,
          folder: record.folder,
          live: record.live,
          trashed: record.flags.trashed,
          deleted: record.flags.deleted,
          archived: record.flags.archived,
          template: record.template,
          folderIndex: record.flags.folderIndex,
          conflict: record.flags.conflict,
          conflictOf: record.flags.conflictOf,
          hasSource: record.flags.hasSource,
          kind: record.flags.kind,
          done: record.flags.done,
          updated: record.flags.updated,
          tags: record.tags,
        },
      ];
    }),
  );
  return { ids, bodies, notes, records, summaries };
}

describe("summary-derived list vs body-derived list", () => {
  it("carries the same lifecycle flags and updated stamp", () => {
    const { ids, bodies, summaries } = corpus();
    for (const id of ids) {
      const bodyFlags = readNoteFlags(bodies.get(id)!);
      const summary = summaries.get(id)!;
      expect(noteFlagsFromSummary(summary)).toEqual(bodyFlags);
      const iso = readUpdatedFromFmBody(frontmatterBody(bodies.get(id)!));
      expect(summary.updated).toBe(iso === null ? null : Date.parse(iso));
    }
  });

  it("carries the same folder", () => {
    const { ids, bodies, summaries } = corpus();
    for (const id of ids) {
      expect(summaries.get(id)!.folder).toBe(readNoteFolder(bodies.get(id)!));
    }
  });

  it("builds the identical tag index", () => {
    const { notes, bodies, summaries } = corpus();
    const fromBodies = buildTagIndex(notes, bodies);
    const fromSummaries = buildTagIndexFromSummaries(
      notes,
      new Map([...summaries].map(([id, s]) => [id, s.tags])),
    );
    expect(fromSummaries).toEqual(fromBodies);
  });

  it("extracts the identical wikilink edges", () => {
    const { ids, bodies, notes, records } = corpus();
    const resolver = notes.map((n) => ({ noteUuid: n.id, title: n.title, folder: null, folderIndex: false }));
    const fromBodies = new Map(clientEdges(resolver, bodies));
    for (const id of ids) {
      expect(fromBodies.get(id) ?? []).toEqual(records.get(id)!.wikilinks);
    }
  });

  it("keeps the display markers the fixture spells", () => {
    const { summaries } = corpus();
    expect(summaries.get("trashed")!.trashed).toBe("2026-12-02T09:30:00Z");
    expect(summaries.get("archived")!.archived).toBe("2026-12-02T09:35:00Z");
    expect(summaries.get("template")!.template).toBe(true);
    expect(summaries.get("conflict")!.conflict).toBe(true);
    expect(summaries.get("conflict")!.conflictOf).toBe("plain");
    expect(summaries.get("event")!.kind).toBe("event");
    expect(summaries.get("source")!.hasSource).toBe(true);
  });
});
