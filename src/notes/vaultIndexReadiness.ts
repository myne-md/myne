// Bounded wait for a note's vault-indices record (ag10).
//
// # The asymmetry this exists to close
//
// `noteCreate` fires its vault-indices reindex and does not wait for it
// (`void reindexNoteFromBody`), and `reindexNoteFromBody` swallows its own
// failure because a later reconcile is supposed to heal it. For an ordinary note
// that holds: the first autosave reindexes it (`useAutosave`). A TEMPLATE note is
// the one note that may never be edited again, so a template whose single apply
// failed stays invisible to the index for the rest of the session.
//
// Invisible is not harmless, because the agent resolves a template reference
// against a snapshot of that same index, taken when the run starts
// (`plugins/agent/host_commands.rs`). A run asked to point a setting at a
// template the user just created therefore answers `TemplateRefError::Unresolved`
// and finishes with an empty proposal: no review card, and ag10 spends its whole
// 30-second wait on a run that had already given up. Nothing in the log named the
// arm; see the refusals in `run_loop.rs` for the other half of this fix.
//
// # Why a wait here rather than a global change
//
// The fire-and-forget contract stays what it is for every other create: it is
// what keeps a note creation off the index's critical path. What changes is that
// the one caller whose product SURFACE is the record cannot resolve until the
// record is there. So the wait is opt-in, bounded, and fails loudly.
//
// It also repairs. A single failed apply is the failure this is written for, and
// `vaultIndicesApply` is an idempotent upsert with replace semantics, so asking
// again is safe and is what turns a transient failure into a working template
// instead of an error the user can do nothing about. The repair stops after
// `MAX_REPAIRS` so a genuinely broken index stays a bounded wait rather than a
// spin.
//
// The read is `vaultIndicesNotes()`: the same command the host's snapshot is
// built from, memoized on the index revision, so the answer here is the answer
// the resolver will read.

import { vaultIndicesNotes } from "./vaultIndices";

/** How long `createTemplate` may spend waiting for its record. Long enough for
 *  an IPC apply on a cold index, short enough that a create the user is watching
 *  gives up while they are still looking at it. The agent's own wait is 30 s
 *  (`e2e/agent-template-setting.e2e.ts`); this is not a race with it, it is what
 *  keeps a create out of it. */
export const VAULT_INDEX_READY_TIMEOUT_MS = 3000;

const RETRY_MS = 25;
const MAX_RETRY_MS = 250;

/** How many times the wait may ask for the record to be written again. */
const MAX_REPAIRS = 3;

/** A note that was created but never reached the index (ag10). Carries the id and
 *  the bounds rather than the note's text, so it can be logged or shown. */
export class VaultIndexRecordMissingError extends Error {
  readonly code = "IndexRecordMissing";
  /** The last failed index read, if one failed. Kept because a diagnostic that
   *  drops the reason turns one unknown into two. */
  readonly cause: unknown;

  constructor(
    readonly noteId: string,
    readonly timeoutMs: number,
    readonly repairs: number,
    cause?: unknown,
  ) {
    super(
      `the vault index holds no record for note ${noteId} after ${timeoutMs} ms ` +
        `(${repairs} reindex attempts)`,
    );
    this.name = "VaultIndexRecordMissingError";
    this.cause = cause;
  }
}

export interface VaultIndexReadinessOptions {
  /** Override the deadline. The default is {@link VAULT_INDEX_READY_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** Re-write the record between reads, as `() => reindexNoteFromBody(id, body)`.
   *  Omitted, the wait only polls, which cannot recover a swallowed failure. */
  readonly repair?: () => Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolve once the index answers a record for `noteId`, or reject with
 *  {@link VaultIndexRecordMissingError} at the deadline.
 *
 *  A rejected read is not a failure of its own: a vault that is still unlocking
 *  answers nothing for a moment, and the wait covers it. The last one rides on
 *  the thrown error as its `cause`, so a diagnostic keeps the reason. */
export async function awaitVaultIndexRecord(
  noteId: string,
  options: VaultIndexReadinessOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? VAULT_INDEX_READY_TIMEOUT_MS;
  const repair = options.repair ?? null;
  const deadline = Date.now() + timeoutMs;
  let repairs = 0;
  let delay = RETRY_MS;
  let lastError: unknown;

  const visible = async (): Promise<boolean> => {
    try {
      const rows = await vaultIndicesNotes();
      return rows.some((row) => row.noteId === noteId);
    } catch (err) {
      lastError = err;
      return false;
    }
  };

  for (;;) {
    if (await visible()) return;
    const left = deadline - Date.now();
    if (left <= 0) break;
    if (repair !== null && repairs < MAX_REPAIRS) {
      repairs += 1;
      // The repair's own failure is not the signal: `reindexNoteFromBody`
      // swallows it by contract, and the next read is what decides. Caught anyway,
      // so a repair that one day does throw still ends at the deadline with the
      // error this function promises rather than a foreign one.
      try {
        await repair();
      } catch (err) {
        lastError = err;
      }
      continue;
    }
    await sleep(Math.min(delay, left));
    delay = Math.min(delay * 2, MAX_RETRY_MS);
  }
  throw new VaultIndexRecordMissingError(noteId, timeoutMs, repairs, lastError);
}
