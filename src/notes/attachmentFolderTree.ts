// The attachment folder tree, derived rather than stored.
//
// Attachments carry their own `folder:` value (canonical display form, NFC, one
// trailing slash) and nothing else records which folders exist, so the tree is
// the set of folders those values name plus every ancestor of each. That is the
// whole rule: `Travel/2024/Passport.pdf` means `Travel/` and `Travel/2024/`
// exist whether or not anything else is filed in them.
//
// Empty folders need one more input: `deliberate_attachment_folders` from prefs, because a
// folder the user created and has not filled yet is in no entry. It plays the
// role `deliberate_folders` plays for the note tree, and the two sets are
// separate namespaces on purpose (filing a PDF under `Travel/` creates no note
// folder, and a note folder never shows up in the attachments picker).
//
// Identity is case-insensitive, matching `folderMatchesScope` and the host's
// `canonical_display_folder`: `travel/` and `Travel/` are one folder. The
// DISPLAY case of the first spelling wins and is what a card shows.

/** One folder in the attachments view, with its subtree already resolved. */
export type AttachmentFolderNode = {
  /** Canonical path with a trailing slash, in display case: `Travel/2024/`. */
  path: string;
  /** Leaf label only: `2024`. Never contains a slash. */
  name: string;
  /** Entries filed directly in this folder, not counting its subtree. */
  fileCount: number;
  /** Entries in this folder and everything under it: what a folder card shows. */
  totalCount: number;
  /** Subfolders, sorted by display name, case-insensitively. */
  children: AttachmentFolderNode[];
};

/** The trailing-slash display form the catalog and prefs both store. */
export function canonicalAttachmentFolder(raw: string): string {
  const segments = raw
    .normalize("NFC")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return segments.length === 0 ? "" : `${segments.join("/")}/`;
}

/** The last segment of a folder path: `Travel/2024/` → `2024`. */
export function attachmentFolderLeaf(path: string): string {
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  const at = trimmed.lastIndexOf("/");
  return at === -1 ? trimmed : trimmed.slice(at + 1);
}

/**
 * The part of `path` below `prefix`, matched **case-insensitively**, or `null`.
 *
 * Folder identity folds case (`travel/` and `Travel/` are one folder), so a
 * rewrite that compares the display spelling misses every entry stored under a
 * different case and splits one folder in two. The returned tail is sliced by
 * SEGMENTS rather than by `prefix.length`, because folding can change a string's
 * length (`İ`.toLowerCase() is two code points) and a length slice would then cut
 * inside a name.
 *
 * `""` means `path` IS `prefix`; the empty prefix matches everything at root.
 */
export function attachmentFolderTail(path: string, prefix: string): string | null {
  const canonical = canonicalAttachmentFolder(path);
  const root = canonicalAttachmentFolder(prefix);
  if (root === "") return canonical === "" ? "" : canonical.slice(0, -1);
  if (canonical === "") return null;
  const pathSegments = canonical.slice(0, -1).split("/");
  const rootSegments = root.slice(0, -1).split("/");
  if (pathSegments.length < rootSegments.length) return null;
  for (let i = 0; i < rootSegments.length; i += 1) {
    if ((pathSegments[i] ?? "").toLowerCase() !== (rootSegments[i] ?? "").toLowerCase()) {
      return null;
    }
  }
  return pathSegments.slice(rootSegments.length).join("/");
}

/**
 * Every folder path from the root down to `path`, both inclusive, so a
 * breadcrumb can render all of it: `Travel/2024/` → `["Travel/", "Travel/2024/"]`.
 */
export function attachmentFolderAncestors(path: string): string[] {
  const canonical = canonicalAttachmentFolder(path);
  if (canonical === "") return [];
  const segments = canonical.slice(0, -1).split("/");
  return segments.map((_, i) => `${segments.slice(0, i + 1).join("/")}/`);
}

/** The path a new folder gets when it is created inside `parent`. */
export function attachmentFolderPath(parent: string, name: string): string {
  return canonicalAttachmentFolder(`${parent}${name}`);
}

/**
 * Build the tree from the catalog entries that carry a folder plus the
 * deliberately created empty folders. Returns the top-level folders only; each
 * node owns its subtree through `children`.
 */
export function buildAttachmentFolderTree(
  entries: readonly { folder?: string | undefined }[],
  deliberateFolders: readonly string[] = [],
): AttachmentFolderNode[] {
  const byKey = new Map<string, AttachmentFolderNode>();

  const ensure = (path: string): AttachmentFolderNode => {
    const canonical = canonicalAttachmentFolder(path);
    const key = canonical.toLowerCase();
    const existing = byKey.get(key);
    if (existing) return existing;
    const node: AttachmentFolderNode = {
      path: canonical,
      name: attachmentFolderLeaf(canonical),
      fileCount: 0,
      totalCount: 0,
      children: [],
    };
    byKey.set(key, node);
    return node;
  };

  // Recording a path creates every ancestor, which is what makes a folder exist
  // without an entry of its own.
  const record = (path: string): AttachmentFolderNode => {
    const chain = attachmentFolderAncestors(path);
    for (const ancestor of chain.slice(0, -1)) ensure(ancestor);
    return ensure(chain[chain.length - 1] ?? path);
  };

  for (const entry of entries) {
    const folder = entry.folder ?? "";
    if (canonicalAttachmentFolder(folder) === "") continue;
    record(folder).fileCount += 1;
  }
  for (const folder of deliberateFolders) {
    if (canonicalAttachmentFolder(folder) === "") continue;
    record(folder);
  }

  // Link parents to children by walking each path's own ancestor chain, so the
  // shape comes from the paths rather than from the order they arrived in.
  const roots: AttachmentFolderNode[] = [];
  for (const node of byKey.values()) {
    const chain = attachmentFolderAncestors(node.path);
    const parent = chain.length > 1 ? byKey.get(chain[chain.length - 2]!.toLowerCase()) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  const byName = (a: AttachmentFolderNode, b: AttachmentFolderNode): number =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
    a.name.localeCompare(b.name);

  const settle = (node: AttachmentFolderNode): number => {
    node.children.sort(byName);
    let total = node.fileCount;
    for (const child of node.children) total += settle(child);
    node.totalCount = total;
    return total;
  };
  roots.sort(byName);
  for (const root of roots) settle(root);
  return roots;
}

/**
 * The folder node at `path`, or null when nothing creates it. The view uses this
 * to render a folder's own contents, so a path that no longer exists (its last
 * entry was moved out and it was never deliberate) falls back to the root.
 */
export function findAttachmentFolder(
  roots: readonly AttachmentFolderNode[],
  path: string,
): AttachmentFolderNode | null {
  const canonical = canonicalAttachmentFolder(path);
  if (canonical === "") return null;
  const chain = attachmentFolderAncestors(canonical);
  let level: readonly AttachmentFolderNode[] = roots;
  let found: AttachmentFolderNode | null = null;
  for (const step of chain) {
    const key = step.toLowerCase();
    found = level.find((n) => n.path.toLowerCase() === key) ?? null;
    if (!found) return null;
    level = found.children;
  }
  return found;
}
