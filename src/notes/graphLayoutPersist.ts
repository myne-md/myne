// The DESKTOP binding of the shared graph-layout persistence (Tier 3).
//
// Thin on purpose. The latch, the 800 ms debounce, the synchronous flush and the
// lock reset all live in `@myne/editor/host/notes/graphLayoutPersistence`, whose
// header carries the argument for sharing them. What this file decides is the one
// thing that cannot be shared: WHICH `invoke` they go through, here the desktop
// platform seam (`src/platform/core`), because `src/platform/` is substituted at
// build time for the browser target. The phone binds the same module through
// `mobile/src/lib/graph-layout-persist.ts` and its own seam.
//
// The factory's `graphLayoutRead` / `graphLayoutWrite` are deliberately not
// re-exported here either: its own hydration and flush are their only callers,
// and the two bindings stay the same shape rather than one carrying names that
// nothing imports.

import { invoke } from "../platform/core";
import { createGraphLayoutPersistence } from "@myne/editor/host/notes/graphLayoutPersistence";

export const {
  ensureGraphLayoutHydrated,
  scheduleGraphLayoutFlush,
  flushGraphLayoutNow,
  resetGraphLayoutOnLock,
  __resetGraphLayoutPersistForTest,
} = createGraphLayoutPersistence(invoke);
