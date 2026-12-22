// PaneView's remote-origin delivery wiring (issue #49 item 7).
//
// PaneView has no component-level harness in this suite; these source assertions
// pin the wiring that routes annotated remote transactions through the autosave
// clean/dirty policy instead of the local user-edit path.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const SRC = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "src",
    "notes",
    "components",
    "PaneView.tsx",
  ),
  "utf8",
);

describe("PaneView remote-origin changes", () => {
  it("routes remote changes through setContent and acceptRemoteBody, not editedNotesRef", () => {
    const start = SRC.indexOf("const handleRemoteChange = useCallback(");
    expect(start, "handleRemoteChange must exist").toBeGreaterThan(-1);
    const end = SRC.indexOf("handleRemoteChangeRef.current = handleRemoteChange;", start);
    expect(end).toBeGreaterThan(start);
    const body = SRC.slice(start, end);
    expect(body).toContain("setContent(next)");
    expect(body).toContain("autosaveRef.current.acceptRemoteBody(next)");
    expect(body).not.toContain("editedNotesRef");
  });

  it("uses the remote handler in the no-view drain fallback and passes it to CMEditor", () => {
    expect(SRC).toMatch(/handleRemoteChangeRef\.current\(applySplicesToText\(/);
    const primary = SRC.slice(SRC.indexOf("<CMEditor"));
    expect(primary).toContain("onRemoteChange={handleRemoteChange}");
  });
});
