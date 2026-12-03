// @vitest-environment jsdom
//
// The sync hub's server row shows a value a reader can tell apart (K35).
//
// Two servers at the same host differ only in the part of the URL that a
// `maxWidth: 150` + `nowrap` + ellipsis box threw away, so the row rendered two
// DIFFERENT endpoints identically — the one thing this row exists to answer.
// The fix is layout, not copy: the value gets its own column and wraps to at
// most two lines instead of being cut mid-word.
//
// jsdom computes no layout, so what is asserted is the DECLARATIONS that make
// that true: no width cap, no `nowrap`, a two-line clamp and `overflow-wrap`
// (a URL has no spaces, so without it the clamp never engages).

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// `HAS_TAURI` is a module-load constant (`lib/app-window.ts`), and the panel's
// mount effect returns early without a host, so the endpoint would never be
// read. The stub has to exist before this file's imports are evaluated.
vi.hoisted(() => {
  (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
});

vi.mock("react-i18next", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-i18next")>();
  return { ...real, useTranslation: () => ({ t: (key: string) => key }) };
});

// The panel reads the endpoint, the account usage and the vault plane on mount.
// All three are IPC, so the boundary is mocked. The endpoint answers a URL long
// enough that the old 150px cap would have truncated it.
const LONG_ENDPOINT = "https://sync.example.com/first-segment/second-segment";
const invokeMock = vi.fn((cmd: string) => {
  if (cmd === "plugin:sync|sync_get_endpoint") return Promise.resolve({ endpoint_url: LONG_ENDPOINT });
  if (cmd === "plugin:sync|sync_member_vault_status") {
    return Promise.resolve({ is_member_vault: false, has_credential: false, method: null });
  }
  return Promise.resolve(undefined);
});

vi.mock("../../src/platform/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/platform/core")>();
  return { ...real, invoke: (...args: unknown[]) => invokeMock(args[0] as string) };
});

import { SyncHubPanel } from "../../src/components/SyncSettingsPanels";
import type { SyncStatus } from "../../src/lib/use-sync-status";

afterEach(cleanup);

const STATUS: SyncStatus = { state: "disabled" } as SyncStatus;

describe("sync hub server row", () => {
  it("lets the value wrap in its own column instead of ellipsising it", async () => {
    render(
      <SyncHubPanel
        status={STATUS}
        onSyncNow={() => {}}
        syncing={false}
        onOpenEndpoint={() => {}}
        onOpenEnroll={() => {}}
        onOpenDevices={() => {}}
        onOpenMembers={() => {}}
      />,
    );

    // `findBy` waits for the mount effect that fills the endpoint.
    const row = await screen.findByTestId("sync.settings.endpoint");
    const value = await vi.waitFor(() => {
      const span = Array.from(row.querySelectorAll("span")).find((s) => s.textContent === LONG_ENDPOINT);
      if (!span) throw new Error("endpoint value not rendered yet");
      return span;
    });

    // The old cap. `150` is what cut "https://sync.example.com/first-seg…".
    expect(value.style.maxWidth).toBe("");
    // The old single-line treatment.
    expect(value.style.whiteSpace).toBe("");
    expect(value.style.textOverflow).toBe("");
    // The replacement: at most two lines, broken anywhere because a URL has no
    // spaces to break on.
    expect(value.style.overflowWrap).toBe("anywhere");
    expect(value.getAttribute("style") ?? "").toContain("-webkit-line-clamp: 2");
  });
});
