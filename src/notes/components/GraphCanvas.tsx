// Desktop binding for the SHARED graph renderer (myne-md/myne#200).
//
// The renderer itself lives in `@myne/editor/host/notes/GraphCanvas` and is
// used verbatim by both clients. What this file supplies is the per-client
// wiring: the worker constructor (its URL has to be statically analysable by
// THIS bundler), the flush that persists positions to `vault.graph` through the
// platform seam, and the hydration gate that both the graph pane and the home
// board mount through this same binding. Kept at the old path with the old
// default export so `GraphView`'s `React.lazy(() => import("./GraphCanvas"))`
// boundary — which is what keeps d3 and the renderer out of the first-load
// bundle — is unchanged.

import { useEffect, useState, type ComponentProps } from "react";
import SharedGraphCanvas from "@myne/editor/host/notes/GraphCanvas";
import {
  ensureGraphLayoutHydrated,
  scheduleGraphLayoutFlush,
} from "../graphLayoutPersist";

type SharedProps = ComponentProps<typeof SharedGraphCanvas>;

const makeLayoutWorker = () =>
  new Worker(new URL("../graphLayout.worker.ts", import.meta.url), {
    type: "module",
  });

export default function GraphCanvas(
  props: Omit<SharedProps, "makeWorker" | "onPositionsChanged">,
) {
  // Both the graph pane and the home board mount the shared renderer through
  // this file, so this is the one hydration gate they need. The latch inside
  // makes the first mount of the session read `vault.graph` and every later
  // mount store-served; without it the home preview can cold-start a new layout
  // and overwrite the saved arrangement before the graph pane opens.
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void ensureGraphLayoutHydrated().then(() => {
      // A failure resolves too (empty store → cold layout), never an error card.
      if (!cancelled) setHydrated(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!hydrated) {
    // Neutral placeholder that keeps the parent's flex box, so the pane and the
    // board card do not jump when the canvas mounts.
    return <div style={{ flex: 1, width: "100%", height: "100%" }} />;
  }

  return (
    <SharedGraphCanvas
      {...props}
      makeWorker={makeLayoutWorker}
      onPositionsChanged={scheduleGraphLayoutFlush}
    />
  );
}
