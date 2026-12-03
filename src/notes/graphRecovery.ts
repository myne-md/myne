// The one automatic graph rebuild, as a pure decision.
//
// # Why this is a module rather than two lines in the component
//
// The rule arrived as an inline expression in `GraphView.tsx` —
// `prematureRef.current = m.nodes.length > 0 && m.edges.length === 0` and the
// effect guard `if (!stale || !prematureRef.current || autoRebuiltRef.current)
// return;` — and the spec that was supposed to pin it defined its OWN copy of
// both predicates instead of importing them. A spec that restates a rule tests
// the restatement: delete the rule from the component, or widen it back into
// "rebuild whenever the index changes" (which SYNC-14 refused), and the suite
// stays green. That is the whole reason these two functions live here.
//
// # The failure they encode
//
// Nodes come from the sidebar's note cache; edges come from the vault INDEX,
// which `vaultIndices.ts` fills by sweeping every stale note on unlock. A graph
// tab restored into that window builds against a half-filled index and gets
// every note and none of its connections — a field of grey dots with no edges.
// It then stayed wrong, because the build effect deliberately does not depend on
// the note cache (SYNC-14: an ordinary edit must not re-scatter a laid-out
// graph), so nothing rebuilt and `stale` only lit the Refresh button.

/** Whether a finished build's shape is the premature signature: nodes, no links.
 *
 *  An edgeless vault is indistinguishable from a premature build by this
 *  predicate alone, which is what the one-attempt bound in
 *  [`shouldAutoRebuild`] exists for. An EMPTY vault is distinguishable: no nodes
 *  means there was nothing to build, and retrying it would be a rebuild loop on
 *  the one surface that has nothing to show. */
export function isPrematureBuild(nodes: number, edges: number): boolean {
  return nodes > 0 && edges === 0;
}

/** Whether the one automatic recovery should fire.
 *
 *  `stale` is the index having moved since the layout was built, `premature` is
 *  [`isPrematureBuild`]'s answer for that build, and `alreadyRebuilt` is whether
 *  this mount has spent its attempt. Deliberately NOT a general "rebuild when the
 *  index changes": that is what SYNC-14 refused. */
export function shouldAutoRebuild(o: {
  stale: boolean;
  premature: boolean;
  alreadyRebuilt: boolean;
}): boolean {
  return o.stale && o.premature && !o.alreadyRebuilt;
}
