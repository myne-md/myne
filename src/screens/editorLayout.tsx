// Editor three-pane layout state — sidebar widths + collapse flags (MYND-137).
//
// Single source of truth for the resizable/collapsible sidebars, consumed by
// `Editor.tsx`'s `EditorChrome`. Loads the persisted layout from the encrypted
// `vault.prefs` blob, clamps every read into range, and debounce-persists user
// changes. The width math is `layoutClamp.ts`'s; this hook owns the React and IO
// wiring, and its two StrictMode guards (React 19 double-render): a one-shot load
// behind `hydratedRef`, and a persist that only fires after a real user change.

import { useCallback, useEffect, useRef, useState } from "react";
import { prefsRead, setEditorLayout, type EditorLayout } from "../lib/prefs";
import {
  clampSidebarWidth,
  clampSidebarWidthForLayout,
  DEFAULT_LEFT_WIDTH,
  DEFAULT_RIGHT_WIDTH,
  LEFT_BOUNDS,
  RIGHT_BOUNDS,
} from "./layoutClamp";

export interface EditorLayoutState {
  leftWidth: number;
  rightWidth: number;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
}

export interface EditorLayoutController extends EditorLayoutState {
  /** Set the left sidebar width from a raw (drag/keyboard) value. The
   *  value is clamped into range and, when `containerWidth` is given,
   *  bounded so the center pane keeps its minimum. */
  setLeftWidth: (raw: number, containerWidth?: number) => void;
  /** Set the right sidebar width — symmetric to {@link setLeftWidth}. */
  setRightWidth: (raw: number, containerWidth?: number) => void;
  /** Collapse/expand the left sidebar (independent of the right). Expand
   *  restores the last non-collapsed width (it is never zeroed). */
  toggleLeftCollapsed: () => void;
  /** Collapse/expand the right sidebar (independent of the left). */
  toggleRightCollapsed: () => void;
  /**
   * Whether the persisted layout has been read yet (myne-md/myne#913). A caller
   * that changes the layout on its own must wait for this: the initial read
   * REPLACES the state when it lands, so anything set before it is undone
   * silently. Exposed rather than assumed, because "it is hydrated by now" is
   * exactly the assumption that failed.
   */
  hydrated: boolean;
}

/**
 * Whether a tab that owns the whole surface hides the RIGHT column on this
 * entry. The agent tab (myne-md/myne#913) and the calendar (myne-md/myne#1037)
 * qualify, both own their chrome, and the right column is the AI chat's home.
 *
 * **The right column only** (myne-md/myne#70). Closing the note tree here ran
 * through the user's own toggle, so it reached `vault.prefs` and stayed gone; a
 * tab switch is not a layout choice.
 *
 * Pure so the cases assert without mounting the Editor. No entry, no hydration,
 * an entry already handled, or a shut column: false. A SPLIT workspace is left
 * alone because the backlinks pane is the other pane's context.
 */
export interface WholeSurfaceEntry {
  wholeSurfaceTabFocused: boolean;
  paneCount: number;
  hydrated: boolean;
  rightCollapsed: boolean;
  handledForEntry: boolean;
}

export function wholeSurfaceTabClosesRight(input: WholeSurfaceEntry): boolean {
  if (!input.wholeSurfaceTabFocused || input.paneCount !== 1) return false;
  if (!input.hydrated) return false;
  if (input.handledForEntry) return false;
  return !input.rightCollapsed;
}

/** The one action the entry rule may take: hide the right column for this visit,
 *  never persist it (myne-md/myne#73). A caller passes a state setter, never
 *  `toggleRightCollapsed`, which is the setter whose write was the bug. */
export interface WholeSurfaceEntryApplier {
  hideRightColumn: () => void;
}

/** Apply the entry rule. Extracted so a spy can assert the CALL PATH as well as
 *  the decision (myne-md/myne#70), which a boolean return cannot. */
export function applyWholeSurfaceEntry(
  input: WholeSurfaceEntry,
  applier: WholeSurfaceEntryApplier,
): void {
  if (!wholeSurfaceTabClosesRight(input)) return;
  applier.hideRightColumn();
}

/** Debounce window for persisting layout changes to `vault.prefs`. Long
 *  enough that a continuous drag coalesces into one write on settle. */
const PERSIST_DEBOUNCE_MS = 400;

const DEFAULT_STATE: EditorLayoutState = {
  leftWidth: DEFAULT_LEFT_WIDTH,
  rightWidth: DEFAULT_RIGHT_WIDTH,
  leftCollapsed: false,
  rightCollapsed: false,
};

export function useEditorLayout(): EditorLayoutController {
  const [state, setState] = useState<EditorLayoutState>(DEFAULT_STATE);
  // Mirror of `hydratedRef` as STATE, because the ref alone cannot wake a
  // consumer's effect. See `EditorLayoutController.hydrated`.
  const [hydrated, setHydrated] = useState(false);

  // `hydratedRef` flips true once the initial prefs read resolves (or fails).
  // `dirtyRef` gates the persist effect, so an uncustomized vault's `vault.prefs`
  // stays free of `editor_layout` (protocol §9.5.2's omit-when-unset invariant).
  // A VIEW-SCOPED collapse must not set it (myne-md/myne#73).
  const hydratedRef = useRef(false);
  const dirtyRef = useRef(false);

  // ---- load (one-shot, StrictMode-guarded) ----
  useEffect(() => {
    if (hydratedRef.current) return;
    let cancelled = false;
    void (async () => {
      try {
        const prefs = await prefsRead();
        const layout = prefs.editor_layout;
        if (!cancelled && layout) {
          setState({
            leftWidth: clampSidebarWidth(layout.left_width, LEFT_BOUNDS, DEFAULT_LEFT_WIDTH),
            rightWidth: clampSidebarWidth(layout.right_width, RIGHT_BOUNDS, DEFAULT_RIGHT_WIDTH),
            leftCollapsed: layout.left_collapsed === true,
            rightCollapsed: layout.right_collapsed === true,
          });
        }
      } catch (err) {
        // Absent / locked / decode-fail collapses to defaults on the Rust
        // side; any thrown error here just leaves the default state.
        if (import.meta.env.DEV) {
          // eslint-disable-next-line no-console
          console.warn("[editorLayout] prefs load failed; using defaults:", err);
        }
      } finally {
        if (!cancelled) {
          hydratedRef.current = true;
          setHydrated(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // ---- persist (debounced, only after a real user change) ----
  useEffect(() => {
    if (!hydratedRef.current || !dirtyRef.current) return;
    const payload: EditorLayout = {
      left_width: state.leftWidth,
      right_width: state.rightWidth,
      left_collapsed: state.leftCollapsed,
      right_collapsed: state.rightCollapsed,
    };
    const handle = setTimeout(() => {
      void setEditorLayout(payload).catch((err) => {
        // Disk-write failure: in-memory state stays the source of truth
        // until the next successful write. Non-fatal.
        if (import.meta.env.DEV) {
          // eslint-disable-next-line no-console
          console.warn("[editorLayout] persist failed:", err);
        }
      });
    }, PERSIST_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [state]);

  const setLeftWidth = useCallback((raw: number, containerWidth?: number) => {
    dirtyRef.current = true;
    setState((prev) => ({
      ...prev,
      leftWidth: clampSidebarWidthForLayout(
        raw,
        LEFT_BOUNDS,
        DEFAULT_LEFT_WIDTH,
        containerWidth ?? NaN,
        prev.rightCollapsed ? 0 : prev.rightWidth,
      ),
    }));
  }, []);

  const setRightWidth = useCallback((raw: number, containerWidth?: number) => {
    dirtyRef.current = true;
    setState((prev) => ({
      ...prev,
      rightWidth: clampSidebarWidthForLayout(
        raw,
        RIGHT_BOUNDS,
        DEFAULT_RIGHT_WIDTH,
        containerWidth ?? NaN,
        prev.leftCollapsed ? 0 : prev.leftWidth,
      ),
    }));
  }, []);

  const toggleLeftCollapsed = useCallback(() => {
    dirtyRef.current = true;
    setState((prev) => ({ ...prev, leftCollapsed: !prev.leftCollapsed }));
  }, []);

  const toggleRightCollapsed = useCallback(() => {
    dirtyRef.current = true;
    setState((prev) => ({ ...prev, rightCollapsed: !prev.rightCollapsed }));
  }, []);

  return {
    ...state,
    hydrated,
    setLeftWidth,
    setRightWidth,
    toggleLeftCollapsed,
    toggleRightCollapsed,
  };
}
