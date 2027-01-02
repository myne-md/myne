// The metadata-first mobile boot path (myne-md/myne#184).
//
// **Why this is a SOURCE test rather than a mounted one.** `EditorFlow` owns the
// whole editor surface; mounting it in Vitest means standing up the stage
// machine, the prefs mirror, the sync loop and the CodeMirror engine. The facts
// pinned here are the ones no compiler checks: which IPC reads the warm boot
// makes, that it does not read every body, and that no sparse corpus substitutes
// an empty body for an unread note. The tracker's own semantics are behavioural
// in `index-delta.test.ts`; the body readers' are in `notesFunnel.test.ts`.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const editorFlow: string = readFileSync(
  fileURLToPath(new URL("../src/app/flows/EditorFlow.tsx", import.meta.url)),
  "utf8",
);

/** The body of one `useCallback`/function, from its declaration to the next
 *  top-level comment or hook boundary. Source assertions below are scoped to a
 *  region so a matching string elsewhere in the file cannot satisfy them. */
function region(start: string, end: string): string {
  const from = editorFlow.indexOf(start);
  expect(from, `missing region start: ${start}`).toBeGreaterThanOrEqual(0);
  const to = editorFlow.indexOf(end, from + start.length);
  expect(to, `missing region end: ${end}`).toBeGreaterThan(from);
  return editorFlow.slice(from, to);
}

describe("metadata-first boot reads metadata, not bodies", () => {
  const loadMeta = region("const loadMeta = useCallback", "\n  // Surgical vs whole-vault");

  it("calls noteList, hydrate, vaultIndicesNotes and the edge dump", () => {
    const calls = [
      "await noteList()",
      "await hydrateVaultIndicesOnce()",
      "await vaultIndicesNotes()",
      "await vaultIndicesAllEdges()",
    ].map((needle) => loadMeta.indexOf(needle));
    expect(calls.every((at) => at >= 0)).toBe(true);
    expect([...calls].sort((a, b) => a - b)).toEqual(calls);
  });

  it("falls back to cold when hydrate fails or a non-empty vault has no rows", () => {
    expect(loadMeta).toContain("if (stale === null) return null;");
    expect(loadMeta).toContain("if (ids.length > 0 && rows.length === 0) return null;");
    // No body read belongs in the metadata phase.
    expect(loadMeta).not.toContain("noteReadBatch");
  });

  it("warm boot reads only a small stale set before paint, then seeds known ids", () => {
    const boot = region("const booted = useRef(false);", "// SYNC-37:");
    expect(boot).toContain("meta.stale.length > 0 && meta.stale.length <= 32");
    expect(boot).toContain("await ensureBodies(meta.stale)");
    expect(boot).toContain("indicesDelta.seedKnown(meta.ids)");
    expect(boot).toContain("seedIndexTrackerFromHydration(indicesDelta, corpus, meta.stale)");
    // A warm boot must not fall through to the full body read when the stale
    // set is empty or large: the list is painted from summaries either way.
    expect(boot).not.toContain("noteReadBatch(meta.ids)");
    expect(boot).toContain("startStaleCatchup(meta.stale)");
    expect(boot).not.toContain("void ensureBodies(meta.stale)");
  });

  it("slices the large stale catch-up", () => {
    const catchup = region("const startStaleCatchup = useCallback", "\n  // Every exit seam levels");
    expect(catchup).toContain("runSlicedCatchup({");
    expect(catchup).toContain("await ensureBodies(sliceIds)");
    expect(catchup).toContain("applyPendingIndices(corpus, () => token.cancelled)");

    const sweep = region(
      "const t = window.setTimeout(() => {\n      const tracker = indicesDelta;",
      "}, [resolverNotes, bodies, indicesDelta, indicesHydration, editing?.id, indexCorpusItem]);",
    );
    expect(sweep).toContain("const corpus = indexCorpus();");
    expect(sweep).toContain("await refreshIndexReaders");
  });

  it("builds the warm list from the summaries, with a placeholder for a new note", () => {
    const boot = region("const booted = useRef(false);", "// SYNC-37:");
    expect(boot).toContain("const summary = meta.summaries.get(id);");
    expect(boot).toContain('title: summary.title || i18n.t("common.untitlednote")');
    expect(boot).toContain("setNotes(entries);");
  });
});

describe("no sparse corpus enters an index", () => {
  it("filters every body corpus to loaded ids and never substitutes an empty body", () => {
    // The sweep, the leveller and the search seed are the three corpora built
    // from `bodies`. A `?? ""` in any of them re-indexes an unread note as
    // empty, which is the data loss this whole slice has to avoid.
    for (const [start, end] of [
      ["const indexCorpus = useCallback", "\n  const yieldTurn = useCallback"],
      ["const t = window.setTimeout(() => {\n      const tracker = searchDelta;", "\n      const { changed, removed } = tracker.diff(corpus);"],
    ] as const) {
      const corpus = region(start, end);
      expect(corpus).toContain(".filter((n) => bodies.has(");
      expect(corpus).not.toContain('bodies.get(n.id) ?? ""');
      expect(corpus).not.toContain('bodies.get(n.noteUuid) ?? ""');
    }
    const sweep = region(
      "const t = window.setTimeout(() => {\n      const tracker = indicesDelta;",
      "\n      const { changed, removed } = tracker.diff(corpus);",
    );
    expect(sweep).toContain("const corpus = indexCorpus();");
  });
});
