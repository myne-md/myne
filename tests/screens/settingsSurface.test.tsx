// @vitest-environment jsdom
//
// The Settings surface's writer pair (myne-md/myne#97, story 11).
//
// The defect was one shared flag and three memories of where to land: the ribbon
// asked for Appearance and a specific setting, the keyboard command asked for
// nothing, and nothing reset either on close. So `app.open-settings` re-opened
// the previous anchor, and a ribbon visit's panel outlived the visit and was
// inherited by the next plain open.
//
// Tested as a hook rather than through a mounted editor, because the rule is
// "who may write this state" and a full mount would bury it under the editor's
// own harness. The wiring that matters (which call site passes which panel) is
// asserted in the same file by driving the hook the way each entry point does.

import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

import { useSettingsSurface } from "../../src/screens/settingsSurface";

function surface() {
  const setOpen = vi.fn();
  const { result, rerender } = renderHook(() => useSettingsSurface(setOpen));
  return { setOpen, result, rerender };
}

describe("useSettingsSurface", () => {
  it("opens on the modal's own default when the caller names nothing", () => {
    const { setOpen, result } = surface();
    act(() => result.current.open());
    expect(setOpen).toHaveBeenLastCalledWith(true);
    expect(result.current.panel).toBeNull();
    expect(result.current.anchor).toBeNull();
  });

  it("lands on the ribbon's anchor when the ribbon asks for it", () => {
    const { result } = surface();
    act(() => result.current.open("appearance", "appearance.ribbon"));
    expect(result.current.panel).toBe("appearance");
    expect(result.current.anchor).toBe("appearance.ribbon");
  });

  it("clears the panel and the anchor on close, so a ribbon anchor cannot survive", () => {
    const { setOpen, result } = surface();
    act(() => result.current.open("appearance", "appearance.ribbon"));
    act(() => result.current.close());
    expect(setOpen).toHaveBeenLastCalledWith(false);
    expect(result.current.panel).toBeNull();
    expect(result.current.anchor).toBeNull();
  });

  it("puts the keyboard command at the default after a ribbon visit", () => {
    // The reported sequence: ribbon → close → Cmd/Ctrl+,. Before the pair, the
    // third step reopened Appearance at the ribbon row.
    const { result } = surface();
    act(() => result.current.open("appearance", "appearance.ribbon"));
    act(() => result.current.close());
    act(() => result.current.open());
    expect(result.current.panel).toBeNull();
    expect(result.current.anchor).toBeNull();
  });

  it("still lands the AI onboarding entry on the AI panel", () => {
    const { result } = surface();
    act(() => result.current.open("ai"));
    expect(result.current.panel).toBe("ai");
    expect(result.current.anchor).toBeNull();
  });
});
