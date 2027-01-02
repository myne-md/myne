// Tauri IPC wrappers for the param-less `vault_unlock` plugin commands.
// The `unlock(password)` command stays inline at its call sites
// (CreateVault auto-unlock, Unlock screen submit) so password lifetime
// is visible at the boundary.

import { invoke } from "../platform/core";
import { clearCustomTheme } from "./customTheme";
import {
  flushGraphLayoutNow,
  resetGraphLayoutOnLock,
} from "./graph-layout-persist";
import {
  flushVaultIndicesPersistNow,
  resetVaultIndicesLifecycle,
} from "./vault-indices-lifecycle";
import { flushWorkspaceNow, resetWorkspaceOnLock } from "./workspace-persist";
import { endAgentRun } from "./agent-lifetime";
import { clearChatHistoryPersistForLock } from "./chatHistory";
import { cancelActiveStaleCatchup } from "./stale-catchup";
// The attachment caches live in the SHARED editor package, and mobile compiles
// it: `editor-host.ts` wires a real `attachments` host, so the same decoration
// fills the same module-scope maps here that it does on desktop. Cleared from
// leaf modules rather than from `widgets.ts` so this import cannot drag the
// attachment-widget subtree into the eager bundle graph.
import { resetDecodedAspects } from "@myne/editor/attachments/decoded-aspect";
import {
  resetMermaidZoom,
  resetPreviewCache,
  resetTranscripts,
} from "@myne/editor/attachments/session-caches";
import { resetDateTimeDisplayForLock } from "@myne/editor/host/lib/datetimeFormat";
import { clearAwareness } from "@myne/awareness-store";

/** Read-only probe of the `UnlockedVault` slot. */
export async function isVaultUnlocked(): Promise<boolean> {
  return await invoke<boolean>("plugin:vault-unlock|vault_is_unlocked");
}

/**
 * Drop the slot. Idempotent on already-locked.
 *
 * This is the mobile frontend's single lock choke point (Lock button, idle
 * auto-lock, vault switch all funnel here), so the per-vault session-state
 * teardowns ride it: flush the freshest state WHILE the slot is still unlocked,
 * then drop it from RAM (vault A's state must never seed vault B — the §9.19.4 /
 * §9.7.4 posture), then lock.
 *
 *  - graph layout → `vault.graph` (MYG1)
 *  - structured index → `vault.indices` (MYI1). Desktop persists on the same
 *    graceful-exit cadence; on a phone a backgrounding is the ordinary exit,
 *    which `EditorFlow`'s listener owns. A manual lock and a vault switch
 *    flush here as well, because both drop the keys immediately after; idle
 *    auto-lock deliberately skips it (`protocol.md` §9.8.5).
 *  - sidebar folder-expand set → `vault.workspace` (MYND-561, MYW1). This is one
 *    of only two write seams for that blob (the other is app-background), which
 *    is what keeps its mtime from becoming an activity log.
 *  - custom palette off the document root (MYND-598). Nothing to flush — it is a
 *    revert, and it runs FIRST so the screen stops wearing the vault's colours
 *    before anything is awaited. A palette says far more about vault contents
 *    than a light/dark attribute does; someone who picks up the locked phone
 *    must learn nothing from it (`design-notes.md` 2026-07-31). Riding
 *    `lockVault` rather than the Lock button is the point: an exit route added
 *    later inherits the revert instead of forgetting it.
 *
 * Every flush/reset step is best-effort; the lock itself always runs.
 */
export async function lockVault(
  reason: "manual" | "idle" | "switch" = "manual",
): Promise<void> {
  clearCustomTheme();
  // **The agent run, first, and not best-effort in the way the flushes are.**
  // Everything else on this path is a WRITE that would be nice to land; this is
  // a DROP that must happen. `Proposal.edits` holds anchors and replacements
  // copied verbatim out of note bodies, so a store that survives this call
  // leaves note text resident in a locked vault's memory, and mixes two vaults
  // when the lock is really a switch (every vault change on mobile comes
  // through here). It is synchronous and cannot throw, so it runs before the
  // first await rather than after: an await that rejects must not be able to
  // skip it.
  endAgentRun("lock", "");
  // The staged conversation write state, on the same leg and for the same
  // reason: a staged transcript is the full serialized plaintext, and every
  // vault change on mobile comes through here, so a survivor would carry one
  // vault's conversation into the next session's RAM. Synchronous like the
  // drop above, before the first await.
  clearChatHistoryPersistForLock();
  // The live-presence store (myne-md/myne#849 task 9), on the SAME pre-await leg
  // as the two drops above and for the same reason. It is module scope in the
  // shared `@myne/awareness-store`, so it outlives this screen, and on mobile
  // every vault change comes through here, so a survivor would carry the previous
  // vault's peers (their names, carets and selections) into the next session's
  // RAM. It holds no note plaintext, but a name and a cursor are still a record
  // of who was editing what. It cannot throw and it must not be skip-able: the
  // flushes below it can reject, and a store holding OTHER PEOPLE's names is not
  // something a failed write may leave resident. `mobile/tests/vaultLockTeardown.test.ts`
  // asserts exactly that ordering, and `scripts/check-frontend-lock-teardown.mjs`
  // asserts this call by name.
  clearAwareness();
  // Cancel the in-flight stale catch-up synchronously, before the first await:
  // a late slice or reader refresh could otherwise repopulate the notes memo
  // after `resetVaultIndicesLifecycle` forgets it.
  cancelActiveStaleCatchup();
  await flushGraphLayoutNow();
  resetGraphLayoutOnLock();
  // MYI1: manual lock and a vault switch MAY flush it before the slot drops,
  // and idle auto-lock must NOT (`protocol.md` §9.8.5: persist-then-wipe on a
  // deliberate exit, fail-closed on the A6 path where the key drop must not sit
  // behind an AEAD encode of a large index). Idle inherits the next unlock's
  // fall-to-rebuild instead, which costs time and never data.
  if (reason !== "idle") await flushVaultIndicesPersistNow();
  resetVaultIndicesLifecycle();
  await flushWorkspaceNow();
  resetWorkspaceOnLock();
  // Everything the shared editor caches from decrypted attachment content:
  // the decoded image shapes, up to 24 file previews, and any completed
  // transcripts. `resetTranscripts` clears a store mobile does not populate
  // today (no `transcribe` host member is wired), and it is called anyway
  // because whether a shared store is populated is a wiring detail that can
  // change without anyone revisiting this function.
  resetDecodedAspects();
  resetPreviewCache();
  resetTranscripts();
  // The remembered mermaid diagram zoom (myne-md/myne#708), same leg and the same
  // reason as the preview cache: a content-hash key isolates vault content.
  resetMermaidZoom();
  // The ambient date/time DISPLAY store, which is module scope in
  // `@myne/editor` and read by every surface that prints a date. It holds the
  // reader's chosen formats and their TIME ZONE, all derived from decrypted
  // `vault.prefs`, and nothing in production returned it to defaults: after one
  // unlock it stayed resident through a lock and into the next vault's session
  // until that vault's publisher happened to overwrite it. The zone is the
  // reason this is on the leaving path rather than left to the next mount: it
  // is a coarse-location datum kept per vault everywhere else, and
  // `dialect/src/taskFields.ts` keeps it out of note bytes for that reason.
  resetDateTimeDisplayForLock();
  await invoke<void>("plugin:vault-unlock|lock");
}

/**
 * Report window-level user activity to the auto-lock-on-idle timer
 * (MYND-121). Lock-free + infallible on the backend (a single relaxed
 * atomic store, never touches the slot lock). Best-effort from the
 * frontend — callers swallow transport errors; the backend idle timer
 * is the authoritative fail-closed clock.
 */
export async function reportUserActivity(): Promise<void> {
  await invoke<void>("plugin:vault-unlock|report_user_activity");
}
