// A one-shot hand-off into the chat composer (myne-md/myne#1074).
//
// ── Why a seed and not a send ───────────────────────────────────────────────
// The home surface's chat bar is a place to start typing, not a thing that sends
// on your behalf. The composer owns the gates that decide what may leave this
// machine: which provider, which scope, and whether the opt-in is even on. A
// widget that called `sendChatMessage` directly would be a second path around
// exactly those. So the bar hands over TEXT and the composer keeps the decision.
//
// ── Why a module and not a prop ─────────────────────────────────────────────
// The bar and the composer are in different trees (the home item versus the agent
// item, possibly in different panes), so there is no props path between them. A
// module-level one-shot is the smallest thing that crosses that gap, and it is
// deliberately one-shot: `takeComposerSeed` clears on read, so revisiting the
// agent surface never resurrects a prompt the user already sent or abandoned.

let pending: string | null = null;
const listeners = new Set<() => void>();

/** Leave text for the composer. Overwrites any earlier seed. */
export function seedComposer(text: string): void {
  pending = text === "" ? null : text;
  // A mounted composer takes it now. Waiting for the next mount meant a seed
  // written while the agent pane was already open sat in this module for the
  // rest of the session: user text, in a process global, with no live owner.
  if (pending !== null) for (const listener of listeners) listener();
}

/** The pending seed, consumed. `null` when there is nothing waiting. */
export function takeComposerSeed(): string | null {
  const text = pending;
  pending = null;
  return text;
}

/** Watch for a seed. Returns the unsubscribe. */
export function subscribeComposerSeed(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Drop a seed nothing consumed. Called on every path that leaves a vault. */
export function clearComposerSeed(): void {
  pending = null;
}
