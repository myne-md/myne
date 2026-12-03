// Mobile Sync settings: the devices panel and its remove confirm.
//
// Split out of `SyncSettingsPanels.tsx` (audit 8.1 #22), which stays the import
// surface for the whole family and documents the honesty discipline they share.

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { VaultId } from "../lib/stage";
import { useDevices, type DeviceEntry } from "../lib/sync";
import { useHeadFingerprintCompare } from "../hooks/useHeadFingerprintCompare";
import { useMemberVault } from "../hooks/useMemberVault";
import { usePrefs } from "../lib/use-prefs";
import { setDeviceName } from "../lib/prefs";
import { DEVICE_NAME_MAX_LEN, nameableDeviceSuggestion } from "../lib/device-name";
import { syncHeadFingerprint } from "../lib/sync";
import { hasDeviceName, selfNameDevice } from "@myne/client-core/device-name";
import { REMOVE_DEVICE_CONFIRM, REMOVE_DEVICE_DISCLOSURE } from "../lib/load-bearing-copy";
import { SectionLabel } from "@myne/field-label";
import { Group, Row, rowLabel, primaryBtn, HELP } from "./syncPanelChrome";

// ── SY-06 / SY-07 · Your devices + remove confirm ────────────────────────────

/** The device's synced friendly name (SYNC-41), or a stable `device_id`-prefix
 *  fallback until it is explicitly named (no second default-name heuristic). */
function deviceName(d: DeviceEntry, names: Record<string, string>, t: TFunction): string {
  const stored = names[d.device_id_hex];
  // A whitespace-only stored value counts as absent — the Rust setter refuses to
  // write one, so this is belt-and-braces against a hand-edited or foreign-client
  // blob. Desktop's `displayName` guards the same way.
  return stored !== undefined && stored.trim() !== ""
    ? stored
    : t("sync.devices.shortName", { hex: d.device_id_hex.slice(0, 6) });
}

/** The device currently in the SY-05 approve-then-verify SAS step. */
interface SasState {
  deviceId: string;
}

/** SY-06 devices list + inline SY-05 approve-then-verify SAS + SY-07 remove
 *  confirm (verbatim revocation copy). */
export function SyncDevicesPanel({ vaultId }: { vaultId?: VaultId }) {
  const { t } = useTranslation();
  const { devices, pending, error, busy, approve, remove, resetLocal } = useDevices();
  const { prefs, loaded } = usePrefs();
  const names = prefs.device_names;
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // Which account plane this vault's device list describes — see `useMemberVault`.
  // The gates below read the POSITIVE answers only: `"owner"` for the destructive
  // arms, so an unresolved or failed probe renders neither of them.
  const plane = useMemberVault(vaultId);

  // MYND-548 inline rename. One row at a time — the Rename buttons disable while
  // any row is open, so a stray tap cannot strand a half-typed edit.
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [renameFailed, setRenameFailed] = useState(false);

  // Enter and blur both land here. Closing the editor FIRST makes the two paths
  // idempotent (blur fires right after Enter; the second call sees `null`). A
  // blank value is a cancel — the backend refuses it too — so the previous name
  // survives and only a genuine write failure surfaces. Deliberately NOT
  // optimistic: the row renders off `prefs`, so a failed write simply never
  // changed it, which IS the revert.
  const commitRename = async () => {
    const target = renaming;
    if (target === null) return;
    setRenaming(null);
    const trimmed = target.value.trim();
    if (trimmed === "") return;
    try {
      await setDeviceName(target.id, trimmed);
      setRenameFailed(false);
    } catch {
      setRenameFailed(true);
    }
  };
  const [sas, setSas] = useState<SasState | null>(null);

  // Self-naming (myne-md/myne#973). The policy in `client-core/device-name`
  // decides everything that carries risk; this effect supplies the three host
  // reads it is not allowed to own and fires at most once per session. It runs
  // off `loaded` rather than off `prefs`: an unloaded or failed prefs read leaves
  // an empty `device_names` map indistinguishable from a real one, and writing on
  // that could overwrite a name a peer just chose.
  const selfNamed = useRef(false);
  useEffect(() => {
    if (!loaded || devices === null || selfNamed.current) return;
    selfNamed.current = true;
    // `.catch` rather than a `void` and an empty catch inside the policy: a write
    // that fails and reports success is a wire nobody can see, and the row is
    // legible either way so there is nothing to keep from the user.
    selfNameDevice({
      devices,
      names,
      readBaseline: syncHeadFingerprint,
      suggestName: nameableDeviceSuggestion,
      writeName: (deviceIdHex, name) => setDeviceName(deviceIdHex, name, { selfName: true }),
    }).catch((err: unknown) => {
      console.warn("[SyncDevicesPanel] self-naming failed:", err);
    });
  }, [loaded, devices, names]);

  const approved = (devices ?? []).filter((d) => d.approved && !d.retired);
  // Not unless this is positively an OWNER vault: there the roster is the member's
  // PERSON account, so a retired row means this device was removed from that
  // ACCOUNT rather than from this vault, and the arm's copy is worded for the latter.
  const retiredSelf =
    plane === "owner" ? (devices ?? []).find((d) => d.is_current && d.retired) : undefined;

  // Approve-then-verify (SYNC-40): approve FIRST, then surface this device's
  // adopted-head fingerprint for the out-of-band eye-compare against the newcomer.
  const approveAndVerify = async (deviceId: string) => {
    // Only surface the SAS eye-compare once approval actually succeeded. If the
    // backend `sync_approve_device` failed, `approve` returns false (and set the
    // error banner) — stay on the device list rather than showing a verify
    // screen for a device that was never approved.
    if (!(await approve(deviceId))) return;
    setSas({ deviceId });
  };

  // myne#462: this surface had NO poll at all.
  //
  // It was a single `syncHeadFingerprint()` call — the exact shape #243 removed
  // from the desktop approving side in 2026, kept here because the two files are
  // twins that nothing compared. `None` is the honest answer while this device
  // has adopted no head, so a call landing early left "this code appears once
  // the new device finishes its first sync" on screen permanently, with no
  // retry and (unlike desktop) no way back into the compare. Nothing tested it:
  // `devices.flow.ts` covers the list, never this screen.
  //
  // Now the same hook the desktop panel uses, twinned per
  // `scripts/check-twin-drift.mjs`.
  const { fingerprint, syncing, changed: sasChanged, acknowledgeChange } =
    useHeadFingerprintCompare(sas !== null, "approver");

  // SY-05: approve-then-verify SAS — shown right after an approve, in place of
  // the list. Renders the frozen Crockford `XXXX-XXXX` (SYNC-17: one encoding,
  // no word-list, no `4F-2A-9C`) for the user to eye-compare against the new
  // device. A mismatch routes straight to Remove device.
  if (sas) {
    return (
      <div style={{ marginTop: 6 }} data-testid="sync.approve-verify">
        <h2 style={{ margin: "8px 4px 10px", fontSize: 20, fontWeight: 700, color: "var(--fg-1)" }}>
          {t("sync.devices.verifyTitle")}
        </h2>
        <p style={{ margin: "0 4px 18px", fontSize: 15, lineHeight: 1.6, color: "var(--fg-2)" }}>
          {t("sync.settings.verifyBody")}
        </p>
        <div
          style={{
            display: "flex",
            justifyContent: "center",
            padding: "22px 16px",
            border: "1px solid var(--line-1)",
            borderRadius: 10,
            background: "var(--bg-2)",
          }}
        >
          {syncing ? (
            <span style={{ fontSize: 15, color: "var(--fg-3)" }}>{t("sync.status.syncing")}</span>
          ) : fingerprint ? (
            <span
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: 30,
                fontWeight: 700,
                letterSpacing: "0.14em",
                color: "var(--fg-1)",
              }}
              data-testid="sync.sas-fingerprint"
            >
              {fingerprint}
            </span>
          ) : (
            <span style={{ fontSize: 14, color: "var(--fg-3)", textAlign: "center" }} data-testid="sync.sas-pending">
              {t("sync.devices.verifyPending")}
            </span>
          )}
        </div>
        {/* The head moved mid-compare — a third device pushed, or the hold
            lapsed. Announced rather than swapped in silently. */}
        {sasChanged && (
          <p
            style={{ margin: "var(--space-4) var(--space-1) 0", fontSize: "var(--text-sm)", lineHeight: "var(--leading-relaxed)", color: "var(--fg-2)" }}
            data-testid="sync.sas-changed"
          >
            {t("common.thecodechangedwhileyouwerelookingcomparebothscreensagainifitkeepschangingstopanddonotcontinue")}
          </p>
        )}
        <div style={{ marginTop: 22, display: "flex", flexDirection: "column", gap: 10 }}>
          <button
            type="button"
            onClick={() => setSas(null)}
            style={primaryBtn(false)}
            data-testid="sync.sas-match"
          >
            {t("sync.devices.verifyMatch")}
          </button>
          <button
            type="button"
            onClick={() => {
              const id = sas.deviceId;
              acknowledgeChange();
              setSas(null);
              setConfirmRemove(id);
            }}
            style={{
              width: "100%",
              height: 50,
              border: "1px solid color-mix(in srgb, var(--danger) 25%, transparent)",
              borderRadius: 8,
              background: "var(--danger-soft)",
              color: "var(--danger)",
              fontFamily: "var(--font-sans)",
              fontSize: 16,
              fontWeight: 600,
              cursor: "pointer",
            }}
            data-testid="sync.sas-mismatch"
          >
            {t("sync.settings.sasMismatch")}
          </button>
        </div>
      </div>
    );
  }

  // SY-07: full-screen-ish confirm sheet body (rendered in place of the list).
  if (confirmRemove) {
    const target = (devices ?? []).find((d) => d.device_id_hex === confirmRemove);
    const removeTargetLabel = `${target ? deviceName(target, names, t) : ""} · ${confirmRemove.slice(0, 6)}`;
    return (
      <div style={{ marginTop: 6 }} data-testid="sync.remove-confirm">
        <h2 style={{ margin: "8px 4px 12px", fontSize: 20, fontWeight: 700, color: "var(--fg-1)" }}>
          {REMOVE_DEVICE_CONFIRM}
        </h2>
        {/* MYND-548: which device is about to lose its token. Name + code, so the
            user can verify the target — revocation is the one place a mis-read row
            costs something. The disclosure copy below is load-bearing and stays
            verbatim. */}
        <p
          style={{ margin: "0 4px 10px", fontSize: 15, color: "var(--fg-1)", fontWeight: 600 }}
          data-testid="sync.remove-target"
        >
          {removeTargetLabel}
        </p>
        <p style={{ margin: "0 4px", fontSize: 15, lineHeight: 1.6, color: "var(--fg-2)" }} data-testid="sync.remove-disclosure">
          {REMOVE_DEVICE_DISCLOSURE}
        </p>
        <div style={{ marginTop: 22, display: "flex", flexDirection: "column", gap: 10 }}>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              const id = confirmRemove;
              setConfirmRemove(null);
              void remove(id);
            }}
            style={{
              width: "100%",
              height: 50,
              border: "1px solid color-mix(in srgb, var(--danger) 25%, transparent)",
              borderRadius: 8,
              background: "var(--danger-soft)",
              color: "var(--danger)",
              fontFamily: "var(--font-sans)",
              fontSize: 16,
              fontWeight: 600,
              cursor: busy ? "not-allowed" : "pointer",
            }}
            data-testid="sync.remove-device-confirm"
          >
            {t("sync.settings.removeDeviceButton")}
          </button>
          <button
            type="button"
            onClick={() => setConfirmRemove(null)}
            style={{
              width: "100%",
              height: 50,
              border: "1px solid var(--line-1)",
              borderRadius: 8,
              background: "var(--bg-1)",
              color: "var(--fg-1)",
              fontFamily: "var(--font-sans)",
              fontSize: 16,
              fontWeight: 600,
              cursor: "pointer",
            }}
            data-testid="sync.remove-device-cancel"
          >
            {t("common.keepit")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ marginTop: 4 }} data-testid="sync.device-management">
      {error === "NotEnrolled" ? (
        <p style={{ ...HELP, marginTop: 10 }} data-testid="sync.device-not-enrolled">
          {t("sync.settings.notEnrolledHelp")}
        </p>
      ) : error === "Unauthenticated" ? (
        <div style={{ marginTop: 10 }} data-testid="sync.device-error">
          <p style={{ margin: 0, fontSize: 14, color: "var(--danger)" }}>
            {t("sync.settings.unauthenticated")}
          </p>
          {/* The remedy is NOT offered unless this is positively an OWNER vault:
              the reset clears the token in the vault directory, which on a member
              vault is the membership token the whole vault syncs on, and no UI
              path restores it. `unknown` (no id, a failed probe, or the first
              paint) is not an owner answer. The refusal itself is still reported —
              a member whose person account refused them needs to know. */}
          {plane === "owner" && (
            <div style={{ marginTop: 12 }}>
              <button
                type="button"
                disabled={busy}
                onClick={() => void resetLocal()}
                style={primaryBtn(busy)}
                data-testid="sync.reset-local"
              >
                {t("sync.devices.resetSyncOnThisDevice")}
              </button>
            </div>
          )}
        </div>
      ) : error ? (
        <p style={{ ...HELP, marginTop: 10, color: "var(--danger)" }} data-testid="sync.device-error">
          {t("sync.settings.transportError")}
        </p>
      ) : retiredSelf ? (
        <div style={{ marginTop: 10 }} data-testid="sync.device-retired-self">
          <p style={{ margin: 0, fontSize: 14, color: "var(--danger)" }}>
            {t("sync.settings.retiredSelf")}
          </p>
          <div style={{ marginTop: 12 }}>
            <button
              type="button"
              disabled={busy}
              onClick={() => void resetLocal()}
              style={primaryBtn(busy)}
              data-testid="sync.reset-local"
            >
              {t("sync.settings.resetAndAddAgain")}
            </button>
          </div>
        </div>
      ) : null}

      {pending.length > 0 && (
        <div data-testid="sync.pending-devices">
          <SectionLabel mt={12}>{t("common.waitingforapproval")}</SectionLabel>
          <Group>
            {pending.map((d, i) => (
              <Row key={d.device_id_hex} first={i === 0} testId="sync.pending-row">
                {/* The id-derived label, NEVER the names map (SYNC-40): a name
                    beside an unverified device reads as a trust signal while
                    nothing verifies it, which would weaken the SAS eye-compare
                    that is the actual defense. Desktop enforces the same rule
                    structurally in DeviceManagementPanel. */}
                <span style={rowLabel} data-testid="sync.pending-name">
                  {t("sync.devices.shortName", { hex: d.device_id_hex.slice(0, 6) })}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void approveAndVerify(d.device_id_hex)}
                  style={{
                    padding: "7px 14px",
                    border: "none",
                    borderRadius: 8,
                    background: "var(--accent)",
                    color: "var(--accent-on)",
                    fontSize: 14,
                    fontWeight: 600,
                    cursor: busy ? "not-allowed" : "pointer",
                  }}
                  data-testid="sync.approve-device"
                >
                  {t("sync.devices.approve")}
                </button>
              </Row>
            ))}
          </Group>
        </div>
      )}

      <SectionLabel mt={12}>{t("sync.devices.yourDevices")}</SectionLabel>
      {renameFailed && (
        <p style={{ ...HELP, marginTop: 4, color: "var(--danger)" }} data-testid="sync.rename-error">
          {t("sync.devices.renameFailed")}
        </p>
      )}
      {devices === null ? (
        error ? null : <p style={{ ...HELP, marginTop: 4 }}>{t("common.loading")}</p>
      ) : approved.length === 0 ? (
        <p style={{ ...HELP, marginTop: 4 }}>{t("sync.settings.noDevices")}</p>
      ) : (
        <Group>
          {approved.map((d, i) => (
            <Row key={d.device_id_hex} first={i === 0} testId="sync.device-row">
              <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                {renaming?.id === d.device_id_hex ? (
                  <input
                    autoFocus
                    value={renaming.value}
                    maxLength={DEVICE_NAME_MAX_LEN}
                    aria-label={t("sync.devices.renameLabel")}
                    onChange={(e) => setRenaming({ id: d.device_id_hex, value: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitRename();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setRenaming(null);
                      }
                    }}
                    onBlur={() => void commitRename()}
                    style={{
                      font: "inherit",
                      fontSize: 15,
                      color: "var(--fg-1)",
                      background: "var(--bg-1)",
                      border: "1px solid var(--line-1)",
                      borderRadius: 8,
                      padding: "4px 8px",
                      minWidth: 0,
                      width: "100%",
                    }}
                    data-testid="sync.device-name-input"
                  />
                ) : (
                  // **The name gets its own line, and everything about the
                  // device stacks beneath it** (myne-md/myne#970 item 23). The
                  // row used to be `[name] [This device]` on the left and
                  // `[Rename] [Syncing here]` on the right, four items across
                  // one phone-width line: the name was the only flexible one, so
                  // it ellipsised to "Pixel 7…" while a 100px status sentence sat
                  // in the action row and wrapped. A name is the thing the user
                  // came to read and rename, so it takes the width it needs and
                  // the metadata becomes a quieter line under it.
                  <span
                    style={{ ...rowLabel, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                    data-testid="sync.device-name"
                  >
                    {deviceName(d, names, t)}
                  </span>
                )}
                {/* One meta line: the current-device chip and the demoted device
                    code. All of it is about the device rather than about what
                    you can do to it, which is why it reads as one row and why
                    none of it belongs beside a button. The code is permanent
                    rather than a hover affordance (mobile has no hover), and it
                    is absent exactly where it would repeat the title, which is
                    the unnamed-device case (myne-md/myne#973). There is no
                    syncing-here line: "this device" is the chip's job. */}
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
                  {d.is_current && (
                    <span
                      style={{
                        padding: "1px 7px",
                        fontSize: 11,
                        fontWeight: 600,
                        color: "var(--fg-2)",
                        border: "1px solid var(--line-1)",
                        borderRadius: 999,
                      }}
                      data-testid="sync.this-device"
                    >
                      {t("common.thisdevice")}
                    </span>
                  )}
                  {hasDeviceName(names, d.device_id_hex) && (
                    <span
                      style={{ fontFamily: "var(--font-mono)", fontSize: 12, color: "var(--fg-3)" }}
                      data-testid="sync.device-code"
                    >
                      {d.device_id_hex.slice(0, 6)}
                    </span>
                  )}
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                {/* Rename is offered on EVERY approved row: devices enrolled
                    before names existed are named from whatever device the user
                    happens to be holding. */}
                <button
                  type="button"
                  disabled={busy || renaming !== null}
                  onClick={() => setRenaming({ id: d.device_id_hex, value: deviceName(d, names, t) })}
                  style={{
                    padding: "7px 12px",
                    border: "1px solid var(--line-1)",
                    borderRadius: 8,
                    background: "var(--bg-1)",
                    color: "var(--fg-1)",
                    fontSize: 14,
                    fontWeight: 600,
                    cursor: busy ? "not-allowed" : "pointer",
                  }}
                  data-testid="sync.rename-device"
                >
                  {t("common.rename")}
                </button>
              {d.is_current ? null : plane === "owner" ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmRemove(d.device_id_hex)}
                  style={{
                    padding: "7px 12px",
                    border: "1px solid var(--line-1)",
                    borderRadius: 8,
                    background: "var(--bg-1)",
                    color: "var(--danger)",
                    fontSize: 14,
                    fontWeight: 600,
                    cursor: busy ? "not-allowed" : "pointer",
                  }}
                  data-testid="sync.remove-device"
                >
                  {t("common.remove")}
                </button>
              ) : null}
              </div>
            </Row>
          ))}
        </Group>
      )}

    </div>
  );
}
