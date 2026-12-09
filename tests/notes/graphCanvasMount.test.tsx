// @vitest-environment jsdom
//
// The graph CANVAS mounts and runs its `[model]` effect (myne-md/myne#727).
//
// This spec exists for one specific defect, and the defect is why it has to
// stub a 2D context rather than just render the component.
//
// The canvas's whole setup, the simulation, the pointer handlers, the camera,
// the theme observer, lives in ONE `useEffect`. jsdom's
// `HTMLCanvasElement.getContext("2d")` returns `null`, and that effect RETURNS
// EARLY on a null context, so a plain `render(<GraphCanvas/>)` never executes a
// line of it. Every test that mounts this component without a context stub is
// therefore asserting almost nothing about it, and that is exactly how a
// Rules-of-Hooks violation shipped: a `useRef` declared inside the effect
// callback, which React rejects with "Invalid hook call" the moment the effect
// runs. tsc was green, `pnpm build` was green, all 10k unit tests were green,
// and the app replaced its entire workspace with the fail-closed card the first
// time a user opened the graph. Only a real mount that reaches the effect sees
// it.
//
// So the assertions below are deliberately about the effect having RUN, not
// about pixels: if the effect throws, the test fails, and that is the point.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import type { GraphModel } from "../../src/notes/graphModel";
import {
  __resetGraphLayoutForTest,
  getGraphPosition,
} from "../../src/notes/graphLayoutStore";

const MODEL: GraphModel = {
  nodes: [
    { id: "n-a", title: "Alpha" },
    { id: "n-b", title: "Bravo" },
    { id: "tag:work", title: "#Work", kind: "tag" },
  ],
  edges: [
    { source: "n-a", target: "n-b", weight: 1 },
    { source: "tag:work", target: "n-a", weight: 1 },
    { source: "tag:work", target: "n-b", weight: 1 },
  ],
};

/** A 2D context stub with the handful of members the render pass touches. Every
 *  method is a no-op and every property is assignable; the point is that the
 *  effect gets PAST its `ctx === null` early return and runs to the end. */
function stub2dContext(): CanvasRenderingContext2D {
  const noop = () => {};
  return {
    save: noop,
    restore: noop,
    scale: noop,
    translate: noop,
    clearRect: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    closePath: noop,
    stroke: noop,
    fill: noop,
    fillText: noop,
    globalAlpha: 1,
    lineWidth: 1,
    strokeStyle: "",
    fillStyle: "",
    font: "",
  } as unknown as CanvasRenderingContext2D;
}

/** A Worker that never answers. The layout is fire-and-forget from the
 *  component's side, so the effect completes without one. */
function stubWorker(): Worker {
  return {
    postMessage: () => {},
    terminate: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Worker;
}

/** What a mount asked a run to start from — the request's warm-start seed. */
interface LayoutStart {
  seed?: Record<string, { x: number; y: number }>;
}

/** The three ids every scripted run answers with, and the one flat buffer it
 *  streams: `n-a` at (12, 34), `n-b` at (56, 78), `tag:work` at (90, 12). */
const SCRIPT_IDS = ["n-a", "n-b", "tag:work"];
const scriptFlat = () => new Float32Array([12, 34, 56, 78, 90, 12]);
const FRAME_SEED: Record<string, { x: number; y: number }> = {
  "n-a": { x: 12, y: 34 },
  "n-b": { x: 56, y: 78 },
  "tag:work": { x: 90, y: 12 },
};

/**
 * A scripted layout worker: it records every `start` it is sent, then answers
 * with the id list and one flat buffer, either as a `frame` that goes quiet
 * (`"frame"`, a run still in flight) or as a `settled` (`"settled"`, a run that
 * cooled). `starts.length` is therefore the number of layouts this mount RAN,
 * which is the observable the restore contract is about.
 */
function scriptedWorker(starts: LayoutStart[], outcome: "frame" | "settled") {
  return () => {
    const worker = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      postMessage: (cmd: { kind?: string; request?: LayoutStart }) => {
        if (cmd.kind !== "start") return;
        starts.push({ seed: cmd.request?.seed });
        queueMicrotask(() => {
          worker.onmessage?.({
            data: { kind: "ids", ids: SCRIPT_IDS },
          } as MessageEvent);
          worker.onmessage?.({
            data: { kind: outcome, flat: scriptFlat(), alpha: 1 },
          } as MessageEvent);
        });
      },
      terminate: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    return worker as unknown as Worker;
  };
}

/** The canvas a mount produced, with the attributes the contracts are read off. */
function canvasOf(): HTMLCanvasElement | null {
  return document.querySelector<HTMLCanvasElement>(
    '[data-testid="editor.graph-canvas"]',
  );
}

beforeEach(() => {
  __resetGraphLayoutForTest();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => stub2dContext() as never,
  );
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
});

afterEach(() => {
  cleanup();
  __resetGraphLayoutForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("GraphCanvas mounts (myne-md/myne#727)", () => {
  it("runs its [model] effect to the end with tag nodes in the model", async () => {
    const { default: GraphCanvas } = await import(
      "@myne/editor/host/notes/GraphCanvas"
    );
    render(
      <GraphCanvas
        model={MODEL}
        makeWorker={stubWorker}
        onPositionsChanged={() => {}}
        onNodeClick={() => {}}
      />,
    );
    const canvas = document.querySelector<HTMLCanvasElement>(
      '[data-testid="editor.graph-canvas"]',
    );
    expect(canvas).not.toBeNull();
    // Written imperatively by the effect, so its presence IS the proof that the
    // effect body ran rather than bailing out at the null-context guard.
    await waitFor(() =>
      expect(canvas?.dataset["canvasModelNonce"]).toBe("1"),
    );
    // The camera transform is written by the render loop, which the effect
    // schedules, the second half of "the effect really ran".
    await waitFor(() => expect(canvas?.dataset["viewK"]).toBeDefined());
  });

  it("does NOT rebuild when the same model arrives as a new OBJECT", async () => {
    // The repaint-only contract, at the seam that decides it (myne-md/myne#727).
    // A caller that re-renders with an equal-but-new model object used to cost a
    // full teardown and a re-layout; the canvas keys its rebuild on CONTENT, so
    // it does not. `gc1` caught the container version of this.
    const { default: GraphCanvas } = await import(
      "@myne/editor/host/notes/GraphCanvas"
    );
    const { rerender } = render(
      <GraphCanvas
        model={MODEL}
        makeWorker={stubWorker}
        onPositionsChanged={() => {}}
        onNodeClick={() => {}}
      />,
    );
    const canvas = document.querySelector<HTMLCanvasElement>(
      '[data-testid="editor.graph-canvas"]',
    );
    await waitFor(() => expect(canvas?.dataset["canvasModelNonce"]).toBe("1"));

    // A structurally identical model in a fresh object, the way a colour-rule
    // edit produces one.
    rerender(
      <GraphCanvas
        model={{
          nodes: MODEL.nodes.map((n) => ({ ...n })),
          edges: MODEL.edges.map((e) => ({ ...e })),
        }}
        makeWorker={stubWorker}
        onPositionsChanged={() => {}}
        onNodeClick={() => {}}
      />,
    );
    // Give a rebuild a chance to be a rebuild.
    await new Promise((r) => setTimeout(r, 40));
    expect(canvas?.dataset["canvasModelNonce"]).toBe("1");
  });

  it("does not frame the camera again when only TAG nodes were added", async () => {
    // Task 18's contract: a hub arriving rebuilds the model (same notes, one
    // more node) and must NOT frame the camera again, because the camera now
    // frames only this instance's FIRST model. The fixture therefore starts
    // NOTES-ONLY and ADDS the hub (`tag:work`), which is the state the defect
    // needs; the earlier version started with the hub and removed it, the
    // opposite direction.
    //
    // The fitted transform itself is NOT the observable here: jsdom's canvas has
    // no CSS box, so `fitTransform` clamps to its floor and `data-view-k` is the
    // same number whether or not the fit re-ran, which is exactly how the old
    // version passed while the defect was live. `data-fit-count`, bumped only on
    // the first model of an instance, is the fixture that can hold it.
    const { default: GraphCanvas } = await import(
      "@myne/editor/host/notes/GraphCanvas"
    );
    const NOTES_ONLY = {
      nodes: MODEL.nodes.slice(0, 2),
      edges: MODEL.edges.slice(0, 1),
    };
    const { rerender, unmount } = render(
      <GraphCanvas
        model={NOTES_ONLY}
        makeWorker={stubWorker}
        onPositionsChanged={() => {}}
        onNodeClick={() => {}}
      />,
    );
    const canvas = document.querySelector<HTMLCanvasElement>(
      '[data-testid="editor.graph-canvas"]',
    );
    await waitFor(() => expect(canvas?.dataset["canvasModelNonce"]).toBe("1"));
    await waitFor(() => expect(canvas?.dataset["fitCount"]).toBe("1"));

    // Same notes, one more node (the `tag:work` hub) plus its two edges. The
    // model rebuilds, the camera must not refit.
    rerender(
      <GraphCanvas
        model={MODEL}
        makeWorker={stubWorker}
        onPositionsChanged={() => {}}
        onNodeClick={() => {}}
      />,
    );
    await waitFor(() => expect(canvas?.dataset["canvasModelNonce"]).toBe("2"));
    await new Promise((r) => setTimeout(r, 40));
    expect(canvas?.dataset["fitCount"]).toBe("1");

    // A NOTE arriving in the SAME canvas instance is also a growth of one
    // picture (an import/generation), not a new one, so it must not refit
    // either. This is the half that used to be deliberately the opposite.
    const LARGER: GraphModel = {
      nodes: [...MODEL.nodes, { id: "n-c", title: "Charlie" }],
      edges: [
        ...MODEL.edges,
        { source: "n-a", target: "n-c", weight: 1 },
        { source: "n-c", target: "n-b", weight: 1 },
      ],
    };
    rerender(
      <GraphCanvas
        model={LARGER}
        makeWorker={stubWorker}
        onPositionsChanged={() => {}}
        onNodeClick={() => {}}
      />,
    );
    await waitFor(() => expect(canvas?.dataset["canvasModelNonce"]).toBe("3"));
    await new Promise((r) => setTimeout(r, 40));
    expect(canvas?.dataset["fitCount"]).toBe("1");

    // Non-vacuity: a FRESH canvas instance with the larger model DOES frame
    // once, so the count can still move — it is just scoped to the instance.
    unmount();
    render(
      <GraphCanvas
        model={LARGER}
        makeWorker={stubWorker}
        onPositionsChanged={() => {}}
        onNodeClick={() => {}}
      />,
    );
    const fresh = document.querySelector<HTMLCanvasElement>(
      '[data-testid="editor.graph-canvas"]',
    );
    await waitFor(() => expect(fresh?.dataset["canvasModelNonce"]).toBe("1"));
    await waitFor(() => expect(fresh?.dataset["fitCount"]).toBe("1"));
  });

  it("puts a streamed frame's positions in the shared store before any settle", async () => {
    // A model rebuild mid-settle tears the canvas down. If only `onSettled`
    // wrote the store, the next run would warm-start from the stale settled
    // snapshot and lose the arrangement the user was looking at. The stub
    // sends `ids` then one `frame` and never a `settled`, so the store can only
    // hold those positions via the frame path.
    const { default: GraphCanvas } = await import(
      "@myne/editor/host/notes/GraphCanvas"
    );
    render(
      <GraphCanvas
        model={MODEL}
        makeWorker={scriptedWorker([], "frame")}
        onPositionsChanged={() => {}}
        onNodeClick={() => {}}
      />,
    );
    await waitFor(() =>
      expect(getGraphPosition("n-a")).toEqual({ x: 12, y: 34 }),
    );
    expect(getGraphPosition("tag:work")).toEqual({ x: 90, y: 12 });
  });

  it("RUNS the layout on a remount mid-settle, and does not call it settled", async () => {
    // The review finding. A canvas torn down before its run cooled leaves an
    // arrangement in the store for every node — from STREAMED FRAMES. The next
    // mount over the same node set used to read that as a finished layout: it
    // reported `data-layout-settled="true"`, ran no simulation, and could flush
    // the half-cooled arrangement to `vault.graph` as the saved one.
    //
    // The warm start must survive (the user is looking at those positions), so
    // the assertions are both halves at once: the run DID start, and it started
    // from the frames on screen rather than from a fresh deterministic scatter.
    const { default: GraphCanvas } = await import(
      "@myne/editor/host/notes/GraphCanvas"
    );
    const first = render(
      <GraphCanvas
        model={MODEL}
        makeWorker={scriptedWorker([], "frame")}
        onPositionsChanged={() => {}}
        onNodeClick={() => {}}
      />,
    );
    await waitFor(() =>
      expect(getGraphPosition("n-a")).toEqual({ x: 12, y: 34 }),
    );
    first.unmount(); // the teardown a tag node arriving / a bulk import causes

    const starts: LayoutStart[] = [];
    render(
      <GraphCanvas
        model={MODEL}
        makeWorker={scriptedWorker(starts, "frame")}
        onPositionsChanged={() => {}}
        onNodeClick={() => {}}
      />,
    );
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]?.seed).toEqual(FRAME_SEED);
    // The second run is still in flight, so this mount owes a settle and says so.
    expect(canvasOf()?.dataset["layoutSettled"]).toBe("false");
  });

  it("SKIPS the layout on a settled restore and reports it settled", async () => {
    // The other half of the same contract, and the one that must not regress
    // while fixing the first: once a run has actually cooled, the arrangement is
    // restored and nothing runs at all — which is what stops `vault.graph` being
    // rewritten on every open (myne-md/myne#200).
    const { default: GraphCanvas } = await import(
      "@myne/editor/host/notes/GraphCanvas"
    );
    const first = render(
      <GraphCanvas
        model={MODEL}
        makeWorker={scriptedWorker([], "settled")}
        onPositionsChanged={() => {}}
        onNodeClick={() => {}}
      />,
    );
    await waitFor(() =>
      expect(canvasOf()?.dataset["layoutSettled"]).toBe("true"),
    );
    first.unmount();

    const starts: LayoutStart[] = [];
    render(
      <GraphCanvas
        model={MODEL}
        makeWorker={scriptedWorker(starts, "settled")}
        onPositionsChanged={() => {}}
        onNodeClick={() => {}}
      />,
    );
    await waitFor(() =>
      expect(canvasOf()?.dataset["layoutSettled"]).toBe("true"),
    );
    // Give a run that should not have started a chance to start.
    await new Promise((r) => setTimeout(r, 40));
    expect(starts).toHaveLength(0);
  });
});
