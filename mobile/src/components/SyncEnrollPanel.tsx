// Mobile Sync settings: the enroll panel.
//
// Split out of `SyncSettingsPanels.tsx` (audit 8.1 #22), which stays the import
// surface for the whole family and documents the honesty discipline they share.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useEnroll, type EnrollCredentialKind } from "../lib/sync";
import { formatAccountNumberInput } from "../lib/account-number-format";
import { normalizeBip39Phrase } from "../lib/bip39-normalize";
// From the shared tree, not the local twin: `PHRASE_CELL_COUNT` has ONE
// definition (`src/lib/bip39-normalize.ts`) and the twin is byte-identical to
// that module, so re-exporting through it would make the pair differ and grow
// the twin-drift ratchet for no gain. The normalizer stays on the twin because
// the twin predates this and resolving it is its own decision.
import { PHRASE_CELL_COUNT } from "@myne/client-core/phrase-cells";
import { DEVICE_NAME_MAX_LEN, useDeviceNameField } from "../lib/device-name";
import {
  ENROLL_APPROVED_NOTICE,
  ENROLL_NON_DISTINGUISHING_BANNER,
  ENROLL_PENDING_NOTICE,
} from "../lib/load-bearing-copy";
import { Banner } from "./feedback";
import { PhraseEntryGrid, Segmented } from "./inputs";
import { FieldLabel } from "@myne/field-label";
import { INPUT_STYLE, primaryBtn, HELP, NOTICE } from "./syncPanelChrome";

// ── SY-03 / SY-04 · Enroll this device ───────────────────────────────────────

const MODE_VALUES: EnrollCredentialKind[] = ["password", "recovery"];

/** Map a non-secret `SyncDeviceError` kind to honest, non-distinguishing copy.
 *  Config/transport faults get their own (non-leaking) line; every
 *  credential/account/meta failure collapses to the single banner (SYNC-8). */
function enrollFailureMessage(kind: string, t: TFunction): string {
  switch (kind) {
    case "NotConfigured":
      return t("sync.settings.enrollNotConfigured");
    case "Transport":
      return t("sync.settings.enrollTransport");
    // The gated-server refusals are not credential failures: the remedy is the
    // operator's invite code, and the credential banner would send the user
    // round a loop that cannot terminate.
    case "InviteCodeRequired":
      return t("sync.enroll.error.inviteCodeRequired");
    case "InviteCodeInvalid":
      return t("sync.enroll.error.inviteCodeInvalid");
    default:
      return ENROLL_NON_DISTINGUISHING_BANNER;
  }
}

export interface SyncEnrollPanelProps {
  /** Called after a successful approval (token issued + syncing). */
  onEnrolled?: () => void;
}

// Structural Crockford pre-check — a typo aid ONLY. It flags the obvious
// malformations (wrong length, a Crockford-forbidden letter I/L/O/U) before a
// round-trip; it deliberately does NOT recompute the Damm-32 check digit. The
// frozen Damm-32 quasigroup table is load-bearing (a second TS copy would risk a
// cross-impl validity split — `account-number.md` §4.2), so the authoritative
// check stays the single Rust `parse_account_number`, whose failure collapses to
// the non-distinguishing enroll banner server-side (SYNC-8). Crockford base32
// omits I/L/O/U; the canonical body is 20 chars.
const CROCKFORD_BODY = /^[0-9A-HJKMNP-TV-Z]{20}$/;

/** True when the entered account number COULD be valid (right length + charset).
 *  Empty / still-typing returns true so the hint only fires on a completed typo. */
function accountStructurallyPlausible(display: string): boolean {
  const body = display.toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/^MY/, "");
  if (body.length < 20) return true; // still typing — no premature complaint
  return CROCKFORD_BODY.test(body);
}

/** SY-03 enroll + SY-04 pending — account# + Password/Recovery segmented control. */
export function SyncEnrollPanel({ onEnrolled }: SyncEnrollPanelProps) {
  const { t } = useTranslation();
  const { busy, outcome, enroll, reset } = useEnroll();

  // MYND-548: this device's own name. One hook for both mobile doors (and the
  // desktop twin), so they cannot drift.
  const deviceNameField = useDeviceNameField();

  const [accountNumber, setAccountNumber] = useState("");
  const [mode, setMode] = useState<EnrollCredentialKind>("password");
  const [password, setPassword] = useState("");
  const [cells, setCells] = useState<string[]>(() => Array.from({ length: PHRASE_CELL_COUNT }, () => ""));

  // Any edit after a terminal outcome clears it so the user sees a fresh attempt.
  const clearOutcome = () => {
    if (outcome) reset();
  };

  useEffect(() => {
    if (outcome?.state === "approved") onEnrolled?.();
  }, [outcome, onEnrolled]);

  const accountFilled = accountNumber.trim().length > 0;
  const credentialFilled = mode === "password" ? password.length > 0 : cells.every((c) => c.length > 0);
  const canSubmit = accountFilled && credentialFilled && !busy;

  const handleSubmit = () => {
    if (!canSubmit) return;
    const credential = mode === "password" ? password : normalizeBip39Phrase(cells.join(" "));
    void enroll(accountNumber.trim(), credential, mode, deviceNameField.resolved);
  };

  return (
    <div style={{ marginTop: 4 }} data-testid="sync.enroll">
      <FieldLabel mt={6}>{t("common.accountnumber")}</FieldLabel>
      <input
        value={accountNumber}
        onChange={(e) => {
          clearOutcome();
          setAccountNumber(formatAccountNumberInput(e.target.value));
        }}
        placeholder="MY-XXXX-XXXX-XXXX-XXXX-XXXX"
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="characters"
        autoCorrect="off"
        style={{ ...INPUT_STYLE, fontFamily: "var(--font-mono)", fontSize: 15 }}
        data-testid="sync.enroll.account-input"
      />
      {/* MYND-548: named here, at the one moment the user is provably holding
          this device. Held in RAM and written only AFTER the first authed sync
          cycle — never with the request, and never before that cycle. */}
      <FieldLabel mt={14}>{t("sync.enroll.deviceNameLabel")}</FieldLabel>
      <input
        value={deviceNameField.value}
        onChange={(e) => deviceNameField.setValue(e.target.value)}
        maxLength={DEVICE_NAME_MAX_LEN}
        placeholder={deviceNameField.suggestion}
        autoComplete="off"
        spellCheck={false}
        autoCorrect="off"
        style={INPUT_STYLE}
        data-testid="sync.enroll.device-name-input"
      />
      <p style={{ ...HELP, marginTop: 4 }}>{t("sync.enroll.deviceNameHelp")}</p>
      {!accountStructurallyPlausible(accountNumber) && (
        <p style={{ margin: "8px 2px 0", fontSize: 13, color: "var(--warning)" }} data-testid="sync.enroll.account-hint">
          {t("sync.settings.accountNumberHint")}
        </p>
      )}

      <FieldLabel>{t("sync.enroll.signInWith")}</FieldLabel>
      <Segmented
        options={[t("sync.enroll.passwordLabel"), t("common.recoveryphrase")]}
        active={MODE_VALUES.indexOf(mode)}
        onChange={(i: number) => {
          clearOutcome();
          setMode(MODE_VALUES[i]);
        }}
        ariaLabel={t("sync.enroll.signInWith")}
      />

      {mode === "password" ? (
        <>
          <FieldLabel>{t("sync.enroll.passwordLabel")}</FieldLabel>
          <input
            type="password"
            value={password}
            onChange={(e) => {
              clearOutcome();
              setPassword(e.target.value);
            }}
            placeholder={t("sync.settings.passwordPlaceholder")}
            autoComplete="off"
            style={INPUT_STYLE}
            data-testid="sync.enroll.password-input"
          />
        </>
      ) : (
        <>
          <FieldLabel>{t("common.recoveryphrase")}</FieldLabel>
          <p style={{ margin: "0 0 10px", fontSize: 13, color: "var(--fg-3)" }}>
            {t("sync.settings.recoveryPhraseHint")}
          </p>
          <PhraseEntryGrid
            cells={cells}
            onCells={(next) => {
              clearOutcome();
              // §3.2: no typed whitespace. The field is stripped here rather than
              // in the primitive, because "what a phrase cell may contain" is a
              // rule about this credential and not about a grid of text inputs.
              setCells(next.map((cell) => cell.replace(/\s+/g, "")));
            }}
            testIdPrefix="sync.enroll.phrase"
            columns={3}
            cellLabel={(index) => t("sync.enroll.wordAria", { number: index + 1 })}
          />
        </>
      )}

      {outcome?.state === "error" && (
        <div style={{ marginTop: 14 }} data-testid="sync.enroll.error">
          <Banner kind="danger">{enrollFailureMessage(outcome.kind, t)}</Banner>
        </div>
      )}
      {outcome?.state === "pending" && (
        <p style={NOTICE} data-testid="sync.enroll.pending">
          {ENROLL_PENDING_NOTICE}
        </p>
      )}
      {outcome?.state === "approved" && (
        <p style={{ ...NOTICE, color: "var(--success)" }} data-testid="sync.enroll.approved">
          {ENROLL_APPROVED_NOTICE}
        </p>
      )}

      <div style={{ marginTop: 18 }}>
        <button
          type="button"
          onClick={handleSubmit}
          disabled={!canSubmit}
          style={primaryBtn(!canSubmit)}
          data-testid="sync.enroll.submit"
        >
          {busy ? t("sync.endpoint.connecting") : t("sync.enroll.submit")}
        </button>
      </div>
    </div>
  );
}
