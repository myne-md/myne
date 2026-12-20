// New and empty tabs land on the Home board; the old chooser is gone.
//
// PaneView deliberately has no full component harness in this suite (it mounts
// the editor, the workspace and a stack of IPC). The state half is proven in
// `workspaceContext.test.tsx` (`openHomeInPane`); this spec pins the PaneView/
// workspaces wiring and that the chooser component is not left behind.

import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PANE_VIEW = fileURLToPath(
  new URL("../../src/notes/components/PaneView.tsx", import.meta.url),
);
const CHOOSER = fileURLToPath(
  new URL("../../src/notes/components/NewTabChooser.tsx", import.meta.url),
);

const SRC = readFileSync(PANE_VIEW, "utf8");

describe("new and empty tabs show Home", () => {
  it("renders HomeSurface when the pane has no active tab", () => {
    expect(SRC).toContain("if (isHome || leaf.activeTab === null)");
    expect(SRC, "the chooser import is gone").not.toContain("NewTabChooser");
  });

  it("wires the tab strip's + to open the Home tab in that pane", () => {
    expect(SRC).toContain("onNewTab={() => ws.openHomeInPane(leaf.id)}");
  });

  it("deletes the chooser component itself", () => {
    expect(existsSync(CHOOSER)).toBe(false);
  });
});
