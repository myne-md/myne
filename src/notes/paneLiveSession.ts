// One PaneView effect's live-note hold.
//
// The hold belongs to the effect that opened it, not to whichever note happens to
// be active when an async load or a later cleanup finishes. Keeping that identity
// here makes switching, an empty selection and unmount the same deterministic
// release operation. The shared liveNote policy still owns refcounts and the real
// flush-before-close command; this module only orders the pane's autosave first
// and makes its own release one-shot.

export interface PaneLiveSessionHost {
  open(noteId: string): Promise<void>;
  close(noteId: string): Promise<void>;
  /** The outgoing editor's flush, or undefined when autosave is not mounted. */
  flushOutgoing(): Promise<void> | undefined;
  /** Pane-specific mirror cleanup and row refresh, after the autosave settles. */
  afterClose?(noteId: string): void;
}

export interface PaneLiveSession {
  /** Resolves when the shared policy's open attempt has settled. */
  opened: Promise<void> | null;
  /** Release this effect's hold, at most once, after flushing its editor. */
  release(): void;
}

export function openPaneLiveSession(
  noteId: string | null,
  host: PaneLiveSessionHost,
): PaneLiveSession {
  // `open` is called before any note read. The shared policy takes its hold
  // synchronously, so the release below balances it even if the read fails or a
  // newer effect cancels this one.
  const opened = noteId === null ? null : host.open(noteId);
  let released = false;

  const release = () => {
    if (noteId === null || released) return;
    released = true;
    const close = () => {
      // `noteId` is the OPEN id, deliberately not a mutable active-note ref.
      void host.close(noteId);
      host.afterClose?.(noteId);
    };
    const flushing = host.flushOutgoing();
    if (flushing === undefined) {
      close();
    } else {
      // A failed autosave must not strand the registry entry. The shared close
      // policy performs its own flush and re-arms the hold if THAT flush fails.
      void flushing.then(close, close);
    }
  };

  return { opened, release };
}
