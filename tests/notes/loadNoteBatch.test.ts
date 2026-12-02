// Unit tests for `src/notes/loadNoteBatch.ts`. Mocks the Tauri `invoke`
// shim so tests run under Node without the desktop runtime.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import {
  NOTE_TITLES_CHUNK_SIZE,
  NOTE_TITLES_CHUNKS_IN_FLIGHT,
  loadNoteBatch,
} from "../../src/notes/loadNoteBatch";
import {
  resetVaultTrace,
  setVaultTraceEnabled,
  vaultTraceSnapshot,
} from "../../src/perf/vaultTrace";

/** Every case names a caller, exactly as production callers must. */
const load = (ids: string[], caller = "test") => loadNoteBatch(ids, caller);

beforeEach(() => {
  invokeMock.mockReset();
});

afterEach(() => {
  invokeMock.mockReset();
});

describe("loadNoteBatch: empty input", () => {
  it("returns [] without invoking the backend", async () => {
    const result = await load([]);
    expect(result).toEqual([]);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("loadNoteBatch: chunking + parallel dispatch", () => {
  it("sends a single chunk when ids.length <= cap", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "00000000-0000-7000-8000-000000000001",
          frontmatter_bytes: null,
          first_h1_line: null,
        },
      },
    ]);
    const ids = ["00000000-0000-7000-8000-000000000001"];
    await load(ids);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith(
      "plugin:notes|note_titles_batch",
      { ids },
    );
  });

  it("splits >cap input into multiple parallel invokes preserving order", async () => {
    const totalCount = NOTE_TITLES_CHUNK_SIZE + 5;
    const ids = Array.from(
      { length: totalCount },
      (_, i) => `00000000-0000-7000-8000-${i.toString().padStart(12, "0")}`,
    );

    // Each chunk returns a per-item Ok with the matching note_uuid.
    invokeMock.mockImplementation(
      (_cmd: string, args: { ids: string[] }) =>
        Promise.resolve(
          args.ids.map((id) => ({
            Ok: { note_uuid: id, frontmatter_bytes: null, first_h1_line: null },
          })),
        ),
    );

    const out = await load(ids);

    // Two chunks: 100 + 5.
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(out).toHaveLength(totalCount);
    out.forEach((rec, i) => {
      expect(rec.noteUuid).toBe(ids[i]);
    });
  });

  it("bounds how many chunks are in flight, whatever the vault size", async () => {
    // Twelve chunks, not two: the point is that the peak does not follow the
    // input. `Promise.all` over every chunk would open all twelve at once.
    const chunkCount = 12;
    const ids = Array.from(
      { length: NOTE_TITLES_CHUNK_SIZE * chunkCount },
      (_, i) => `00000000-0000-7000-8000-${i.toString().padStart(12, "0")}`,
    );
    let inFlight = 0;
    let peak = 0;
    invokeMock.mockImplementation(
      async (_cmd: string, args: { ids: string[] }) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return args.ids.map((id) => ({
          Ok: { note_uuid: id, frontmatter_bytes: null, first_h1_line: null },
        }));
      },
    );

    await load(ids);

    expect(invokeMock).toHaveBeenCalledTimes(chunkCount);
    expect(peak).toBeLessThanOrEqual(NOTE_TITLES_CHUNKS_IN_FLIGHT);
    expect(peak).toBeGreaterThan(1);
  });
});

describe("loadNoteBatch: title derivation (frontmatter `title:` only)", () => {
  it("derives the title from the frontmatter `title:` field", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "id-1",
          frontmatter_bytes: "title: FM Title\n",
          first_h1_line: "# H1 Ignored",
        },
      },
    ]);
    const [rec] = await load(["id-1"]);
    expect(rec.title).toBe("FM Title");
  });

  // Regression (MYND-191): a date-shaped title MUST be quoted on write, else
  // js-yaml re-types the bare `2026-06-07` to a Date and the title reads back as
  // null → "Untitled" (and daily-note title-keyed matching never finds it).
  it("reads a quoted date-shaped title back as the string", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "daily",
          frontmatter_bytes: 'title: "2026-06-07"\n',
          first_h1_line: null,
        },
      },
    ]);
    const [rec] = await load(["daily"]);
    expect(rec.title).toBe("2026-06-07");
  });

  // An unquoted date-shaped title makes js-yaml hand back a Date, not a string.
  // The value-strict raw-read fallback heals it back to the typed date string
  // (so older / imported / hand-edited notes show their title, not "Untitled").
  it("heals an UNquoted date-shaped title via the raw-read fallback", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "daily-legacy",
          frontmatter_bytes: "title: 2026-06-07\n",
          first_h1_line: null,
        },
      },
    ]);
    const [rec] = await load(["daily-legacy"]);
    expect(rec.title).toBe("2026-06-07");
  });

  // Same healing for int- / bool-shaped unquoted titles js-yaml re-types.
  it("heals UNquoted number- and bool-shaped titles via the raw-read fallback", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "num",
          frontmatter_bytes: "title: 42\n",
          first_h1_line: null,
        },
      },
      {
        Ok: {
          note_uuid: "bool",
          frontmatter_bytes: "title: true\n",
          first_h1_line: null,
        },
      },
    ]);
    const out = await load(["num", "bool"]);
    expect(out[0]?.title).toBe("42");
    expect(out[1]?.title).toBe("true");
  });

  it("yields null when frontmatter has no title field (no H1 fallback)", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "id-2",
          frontmatter_bytes: "tags: [a, b]\n",
          first_h1_line: "# H1 Title",
        },
      },
    ]);
    const [rec] = await load(["id-2"]);
    expect(rec.title).toBeNull();
  });

  it("yields null when no frontmatter present (no H1 fallback)", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "id-3",
          frontmatter_bytes: null,
          first_h1_line: "# H1 Title",
        },
      },
    ]);
    const [rec] = await load(["id-3"]);
    expect(rec.title).toBeNull();
  });

  it("treats malformed YAML frontmatter as no title", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "id-4",
          frontmatter_bytes: "title: : invalid yaml::\n",
          first_h1_line: "# H1 Ignored",
        },
      },
    ]);
    const [rec] = await load(["id-4"]);
    // Malformed YAML → js-yaml throws → parseFrontmatterSlice returns {} →
    // no title (and no H1 fallback).
    expect(rec.title).toBeNull();
  });

  // A duplicated top-level key makes js-yaml reject the block WHOLESALE
  // ("duplicated mapping key"). Returning `{}` there nulls title AND folder
  // together, so the note shows "Untitled" and reads as unfiled with no in-app
  // repair (the managed writers replace only the first occurrence, and no
  // scalar row can be deleted). The rescue drops later duplicates and re-parses.
  it("rescues a block with a duplicated `updated:` (title + folder + updated)", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "dup",
          frontmatter_bytes:
            "title: Real Title\nfolder: Getting started/\n" +
            "updated: 2026-10-10T11:50:48.248Z\n" +
            "updated: 2026-10-10T00:17:23.757Z\n",
          first_h1_line: null,
        },
      },
    ]);
    const [rec] = await load(["dup"]);
    expect(rec.title).toBe("Real Title");
    expect(rec.folder).toBe("Getting started/");
    // First occurrence wins, matching the value-strict readers.
    expect(rec.updatedAt?.toISOString()).toBe("2026-10-10T11:50:48.248Z");
  });
});

describe("loadNoteBatch: updated_at derivation", () => {
  it("parses RFC 3339 `updated:` to a Date", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "id-u1",
          frontmatter_bytes: "updated: 2026-05-10T12:00:00Z\n",
          first_h1_line: null,
        },
      },
    ]);
    const [rec] = await load(["id-u1"]);
    expect(rec.updatedAt).toBeInstanceOf(Date);
    expect(rec.updatedAt?.toISOString()).toBe("2026-05-10T12:00:00.000Z");
  });

  it("returns null when frontmatter has no `updated:` field", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "id-u2",
          frontmatter_bytes: "title: T\n",
          first_h1_line: null,
        },
      },
    ]);
    const [rec] = await load(["id-u2"]);
    expect(rec.updatedAt).toBeNull();
  });

  it("returns null when `updated:` value is unparseable", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "id-u3",
          frontmatter_bytes: "updated: not-a-date\n",
          first_h1_line: null,
        },
      },
    ]);
    const [rec] = await load(["id-u3"]);
    // js-yaml may parse "not-a-date" as a string; Date.parse on it
    // yields NaN; our derivation returns null.
    expect(rec.updatedAt).toBeNull();
  });
});

describe("loadNoteBatch: archived derivation (value-strict)", () => {
  it("exposes the timestamp for a valid RFC 3339 `archived:` value", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "id-a1",
          frontmatter_bytes: "archived: 2026-06-17T09:30:00Z\n",
          first_h1_line: null,
        },
      },
    ]);
    const [rec] = await load(["id-a1"]);
    expect(rec.archived).toBe("2026-06-17T09:30:00Z");
  });

  it("reads a non-timestamp `archived:` value as live (null)", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "id-a2",
          frontmatter_bytes: "archived: true\n",
          first_h1_line: null,
        },
      },
    ]);
    const [rec] = await load(["id-a2"]);
    expect(rec.archived).toBeNull();
  });

  it("yields null archived when the field is absent", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "id-a3",
          frontmatter_bytes: "title: T\n",
          first_h1_line: null,
        },
      },
    ]);
    const [rec] = await load(["id-a3"]);
    expect(rec.archived).toBeNull();
  });
});

describe("loadNoteBatch: hasSource provenance (url-bookmark / SYNC-16)", () => {
  // The unmanaged `source:` key signals a clipped link-only bookmark; the tab
  // strip swaps `file-text` for the `bookmark` glyph on its presence. Detection
  // is presence, NOT value-strict: any value counts.
  it("flags hasSource=true when a `source:` key is present (any value)", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "bm",
          frontmatter_bytes:
            'title: Example\nsource: https://example.com/article\nclipped: 2026-06-20\n',
          first_h1_line: null,
        },
      },
    ]);
    const [rec] = await load(["bm"]);
    expect(rec.hasSource).toBe(true);
  });

  it("flags hasSource=false for an ordinary note with no `source:` key", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "plain",
          frontmatter_bytes: "title: Ordinary\nupdated: 2026-06-20T10:00:00Z\n",
          first_h1_line: null,
        },
      },
    ]);
    const [rec] = await load(["plain"]);
    expect(rec.hasSource).toBe(false);
  });

  it("flags hasSource=false when no frontmatter is present", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "nofm",
          frontmatter_bytes: null,
          first_h1_line: "# Body only",
        },
      },
    ]);
    const [rec] = await load(["nofm"]);
    expect(rec.hasSource).toBe(false);
  });

  it("flags hasSource=false on a per-item error record", async () => {
    invokeMock.mockResolvedValueOnce([{ Err: { kind: "CannotDecrypt" } }]);
    const [rec] = await load(["bad"]);
    expect(rec.hasSource).toBe(false);
  });
});

describe("loadNoteBatch: per-item error pass-through", () => {
  it("surfaces per-item Err as TitleRecord with error + null title", async () => {
    invokeMock.mockResolvedValueOnce([
      { Err: { kind: "CannotDecrypt" } },
      {
        Ok: {
          note_uuid: "id-ok",
          frontmatter_bytes: "title: OK\n",
          first_h1_line: null,
        },
      },
      { Err: { kind: "NoteNotFound" } },
    ]);
    const ids = ["id-bad", "id-ok", "id-deleted"];
    const out = await load(ids);

    expect(out).toHaveLength(3);
    expect(out[0]?.title).toBeNull();
    expect(out[0]?.error).toEqual({ kind: "CannotDecrypt" });
    expect(out[0]?.noteUuid).toBe("id-bad");

    expect(out[1]?.title).toBe("OK");
    expect(out[1]?.error).toBeUndefined();

    expect(out[2]?.error).toEqual({ kind: "NoteNotFound" });
    expect(out[2]?.noteUuid).toBe("id-deleted");
  });
});

describe("loadNoteBatch: outer batch error propagation", () => {
  it("rejects when the underlying invoke rejects (BatchTooLarge etc.)", async () => {
    invokeMock.mockRejectedValueOnce({
      kind: "BatchTooLarge",
      detail: { cap: 100 },
    });
    await expect(load(["id-x"])).rejects.toMatchObject({
      kind: "BatchTooLarge",
    });
  });
});

describe("loadNoteBatch: cost attribution", () => {
  beforeEach(() => {
    resetVaultTrace();
    setVaultTraceEnabled(true);
  });

  afterEach(() => {
    setVaultTraceEnabled(false);
    resetVaultTrace();
  });

  it("attributes the batch and the decrypted note count to the caller", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        Ok: {
          note_uuid: "00000000-0000-7000-8000-000000000001",
          frontmatter_bytes: null,
          first_h1_line: null,
        },
      },
    ]);
    await load(["00000000-0000-7000-8000-000000000001"], "settings.ai-panel");
    const rows = vaultTraceSnapshot();
    const batchRow = rows.find((r) => r.event === "note_titles_batch");
    const decryptedRow = rows.find((r) => r.event === "notes_decrypted");
    expect(batchRow?.caller).toBe("settings.ai-panel");
    expect(batchRow?.count).toBe(1);
    expect(decryptedRow?.caller).toBe("settings.ai-panel");
    expect(decryptedRow?.count).toBe(1);
  });

  it("records nothing when the trace is off", async () => {
    setVaultTraceEnabled(false);
    invokeMock.mockResolvedValueOnce([]);
    await load([]);
    expect(vaultTraceSnapshot()).toEqual([]);
  });
});
