// @vitest-environment jsdom
//
// The member roster refreshes when a peer's member-name merge lands on disk.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { RosterMemberView } from "../../src/lib/invite";

const invokeMock = vi.fn();
const listeners = new Map<string, () => void>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: () => void) => {
    listeners.set(name, handler);
    return () => {
      if (listeners.get(name) === handler) listeners.delete(name);
    };
  }),
}));

import { useRoster } from "../../src/hooks/useRoster";
import { MEMBER_NAMES_SYNC_APPLIED_EVENT } from "../../src/lib/memberNames";

function member(name: string): RosterMemberView {
  return {
    fingerprint_hex: "ab".repeat(32),
    is_self: false,
    display_name: name,
    name_state: "verified",
    role: "member",
    version: 1,
    previous_fingerprint_hex: null,
    joined_at: 1_700_000_000,
    member_ed_pk_hex: "cd".repeat(32),
    member_kem_ek_hex: "ef".repeat(32),
    member_mldsa_vk_hex: "01".repeat(48),
    continuity: "current",
  };
}

beforeEach(() => {
  listeners.clear();
  invokeMock.mockReset();
});

afterEach(() => {
  listeners.clear();
});

describe("useRoster remote member-name refresh", () => {
  it("re-reads the roster and renders the updated name when the sync event arrives", async () => {
    let name = "Member One";
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "plugin:sync|sync_list_roster") {
        return { members: [member(name)], authority: "member", group_key_epoch: 1 };
      }
      return undefined;
    });

    const { result } = renderHook(() => useRoster(false));
    await waitFor(() => expect(result.current.members[0]?.display_name).toBe("Member One"));
    await waitFor(() => expect(listeners.has(MEMBER_NAMES_SYNC_APPLIED_EVENT)).toBe(true));

    const listCalls = () =>
      invokeMock.mock.calls.filter(([command]) => command === "plugin:sync|sync_list_roster")
        .length;
    expect(listCalls()).toBe(1);

    name = "Member Renamed";
    await act(async () => {
      listeners.get(MEMBER_NAMES_SYNC_APPLIED_EVENT)?.();
    });

    await waitFor(() => expect(result.current.members[0]?.display_name).toBe("Member Renamed"));
    expect(listCalls()).toBe(2);
  });
});
