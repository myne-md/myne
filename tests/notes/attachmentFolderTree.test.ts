import { describe, expect, it } from "vitest";

import {
  attachmentFolderAncestors,
  attachmentFolderLeaf,
  attachmentFolderPath,
  attachmentFolderTail,
  buildAttachmentFolderTree,
  canonicalAttachmentFolder,
  findAttachmentFolder,
} from "../../src/notes/attachmentFolderTree";

const entries = (...folders: string[]) => folders.map((folder) => ({ folder }));

describe("canonicalAttachmentFolder", () => {
  it("adds the trailing slash the catalog and prefs both store", () => {
    expect(canonicalAttachmentFolder("Travel")).toBe("Travel/");
    expect(canonicalAttachmentFolder("Travel/2024")).toBe("Travel/2024/");
    expect(canonicalAttachmentFolder("Travel/2024/")).toBe("Travel/2024/");
  });

  it("collapses duplicate slashes and the empty folder to the root", () => {
    expect(canonicalAttachmentFolder("//Travel//2024//")).toBe("Travel/2024/");
    expect(canonicalAttachmentFolder("")).toBe("");
    expect(canonicalAttachmentFolder("/")).toBe("");
  });
});

describe("attachmentFolderLeaf and attachmentFolderAncestors", () => {
  it("names the leaf without a slash", () => {
    expect(attachmentFolderLeaf("Travel/2024/")).toBe("2024");
    expect(attachmentFolderLeaf("Travel/")).toBe("Travel");
  });

  it("lists every ancestor from the root down, inclusive", () => {
    expect(attachmentFolderAncestors("Travel/2024/Passport/")).toEqual([
      "Travel/",
      "Travel/2024/",
      "Travel/2024/Passport/",
    ]);
    expect(attachmentFolderAncestors("")).toEqual([]);
  });

  it("joins a new folder name onto its parent", () => {
    expect(attachmentFolderPath("Travel/", "2024")).toBe("Travel/2024/");
    expect(attachmentFolderPath("", "Travel")).toBe("Travel/");
  });
});

describe("buildAttachmentFolderTree", () => {
  it("creates the ancestors of a filed folder", () => {
    const roots = buildAttachmentFolderTree(entries("Travel/2024/"));
    expect(roots).toHaveLength(1);
    expect(roots[0]!.path).toBe("Travel/");
    expect(roots[0]!.children.map((c) => c.path)).toEqual(["Travel/2024/"]);
    // The one entry is filed in `2024/`, so the parent holds nothing of its own
    // and still totals one.
    expect(roots[0]!.fileCount).toBe(0);
    expect(roots[0]!.totalCount).toBe(1);
    expect(roots[0]!.children[0]!.fileCount).toBe(1);
  });

  it("keeps a folder that only prefs know about, which is the empty one", () => {
    const roots = buildAttachmentFolderTree([], ["Invoices/"]);
    expect(roots.map((r) => r.path)).toEqual(["Invoices/"]);
  });

  it("counts files per folder and rolls the subtree total up", () => {
    const roots = buildAttachmentFolderTree(
      entries("Travel/", "Travel/2024/", "Travel/2024/", "Travel/2025/"),
    );
    const travel = roots[0]!;
    expect(travel.fileCount).toBe(1);
    expect(travel.totalCount).toBe(4);
    const year = travel.children.find((c) => c.name === "2024")!;
    expect(year.fileCount).toBe(2);
    expect(year.totalCount).toBe(2);
  });

  it("treats case as one folder and keeps the first spelling", () => {
    const roots = buildAttachmentFolderTree(entries("Travel/", "travel/", "TRAVEL/"));
    expect(roots).toHaveLength(1);
    // Three filings in one folder: identity is case-insensitive, the display
    // case is whatever arrived first.
    expect(roots[0]!.fileCount).toBe(3);
    expect(roots[0]!.path).toBe("Travel/");
  });

  it("ignores the root folder, which is the unfiled list itself", () => {
    expect(buildAttachmentFolderTree(entries("", "/"), ["", "/"])).toEqual([]);
  });

  it("sorts siblings by display name, case-insensitively", () => {
    const roots = buildAttachmentFolderTree(entries("beta/", "Alpha/", "gamma/"));
    expect(roots.map((r) => r.name)).toEqual(["Alpha", "beta", "gamma"]);
  });

  it("never repeats a folder that both an entry and prefs name", () => {
    const roots = buildAttachmentFolderTree(entries("Travel/"), ["Travel/"]);
    expect(roots).toHaveLength(1);
    expect(roots[0]!.fileCount).toBe(1);
  });
});

describe("attachmentFolderTail", () => {
  it("returns the tail below a display-cased prefix", () => {
    expect(attachmentFolderTail("Travel/2024/Passport/", "Travel/")).toBe("2024/Passport");
    expect(attachmentFolderTail("Travel/2024/", "Travel/2024/")).toBe("");
  });

  it("matches the prefix case-insensitively, like folder identity", () => {
    expect(attachmentFolderTail("travel/2024/", "Travel/")).toBe("2024");
    expect(attachmentFolderTail("TRAVEL/2024/", "travel/")).toBe("2024");
  });

  it("rejects a sibling and a shorter path", () => {
    expect(attachmentFolderTail("Trips/2024/", "Travel/")).toBeNull();
    expect(attachmentFolderTail("Travel", "Travel/2024/")).toBeNull();
    expect(attachmentFolderTail("", "Travel/")).toBeNull();
  });

  it("treats the root prefix as everything", () => {
    expect(attachmentFolderTail("Travel/2024/", "")).toBe("Travel/2024");
    expect(attachmentFolderTail("", "")).toBe("");
  });
});

describe("findAttachmentFolder", () => {
  const roots = buildAttachmentFolderTree(entries("Travel/2024/", "Invoices/"));

  it("finds a nested folder", () => {
    expect(findAttachmentFolder(roots, "Travel/2024/")?.name).toBe("2024");
  });

  it("is case-insensitive like the tree", () => {
    expect(findAttachmentFolder(roots, "travel/2024")?.path).toBe("Travel/2024/");
  });

  it("returns null for the root and for a path nothing creates", () => {
    expect(findAttachmentFolder(roots, "")).toBeNull();
    expect(findAttachmentFolder(roots, "Gone/")).toBeNull();
    expect(findAttachmentFolder(roots, "Travel/Gone/")).toBeNull();
  });
});
