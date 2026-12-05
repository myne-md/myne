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
//
// The listener is a LOW-precedence fallback on the bubble phase: vim mode owns
// `<C-o>` (`@replit/codemirror-vim` is loaded and `<C-o>` is deliberately not in
// `SURRENDERED_CHORDS`), so an event the editor already consumed must not open a
// picker.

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
  code?: string;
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
 *
 * TWO arms, because neither one alone is the O key on every layout. `code` names
 * the PHYSICAL key (`KeyO` in the US position) and is stable under a layout that
 * remaps the character, which is what carries a Cyrillic, Greek, Hebrew or
 * Arabic layout where that key types `щ`/`ω`/`ם`/`و`: matching `key` alone would
 * leave the only first-file door off macOS dead there. `key` is the CHARACTER and
 * is what carries a layout that MOVES the letter, such as Dvorak, where O sits on
 * the physical `KeyS` and `code` alone would refuse the key labelled O. The
 * `e.code` precedent for a letter chord is the palette's Alt+P
 * (`src/components/CommandPalette.tsx`), which needed it for macOS Option+P
 * reporting `π`.
 */
export function isOpenFileChord(e: OpenFileChordEvent): boolean {
  if (e.isComposing) return false;
  if (!e.ctrlKey) return false;
  if (e.metaKey || e.altKey || e.shiftKey) return false;
  return e.code === "KeyO" || e.key?.toLowerCase() === "o";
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
 *
 * Three refusals besides the chord itself, each with a failure it prevents:
 *
 *  - `e.defaultPrevented`: the editor consumed the key, so this yields. Vim mode
 *    owns `<C-o>` in insert and normal mode, and it is not a surrendered chord.
 *  - `e.repeat`: a held Ctrl+O must not queue pickers.
 *  - `busy`: the picker is a modal OS window, so a second press before the first
 *    call settles must not stack a second one. The same guard
 *    `OpenFileButton`'s `busy` state applies to the in-surface button, held in
 *    the closure rather than in state because there is no re-render here. The
 *    chord is still `preventDefault`ed while busy, so the webview never runs a
 *    default for a key this module owns.
 */
export function installOpenFileShortcut(
  deps: Partial<OpenFileShortcutDeps> = {},
): () => void {
  const { mac, enabled, open } = { ...REAL_DEPS, ...deps };
  if (mac() || !enabled()) return () => {};
  let busy = false;
  const handler = (e: KeyboardEvent) => {
    if (e.repeat || e.defaultPrevented) return;
    if (!isOpenFileChord(e)) return;
    e.preventDefault();
    if (busy) return;
    busy = true;
    // Gate off / cancelled picker: silent, exactly as the menu handler was.
    void open()
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  };
  window.addEventListener("keydown", handler);
  return () => window.removeEventListener("keydown", handler);
}
