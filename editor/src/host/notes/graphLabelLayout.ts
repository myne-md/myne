// Which graph labels actually get painted, as a pure module.
//
// At fit zoom every visible node used to draw its title at once, so a large,
// densely linked vault read as a wall of overlapping text rather than a graph.
// A label is chosen only if it does not collide with one already accepted and
// does not sit on another node's centre; the rest wait for a zoom or a hover
// that gives them room.
//
// No React, canvas or i18n here: this is a placement decision, and asserting it
// directly is cheaper than inferring it from what a frame happened to paint.

/** A label's box in layout (graph) coordinates. */
export interface GraphLabelBox {
  id: string; // the node id, used for the label's own obstacle exemption
  left: number;
  top: number;
  right: number;
  bottom: number;
  priority: number; // lower wins: hovered < neighbour < high degree < low degree
}

/** A node centre a label must not cover. */
export interface GraphLabelObstacle {
  id: string;
  x: number;
  y: number;
}

export interface GraphLabelSelection {
  maxLabels: number;
  /** Space kept between two accepted labels and around an obstacle centre. */
  gap?: number;
  obstacles?: readonly GraphLabelObstacle[];
}

/** Default breathing room, in graph units, between accepted labels and around a
 *  node centre. */
const DEFAULT_GAP = 2;

/**
 * Compare two ids by code unit. Deliberately not `localeCompare`: that collates
 * by language and would make the same frame pick different labels on two
 * machines, which is the one thing a per-frame decision must not do.
 */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The first index whose `x` is at least `value`. */
function firstAtLeast(obstacles: readonly GraphLabelObstacle[], value: number): number {
  let lo = 0;
  let hi = obstacles.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (obstacles[mid].x < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The first index whose `x` is greater than `value`. */
function firstAbove(obstacles: readonly GraphLabelObstacle[], value: number): number {
  let lo = 0;
  let hi = obstacles.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (obstacles[mid].x <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Choose the labels worth drawing, returning the accepted ids.
 *
 * Candidates are considered in priority order (then id, so ties are
 * deterministic) and accepted greedily when the box clears everything already
 * accepted. A frame therefore always picks the same set from the same input,
 * and the hovered label can never be the one that loses.
 *
 * Obstacles are node CENTRES, not radii: a plate may sit beside a disc, it may
 * not cover the middle of one. The obstacle list is sorted by `x` once and
 * binary-searched per candidate, so the cost is the labels in play rather than
 * the whole visible graph.
 */
export function selectGraphLabels(
  labels: readonly GraphLabelBox[],
  selection: GraphLabelSelection,
): Set<string> {
  const gap = selection.gap ?? DEFAULT_GAP;
  const maxLabels = Math.max(0, Math.floor(selection.maxLabels));
  const accepted: GraphLabelBox[] = [];

  // `sort` is stable, so equal priorities keep their input order until the id
  // tie-break decides; both keys are total, so the result does not depend on it.
  const ordered = [...labels].sort(
    (a, b) => a.priority - b.priority || compareIds(a.id, b.id),
  );

  // Sorted once per call: the binary search below is only cheap because of it.
  const obstacles = [...(selection.obstacles ?? [])].sort((a, b) => a.x - b.x);

  for (const label of ordered) {
    if (accepted.length >= maxLabels) break;
    let clear = true;
    for (const other of accepted) {
      if (
        label.left < other.right + gap &&
        other.left < label.right + gap &&
        label.top < other.bottom + gap &&
        other.top < label.bottom + gap
      ) {
        clear = false;
        break;
      }
    }
    if (!clear) continue;

    // Only the obstacles inside this label's x-range can land inside its box.
    const from = firstAtLeast(obstacles, label.left - gap);
    const to = firstAbove(obstacles, label.right + gap);
    for (let i = from; i < to; i++) {
      const obstacle = obstacles[i];
      if (obstacle.id === label.id) continue;
      if (
        obstacle.y >= label.top - gap &&
        obstacle.y <= label.bottom + gap
      ) {
        clear = false;
        break;
      }
    }
    if (!clear) continue;

    accepted.push(label);
  }

  return new Set(accepted.map((label) => label.id));
}
