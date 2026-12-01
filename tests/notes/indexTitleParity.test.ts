// Parity tests for the two title derivations myne-md/myne#81 made load-bearing:
// the index's (`deriveTitleFolder`, reached through `reindexNoteFromBody`) and the
// sidebar's (`recordFromSlice`, reached through `loadNoteBatch`). The sidebar now
// reads titles from the index, so the two must agree for every note, including
// the ones where a YAML parser retypes the value.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { loadNoteBatch } from "../../src/notes/loadNoteBatch";
import { reindexNoteFromBody } from "../../src/notes/vaultIndices";
import { __resetIndexNonceForTest } from "../../src/notes/indexNonce";

const NOTE_ID = "00000000-0000-7000-8000-000000000001";

/** The title the index stores, read off the apply call the reindex makes. */
async function indexTitle(body: string): Promise<string | null> {
  invokeMock.mockResolvedValue(undefined);
  await reindexNoteFromBody(NOTE_ID, body);
  const applyCall = invokeMock.mock.calls.find(
    (c) => c[0] === "plugin:vault-indices|vault_indices_apply",
  );
  if (applyCall === undefined) throw new Error("no apply call");
  return (applyCall[1] as { title: string | null }).title;
}

/** The title the sidebar derives from the same body. */
async function sidebarTitle(body: string): Promise<string | null> {
  invokeMock.mockResolvedValue([
    {
      Ok: {
        note_uuid: NOTE_ID,
        frontmatter_bytes: body.startsWith("---")
          ? body.slice(body.indexOf("---") + 3, body.indexOf("\n---", 3))
          : null,
        first_h1_line: null,
      },
    },
  ]);
  const [record] = await loadNoteBatch([NOTE_ID], "test");
  return record.title;
}

async function both(body: string): Promise<[string | null, string | null]> {
  const index = await indexTitle(body);
  invokeMock.mockReset();
  const sidebar = await sidebarTitle(body);
  invokeMock.mockReset();
  return [index, sidebar];
}

beforeEach(() => {
  invokeMock.mockReset();
  __resetIndexNonceForTest();
});

afterEach(() => {
  invokeMock.mockReset();
  __resetIndexNonceForTest();
});

describe("index and sidebar title derivations agree", () => {
  it("a quoted string title", async () => {
    const [index, sidebar] = await both('---\ntitle: "Alpha"\n---\n\nbody\n');
    expect(index).toBe("Alpha");
    expect(sidebar).toBe("Alpha");
  });

  it("an unquoted title", async () => {
    const [index, sidebar] = await both("---\ntitle: Beta\n---\n\nbody\n");
    expect(index).toBe("Beta");
    expect(sidebar).toBe("Beta");
  });

  it("an unquoted date-shaped title, which YAML retypes", async () => {
    // The case the parity fix exists for: js-yaml hands back a Date, so a reader
    // that requires a string would answer null and render "Untitled".
    const [index, sidebar] = await both(
      "---\ntitle: 2026-06-07\n---\n\nbody\n",
    );
    expect(index).toBe("2026-06-07");
    expect(sidebar).toBe("2026-06-07");
  });

  it("an integer-shaped title", async () => {
    const [index, sidebar] = await both("---\ntitle: 2026\n---\n\nbody\n");
    expect(index).toBe("2026");
    expect(sidebar).toBe("2026");
  });

  it("a boolean-shaped title", async () => {
    const [index, sidebar] = await both("---\ntitle: true\n---\n\nbody\n");
    expect(index).toBe("true");
    expect(sidebar).toBe("true");
  });

  it("no title key at all", async () => {
    const [index, sidebar] = await both("---\nfolder: Projects/\n---\n\nbody\n");
    expect(index).toBeNull();
    expect(sidebar).toBeNull();
  });

  it("an empty title, which is untitled rather than blank", async () => {
    const [index, sidebar] = await both('---\ntitle: ""\n---\n\nbody\n');
    expect(index).toBeNull();
    expect(sidebar).toBeNull();
  });

  it("a heading with no title key, which is NOT a title", async () => {
    // Neither reader falls back to the first heading, and the stale comment that
    // claimed one did is gone.
    const [index, sidebar] = await both("# Heading\n\nbody\n");
    expect(index).toBeNull();
    expect(sidebar).toBeNull();
  });

  it("a duplicated top-level key, which js-yaml rejects wholesale", async () => {
    // The batch reader rescues this shape by keeping the first occurrence; the
    // index reads the dialect parser's answer, which is `parsed: null` and used
    // to file the note at the root as Untitled. Both must answer the same title.
    const [index, sidebar] = await both(
      "---\ntitle: First\ntitle: Second\nfolder: Notes/\n---\n\nbody\n",
    );
    expect(index).toBe("First");
    expect(sidebar).toBe("First");
  });

  it("rescues the marker fields a duplicated top-level key would hide", async () => {
    // `hasSource` and `updatedAt` come off the parsed map rather than the raw
    // text, so the same duplicate-key rescue has to reach the marker block too.
    const fm =
      "title: First\ntitle: Second\nsource: https://example.com/a\nupdated: 2026-05-01T10:00:00Z";
    invokeMock.mockResolvedValue(undefined);
    await reindexNoteFromBody(NOTE_ID, `---\n${fm}\n---\n\nbody\n`);
    const apply = invokeMock.mock.calls.find(
      (c) => c[0] === "plugin:vault-indices|vault_indices_apply",
    );
    const args = apply![1] as {
      flags: { hasSource: boolean; updated: number | null };
    };
    expect(args.flags.hasSource).toBe(true);
    expect(args.flags.updated).not.toBeNull();

    invokeMock.mockReset();
    invokeMock.mockResolvedValue([
      { Ok: { note_uuid: NOTE_ID, frontmatter_bytes: fm, first_h1_line: null } },
    ]);
    const [record] = await loadNoteBatch([NOTE_ID], "test");
    expect(record.hasSource).toBe(true);
    expect(record.updatedAt).not.toBeNull();
  });
});
