// @vitest-environment jsdom
//
// The mobile graph tab debounces a MODEL adoption behind ~900 ms of quiet
// (`mobile/src/components/WikiGraph.tsx`). This client rebuilds its model on
// every save, so adopting each one tears the canvas down and re-runs the layout
// per keystroke's write; the debounce makes a bulk generation one warm-started
// settle instead.
//
// The gap this spec fills is the WINDOW, not the canvas. Nothing drove the timer:
// two content changes inside it must adopt exactly ONE model, and the model
// adopted must be the newest one — the timer closes over refs for precisely that
// reason, and a test that only mounted the tab would pass with either behaviour.
//
// The canvas and the vault.graph plumbing are stubbed at their seams: what is
// under test is which model the tab hands over and how many times.

import i18n from "@myne/i18n";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import type { GraphModel } from "@myne/editor/host/notes/graphModel";

/** The models the canvas was handed, in order, as node ids — the adoption
 *  ledger. Consecutive repeats are folded: the canvas re-renders for reasons that
 *  are not adoption (`WikiGraph`'s own state), and what this spec counts is how
 *  many times the MODEL it draws changed. */
const h = vi.hoisted(() => ({ adopted: [] as string[] }));

vi.mock("@myne/editor/host/notes/GraphCanvas", () => ({
  default: ({ model }: { model: GraphModel }) => {
    const ids = model.nodes.map((n) => n.id).join(",");
    if (h.adopted[h.adopted.length - 1] !== ids) h.adopted.push(ids);
    return null;
  },
}));

// The hydration gate and the unmount flush are the persistence layer's subject
// (`graph-layout-persist.test.ts`); here they only have to resolve.
vi.mock("../src/lib/graph-layout-persist", () => ({
  ensureGraphLayoutHydrated: async () => true,
  scheduleGraphLayoutFlush: () => {},
  flushGraphLayoutNow: async () => {},
}));

vi.mock("../src/lib/use-prefs", () => ({
  usePrefs: () => ({ prefs: { color_groups: [] } }),
}));

import { WikiGraph } from "../src/components/WikiGraph";

const modelOf = (...ids: string[]): GraphModel => ({
  nodes: ids.map((id) => ({ id, title: id })),
  edges: ids.slice(1).map((id, i) => ({ source: ids[i]!, target: id, weight: 1 })),
});

const FIRST = modelOf("a1", "b1");
const SECOND = modelOf("a2", "b2", "c2");
const THIRD = modelOf("a3", "b3", "c3", "d3");

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  vi.useFakeTimers();
  h.adopted.length = 0;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Let the hydration promise resolve and React commit the canvas mount. */
const settle = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
};

describe("the mobile graph tab's model adoption", () => {
  it("adopts the LATEST model once when two arrive inside 900 ms", async () => {
    const { rerender } = render(
      <WikiGraph model={FIRST} onOpen={() => {}} />,
    );
    await settle();
    expect(h.adopted).toEqual(["a1,b1"]);

    // Two content changes inside the quiet window: a bulk generation writing
    // notes a few hundred milliseconds apart.
    rerender(<WikiGraph model={SECOND} onOpen={() => {}} />);
    rerender(<WikiGraph model={THIRD} onOpen={() => {}} />);
    await settle();
    // Nothing adopted yet: the tab keeps drawing the model it has.
    expect(h.adopted).toEqual(["a1,b1"]);

    // Inside the window, still nothing — 899 ms is not quiet yet.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(899);
    });
    expect(h.adopted).toEqual(["a1,b1"]);

    // At 900 ms: one adoption, of the NEWEST model, not the one that scheduled
    // the timer.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    await settle();
    expect(h.adopted).toEqual(["a1,b1", "a3,b3,c3,d3"]);
  });
});
