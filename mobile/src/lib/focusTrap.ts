// One Tab cycle, for every modal surface in this client.
//
// A surface that claims `aria-modal` owes the keyboard the other half of that
// claim: Tab must not walk out of the card into the panel behind the scrim. Three
// surfaces needed exactly that (`Sheet`, `ListDrawer`, and the history drawer's
// card), and the first two had written the same fifteen lines each, which
// `check-duplication` reported as a clone the day the second copy landed. The rule
// is one function because it is one rule.
//
// `user-select`-style scoping is not the model here: this reads WHICH element takes
// focus, so it belongs in a module rather than in each card's `onKeyDown`.

import type { KeyboardEvent as ReactKeyboardEvent } from "react";

/** What Tab may land on inside a modal. Disabled controls and negative tabindexes
 *  are out, because a Tab that stops on a dead control is worse than a Tab that
 *  skips it. */
export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Wrap Tab within `root`: last-to-first forward, first-to-last backward, and a
 * focus that starts outside the card is pulled in.
 *
 * Returns `true` when it moved focus, so a caller can tell "the trap handled this
 * key" from "Tab was ours to ignore".
 */
export function cycleFocusWithin(
  root: HTMLElement | null,
  event: Pick<ReactKeyboardEvent<HTMLElement>, "key" | "shiftKey" | "preventDefault">,
): boolean {
  if (event.key !== "Tab") return false;
  const focusables = root?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? [];
  if (root === null || focusables.length === 0) {
    event.preventDefault();
    return true;
  }
  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active = document.activeElement as HTMLElement | null;
  const outside = active === null || !root.contains(active);
  if (event.shiftKey && (active === first || outside)) {
    event.preventDefault();
    last.focus();
    return true;
  }
  if (!event.shiftKey && (active === last || outside)) {
    event.preventDefault();
    first.focus();
    return true;
  }
  return false;
}

/**
 * Whether a keydown came from a text field the user is typing in.
 *
 * Escape is the case that needs it: a field's own Escape cancels the edit, and a
 * modal that also dismissed itself on the same key closed the whole sheet instead
 * of the field (caught by `tests/flow-logic/sync/devices.flow.ts`, where renaming a
 * device and pressing Escape dismissed the Sync hub).
 */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable;
}
