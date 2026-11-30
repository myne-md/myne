// @vitest-environment jsdom
//
// The whole-surface entry hook (myne-md/myne#70, myne-md/myne#73). The pure
// decision is covered in `responsiveCollapse.test.ts`; this mounts the HOOK, which
// is the half that shipped wrong twice: the effect reached a setter that wrote the
// layout to `vault.prefs`, and the regression had no test because no test mounts
// `Editor`. The controller here is a spy, so "entering writes no `editor_layout`"
// is asserted as "the persisting setter is never called".

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useWholeSurfaceEntryRight } from "../../src/screens/useWholeSurfaceEntry";

afterEach(() => {
  vi.clearAllMocks();
});

/** The seam under test: a controller whose persist setter records itself. */
function controller(hydrated = true, rightCollapsed = false) {
  return { hydrated, rightCollapsed, toggleRightCollapsed: vi.fn() };
}

const focus = { wholeSurfaceTabFocused: true, paneCount: 1 };

describe("useWholeSurfaceEntryRight", () => {
  it("hides the column on entry without ever reaching the persisting setter", () => {
    const layout = controller();
    const { result } = renderHook(() => useWholeSurfaceEntryRight({ ...focus, layout }));

    expect(result.current.hidden).toBe(true);
    expect(layout.toggleRightCollapsed).not.toHaveBeenCalled();
  });

  it("restores the column when the tab is left, and again on the next visit", () => {
    const layout = controller();
    const { result, rerender } = renderHook(
      (props: { wholeSurfaceTabFocused: boolean }) =>
        useWholeSurfaceEntryRight({ ...focus, ...props, layout }),
      { initialProps: { wholeSurfaceTabFocused: true } },
    );
    expect(result.current.hidden).toBe(true);

    rerender({ wholeSurfaceTabFocused: false });
    expect(result.current.hidden).toBe(false);

    // A second visit is a new entry, so the rule applies again (myne-md/myne#913).
    rerender({ wholeSurfaceTabFocused: true });
    expect(result.current.hidden).toBe(true);
  });

  it("does not fight a reopen: revealed once, it stays revealed for the visit", () => {
    const layout = controller();
    const { result, rerender } = renderHook(() => useWholeSurfaceEntryRight({ ...focus, layout }));
    act(() => result.current.reveal());
    expect(result.current.hidden).toBe(false);

    rerender();
    expect(result.current.hidden).toBe(false);
    expect(layout.toggleRightCollapsed).not.toHaveBeenCalled();
  });

  it("waits for the persisted layout before hiding anything", () => {
    const layout = controller(false);
    const { result, rerender } = renderHook(() => useWholeSurfaceEntryRight({ ...focus, layout }));
    expect(result.current.hidden).toBe(false);

    // The read landed: the entry applies now, and only through the state setter.
    layout.hydrated = true;
    rerender();
    expect(result.current.hidden).toBe(true);
    expect(layout.toggleRightCollapsed).not.toHaveBeenCalled();
  });

  it("leaves a split workspace and a column the user shut alone", () => {
    const split = controller();
    const splitView = renderHook(() =>
      useWholeSurfaceEntryRight({ wholeSurfaceTabFocused: true, paneCount: 2, layout: split }),
    );
    expect(splitView.result.current.hidden).toBe(false);

    const shut = controller(true, true);
    const shutView = renderHook(() => useWholeSurfaceEntryRight({ ...focus, layout: shut }));
    expect(shutView.result.current.hidden).toBe(false);
  });
});
