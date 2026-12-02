// The home board's graph preview: the REAL graph, at full vault size, with the
// graph screen's colours.
//
// ── What this replaced ─────────────────────────────────────────────────────
// A hand-rolled 26-node sample with its own force layout. It was cheap, and it
// was wrong: the owner read it as "a tiny meaningless snapshot" (2026-12-02) - six
// dots on a black field, no colour, no relation to the vault. The honest answer is
// not a better sample, it is the same picture the graph pane draws, at a smaller
// size and with no controls.
//
// ── Why it is still cheap ──────────────────────────────────────────────────
// Every expensive half is borrowed: the model is the same O(E) index dump the
// graph pane reads, the colours are `buildGraphOverlay` (the shared, pure function
// both clients use), and the layout runs in the graph's own worker. What this file
// adds is one cache keyed on the index nonce, so re-entering home does not re-read
// the index, and a `null` until the first build resolves.

import { useEffect, useMemo, useState } from "react";
import { buildGraphOverlay, type GraphOverlay, type GraphTag } from "../graphOverlay";
import { collectRuleTags } from "../graphColorGroups";
import { loadWholeVaultGraph } from "../graphAdapter";
import { byTag, tagTree } from "../vaultIndices";
import { useIndexNonce } from "../indexNonce";
import { useLiveResolverNotes } from "../resolverNotes";
import { usePrefs } from "../../hooks/usePrefs";

/** The model plus its colours: the two things the canvas paints from. */
export interface GraphStage {
  model: NonNullable<GraphOverlay["model"]>;
  colors: GraphOverlay["colors"];
}

/** One stage per vault generation; see the header comment. */
const cache = new Map<number, GraphStage>();

/**
 * The tag memberships the colour overlay asks for.
 *
 * The graph pane does exactly this and keeps the tags in state for its panel; the
 * board only needs the map, so it asks for the same set - the tags the enabled
 * rules name, plus every tag when the default grouping is derived - and nothing
 * else.
 */
async function tagMemberships(
  keys: readonly string[],
  liveIds: ReadonlySet<string>,
): Promise<Map<string, Set<string>>> {
  const answers = await Promise.all(
    keys.map((key) =>
      byTag(key, liveIds).then(
        (ids) => [key, new Set(ids)] as const,
        // One unavailable tag must not blank the palette.
        () => [key, new Set<string>()] as const,
      ),
    ),
  );
  return new Map(answers);
}

/**
 * Build the board's stage for this vault, or answer the cached one.
 *
 * A failed read answers `null` and the widget says nothing: a preview that cannot
 * draw is not a place to report a host error.
 */
export function useGraphStage(): GraphStage | null {
  const nonce = useIndexNonce();
  const notes = useLiveResolverNotes();
  const { prefs } = usePrefs();
  const colorRules = prefs.color_groups;
  const [stage, setStage] = useState<GraphStage | null>(() => cache.get(nonce) ?? null);

  // Content, not identity: a prefs reload replaces the array wholesale.
  // `?? []` because a host that answers without the field (a story fixture, an
  // older build) is a vault with no authored rules, not a crash.
  const rulesKey = useMemo(() => JSON.stringify(colorRules ?? []), [colorRules]);

  useEffect(() => {
    const hit = cache.get(nonce);
    if (hit !== undefined) {
      setStage(hit);
      return;
    }
    let cancelled = false;
    setStage(null);
    void (async () => {
      const [model, tags] = await Promise.all([
        loadWholeVaultGraph(notes),
        // The tag tree only matters for the DERIVED default grouping; a vault with
        // authored rules still gets the tree, because the panel's count uses it.
        tagTree().then(
          (tree) => tree,
          () => [],
        ),
      ]);
      if (cancelled) return;
      const graphTags: GraphTag[] = tags.map((tag) => ({
        key: tag.key,
        display: tag.display,
        subtreeCount: tag.subtreeCount,
      }));
      const liveIds = new Set(notes.map((note) => note.noteUuid));
      const parsedRules = JSON.parse(rulesKey) as typeof colorRules;
      // The same set the graph pane asks for: every tag the enabled rules name,
      // plus every tag when the derived default grouping is what paints.
      const wanted = new Set([
        ...collectRuleTags(parsedRules),
        ...(parsedRules.length === 0 ? graphTags.map((tag) => tag.key) : []),
      ]);
      const members = await tagMemberships([...wanted], liveIds);
      if (cancelled) return;
      const overlay = buildGraphOverlay({
        model,
        colorGroups: parsedRules,
        tags: graphTags,
        members,
        folderById: new Map(notes.map((note) => [note.noteUuid, note.folder])),
        // The board draws the whole vault, tag hubs included: that is the picture
        // the graph pane opens on.
        wholeVault: true,
      });
      if (overlay.model === null) return;
      const built: GraphStage = { model: overlay.model, colors: overlay.colors };
      cache.set(nonce, built);
      setStage(built);
    })().catch(() => {
      // A host that cannot answer leaves the widget empty; it never rejects into
      // the console of a surface the person is looking at.
      if (!cancelled) setStage(null);
    });
    return () => {
      cancelled = true;
    };
  }, [nonce, notes, rulesKey]);

  return stage;
}
