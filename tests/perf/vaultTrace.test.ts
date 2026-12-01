// Unit tests for `src/perf/vaultTrace.ts`: the development-only cost recorder's
// aggregation, its one-line-per-surface printing, and its off-by-default rule.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  printVaultTrace,
  recordVaultTrace,
  resetVaultTrace,
  setVaultTraceEnabled,
  traceVaultSpan,
  vaultTraceEnabled,
  vaultTraceSnapshot,
} from "../../src/perf/vaultTrace";

beforeEach(() => {
  resetVaultTrace();
  setVaultTraceEnabled(false);
});

afterEach(() => {
  setVaultTraceEnabled(false);
  resetVaultTrace();
  vi.restoreAllMocks();
});

describe("vaultTrace: off by default", () => {
  it("records nothing while disabled", () => {
    expect(vaultTraceEnabled()).toBe(false);
    recordVaultTrace("notes_decrypted", "settings.ai-panel", 374);
    expect(vaultTraceSnapshot()).toEqual([]);
  });

  it("prints nothing while disabled", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    recordVaultTrace("vault_sweep", "sidebar.refresh-all");
    expect(printVaultTrace()).toEqual([]);
    expect(info).not.toHaveBeenCalled();
  });
});

describe("vaultTrace: aggregation", () => {
  beforeEach(() => setVaultTraceEnabled(true));

  it("folds repeats of one event and one caller into a single row", () => {
    recordVaultTrace("note_titles_batch", "folder-paths");
    recordVaultTrace("note_titles_batch", "folder-paths");
    recordVaultTrace("notes_decrypted", "folder-paths", 374);
    const rows = vaultTraceSnapshot();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.event === "note_titles_batch")?.count).toBe(2);
    expect(rows.find((r) => r.event === "notes_decrypted")?.count).toBe(374);
  });

  it("keeps the same event under two callers apart", () => {
    recordVaultTrace("notes_decrypted", "folder-paths", 374);
    recordVaultTrace("notes_decrypted", "sidebar.refresh-all", 374);
    const rows = vaultTraceSnapshot().filter((r) => r.event === "notes_decrypted");
    expect(rows.map((r) => r.caller)).toEqual(["folder-paths", "sidebar.refresh-all"]);
  });

  it("orders rows by caller so two runs print the same way", () => {
    recordVaultTrace("vault_sweep", "z-surface");
    recordVaultTrace("vault_sweep", "a-surface");
    expect(vaultTraceSnapshot().map((r) => r.caller)).toEqual([
      "a-surface",
      "z-surface",
    ]);
  });

  it("timing a span records its duration and still propagates a rejection", async () => {
    await expect(
      traceVaultSpan("tag_pass", "ai.tag-suggestion", async () => {
        throw new Error("model missing");
      }),
    ).rejects.toThrow("model missing");
    const [row] = vaultTraceSnapshot();
    expect(row.event).toBe("tag_pass");
    expect(row.caller).toBe("ai.tag-suggestion");
    expect(row.count).toBe(1);
  });
});

describe("vaultTrace: printed line shape", () => {
  beforeEach(() => setVaultTraceEnabled(true));

  it("prints one line per surface with that surface's counts", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    recordVaultTrace("vault_sweep", "sidebar.refresh-all");
    recordVaultTrace("note_titles_batch", "folder-paths");
    recordVaultTrace("notes_decrypted", "folder-paths", 374);
    const lines = printVaultTrace();
    expect(lines).toEqual([
      "[vault-trace] surface=folder-paths note_titles_batch=1 notes_decrypted=374",
      "[vault-trace] surface=sidebar.refresh-all vault_sweep=1",
    ]);
    expect(info).toHaveBeenCalledTimes(2);
  });

  it("carries counts and surface names only, never note text", () => {
    recordVaultTrace("notes_decrypted", "sidebar.refresh-all", 12);
    const [line] = printVaultTrace();
    expect(line).toBe("[vault-trace] surface=sidebar.refresh-all notes_decrypted=12");
    expect(line).not.toMatch(/title|folder=|\.md|notes\//);
  });

  it("prints a rounded duration when a row accumulated one", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    await traceVaultSpan("tag_pass", "ai.tag-suggestion", async () => undefined);
    const [line] = printVaultTrace();
    expect(line).toMatch(
      /^\[vault-trace\] surface=ai\.tag-suggestion tag_pass=1\(\d+ms\)$/,
    );
  });
});

describe("vaultTrace: reset", () => {
  it("drops every row when recording stops", () => {
    setVaultTraceEnabled(true);
    recordVaultTrace("vault_sweep", "sidebar.refresh-all");
    setVaultTraceEnabled(false);
    expect(vaultTraceSnapshot()).toEqual([]);
  });
});
