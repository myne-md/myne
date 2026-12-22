// Keystroke-level local splice batching for the live-collaboration path (issue
// #49 item 4).
//
// CodeMirror transactions arrive faster than one IPC per keystroke is sensible.
// This module composes the ChangeSets within a 50 ms trailing window, converts
// the composed change to the core's `LocalSplice` chunks (`from`, `to`,
// `insert`, measured over the base document), and sends at most one apply per
// note at a time. Changes typed while an apply is in flight accumulate into the
// next batch.
//
// `applyLiveSplices` does not flush disk and does not stamp `updated:`; the
// editor's autosave remains the durable writer. On `BaseMismatch` the batcher
// delegates the batch to the full-markdown path (`patchLiveNote` with the mirror
// base), which merges/flushes through the session. On `NotOpen` the batch is
// dropped. The screen supplies the policy and the mirror through `deps`.

import { Text, type ChangeSet } from "@codemirror/state";
import type { LocalSplice } from "./live-bridge";

/** Trailing window before a local edit batch is applied to the session. */
export const LOCAL_SPLICE_DEBOUNCE_MS = 50;

/** Whether a rejection is the session's expected-base guard. */
export function isLiveBaseMismatch(e: unknown): boolean {
  return (
    typeof e === "object" &&
    e !== null &&
    "kind" in e &&
    (e as { kind?: unknown }).kind === "BaseMismatch"
  );
}

/** Convert a composed CodeMirror change set to the core's splice shape. */
export function changesToLocalSplices(changes: ChangeSet): LocalSplice[] {
  const out: LocalSplice[] = [];
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    out.push({ from: fromA, to: toA, insert: inserted.toString() });
  });
  return out;
}

/** Apply a change set to a text snapshot, matching CodeMirror's Text model. */
export function applyChangeSetToText(text: string, changes: ChangeSet): string {
  return changes.apply(Text.of(text.split("\n"))).toString();
}

export interface LocalSpliceBatcherDeps {
  /** The session mirror text the pending splices are based on, or null. */
  readMirror(): string | null;
  /** Advance the mirror to the text the sent splices represent. */
  writeMirror(text: string): void;
  /** Existing repo SHA-256 helper (lowercase hex). */
  hash(text: string): Promise<string>;
  /**
   * Policy `applyLiveSplices`: resolves true when applied, false when the
   * session is gone (`NotOpen`), and throws `BaseMismatch` for the fallback.
   */
  applySplices(splices: LocalSplice[], expectedBaseHashHex: string): Promise<boolean>;
  /**
   * Full-markdown fallback on `BaseMismatch`: call `patchLiveNote` with `base`
   * and advance the mirror in its success callback.
   */
  fallback(text: string, base: string): Promise<void>;
  debounceMs?: number;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
}

export class LocalSpliceBatcher {
  private pending: ChangeSet | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  private due = false;
  private disposed = false;
  private readonly debounceMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (id: ReturnType<typeof setTimeout>) => void;

  constructor(private readonly deps: LocalSpliceBatcherDeps) {
    this.debounceMs = deps.debounceMs ?? LOCAL_SPLICE_DEBOUNCE_MS;
    this.setTimer = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimeout ?? ((id) => clearTimeout(id));
  }

  /** Queue a local document change. Selection-only transactions are not sent. */
  push(changes: ChangeSet): void {
    if (this.disposed || changes.empty) return;
    this.pending = this.pending === null ? changes : this.pending.compose(changes);
    if (this.timer === null && !this.due) {
      this.timer = this.setTimer(() => {
        this.timer = null;
        this.due = true;
        void this.maybeFlush();
      }, this.debounceMs);
    }
  }

  /** Flush immediately (used by tests and teardown paths that need a barrier). */
  flushNow(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    this.due = true;
    return this.maybeFlush();
  }

  /** Drop any pending batch and cancel its timer (note leave / unmount). */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    this.pending = null;
    this.due = false;
  }

  private maybeFlush(): Promise<void> {
    if (this.disposed || this.inFlight || !this.due || this.pending === null) {
      return Promise.resolve();
    }
    return this.flushBatch();
  }

  private async flushBatch(): Promise<void> {
    const changes = this.pending;
    this.pending = null;
    this.due = false;
    if (changes === null || changes.empty) return;
    const base = this.deps.readMirror();
    if (base === null) return;
    const splices = changesToLocalSplices(changes);
    if (splices.length === 0) return;
    const resultText = applyChangeSetToText(base, changes);
    this.inFlight = true;
    try {
      let applied = false;
      try {
        const expectedBaseHashHex = await this.deps.hash(base);
        if (this.disposed) return;
        applied = await this.deps.applySplices(splices, expectedBaseHashHex);
      } catch (error) {
        if (!isLiveBaseMismatch(error) || this.disposed) return;
        try {
          await this.deps.fallback(resultText, base);
        } catch {
          // Dropped: autosave retries the durable path.
        }
        return;
      }
      if (applied && !this.disposed) {
        this.deps.writeMirror(resultText);
      }
    } finally {
      this.inFlight = false;
      if (!this.disposed && this.pending !== null && this.due) {
        void this.maybeFlush();
      }
    }
  }
}
