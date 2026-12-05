// @vitest-environment jsdom
//
// `App` INSTALLS the plain-file Ctrl+O door (myne-md/myne#165, myne-bot review on
// PR #166).
//
// # Why this file mounts `App` and not the module
//
// `tests/plain/openFileShortcut.test.ts` owns the mechanism: the chord matrix,
// the latches, the gate-off silence. Every case there passes whether or not
// anything ever calls `installOpenFileShortcut()`, so deleting the
// `useEffect(() => installOpenFileShortcut(), [])` from `src/App.tsx` leaves CI
// green while Linux and Windows lose the only control that can open a FIRST
// file. That is the shipped-inert shape `tests/stage/close-interceptor-wiring.test.tsx`
// exists to close in its own area, and this file closes it here: it mounts `App`
// and asks whether the window actually answers Ctrl+O.
//
// # What is stubbed
//
// The dialog seam and `isMacPlatform`, because the subject is the WIRING, not
// what a real OS picker does or which host this test runs on. Both are PARTIAL
// mocks (the real module plus one replaced export): `App`'s import graph reaches
// other members of both modules, and a wholesale mock would assert against
// `undefined` instead of the seam. `Editor` and the webview-window seam are
// stubbed for the reasons their own precedent files state: `Editor` is another
// screen that would blur which surface handled the key, and the close
// registration would otherwise reach Tauri.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

const caps = vi.hoisted(() => ({ absent: [] as string[] }));
vi.mock("../../src/platform/capabilities", () => ({
  has: (cap: string) => !caps.absent.includes(cap),
  ALL_CAPABILITIES: [],
}));

const seam = vi.hoisted(() => ({
  onCloseRequested: vi.fn((_cb: (e: { preventDefault: () => void }) => unknown) =>
    Promise.resolve(() => {}),
  ),
  destroy: vi.fn(() => Promise.resolve()),
}));
vi.mock("../../src/platform/webviewWindow", () => ({
  getCurrentWebviewWindow: () => seam,
}));

/** The one member of the dialog seam this file counts. */
const dialog = vi.hoisted(() => ({ open: vi.fn(() => Promise.resolve()) }));
vi.mock("../../src/platform/plainFile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/platform/plainFile")>();
  return { ...actual, plainFileOpenDialog: () => dialog.open() };
});

/** The host answer, not the module: everything else in `chord.ts` stays real. */
const host = vi.hoisted(() => ({ mac: false }));
vi.mock("../../src/commands/chord", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/commands/chord")>();
  return { ...actual, isMacPlatform: () => host.mac };
});

vi.mock("../../src/screens/Editor", () => ({
  Editor: () => <div data-testid="stub.editor" />,
}));

import App from "../../src/App";

function wire(): void {
  invokeMock.mockImplementation(async (cmd) => {
    switch (cmd) {
      case "plugin:vault-unlock|vault_list":
        return [];
      case "plugin:vault-unlock|vault_slot_kind":
        return "Locked";
      case "plugin:prefs|prefs_read":
        return {};
      case "plugin:sync|sync_person_status":
        return {
          enrolled: false,
          identity_unlocked: false,
          person_id_hex: null,
          identity_code: null,
        };
      default:
        return undefined;
    }
  });
}

/** Press Ctrl+O on the window, as GTK/Win32 would deliver it. */
async function pressCtrlO(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "o",
        code: "KeyO",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

beforeEach(() => {
  caps.absent = [];
  host.mac = false;
  wire();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("App installs the plain-file shortcut", () => {
  it("opens the dialog on Ctrl+O", async () => {
    render(<App />);
    // The effect is passive; one tick is enough for React to run it.
    await Promise.resolve();
    await pressCtrlO();
    expect(dialog.open).toHaveBeenCalledTimes(1);
  });

  it("installs nothing on macOS, where the app menu owns the door", async () => {
    host.mac = true;
    render(<App />);
    await Promise.resolve();
    await pressCtrlO();
    expect(dialog.open).not.toHaveBeenCalled();
  });
});
