// Is this device still awaiting approval? Mobile's half of
// `src/lib/pending-approval.ts` (myne-md/myne#535).
//
// # The defect this exists for, in this client's own terms
//
// A pending device can have a healthy, password-openable vault container before an
// existing device approves it. The waiting screen, its approval poll and the §6.3
// fingerprint compare used to live only inside the join flow's React state. Lose
// that overlay once (the phone reclaims the WebView while the user walks over to
// the other device, or the pending screen's Cancel is pressed) and boot routing
// finds one healthy vault on disk and offers the unlock form. The password works,
// the vault opens, and the code can never be shown again: the approving device sits
// on "Verify the new device" with nothing to compare against, and the first
// background cycle adopts a head with the compare silently skipped.
//
// That last clause is the half that matters. `threat-model.md` §7 records this
// eye-compare as the only mitigation for the TOFU bootstrap, and
// `sync-protocol.md` §6.2/§6.3 require it on every re-bootstrap. A restart is
// therefore not a lost screen, it is a way around the ceremony.
//
// # Why this client asks the question and desktop does not
//
// The shared twin bails out where `localOnlyVault` is present, and its own header
// gives the reason: on a desktop, awaiting sync approval does not block local use,
// the vault opens perfectly well, and the Settings sync panel already surfaces the
// wait. Every word of that is true here EXCEPT the last one: the mobile Settings
// panel carries only the APPROVER's side of the compare
// (`SyncSettingsPanels.tsx`, role `"approver"`), so a joining phone that lost the
// overlay has no surface left that can show its code. Routing it to the wait is
// therefore not an eviction from a usable vault, it is the only door back to the
// ceremony, and a genuinely pending device has no notes to be evicted from because
// it cannot pull any.
//
// # The two answers, and why neither asks the server
//
// 1. Ask the per-vault `@myne/client-core/approval-wait` marker FIRST. A
//    person-device join really does approve a pending device through an existing
//    device, and writes that fact down. The marker answers with no IPC at all,
//    because it is the only answer known without inference. It also outlives the
//    unlock: person-join frames arrive locked, so the verdict runs after the user
//    opens the vault. A head appearing before this read is not a comparison, so
//    the marker must outrank both a token and a newly adopted head.
// 2. With no marker, route only when `sync_status` reports `pending`. That state is
//    identity present plus token absent, which is a genuinely pending device. Every
//    token-holding status (`idle`, `syncing`, `conflicts`) stays in the editor, even
//    with no head baseline: an accepted or claimed-invite member vault holds its
//    membership token already, and a null baseline must not send it back to a wait
//    for an approval it does not owe. `not_enrolled` and `disabled` are waiting for
//    nothing as well, and `sync_reset_local` leaves exactly that state.
//
// An earlier version used the head baseline as the discriminator, matching the
// desktop twin. That was wrong for invitation paths: accepting an invite or joining
// a claimed invite binds membership and issues a token before any head exists, so a
// null baseline looked pending even though no device approval remained. Removing the
// baseline read also removes its failure direction: an IPC failure now answers
// false rather than routing toward a compare. The conservative trade is deliberate
// in the other direction too: a wrong true evicts an approved member from a usable
// vault, while a wrong false leaves them in the editor, where the sync indicator
// still reports the real state and the manual approval-wait door remains.
//
// Why not ask the server instead: `try_claim_token` collapses a refused approval,
// an unreachable server and a transport that will not build into one `None`, so
// "the server refused" is not an answer this client can get. Every fact above is
// device-local, and none can be made to lie by a network that is down.

import { invoke } from "../platform/core";
import { isApprovalWait } from "@myne/client-core/approval-wait";
import { HAS_TAURI } from "./app-window";
import type { SyncStatus } from "./use-sync-status";

/**
 * Does this device owe the awaiting-approval wait?
 *
 * Asked once on entering the editor stage. Answers `false` on every failure and on
 * every status other than `pending`, which keeps an ordinary accepted or joined
 * member vault in its editor. The optional `vaultId` addresses the per-vault marker
 * left by a person-device join; existing no-id callers still route only on an actual
 * `pending` status. Browser dev has no IPC and answers false so it never logs a
 * verdict read failure on every boot.
 */
export async function awaitingApprovalVerdict(vaultId?: string): Promise<boolean> {
  if (!HAS_TAURI) return false;
  try {
    // The person join's own answer first, with no IPC. What retires the marker is
    // a completed compare ("they match"), a local un-enrol, or the wait's own Cancel
    // once a code was shown; the passage of a head or an idle re-lock is none of
    // those, so a token or baseline must not bypass this check.
    if (vaultId !== undefined && isApprovalWait(vaultId)) return true;

    // No baseline read: a token-holding member vault with no adopted head is still
    // approved and belongs in its editor. Only an absent token while identity is
    // present is a genuine device approval wait.
    const status = await invoke<SyncStatus>("plugin:sync|sync_status");
    return status.state === "pending";
  } catch (raw) {
    if (import.meta.env.DEV) {
      // eslint-disable-next-line no-console
      console.warn(
        "[pending-approval] verdict read failed; staying in the editor (the sync indicator reports the real state):",
        raw,
      );
    }
    return false;
  }
}
