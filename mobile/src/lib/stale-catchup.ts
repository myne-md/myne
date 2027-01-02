// Slices a large stale-body catch-up so each run yields, pauses, and can be
// cancelled between slices without touching the tracker.

export const STALE_CATCHUP_SLICE = 16;

export interface SlicedCatchupOptions {
  ids: readonly string[];
  isCancelled: () => boolean;
  isPaused: () => boolean;
  runSlice: (ids: string[]) => Promise<void>;
  yieldTurn: () => Promise<void>;
  waitWhilePaused: () => Promise<void>;
  sliceSize?: number;
}

export async function runSlicedCatchup(opts: SlicedCatchupOptions): Promise<void> {
  const size = opts.sliceSize ?? STALE_CATCHUP_SLICE;
  for (let at = 0; at < opts.ids.length; at += size) {
    while (!opts.isCancelled() && opts.isPaused()) await opts.waitWhilePaused();
    if (opts.isCancelled()) return;
    await opts.yieldTurn();
    if (opts.isCancelled()) return;
    await opts.runSlice(opts.ids.slice(at, at + size));
    if (opts.isCancelled()) return;
  }
}
