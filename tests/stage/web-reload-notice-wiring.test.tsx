// @vitest-environment jsdom
//
// The web reload notice, wired through `App` (myne-md/myne#97, task 12).
//
// # Why this file mounts `App`
//
// `WebReloadNotice` was written, documented and unit-tested (phase3-web-client
// task 42) and then never mounted: the only thing that rendered it was
// `tests/screens/web-walls.test.tsx`, which renders the component directly. So
// the fact the surface exists to state was never shown by any build, and the
// whole suite was green. This file asserts the WIRING, which is the half a
// component test structurally cannot see, in the same shape
// `tests/stage/update-notice-wiring.test.tsx` uses for its own notice.
//
// # The gate, and why it is a capability
//
// The notice's claim is that a reload costs the credential again. That is exactly
// what `personCredentialPersisted` answers: the web client declares it absent and
// says why ("the phrase step says the words are asked for again on reload"). The
// seam's rule is that every surface consults `has()` and none re-derives the
// platform answer, so the mount is gated on the capability rather than on a
// build-target probe the shared tree does not have.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

/** Written through `vi.hoisted`: `stage.ts` calls `has()` at module load. */
const caps = vi.hoisted(() => ({ absent: ["personCredentialPersisted"] as string[] }));
vi.mock("../../src/platform/capabilities", () => ({
  has: (cap: string) => !caps.absent.includes(cap),
  ALL_CAPABILITIES: [],
}));

const lockVault = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("../../src/lib/vault-unlock", () => ({ lockVault }));

const flushOpenPanes = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("../../src/notes/renameFlushHook", () => ({
  renameFlushHooks: () => ({ flushOpenPanes }),
}));

// The editor is not the subject, and mounting it would drag its whole host in.
vi.mock("../../src/screens/Editor", () => ({
  Editor: () => <div data-testid="stub.editor" />,
}));

import App from "../../src/App";

/** One healthy vault with its slot unlocked, so boot routes to `editor`. */
let locked = false;
function wire(): void {
  invokeMock.mockImplementation(async (cmd) => {
    switch (cmd) {
      case "plugin:vault-unlock|vault_list":
        return [{ id: "v1", status: { kind: "Exists" } }];
      case "plugin:vault-unlock|vault_slot_kind":
        return locked ? "Locked" : "Unlocked";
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

/** Drain the boot chain's fixed number of awaits without touching the clock. */
async function settle(): Promise<void> {
  for (let i = 0; i < 25; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  caps.absent = ["personCredentialPersisted"];
  locked = false;
  wire();
  try {
    window.localStorage.clear();
  } catch {
    /* the client under test may deny storage; the notice handles that */
  }
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the reload notice, wired through App", () => {
  it("is rendered by the application on a client that cannot keep the credential", async () => {
    render(<App />);
    await settle();
    expect(screen.getByTestId("stub.editor")).toBeTruthy();
    expect(screen.getByTestId("web.reload-notice")).toBeTruthy();
  });

  it("is absent on a client that keeps the credential across a reload", async () => {
    caps.absent = [];
    render(<App />);
    await settle();
    expect(screen.getByTestId("stub.editor")).toBeTruthy();
    expect(screen.queryByTestId("web.reload-notice")).toBeNull();
  });

  it("is absent before the vault is unlocked, where there is no vault to reload into", async () => {
    // A reload lands on `unlock`, so the notice belongs to the editor stage only:
    // said pre-unlock it would name a vault that is not open and be dismissed
    // before the user ever saw it in one (myne-md/myne#97 review).
    locked = true;
    render(<App />);
    await settle();
    expect(screen.getByTestId("unlock.form")).toBeTruthy();
    expect(screen.queryByTestId("web.reload-notice")).toBeNull();
  });
});
