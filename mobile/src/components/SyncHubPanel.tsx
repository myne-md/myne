// Mobile Sync settings: the Sync hub.
//
// Split out of `SyncSettingsPanels.tsx` (audit 8.1 #22), which stays the import
// surface for the whole family and documents the honesty discipline they share.

import { type CSSProperties, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { syncStatusView } from "@myne/sync-status-view";
import type { SyncStatus } from "../lib/use-sync-status";
import type { VaultId } from "../lib/stage";
import { syncGetEndpoint, syncAccountStatus, type AccountStatusView } from "../lib/sync";
import { useMemberVault } from "../hooks/useMemberVault";
import { formatBytes } from "../lib/util";
import { ENROLL_PENDING_NOTICE } from "../lib/load-bearing-copy";
import { canAddThisDevice } from "@myne/enroll-gate";
// The host probe has ONE definition (`lib/app-window.ts`), which is also the one
// file `check-platform-seam.mjs` exempts from the runtime-global rule. This
// module used to re-spell it inline, and the copy was subtly weaker: no
// `typeof window` guard, so it threw off-DOM instead of answering `false`.
import { HAS_TAURI } from "../lib/app-window";
import { SectionLabel } from "@myne/field-label";
import { Group, Row, rowLabel, HELP, NOTICE } from "./syncPanelChrome";

/** Right-aligned figure in a usage row (MYND-570) — mono, so the digits align. */
const usageValue: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: 14,
  color: "var(--fg-2)",
};

function RowChevron() {
  return (
    <svg width="8" height="13" viewBox="0 0 8 14" style={{ flex: "none" }}>
      <path d="M1 1l6 6-6 6" stroke="var(--line-2)" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// ── SY-01 · Sync hub ─────────────────────────────────────────────────────────

export interface SyncHubPanelProps {
  status: SyncStatus | null;
  /** The active vault's id, for ONE question: is this a MEMBER vault? It decides
   *  whether the usage block describes the vault or the member's own account (see
   *  `useMemberVault`). Optional so a caller with no vault in scope keeps the
   *  pre-change behaviour. */
  vaultId?: VaultId;
  /** Trigger an immediate sync (MYND-481). Result is reflected in `status`. */
  onSyncNow: () => void;
  /** True while a manual sync is in flight. */
  syncing: boolean;
  onOpenEndpoint: () => void;
  onOpenEnroll: () => void;
  onOpenDevices: () => void;
  onOpenMembers: () => void;
  /** Open the approval wait (and its compare code) for THIS device.
   *
   *  The wait screen has two entries and this is the one that cannot be
   *  starved: the automatic route is a verdict read after unlock, and when that
   *  read is wrong the device sits in an empty editor with the compare it owes
   *  unreachable, which is the shape myne-md/myne#535 shipped and the phone
   *  still showed. A row behind the status is a door that exists whatever the
   *  verdict answers. Optional so a caller with no vault in scope renders none.
   */
  onShowApprovalCode?: () => void;
  /** Open the identity-unlock door for this device (myne-md/myne#1029).
   *
   *  The shared view decides WHETHER this state offers a repair (`view.action`),
   *  and this is what the phone has to route it to. Until it existed the row
   *  printed "Unlock your identity to sync" and rendered no control at all,
   *  because the phone's only identity surface mounted on the zero-vault stage:
   *  a sentence naming an act the client could not perform. Optional so an
   *  isolated render still shows just the row's label.
   */
  onUnlockIdentity?: () => void;
}

/** SY-01: the honest enrollment status + force-sync + drill-down entry points. */
export function SyncHubPanel({ status, vaultId, onSyncNow, syncing, onOpenEndpoint, onOpenEnroll, onOpenDevices, onOpenMembers, onShowApprovalCode, onUnlockIdentity }: SyncHubPanelProps) {
  const { t } = useTranslation();
  const [endpoint, setEndpoint] = useState<string | null>(null);
  // Read-at-rest usage projection (MYND-570). `null` = unavailable → section omitted.
  const [usage, setUsage] = useState<AccountStatusView | null>(null);
  // On a member vault the projection is the member's own PERSON account: the
  // device count is genuinely theirs and matches the roster, while the storage
  // figure counts a namespace holding none of the shared vault's blobs, a true
  // "0 B" above a vault full of notes. The section waits for the plane to be
  // KNOWN rather than defaulting either way: `unknown` would otherwise print the
  // owner's label over the member's numbers, or the reverse.
  const plane = useMemberVault(vaultId);
  // The shared mapping, the same one the desktop indicator calls (myne-md/myne#1027).
  const view = syncStatusView(status, t);
  // Whether "Sync now" is a promise this state can keep is the SHARED view's answer, not a
  // local one: the phone used to hold a fourth copy of the rule, and it offered the button
  // while uploads were blocked, where a cycle uploads nothing and then flashes a success
  // (myne-md/myne#1027). One mapping, one answer, both clients.
  const canSyncNow = view.syncNowUseful;
  // "Add this device" is the enrol entry point for a device that is not a
  // member — and dead UI for one that is. It used to render unconditionally, so
  // an already-syncing phone was invited to enrol again; `sync_enroll` mints a
  // FRESH `device_id`, so doing that strands a second registration nobody can
  // identify rather than no-op'ing (myne-md/myne-mobile#38). The predicate is
  // the main repo's `@myne/enroll-gate`, shared with desktop and web so this
  // rule cannot be fixed in one client and missed in another again — which is
  // exactly how this bug reached a dogfood device.
  const showAdd = canAddThisDevice(status?.state);

  useEffect(() => {
    if (!HAS_TAURI) return;
    void syncGetEndpoint()
      .then((c) => setEndpoint(c.endpoint_url))
      .catch(() => setEndpoint(null));
    void syncAccountStatus()
      .then((s) => setUsage(s ?? null))
      .catch(() => setUsage(null));
  }, []);

  return (
    <div style={{ marginTop: 4 }} data-testid="sync.settings">
      <SectionLabel mt={6}>{t("sync.settings.serverSection")}</SectionLabel>
      <Group>
        <Row first onClick={onOpenEndpoint} testId="sync.settings.endpoint">
          <span style={rowLabel}>{t("sync.join.serverLabel")}</span>
          {/* The value gets its own column and WRAPS. As a content-width box
              with `maxWidth: 150`, `nowrap` and ellipsis it began wherever the
              label ended and cut URLs mid-word, so two servers sharing a first
              segment rendered identically. `flex: 1` starts it after the label;
              the two-line clamp is the ceiling, and `overflowWrap` is what lets
              a URL with no spaces break at all. */}
          <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 8 }}>
            <span
              style={{
                flex: 1,
                minWidth: 0,
                fontFamily: "var(--font-mono)",
                fontSize: 13,
                color: "var(--fg-3)",
                overflowWrap: "anywhere",
                // Fallback for an engine that does not know `anywhere`: without
                // a break opportunity the clamp cannot engage and the URL just
                // overflows the row.
                wordBreak: "break-word",
                display: "-webkit-box",
                WebkitBoxOrient: "vertical",
                WebkitLineClamp: 2,
                overflow: "hidden",
              }}
            >
              {endpoint ?? t("sync.settings.serverNotSet")}
            </span>
            <RowChevron />
          </div>
        </Row>
        <Row testId="sync.settings.status">
          <span style={rowLabel}>{t("sync.settings.statusLabel")}</span>
          <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--fg-2)" }}>
            <span style={{ width: 9, height: 9, borderRadius: "50%", background: view.dotColor, flex: "none" }} />
            <span style={{ fontSize: 15 }}>{view.label}</span>
          </div>
        </Row>
        {onShowApprovalCode !== undefined && status !== null && status.state !== "disabled" && (
          // The manual door onto the approval wait (#535). Gated on "a server is
          // configured", read from the STATUS this panel already renders and
          // deliberately NOT on a finer state: a device whose status reads
          // `not_enrolled` because its enrolment record could not be read is
          // exactly the device that needs this row, so gating it on the very
          // read that fails would hide the door from the only user who needs
          // it. An approved device that taps it sees its own compare code and
          // can leave, which is the same screen a pending one sees.
          <Row onClick={onShowApprovalCode} testId="sync.settings.approval-code">
            <span style={{ ...rowLabel, color: "var(--accent)" }}>{t("sync.settings.approvalCode")}</span>
            <RowChevron />
          </Row>
        )}
        {canSyncNow && (
          // Force sync (MYND-481). The outcome surfaces in the status row above
          // (Synced / Offline / N conflicts) + the SyncBanners error channel —
          // never a silent no-op. Disabled while a sync is in flight.
          <Row onClick={syncing ? undefined : onSyncNow} testId="sync.settings.sync-now">
            <span style={{ ...rowLabel, color: syncing ? "var(--fg-3)" : "var(--accent)" }}>
              {syncing ? t("sync.status.syncing") : t("sync.status.syncNow")}
            </span>
          </Row>
        )}
        {view.action !== null && onUnlockIdentity !== undefined && (
          // The repair the sentence promises (myne-md/myne#1029). Deliberately
          // NOT inside the `canSyncNow` block: in exactly these states a cycle
          // uploads nothing, so "Sync now" is the wrong control and this is the
          // only one that does anything. The two labels are the desktop
          // indicator's (`sync.status.unlockIdentityCta` / `repairDeviceCta`): one
          // vocabulary for one state, whichever client renders it.
          <Row onClick={onUnlockIdentity} testId="sync.settings.unlock-identity">
            <span style={{ ...rowLabel, color: "var(--accent)" }}>
              {view.action === "repair_device"
                ? t("sync.status.repairDeviceCta")
                : t("sync.status.unlockIdentityCta")}
            </span>
            <RowChevron />
          </Row>
        )}
      </Group>

      {/* Usage (MYND-570). Absent when the server has no /account/status route
          (self-hosted or older): the whole section is omitted rather than shown
          as an error. `0` ceilings mean unlimited, so the value is the bare
          figure with no limit and no upsell. */}
      {usage !== null && plane !== "unknown" && (
        <>
          <SectionLabel>
            {t(plane === "member" ? "sync.panel.usage.memberLabel" : "sync.panel.usage.label")}
          </SectionLabel>
          <Group>
            {plane === "owner" && (
              <Row first testId="sync.usage-storage">
                <span style={rowLabel}>
                  {usage.person === true
                    ? t("sync.usage.storageAcrossVaults")
                    : t("sync.usage.storage")}
                </span>
                <span style={usageValue}>
                  {/* A person total is a SUM over several vaults and its ceiling
                      is reported, not enforced (myne-md/myne#911 task 11), so it
                      renders as a bare figure: no "of <total>" comparison, which
                      would name a ceiling no single vault is judged against. */}
                  {usage.person === true || usage.quota_bytes === 0
                    ? formatBytes(usage.stored_bytes)
                    : t("sync.usage.ofTotal", {
                        used: formatBytes(usage.stored_bytes),
                        total: formatBytes(usage.quota_bytes),
                      })}
                </span>
              </Row>
            )}
            <Row first={plane === "member"} testId="sync.usage-devices">
              <span style={rowLabel}>{t("sync.usage.devices")}</span>
              <span style={usageValue}>
                {usage.max_devices === 0
                  ? String(usage.device_count)
                  : t("sync.usage.ofTotal", {
                      used: String(usage.device_count),
                      total: String(usage.max_devices),
                    })}
              </span>
            </Row>
            {usage.frozen && (
              <Row testId="sync.usage-frozen">
                <span style={{ ...rowLabel, fontSize: 14 }}>{t("sync.usage.frozen")}</span>
              </Row>
            )}
          </Group>
        </>
      )}

      <SectionLabel>{t("sync.panel.devices.label")}</SectionLabel>
      <Group>
        {showAdd && (
          <Row first onClick={onOpenEnroll} testId="sync.settings.add-device">
            <span style={rowLabel}>{t("sync.enroll.submit")}</span>
            <RowChevron />
          </Row>
        )}
        <Row first={!showAdd} onClick={onOpenDevices} testId="sync.settings.devices">
          <span style={rowLabel}>{t("sync.devices.yourDevices")}</span>
          <RowChevron />
        </Row>
        <Row onClick={onOpenMembers} testId="sync.settings.members">
          <span style={rowLabel}>{t("sync.members.title")}</span>
          <RowChevron />
        </Row>
      </Group>
      {/* What the row is replaced BY while this device waits. This used to state
          the situation and offer nothing, on the grounds that approval happens on
          another device and the only button here would create a second pending
          record. That is no longer true: myne-md/myne#938 task 11 makes the
          waiting device's own tap half of the exchange, so the notice is followed
          by the ceremony (`decisions/protocol/0735`). The notice stays, because
          "waiting" is still the state until the other side accepts.

          `ENROLL_PENDING_NOTICE` verbatim, not an i18n key: the load-bearing
          copy is byte-identical across clients by construction (SYNC-42). */}
      {status?.state === "pending" && (
        <p style={NOTICE} data-testid="sync.settings.awaiting-approval">
          {ENROLL_PENDING_NOTICE}
        </p>
      )}
      <p style={{ ...HELP, marginTop: 16 }}>{t("sync.settings.hubHelp")}</p>
    </div>
  );
}
