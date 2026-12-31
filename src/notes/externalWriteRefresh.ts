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
  drain: () => Promise<void>;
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
  let active: Promise<void> | undefined = undefined;
  let draining = false;
  let disposed = false;

  const hasPending = (): boolean => pendingFull || pending.size > 0;

  const scheduleFlush = (): void => {
    if (disposed || draining || timer !== undefined || active !== undefined) return;
    timer = setTimer(() => {
      timer = undefined;
      void startFlush();
    }, windowMs);
  };

  const startFlush = (): Promise<void> => {
    if (active !== undefined) return active;
    if (disposed || !hasPending()) return Promise.resolve();
    const ids = [...pending];
    const full = pendingFull;
    pending = new Set<string>();
    pendingFull = false;
    const run = Promise.resolve().then(async () => {
      try {
        if (full) await flush.onFull();
        else await flush.onIds(ids);
      } finally {
        active = undefined;
        if (!disposed && hasPending()) scheduleFlush();
      }
    });
    active = run;
    return run;
  };

  return {
    push(ids: readonly string[]): void {
      if (disposed) return;
      if (ids.length === 0) pendingFull = true;
      else for (const id of ids) pending.add(id);
      scheduleFlush();
    },
    async drain(): Promise<void> {
      if (disposed) return;
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
      draining = true;
      try {
        while (!disposed) {
          if (active !== undefined) {
            await active;
            continue;
          }
          if (!hasPending()) break;
          await startFlush();
        }
      } finally {
        draining = false;
        if (!disposed && hasPending()) scheduleFlush();
      }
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
