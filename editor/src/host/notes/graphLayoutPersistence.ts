// Disk persistence for the graph layout (Tier 3): reads and writes the encrypted
// `vault.graph` blob (`MYG1`, protocol.md §9.19) through the `graph-layout` Tauri
// plugin, so laid-out positions survive a restart instead of being recomputed.
//
// A rebuildable cache: every failure (locked slot, absent blob, decode-fail)
// degrades to "empty store → recompute the layout", never an error to the user
// (§9.19.4).
//
// ── Why this is a factory and not two files ────────────────────────────────
// It WAS two near-verbatim twins (`src/notes/graphLayoutPersist.ts`,
// `mobile/src/lib/graph-layout-persist.ts`), and only one thing genuinely
// differs between the hosts: the `invoke`, because each client has its own
// platform seam — desktop's is substituted at build time for the browser target,
// mobile's is a Tauri host on both of its targets. Everything else has to AGREE
// across the two, which is the actual argument: both read and write the SAME
// `vault.graph` slot of the same vault, so a per-copy latch is a latch that lets
// one client re-read a blob the other is midway through replacing.

import {
  clearGraphLayout,
  hasSettledGraphLayout,
  hydrateGraphLayout,
  serializeGraphLayout,
} from "./graphLayoutStore";

/** The host's `invoke`: the only thing this module cannot supply itself. Typed as
 *  the bare `(cmd, args) => Promise<T>` call shape each client's
 *  `platform/core.ts` re-exports and forbids wrapping. */
export type GraphLayoutInvoke = <T>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

/** The persistence surface a host binds. */
export interface GraphLayoutPersistence {
  graphLayoutRead(): Promise<string | null>;
  graphLayoutWrite(payload: string): Promise<void>;
  ensureGraphLayoutHydrated(): Promise<boolean>;
  scheduleGraphLayoutFlush(): void;
  flushGraphLayoutNow(): Promise<void>;
  resetGraphLayoutOnLock(): void;
  __resetGraphLayoutPersistForTest(): void;
}

/**
 * Build the persistence surface over one host's `invoke`. Call it ONCE per
 * client (the binding module does): the hydration latch and the flush timer are
 * instance state, so a second instance would read the blob twice and hold two
 * debounces.
 */
export function createGraphLayoutPersistence(
  invoke: GraphLayoutInvoke,
): GraphLayoutPersistence {
  /** The payload, or `null` when there is none / the slot is locked (the Rust
   *  command returns an `Option<String>`). */
  const graphLayoutRead = async (): Promise<string | null> =>
    await invoke<string | null>("plugin:graph-layout|graph_layout_read");

  /** Write the payload to `vault.graph` (atomic, sealed). */
  const graphLayoutWrite = async (payload: string): Promise<void> => {
    await invoke("plugin:graph-layout|graph_layout_write", { payload });
  };

  // The in-flight (or completed) once-per-unlock-session hydration; cleared by
  // `resetGraphLayoutOnLock`. A PROMISE rather than a boolean, and that is
  // load-bearing: a boolean has to be set before the `await`, so a second caller
  // arriving while the read is in flight sees "already hydrated" and returns
  // against an empty store. React StrictMode's double-invoked mount effect is
  // exactly that second caller, so the graph would mount, decide it had no
  // persisted layout, and recompute one over the top of the layout still being
  // read (myne-md/myne#200).
  let hydration: Promise<void> | null = null;

  /**
   * Hydrate the in-memory store ONCE per unlock session; later calls — a desktop
   * pane remount, the home board's preview, and on mobile EVERY graph-tab visit,
   * since that tab unmounts on navigation — are store-served no-ops, and
   * concurrent ones share the first call's work. `hydrateGraphLayout` always
   * clears first, so a vault switch can never seed B's graph with A's positions.
   * Returns whether a SETTLED layout is held, which is the mount's
   * full/partial/cold input; a locked slot / absent blob / decode-fail resolves
   * to "empty store → recompute".
   */
  const ensureGraphLayoutHydrated = async (): Promise<boolean> => {
    hydration ??= (async () => {
      try {
        hydrateGraphLayout(await graphLayoutRead());
      } catch {
        hydrateGraphLayout(null); // clear on failure too
      }
    })();
    await hydration;
    return hasSettledGraphLayout();
  };

  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Debounced, best-effort flush of the settled layout. Coalesces rapid changes
   * (a fresh layout, then several node drags) into one write, so the blob's mtime
   * does not churn per interaction. Fire-and-forget — a failure is swallowed (the
   * layout is a cache). The guard keeps a schedule that only ever saw frames in
   * flight from writing an empty payload over a good blob.
   */
  const scheduleGraphLayoutFlush = (): void => {
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (!hasSettledGraphLayout()) return;
      void graphLayoutWrite(serializeGraphLayout()).catch(() => {});
    }, 800);
  };

  /**
   * Flush the settled layout SYNCHRONOUSLY (awaited), cancelling the pending
   * debounce. Called from each client's teardown seams — beside
   * `persistWorkspace` on desktop's lock / window-close / idle-auto-lock /
   * vault-switch, and from the mobile graph tab's unmount cleanup, which is the
   * phone's hot seam because that tab remounts on every navigation — so the most
   * recent settled arrangement (a drag less than 800 ms before the teardown) is
   * written before the slot goes away. Best-effort, and the guard makes a
   * post-lock call (the unmount cascade after a lock reset) a no-op that can
   * never re-write vault A's positions.
   */
  const flushGraphLayoutNow = async (): Promise<void> => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!hasSettledGraphLayout()) return;
    try {
      await graphLayoutWrite(serializeGraphLayout());
    } catch {
      // best-effort — the layout is a rebuildable cache.
    }
  };

  /**
   * Reset on vault lock: cancel any pending flush, drop the in-memory layout,
   * re-arm the latch. Wired into each client's single lock choke point, so a
   * flush scheduled just before lock can never write A's positions to B's blob.
   */
  const resetGraphLayoutOnLock = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    clearGraphLayout();
    hydration = null;
  };

  /** Test-only reset of this instance's latch and timer. */
  const __resetGraphLayoutPersistForTest = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    hydration = null;
  };

  return {
    graphLayoutRead,
    graphLayoutWrite,
    ensureGraphLayoutHydrated,
    scheduleGraphLayoutFlush,
    flushGraphLayoutNow,
    resetGraphLayoutOnLock,
    __resetGraphLayoutPersistForTest,
  };
}
