// The one predicate behind `openSettledGraphPane`'s "the graph has built" wait.
//
// Separate from `flows.ts` so it can be unit-tested without a driver: this is
// the part of that wait that has a right answer, and it has already been wrong
// once in a way that cost three CI runs.
//
// # Why "advanced at least once" and not "is 1"
//
// `data-layout-nonce` counts COMPLETED builds on this mount, so "1" is only the
// settled value when the pane mounts with the note set already in hand. That is
// true of the manual open (`graph.show` long after boot) and false of the pane
// that comes back with the RESTORED workspace on a lock → re-unlock: it mounts
// during the unlock, before the reconcile has filled the note-metadata index, so
// it builds once against an empty note set (nonce 1) and once more when the
// cache lands (nonce 2).
//
// gc2 asserted `=== "1"` after `lockAndReunlock`, which by then is 2, so the
// probe polled a static value for its full 15 s and reported "the graph did not
// build" about a graph that had built twice. The value is what the wait is
// about, so any nonce ≥ 1 is a built model; a spec that additionally cares about
// NOT re-laying-out reads the value again after it has acted, which is where
// that claim belongs (`gc1`, `gp2`).
export function graphBuildSettled(raw: string | null): boolean {
  if (raw === null) return false;
  const nonce = Number(raw);
  return Number.isFinite(nonce) && nonce >= 1;
}
