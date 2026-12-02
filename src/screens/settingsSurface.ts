// SPDX-License-Identifier: AGPL-3.0-only
// The one place that decides where Settings opens and what closing it clears.
//
// Two defects, one cause. Every entry point wrote `setSettingsOpen` itself and
// only the ribbon set a panel and an anchor, so:
//
//   - `app.open-settings` (Cmd/Ctrl+,) re-opened the last anchor, and the ribbon
//     command that was supposed to land on Appearance instead landed wherever the
//     previous session left the panel;
//   - nothing cleared the panel or the anchor on close, so a ribbon visit's
//     `appearance` panel outlived it and the NEXT plain open inherited it.
//
// The state lives in a hook rather than in `EditorChrome`'s body because the rule
// is worth a test that does not mount the editor: the open flag is owned above
// (it decides which modal is active), while the panel and anchor belong here.
import { useCallback, useState, type Dispatch, type SetStateAction } from "react";

import type { PanelId } from "../components/SettingsModal";

export interface SettingsSurface {
  /** The panel to open on, or `null` for the modal's own default. */
  panel: PanelId | null;
  /** The setting to scroll to inside that panel, or `null`. */
  anchor: string | null;
  /** Open on `panel`/`anchor`; both default to the modal's own default. */
  open: (panel?: PanelId | null, anchor?: string | null) => void;
  /** Close and forget both, so the next open starts from its own caller. */
  close: () => void;
}

export function useSettingsSurface(
  setOpen: Dispatch<SetStateAction<boolean>>,
): SettingsSurface {
  const [panel, setPanel] = useState<PanelId | null>(null);
  const [anchor, setAnchor] = useState<string | null>(null);

  const open = useCallback(
    (nextPanel: PanelId | null = null, nextAnchor: string | null = null) => {
      setPanel(nextPanel);
      setAnchor(nextAnchor);
      setOpen(true);
    },
    [setOpen],
  );

  const close = useCallback(() => {
    setOpen(false);
    // Both cleared, not merely ignored while closed. Keeping them is what made a
    // ribbon visit's anchor survive into the keyboard shortcut, and clearing only
    // on the next open would leave the modal's own close path (Escape, the X, a
    // backdrop click) unable to reset anything.
    setPanel(null);
    setAnchor(null);
  }, [setOpen]);

  return { panel, anchor, open, close };
}
