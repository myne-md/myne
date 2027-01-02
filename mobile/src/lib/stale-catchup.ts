// Slices a large stale-body catch-up so each run yields, pauses, and can be
// cancelled between slices without touching the tracker.

export const STALE_CATCHUP_SLICE = 16;

let activeCancel: (() => void) | null = null;

/** Register the mounted editor's cancel so vault-leaving teardowns can stop
 *  the live catch-up synchronously, before their first await. */
export function setStaleCatchupCancel(cancel: (() => void) | null): void {
  activeCancel = cancel;
}

/** Cancel the in-flight stale catch-up, if any. Called on the synchronous
 *  pre-await leg of the vault-leaving teardowns so no late slice or reader
 *  refresh can repopulate the index memo after the lifecycle reset. */
export function cancelActiveStaleCatchup(): void {
  activeCancel?.();
}

export interface SlicedCatchupOptions {
  ids: readonly string[];
  isCancelled: () => boolean;
  isPaused: () => boolean;
  runSlice: (ids: string[]) => Promise<void>;
  onSliceError?: (error: unknown) => void;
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
    try {
      await opts.runSlice(opts.ids.slice(at, at + size));
    } catch (error) {
      opts.onSliceError?.(error);
    }
    if (opts.isCancelled()) return;
  }
}
