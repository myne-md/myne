// Every folder path that currently exists in the vault, for surfaces that need
// to OFFER a folder rather than render the tree (MYND-624, myne-md/myne#828).
//
// The derivation is the SHARED `deriveFolderTree`: a note's `folder:` field
// UNION the `deliberate_folders` prefs set (deliberate empty folders persist,
// MYND-144), with archived folders filtered, ancestors synthesized and the
// display form chosen deterministically. The sidebar already derives from that
// same function; before this, this module walked notes alone, so a folder the
// sidebar showed — a deliberately created empty one — was offered by NO picker
// (periodic notes, new-note location, the command palette's `folder:` pool).
// Keeping one derivation is what stops the two surfaces drifting apart again.
//
// # Where the note half comes from
//
// From the encrypted index (`vaultIndicesNotes`), not from decrypting the vault
// (myne-md/myne#81). This module used to call `noteList()` and then
// `loadNoteBatch()` over every id, which made each Settings tab and each palette
// open a full-vault decrypt: five of them in forty seconds in the trace that
// opened that issue. The index already holds the folder and the liveness flag, so
// this is one memoized read per revision instead.
//
// The consequence worth knowing: the index's `live` flag is `isLiveNote`, which
// does NOT exclude a `kind: event` note (the sidebar's `liveCache` does, because
// an event is edited in the calendar). So a folder holding only events still
// appears in a picker while the tree hides it, exactly as it did when this
// module filtered with `isLiveNote` itself. Preserving that rather than quietly
// changing it is deliberate; the fix, if it is one, belongs in the index's
// liveness input and moves every reader with it.
//
// The prefs half is BEST-EFFORT: a locked vault yields no deliberate set rather
// than failing the whole enumeration, so a picker's free-text fallback renders.

import { prefsRead } from "../lib/prefs";
import { folderKey } from "../dialect/folderPath";
import { deriveFolderTree, type FolderNode } from "./folderTree";
import { getIndexNonce } from "./indexNonce";
import { getPrefsNonce } from "./prefsNonce";
import { vaultIndicesNotes } from "./vaultIndices";

export interface FolderPathOption {
  /** Canonical trailing-slash path — the value stored in prefs. */
  path: string;
  /** Depth-indented display label, matching the sidebar's folder options. */
  label: string;
}

/**
 * Resolve a stored folder path to the canonical form present in `paths`,
 * case-insensitively (and NFC-normalized). A configured folder whose stored
 * casing predates the canonical display form would otherwise not match any
 * option, so the picker renders UNSELECTED (a placeholder) while the vault
 * still files there (myne-md/myne#828 review). Returns the stored value
 * unchanged when the pool has no folded match, so an unknown path still shows.
 */
export function resolveFolderOption(
  paths: readonly string[],
  stored: string,
): string {
  if (stored === "") return "";
  const key = folderKey(stored);
  const match = paths.find((p) => folderKey(p) === key);
  return match ?? stored;
}

/** Flatten the derived tree depth-first (a folder immediately precedes its
 *  children), turning each node into a path option. The indent is U+2003 (EM
 *  SPACE), matching `NoteList`'s folder options: a leading U+0020 is collapsed
 *  by the CSS white-space model in the picker rows, so the depth would not
 *  render and two same-named folders at different depths would look identical. */
function flatten(nodes: readonly FolderNode[], out: FolderPathOption[]): void {
  for (const node of nodes) {
    out.push({
      path: node.path,
      label: `${"\u2003".repeat(Math.max(0, node.depth - 1))}${node.name}`,
    });
    flatten(node.children, out);
  }
}

/** One answer per (index revision, prefs revision). Both nonces move at their
 *  own single post-mutation chokepoint, so nothing here needs patching, and a
 *  session that opens six pickers against an unchanged vault pays for one
 *  derivation. */
let memo: { key: string; promise: Promise<FolderPathOption[]> } | null = null;

/**
 * Unique folder paths in the vault, ordered so a folder is immediately followed
 * by its own children (depth-first by path), each labelled with a leading
 * indent per level.
 *
 * Returns an empty list only when the vault has no notes AND no deliberate
 * folders, so callers render their free-text fallback rather than an empty
 * dropdown.
 */
export async function listFolderPaths(): Promise<FolderPathOption[]> {
  return await folderPathsMemo();
}

/** Drop the memo. Called from the lock teardown, and available to a test that
 *  needs a clean start. */
export function forgetFolderPaths(): void {
  memo = null;
}

function folderPathsMemo(): Promise<FolderPathOption[]> {
  const key = `${getIndexNonce()}\u0000${getPrefsNonce()}`;
  if (memo !== null && memo.key === key) return memo.promise;
  const promise = deriveFolderPaths();
  memo = { key, promise };
  promise.catch(() => {
    if (memo?.promise === promise) memo = null;
  });
  return promise;
}

async function deriveFolderPaths(): Promise<FolderPathOption[]> {
  // Deliberate folders can exist with zero notes, so the prefs read happens
  // regardless of the note count. Best-effort: a locked vault yields no
  // deliberate set rather than failing the whole enumeration.
  const prefs = await prefsRead().catch(() => null);
  const deliberateFolders = prefs?.deliberate_folders ?? [];
  const archivedFolders = prefs?.archived_folders ?? [];

  const summaries = await vaultIndicesNotes();

  const tree = deriveFolderTree(
    // LIVE notes only, the SAME predicate the sidebar's `liveCache` applies
    // (myne-md/myne#828 review). `deriveFolderTree` unions the note folders it
    // is given, and does NOT filter trash/template/conflict itself, so feeding
    // it every note would offer a folder on a picker whose sidebar hides it,
    // the mirror image of the bug this fixes. The index computes that flag with
    // the same predicate and ships it, so this compares one boolean rather than
    // re-deriving liveness from markers.
    summaries
      .filter((s) => s.live)
      .map((s) => ({ noteUuid: s.noteId, folder: s.folder })),
    deliberateFolders,
    archivedFolders,
  );

  const out: FolderPathOption[] = [];
  flatten(tree.roots, out);
  return out;
}
