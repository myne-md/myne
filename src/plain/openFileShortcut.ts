// Ctrl+O, the plain-file door on Linux and Windows (myne-md/myne#165).
//
// myne#788's app menu carried `Open File…`; it now exists on macOS only, where
// it goes to the system menu bar (`src-tauri/src/lib.rs`). Off macOS
// `app.set_menu` rendered an in-window GTK/Win32 bar over our own chrome, so the
// chord that item advertised is re-hosted here, calling the same
// `plain_file_open_dialog` command. It is the only way to open the FIRST file:
// the in-surface Open button mounts once a file is already open.
//
// Inert on macOS (the menu's accelerator fires) and on the web client (no
// `plainFile` capability, so the browser keeps its own Ctrl+O). A gate-off
// device rejects with `GateOff` and is swallowed, as the menu handler was.

import { isMacPlatform } from "../commands/chord";
import { has } from "../platform/capabilities";
import { plainFileOpenDialog } from "../platform/plainFile";

/**
 * The slice of a DOM KeyboardEvent this module reads, narrow enough that a test
 * can construct one as a plain object — the {@link ChordEvent} precedent in
 * `src/commands/chord.ts`.
 */
export interface OpenFileChordEvent {
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

/**
 * Whether this event is the plain-file chord: Ctrl+O, with no other modifier
 * held.
 *
 * Deliberately Ctrl and NOT `Mod`: this door exists only where the app menu is
 * absent, and the menu is absent only off macOS, where `Mod` is Ctrl anyway. A
 * literal Meta (Cmd) is refused so the same code cannot fire twice if the
 * macOS menu is ever restored. Composing input is ignored because the key that
 * arrives mid-IME can read as `o` without the user pressing it.
 */
export function isOpenFileChord(e: OpenFileChordEvent): boolean {
  if (e.isComposing) return false;
  if (!e.ctrlKey) return false;
  if (e.metaKey || e.altKey || e.shiftKey) return false;
  return e.key?.toLowerCase() === "o";
}

/**
 * The three answers the installer depends on, injectable so a caller (and the
 * spec) can drive the branches without stubbing a module: whether this host is
 * macOS, whether the plain-file capability is present, and the dialog call.
 */
export interface OpenFileShortcutDeps {
  mac: () => boolean;
  enabled: () => boolean;
  open: () => Promise<void>;
}

const REAL_DEPS: OpenFileShortcutDeps = {
  mac: isMacPlatform,
  enabled: () => has("plainFile"),
  open: () => plainFileOpenDialog(),
};

/**
 * Attach the Ctrl+O listener to the window and return its detach function.
 *
 * Installs NOTHING and returns a no-op cleanup on macOS (the menu owns the
 * door) and wherever `plainFile` is absent (the web client, which keeps the
 * browser's own Ctrl+O). One listener for the window's lifetime: `src/App.tsx`
 * installs it once at the app root.
 */
export function installOpenFileShortcut(
  deps: Partial<OpenFileShortcutDeps> = {},
): () => void {
  const { mac, enabled, open } = { ...REAL_DEPS, ...deps };
  if (mac() || !enabled()) return () => {};
  const handler = (e: KeyboardEvent) => {
    if (!isOpenFileChord(e)) return;
    e.preventDefault();
    // Gate off / cancelled picker: silent, exactly as the menu handler was.
    void open().catch(() => {});
  };
  window.addEventListener("keydown", handler);
  return () => window.removeEventListener("keydown", handler);
}
