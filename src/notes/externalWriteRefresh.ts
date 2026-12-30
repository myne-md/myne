export function decodeNoteIdPayload(payload: unknown): string[] {
  if (!Array.isArray(payload)) return [];
  return payload.filter((value): value is string => typeof value === "string");
}

export async function refreshChangedNotes(
  ids: readonly string[],
  reindex: (id: string) => Promise<unknown>,
  reloadOpenNote: () => void | Promise<void>,
): Promise<void> {
  await Promise.all(ids.map((id) => reindex(id)));
  await reloadOpenNote();
}

export type ExternalWriteFlush = {
  onIds: (ids: string[]) => void | Promise<void>;
  onFull: () => void | Promise<void>;
};

export type ExternalWriteCoalescerOptions = {
  windowMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export type ExternalWriteCoalescer = {
  push: (ids: readonly string[]) => void;
  dispose: () => void;
};

/** Batches external-write events: one flush per window, one follow-up queued
 *  while a flush is in flight, and a payload-less event forces a full refresh. */
export function createExternalWriteCoalescer(
  flush: ExternalWriteFlush,
  options: ExternalWriteCoalescerOptions = {},
): ExternalWriteCoalescer {
  const windowMs = options.windowMs ?? 200;
  const setTimer =
    options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer =
    options.clearTimer ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let pending = new Set<string>();
  let pendingFull = false;
  let timer: unknown = undefined;
  let running = false;
  let disposed = false;

  const hasPending = (): boolean => pendingFull || pending.size > 0;

  const schedule = (): void => {
    if (disposed || timer !== undefined) return;
    timer = setTimer(() => {
      timer = undefined;
      void run();
    }, windowMs);
  };

  const run = async (): Promise<void> => {
    if (disposed || running || !hasPending()) return;
    running = true;
    const ids = [...pending];
    const full = pendingFull;
    pending = new Set<string>();
    pendingFull = false;
    try {
      if (full) await flush.onFull();
      else await flush.onIds(ids);
    } finally {
      running = false;
      if (!disposed && hasPending()) schedule();
    }
  };

  return {
    push(ids: readonly string[]): void {
      if (disposed) return;
      if (ids.length === 0) pendingFull = true;
      else for (const id of ids) pending.add(id);
      if (!running) schedule();
    },
    dispose(): void {
      disposed = true;
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
      pending = new Set<string>();
      pendingFull = false;
    },
  };
}
