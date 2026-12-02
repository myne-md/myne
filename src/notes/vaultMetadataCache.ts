// The one place the note-metadata memos are dropped, so every vault-leaving path
// clears them by going through `lockVault` (myne-md/myne#81).
//
// # What is held here
//
// Three memos, all keyed on a revision rather than on a lock event:
//
// - the per-vault note-metadata answer (`vaultIndicesNotes`): titles and folder
//   paths for every note in the vault, plaintext-derived (`threat-model.md` AS2/AS3,
//   with the recorded A6/A7/A10 forensic-RAM limitation);
// - the folder-path derivation, which embeds the same folders;
// - the tag tree, whose nodes are the vault's own tag names.
//
// # Why one function rather than three calls at the call site
//
// Because the guard (`scripts/check-frontend-lock-teardown.mjs`) checks a NAMED
// call against a roster, and a teardown that is three calls in one arrow is a
// teardown nobody can name. It also means a fourth memo added here is dropped on
// the same leg without anyone remembering to add a line to `lockVault`.
//
// # Why the memos are not simply revision-keyed and forgotten
//
// Advancing the revision would make them unreachable by KEY and would leave the
// strings themselves resident until the garbage collector ran, which is not the
// guarantee the threat model records. This drops the references.

import { clearTagTreeCache, forgetVaultIndicesNotes } from "./vaultIndices";
import { forgetFolderPaths } from "./listFolderPaths";
import { forgetHomeGraphStages } from "./home/graphPreview";

/** Drop every note-metadata memo. Idempotent, never throws, and safe to call on
 *  a vault that was never unlocked. */
export function clearVaultMetadataMemos(): void {
  forgetVaultIndicesNotes();
  forgetFolderPaths();
  clearTagTreeCache();
  // The home board's graph: a full model, so it carries every note title, folder
  // and tag name the vault has.
  forgetHomeGraphStages();
}
