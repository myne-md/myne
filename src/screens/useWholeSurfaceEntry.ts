// The whole-surface entry rule, applied (myne-md/myne#70, myne-md/myne#73).
//
// `wholeSurfaceTabClosesRight` answers whether the right column should be hidden
// on this entry; this hook holds WHEN the answer applies. It owns the
// once-per-entry latch and the view-scoped flag, so the column comes back when the
// tab is left, and the only thing it can reach is the caller's own state. Never
// `toggleRightCollapsed`: that setter writes `vault.prefs`, which is the bug both
// issues exist for. Extracted from `Editor` because the effect is the half that
// shipped wrong twice, and a hook can be mounted by a test where the Editor
// cannot.

import { useCallback, useEffect, useRef, useState } from "react";
import { applyWholeSurfaceEntry, type EditorLayoutController } from "./editorLayout";

export interface WholeSurfaceEntryRight {
  /** Whether the right column is hidden for the current visit. */
  hidden: boolean;
  /** Bring it back: the user's own toggle, and the reset on leaving the tab. */
  reveal: () => void;
}

export function useWholeSurfaceEntryRight(input: {
  wholeSurfaceTabFocused: boolean;
  paneCount: number;
  layout: Pick<EditorLayoutController, "hydrated" | "rightCollapsed">;
}): WholeSurfaceEntryRight {
  const [hidden, setHidden] = useState(false);
  // **Once per ENTRY, not once per transition** (myne-md/myne#913, second report).
  // A session restored ON such a tab never transitions into it, so the latch is
  // reset by LEAVING instead, which is also what keeps a manual reopen working.
  const handledForEntry = useRef(false);
  const { wholeSurfaceTabFocused, paneCount, layout } = input;

  useEffect(() => {
    // Leaving the tab, or splitting the pane, starts a new entry and restores the
    // column. A split is not an entry: the trees are in use there.
    if (!wholeSurfaceTabFocused || paneCount !== 1) {
      handledForEntry.current = false;
      setHidden(false);
      return;
    }
    // **It waits for the layout to hydrate.** The persisted read REPLACES the
    // state when it lands, so an entry taken before it would be undone silently.
    applyWholeSurfaceEntry(
      {
        wholeSurfaceTabFocused,
        paneCount,
        hydrated: layout.hydrated,
        rightCollapsed: layout.rightCollapsed,
        handledForEntry: handledForEntry.current,
      },
      { hideRightColumn: () => setHidden(true) },
    );
    if (layout.hydrated) handledForEntry.current = true;
  }, [wholeSurfaceTabFocused, paneCount, layout.hydrated, layout.rightCollapsed, layout]);

  const reveal = useCallback(() => setHidden(false), []);
  return { hidden, reveal };
}
