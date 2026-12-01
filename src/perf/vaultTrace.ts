// Development-only cost trace for the vault metadata path (myne-md/myne#81).
//
// # Why this exists
//
// The parent issue's claims (five full vault sweeps in forty seconds, four
// thousand title decrypts in ten minutes) came from one hand-run trace whose
// script lives outside the repository, and the issue itself admits the cause
// was "strongly implied" by the code paths rather than observed. Every fix
// that follows needs two things this module provides: a before and after number
// on the same machine, and the NAME of the surface that caused each decrypt, so
// the premise becomes attributable instead of assumed.
//
// # Counts and names only
//
// A line carries an event kind, the calling surface's own label, a count and a
// duration. It never carries a title, a folder path, a note id or note text,
// because those are the plaintext this vault exists to keep out of every log
// stream (`threat-model.md` AS1; the same discipline `lib/vault-creation-logging`
// enforces for errors). A surface label is a compiled-in string, never user
// data.
//
// # Off by default, and off in production
//
// Enablement is an explicit development-time act: the `VITE_MYNE_VAULT_TRACE=1`
// build flag, or the devtools handle installed below. Nothing here runs a timer,
// allocates per call beyond a map entry, or writes anywhere but the console.
//
// # What it does NOT cover
//
// The Rust side already reports its own costs as `tracing` events with the same
// counts-only posture (`vault_indices_hydrated { stale, total }`, the search
// flush). This recorder covers the TypeScript surfaces: which of them asked for
// note titles, how many notes that cost, how many whole-vault passes ran, and
// how long a tag pass took. A search-index write is read from the Rust log, not
// counted here, because the write happens on the other side of the seam.

/** The cost events the TypeScript side can author. */
type VaultTraceEvent =
  /** One `note_titles_batch` invocation (a chunk of up to the batch cap). */
  | "note_titles_batch"
  /** One or more notes decrypted as part of a title batch. */
  | "notes_decrypted"
  /** A whole-vault pass: the sidebar refresh, or any full-id enumeration. */
  | "vault_sweep"
  /** A tag-suggestion model pass. */
  | "tag_pass";

interface VaultTraceRow {
  event: VaultTraceEvent;
  caller: string;
  count: number;
  totalMs: number;
}

const rows = new Map<string, VaultTraceRow>();

/** Env-driven default. A build that does not set the flag records nothing. */
const ENV_ENABLED =
  typeof import.meta !== "undefined" &&
  Boolean(import.meta.env?.DEV) &&
  import.meta.env?.VITE_MYNE_VAULT_TRACE === "1";

let enabled = ENV_ENABLED;

/** True when the trace is recording. Callers still guard their own labels so a
 *  disabled build pays only this boolean read. */
export function vaultTraceEnabled(): boolean {
  return enabled;
}

/** Turn recording on or off at runtime. The devtools handle and the tests are
 *  the only intended callers; production code never flips this. */
export function setVaultTraceEnabled(on: boolean): void {
  enabled = on;
  if (!on) rows.clear();
}

function keyOf(event: VaultTraceEvent, caller: string): string {
  return `${event}\u0000${caller}`;
}

/** Record `count` occurrences of `event` for `caller`. `ms` accumulates into the
 *  row's duration, so a synchronous span and an async one land in one place. */
export function recordVaultTrace(
  event: VaultTraceEvent,
  caller: string,
  count = 1,
  ms = 0,
): void {
  if (!enabled) return;
  const key = keyOf(event, caller);
  const row = rows.get(key);
  if (row === undefined) {
    rows.set(key, { event, caller, count, totalMs: ms });
    return;
  }
  row.count += count;
  row.totalMs += ms;
}

/** Time an async span. A rejection is recorded before it propagates, so a failed
 *  pass still shows its cost rather than vanishing from the trace. */
export async function traceVaultSpan<T>(
  event: VaultTraceEvent,
  caller: string,
  span: () => Promise<T>,
): Promise<T> {
  if (!enabled) return await span();
  const started = now();
  try {
    return await span();
  } finally {
    recordVaultTrace(event, caller, 1, now() - started);
  }
}

function now(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/** The recorded rows, ordered by surface then event, so two runs of the same
 *  session print in the same order and a diff is readable. */
export function vaultTraceSnapshot(): VaultTraceRow[] {
  return [...rows.values()].sort((a, b) =>
    a.caller === b.caller
      ? a.event.localeCompare(b.event)
      : a.caller.localeCompare(b.caller),
  );
}

/** Drop every recorded row. The trace is a probe, never state: nothing else may
 *  depend on it surviving a call. */
export function resetVaultTrace(): void {
  rows.clear();
}

/** One console line per surface, counts first. Anything that also took time gets
 *  its duration. Returns the lines so a test (or a report) can assert the shape
 *  without scraping the console. */
export function printVaultTrace(): string[] {
  const snapshot = vaultTraceSnapshot();
  const lines: string[] = [];
  const byCaller = new Map<string, VaultTraceRow[]>();
  for (const row of snapshot) {
    const bucket = byCaller.get(row.caller);
    if (bucket === undefined) byCaller.set(row.caller, [row]);
    else bucket.push(row);
  }
  for (const [caller, bucket] of byCaller) {
    const parts = bucket.map((row) =>
      row.totalMs > 0
        ? `${row.event}=${row.count}(${Math.round(row.totalMs)}ms)`
        : `${row.event}=${row.count}`,
    );
    lines.push(`[vault-trace] surface=${caller} ${parts.join(" ")}`);
  }
  if (lines.length > 0) {
    // eslint-disable-next-line no-console
    for (const line of lines) console.info(line);
  }
  return lines;
}

/** Devtools handle: `__myneVaultTrace.enable()` then `__myneVaultTrace.print()`.
 *  Installed only in a development build, and it holds no note data. */
interface VaultTraceHandle {
  enable: () => void;
  disable: () => void;
  print: () => string[];
  snapshot: () => VaultTraceRow[];
  reset: () => void;
}

declare global {
  // eslint-disable-next-line no-var
  var __myneVaultTrace: VaultTraceHandle | undefined;
}

if (typeof import.meta !== "undefined" && import.meta.env?.DEV && typeof globalThis !== "undefined") {
  globalThis.__myneVaultTrace = {
    enable: () => setVaultTraceEnabled(true),
    disable: () => setVaultTraceEnabled(false),
    print: printVaultTrace,
    snapshot: vaultTraceSnapshot,
    reset: resetVaultTrace,
  };
}
