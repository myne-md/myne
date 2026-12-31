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
  readBuffer?: () => string | null; // Current editor buffer text for the fallback.
  /** Existing repo SHA-256 helper (lowercase hex). */
  hash(text: string): Promise<string>;
  /**
   * Policy `applyLiveSplices`: resolves with the session text after the apply,
   * or null when the session is gone (`NotOpen`); throws `BaseMismatch`.
   */
  applySplices(splices: LocalSplice[], expectedBaseHashHex: string): Promise<string | null>;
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
  private pendingBase: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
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
  push(changes: ChangeSet, baseText?: string): void {
    if (this.disposed || changes.empty) return;
    if (this.pending === null) {
      this.pending = changes;
      this.pendingBase = baseText ?? this.deps.readBuffer?.() ?? this.deps.readMirror();
    } else {
      this.pending = this.pending.compose(changes);
    }
    if (this.timer === null && !this.due) {
      this.timer = this.setTimer(() => {
        this.timer = null;
        this.due = true;
        void this.maybeFlush();
      }, this.debounceMs);
    }
  }

  /** Flush immediately and wait until no pending batch or in-flight apply is left. */
  async flushNow(): Promise<void> {
    if (this.disposed) return;
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    this.due = true;
    while (!this.disposed) {
      if (this.inFlight !== null) {
        await this.inFlight;
        continue;
      }
      if (this.pending !== null) {
        if (this.timer !== null) {
          this.clearTimer(this.timer);
          this.timer = null;
        }
        this.due = true;
        await this.maybeFlush();
        continue;
      }
      this.due = false;
      break;
    }
  }

  /** Drop any pending batch and cancel its timer (note leave / unmount). */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    this.pending = null;
    this.pendingBase = null;
    this.due = false;
  }

  private maybeFlush(): Promise<void> {
    if (this.disposed || this.inFlight !== null || !this.due || this.pending === null) {
      return Promise.resolve();
    }
    const run = this.flushBatch().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
      if (!this.disposed && this.pending !== null && this.due) {
        void this.maybeFlush();
      }
    });
    this.inFlight = run;
    return run;
  }

  private async flushBatch(): Promise<void> {
    const changes = this.pending;
    const pendingBase = this.pendingBase;
    this.pending = null;
    this.pendingBase = null;
    this.due = false;
    if (changes === null || changes.empty) return;
    const mirror = this.deps.readMirror();
    if (mirror === null) return;
    if (pendingBase !== null && mirror !== pendingBase) {
      const bufferText = this.deps.readBuffer?.() ?? null;
      if (bufferText === null) return;
      try {
        await this.deps.fallback(bufferText, mirror);
      } catch { // Dropped: autosave retries the durable path.
      }
      return;
    }
    const splices = changesToLocalSplices(changes);
    if (splices.length === 0) return;
    const resultText = applyChangeSetToText(mirror, changes);
    try {
      const expectedBaseHashHex = await this.deps.hash(mirror);
      if (this.disposed) return;
      const after = await this.deps.applySplices(splices, expectedBaseHashHex);
      if (after !== null && !this.disposed) {
        this.deps.writeMirror(after);
      }
    } catch (error) {
      if (!isLiveBaseMismatch(error) || this.disposed) return;
      try {
        await this.deps.fallback(resultText, mirror);
      } catch {
        // Dropped: autosave retries the durable path.
      }
      return;
    }
  }
}
