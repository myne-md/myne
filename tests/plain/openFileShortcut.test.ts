// Ctrl+O, the plain-file door on Linux and Windows (myne-md/myne#165).
//
// The chord predicate is pure, so its matrix is asserted directly. The
// installer is driven with the three seam answers mocked (`isMacPlatform`,
// `has`, `plainFileOpenDialog`), because what it must prove is what it installs
// and what it withholds: on macOS and without the `plainFile` capability it
// attaches NO listener and prevents nothing, so the macOS menu and the browser's
// own Ctrl+O keep working; where it does install, a matched chord calls the
// dialog exactly once and swallows the gate-off refusal.
//
// The predicate's matrix is also where the LAYOUT arm is pinned: `code` (the
// physical key) and `key` (the character) each carry a case the other misses, so
// a case for each and one for neither (myne-bot review on PR #166).

import { beforeEach, describe, expect, it, vi } from "vitest";

const macMock = vi.fn(() => false);
const hasMock = vi.fn((_cap: string) => true);
const openMock = vi.fn();

vi.mock("../../src/commands/chord", () => ({
  isMacPlatform: () => macMock(),
}));

vi.mock("../../src/platform/capabilities", () => ({
  has: (cap: string) => hasMock(cap),
}));

vi.mock("../../src/platform/plainFile", () => ({
  plainFileOpenDialog: (...args: unknown[]) => openMock(...args),
}));

import {
  installOpenFileShortcut,
  isOpenFileChord,
  type OpenFileChordEvent,
} from "../../src/plain/openFileShortcut";

/** The listener(s) the module actually attached, keyed by event type. */
const listeners = new Map<string, EventListener>();
const added: string[] = [];
const removed: string[] = [];

beforeEach(() => {
  macMock.mockReset();
  macMock.mockReturnValue(false);
  hasMock.mockReset();
  hasMock.mockReturnValue(true);
  openMock.mockReset();
  openMock.mockResolvedValue(undefined);
  listeners.clear();
  added.length = 0;
  removed.length = 0;
  vi.stubGlobal("window", {
    addEventListener: (type: string, handler: EventListener) => {
      added.push(type);
      listeners.set(type, handler);
    },
    removeEventListener: (type: string, handler: EventListener) => {
      removed.push(type);
      if (listeners.get(type) === handler) listeners.delete(type);
    },
  });
});

/**
 * Press one key at the installed listener, as the window would. The two extra
 * fields are the event's own, not the chord predicate's: the handler reads them
 * before it asks about the chord.
 */
function press(
  event: OpenFileChordEvent & { repeat?: boolean; defaultPrevented?: boolean },
): { prevented: boolean } {
  const handler = listeners.get("keydown");
  if (!handler) throw new Error("no keydown listener was installed");
  let prevented = false;
  const domLike = {
    ...event,
    preventDefault: () => {
      prevented = true;
    },
  } as unknown as KeyboardEvent;
  handler(domLike);
  return { prevented };
}

describe("isOpenFileChord", () => {
  it("accepts Ctrl+O and nothing else held", () => {
    expect(isOpenFileChord({ key: "o", ctrlKey: true })).toBe(true);
    expect(isOpenFileChord({ key: "O", ctrlKey: true })).toBe(true);
  });

  it("accepts the physical O key when the layout types another character", () => {
    // A Cyrillic layout: the O key types `щ`, and `code` is what still knows it
    // is the O key. Matching `key` alone left the door dead on every such
    // layout.
    expect(isOpenFileChord({ key: "щ", code: "KeyO", ctrlKey: true })).toBe(true);
  });

  it("accepts the character O when the layout moves it", () => {
    // Dvorak: O sits on the physical KeyS, so `code` alone would refuse the key
    // labelled O.
    expect(isOpenFileChord({ key: "o", code: "KeyS", ctrlKey: true })).toBe(true);
  });

  it("refuses a key that is neither the O character nor the O position", () => {
    expect(isOpenFileChord({ key: "p", code: "KeyP", ctrlKey: true })).toBe(false);
  });

  it("refuses every other modifier combination on the O key", () => {
    for (const event of [
      { key: "o", ctrlKey: true, shiftKey: true },
      { key: "o", ctrlKey: true, altKey: true },
      { key: "o", ctrlKey: true, metaKey: true },
      { key: "o" },
      { key: "o", metaKey: true },
      { key: "p", ctrlKey: true },
    ]) {
      expect(isOpenFileChord(event)).toBe(false);
    }
  });

  it("refuses a Mac Cmd+O on Linux, which no menu owns here", () => {
    expect(isOpenFileChord({ key: "o", metaKey: true, ctrlKey: false })).toBe(false);
  });

  it("ignores input that is still composing", () => {
    expect(isOpenFileChord({ key: "o", ctrlKey: true, isComposing: true })).toBe(false);
  });
});

describe("installOpenFileShortcut", () => {
  it("installs one keydown listener and opens on Ctrl+O", async () => {
    const cleanup = installOpenFileShortcut();
    expect(added).toEqual(["keydown"]);
    const { prevented } = press({ key: "o", ctrlKey: true });
    expect(prevented).toBe(true);
    expect(openMock).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    cleanup();
    expect(removed).toEqual(["keydown"]);
  });

  it("swallows the gate-off refusal the dialog rejects with", async () => {
    openMock.mockRejectedValue({ kind: "gate_off" });
    installOpenFileShortcut();
    expect(() => press({ key: "o", ctrlKey: true })).not.toThrow();
    await Promise.resolve();
    expect(openMock).toHaveBeenCalledTimes(1);
  });

  it("opens nothing on a non-matching chord", () => {
    installOpenFileShortcut();
    expect(press({ key: "o", ctrlKey: true, shiftKey: true }).prevented).toBe(false);
    expect(press({ key: "o" }).prevented).toBe(false);
    expect(openMock).not.toHaveBeenCalled();
  });

  it("installs nothing on macOS, where the app menu owns the door", () => {
    macMock.mockReturnValue(true);
    const cleanup = installOpenFileShortcut();
    expect(added).toEqual([]);
    expect(hasMock).not.toHaveBeenCalled();
    expect(openMock).not.toHaveBeenCalled();
    // The no-op cleanup is safe to call, which is what `App`'s effect does.
    expect(() => cleanup()).not.toThrow();
    expect(removed).toEqual([]);
  });

  it("installs nothing without the plainFile capability (web client)", () => {
    hasMock.mockReturnValue(false);
    const cleanup = installOpenFileShortcut();
    expect(hasMock).toHaveBeenCalledWith("plainFile");
    expect(added).toEqual([]);
    expect(openMock).not.toHaveBeenCalled();
    cleanup();
    expect(removed).toEqual([]);
  });

  it("detaches exactly the listener it attached", () => {
    const cleanup = installOpenFileShortcut();
    const attached = listeners.get("keydown");
    cleanup();
    expect(listeners.has("keydown")).toBe(false);
    expect(attached).toBeDefined();
  });

  it("opens ONE picker while a call is in flight, then opens again", async () => {
    // A picker is a modal OS window, so a second press before the first call
    // settles must not stack one. Held in the closure, not in state: there is
    // no re-render here to carry a `busy` flag.
    let settle: (() => void) | null = null;
    openMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    installOpenFileShortcut();
    press({ key: "o", code: "KeyO", ctrlKey: true });
    press({ key: "o", code: "KeyO", ctrlKey: true });
    expect(openMock).toHaveBeenCalledTimes(1);
    settle!();
    await Promise.resolve();
    await Promise.resolve();
    press({ key: "o", code: "KeyO", ctrlKey: true });
    expect(openMock).toHaveBeenCalledTimes(2);
  });

  it("opens nothing on an autorepeated key", () => {
    installOpenFileShortcut();
    press({ key: "o", code: "KeyO", ctrlKey: true, repeat: true });
    expect(openMock).not.toHaveBeenCalled();
  });

  it("yields a chord the editor already consumed (vim's <C-o>)", () => {
    // `@replit/codemirror-vim` owns `<C-o>` in insert and normal mode and calls
    // preventDefault when it does. This listener is the low-precedence fallback,
    // so a consumed event must neither open a picker nor be prevented again.
    installOpenFileShortcut();
    const { prevented } = press({
      key: "o",
      code: "KeyO",
      ctrlKey: true,
      defaultPrevented: true,
    });
    expect(prevented).toBe(false);
    expect(openMock).not.toHaveBeenCalled();
  });
});
