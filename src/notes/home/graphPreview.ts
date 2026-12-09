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

import { useEffect, useMemo, useRef, useState } from "react";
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

/**
 * One MODEL per vault generation, and the colour layer built on top of it.
 *
 * Two caches, not one, because the two inputs change on different events: the
 * model changes when the index moves (an edit), the colours change when the rules
 * change (a preference). One cache keyed on the nonce alone served the previous
 * palette after a rule edit, which is a board that lies about the colours the
 * graph pane is showing.
 */
const models = new Map<number, { model: NonNullable<GraphOverlay["model"]>; tags: readonly GraphTag[] }>();
const stages = new Map<string, GraphStage>();

/** Drop every memo here: the model carries note titles, folders and tag names,
 *  all plaintext-derived, and none of it may outlive the vault that produced it.
 *  Called from `clearVaultMetadataMemos`, which every vault-leaving path runs. */
export function forgetHomeGraphStages(): void {
  models.clear();
  stages.clear();
}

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
  // `?? []` because a host that answers without the field (a story fixture, an
  // older build) is a vault with no authored rules, not a crash.
  const rulesKey = useMemo(() => JSON.stringify(prefs.color_groups ?? []), [prefs.color_groups]);
  const stageKey = `${nonce}|${rulesKey}`;
  const [stage, setStage] = useState<GraphStage | null>(() => stages.get(stageKey) ?? null);
  // The latest committed stage, so the effect can tell "first load" (nothing
  // to show yet, load immediately) from "next generation" (keep the current
  // picture up and wait for quiet).
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const loadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const hit = stages.get(stageKey);
    if (hit !== undefined) {
      if (loadTimerRef.current !== null) {
        clearTimeout(loadTimerRef.current);
        loadTimerRef.current = null;
      }
      setStage(hit);
      return;
    }
    let cancelled = false;
    const load = () => {
      void (async () => {
        const loaded = await Promise.all([
          modelFor(nonce, notes),
          tagTree().then(
            (tree) => tree,
            () => [],
          ),
        ]);
        const [model, tags] = loaded;
        if (cancelled) return;
        const graphTags: GraphTag[] = tags.map((tag) => ({
          key: tag.key,
          display: tag.display,
          subtreeCount: tag.subtreeCount,
        }));
        const rules = JSON.parse(rulesKey) as NonNullable<typeof prefs.color_groups>;
        const liveIds = new Set(notes.map((note) => note.noteUuid));
        // The same set the graph pane asks for: every tag the enabled rules name,
        // plus every tag when the derived default grouping is what paints.
        const wanted = new Set([
          ...collectRuleTags(rules),
          ...(rules.length === 0 ? graphTags.map((tag) => tag.key) : []),
        ]);
        const members = await tagMemberships([...wanted], liveIds);
        if (cancelled) return;
        const overlay = buildGraphOverlay({
          model,
          colorGroups: rules,
          tags: graphTags,
          members,
          folderById: new Map(notes.map((note) => [note.noteUuid, note.folder])),
          // The board draws the whole vault, tag hubs included: that is the picture
          // the graph pane opens on.
          wholeVault: true,
        });
        if (overlay.model === null) return;
        const built: GraphStage = { model: overlay.model, colors: overlay.colors };
        // Same rule as the model above: the current stage only.
        stages.clear();
        stages.set(stageKey, built);
        setStage(built);
      })().catch(() => {
        // A host that cannot answer leaves the widget empty; it never rejects into
        // the console of a surface the person is looking at.
        if (!cancelled) setStage(null);
      });
    };
    if (stageRef.current === null) {
      // First load: nothing to keep on screen, so fetching immediately is what
      // avoids a pointless empty frame.
      load();
    } else {
      // A later generation keeps the CURRENT stage visible while the vault is
      // still changing. Every nonce bump (a note write during an import) resets
      // this timer instead of starting a build, so one burst costs one load.
      if (loadTimerRef.current !== null) clearTimeout(loadTimerRef.current);
      loadTimerRef.current = setTimeout(() => {
        loadTimerRef.current = null;
        load();
      }, 900);
    }
    return () => {
      cancelled = true;
      if (loadTimerRef.current !== null) {
        clearTimeout(loadTimerRef.current);
        loadTimerRef.current = null;
      }
    };
  }, [nonce, notes, rulesKey, stageKey]);

  return stage;
}

/** The index dump for this vault generation, or the one already read.
 *
 *  **One entry, replaced.** The nonce advances on every note mutation, so a map
 *  keyed on it would retain a complete plaintext graph per edit for the life of the
 *  session: the memo is the CURRENT answer, not a history of them. */
async function modelFor(
  nonce: number,
  notes: readonly { noteUuid: string }[],
): Promise<NonNullable<GraphOverlay["model"]>> {
  const hit = models.get(nonce);
  if (hit !== undefined) return hit.model;
  const model = await loadWholeVaultGraph(notes as never);
  models.clear();
  models.set(nonce, { model, tags: [] });
  return model;
}
