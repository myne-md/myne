import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the Tauri IPC bridge so we can assert the exact command name each wrapper
// sends — this pins the WebView↔Rust contract against the backend, which is the
// same job `commands.test.ts` does for the plugin commands (defect K03).
const invoke = vi.fn(async () => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

import { crashRecordClear, crashRecordState } from "../src/lib/crashRecord";

beforeEach(() => invoke.mockClear());

describe("crash record command wrappers (defect K03)", () => {
  it("crashRecordState → crash_record_state, with no plugin prefix", async () => {
    // The names are the desktop's (`src/platform/diagnostics.ts` invokes
    // `plugin:diagnostics|crash_record_state`). Mobile registers the same two as
    // APPLICATION commands, so the prefix is the one thing that differs and a
    // copy-paste of the desktop string here would be refused by the router.
    invoke.mockResolvedValueOnce({ at_epoch_seconds: 1_760_000_000 });
    await expect(crashRecordState()).resolves.toEqual({ at_epoch_seconds: 1_760_000_000 });
    expect(invoke).toHaveBeenCalledWith("crash_record_state");
  });

  it("crashRecordState passes null through as 'there is no record'", async () => {
    invoke.mockResolvedValueOnce(null);
    await expect(crashRecordState()).resolves.toBeNull();
  });

  it("a malformed record's zero date is passed through, never normalised", async () => {
    // `0` means "present but unreadable" host-side. Folding it into `null` here
    // would make the surface hide a crash, which is the one thing a no-consent
    // artefact's disclosure may not do.
    invoke.mockResolvedValueOnce({ at_epoch_seconds: 0 });
    await expect(crashRecordState()).resolves.toEqual({ at_epoch_seconds: 0 });
  });

  it("a refused read REJECTS rather than answering 'no record'", async () => {
    // The panel renders a third state for this. If the wrapper swallowed the
    // rejection into `null`, an unreadable host would render as a device with no
    // crash record.
    invoke.mockRejectedValueOnce(new Error("state not managed"));
    await expect(crashRecordState()).rejects.toThrow();
  });

  it("crashRecordClear → crash_record_clear", async () => {
    await crashRecordClear();
    expect(invoke).toHaveBeenCalledWith("crash_record_clear");
  });
});
