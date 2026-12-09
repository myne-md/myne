// The MOBILE binding of the shared graph-layout persistence (Tier 3).
//
// Thin on purpose. The latch, the 800 ms debounce, the synchronous flush and the
// lock reset all live in `@myne/editor/host/notes/graphLayoutPersistence`, whose
// header carries the argument for sharing them — and for sharing them rather
// than copying them, which is what this file used to be: a near-verbatim twin of
// the desktop module whose only real difference was the seam below.
//
// What this file decides is that one thing: the `invoke` is mobile's own
// platform seam, because `mobile/src/platform/` is a Tauri host on both of its
// targets where `src/platform/` is substituted at build time for a browser. The
// phone mounts the graph as a TAB that remounts on every visit, which is why the
// tab's unmount cleanup calls `flushGraphLayoutNow` — the latch and the flush it
// drives are the shared ones, so that difference lives in `WikiGraph`, not here.

import { invoke } from "../platform/core";
import { createGraphLayoutPersistence } from "@myne/editor/host/notes/graphLayoutPersistence";

export const {
  graphLayoutRead,
  graphLayoutWrite,
  ensureGraphLayoutHydrated,
  scheduleGraphLayoutFlush,
  flushGraphLayoutNow,
  resetGraphLayoutOnLock,
  __resetGraphLayoutPersistForTest,
} = createGraphLayoutPersistence(invoke);
