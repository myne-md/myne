// SPDX-License-Identifier: AGPL-3.0-only
//
// Settings → Vault → Shared vault unlock. Shown only while a B2B member vault
// is the active vault. A member holds no owner vault password: this device's
// persistent password opens the vault, and an optional PIN or biometric fast slot
// can be layered over it. The device password is the fallback; there is no
// credential-wide Remove action.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "../../i18n";
import { activeVaultId } from "../../lib/vault-list";
import * as capabilities from "../../platform/capabilities";
import { isMacPlatform } from "../../commands/chord";
import {
  clearMemberFastUnlock,
  memberUnlockStatus,
  memberVaultStatus,
  setMemberBiometric,
  setMemberPassword,
  setMemberPin,
  type MemberUnlockMethod,
  type MemberUnlockStatus,
} from "../../lib/personAccount";
import { Button } from "../primitives/Button";
import { Input } from "../primitives/Input";
import { MIN_PASSWORD_LEN, PasswordInput, passwordLength } from "../PasswordInput";
import { SettingRow } from "./SettingRow";
import { HELPER_STYLE } from "./panel-styles";

const SETUP_STYLE = {
  display: "flex",
  flexDirection: "column" as const,
  gap: "var(--space-2)",
  marginTop: "var(--space-2)",
};

const ACTIONS_STYLE = {
  display: "flex",
  flexDirection: "row" as const,
  gap: "var(--space-2)",
  flexWrap: "wrap" as const,
};

/** The reminder shown while this member has no credential at all (myne-md/myne#851
 *  task 9). `--fg-2` and `--text-sm`: it asks, it does not flag, because a member who
 *  joined before the password step shipped has done nothing wrong. */
const REMINDER_STYLE = {
  fontSize: "var(--text-sm)",
  color: "var(--fg-2)",
  margin: 0,
};

/** Its dismissal: link-shaped, so it does not compete with the Set button. */
const LINK_STYLE = {
  font: "inherit",
  color: "var(--accent)",
  background: "none",
  border: 0,
  padding: 0,
  cursor: "pointer",
} as const;

/** Mirror of the Rust `pin::MIN_PIN_LEN`. */
const MIN_PIN_LEN = 6;

export function MemberPasswordSettings() {
  const { t } = useTranslation();
  const [isMember, setIsMember] = useState(false);
  const [status, setStatus] = useState<MemberUnlockStatus | null>(null);
  // Whether the status probe has answered yet. `status === null` is ALSO the
  // value before it resolves, so the reminder below must not read it as "nothing set".
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState<"password" | "pin" | null>(null);
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [biometricUnavailable, setBiometricUnavailable] = useState(false);
  // The once-only reminder that this member has no credential (myne-md/myne#851
  // task 9, story 22). Session-scoped, like the roster invitation, and it writes
  // nothing and blocks nothing: the row below is where they act.
  const [reminderDismissed, setReminderDismissed] = useState(false);

  async function refresh(): Promise<void> {
    const id = await activeVaultId();
    if (!id) return;
    setStatus(await memberUnlockStatus(id));
  }

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const id = await activeVaultId();
        if (!id) return;
        const member = await memberVaultStatus(id);
        if (!alive) return;
        setIsMember(member === true);
        if (member === true) {
          const next = await memberUnlockStatus(id);
          if (alive) {
            setStatus(next);
            setLoaded(true);
          }
        }
      } catch {
        if (alive) setIsMember(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  if (!isMember) return null;

  const hasPassword = status?.password === true;
  const fast = status?.fast ?? null;
  const hasAny = hasPassword || fast !== null;
  const passwordValid = passwordLength(password) >= MIN_PASSWORD_LEN;
  const pinValid = /^\d+$/.test(pin) && pin.length >= MIN_PIN_LEN;

  async function run(action: () => Promise<void>, tooShort = false): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
      setPassword("");
      setPin("");
      setShow(false);
      setEditing(null);
      await refresh();
    } catch (e) {
      const kind = (e as { kind?: string } | null)?.kind;
      setError(
        kind === "BadRequest" || tooShort
          ? i18n.t("settings.memberPassword.errorTooShort", {
              count: editing === "pin" ? MIN_PIN_LEN : MIN_PASSWORD_LEN,
            })
          : i18n.t("settings.memberPassword.errorGeneric"),
      );
    } finally {
      setBusy(false);
    }
  }

  const methodLabel = (m: MemberUnlockMethod): string =>
    m === "biometric"
      ? t("settings.memberPassword.methodBiometric")
      : m === "pin"
        ? t("settings.memberPassword.methodPin")
        : t("settings.memberPassword.methodPassword");

  const helper = (() => {
    if (status === null) return t("settings.memberPassword.helperNotConfigured");
    if (status.password && status.fast) {
      return t("settings.memberPassword.helperConfiguredBoth", {
        method: methodLabel(status.fast),
      });
    }
    if (status.password) {
      return t("settings.memberPassword.helperConfigured", {
        method: t("settings.memberPassword.methodPassword"),
      });
    }
    if (status.fast) {
      return t("settings.memberPassword.helperConfigured", {
        method: methodLabel(status.fast),
      });
    }
    return t("settings.memberPassword.helperNotConfigured");
  })();

  return (
    <SettingRow
      testId="settings.member-password"
      label={t("settings.memberPassword.label")}
      helperTestId="settings.member-password-status"
      helper={helper}
      error={error}
      control={(helperId) => (
        <Button
          variant={hasPassword ? "secondary" : "primary"}
          disabled={busy}
          onClick={() => {
            setError(null);
            setEditing((e) => (e === "password" ? null : "password"));
          }}
          aria-describedby={helperId}
          data-testid="settings.member-password-set"
        >
          {hasPassword ? t("settings.memberPassword.change") : t("settings.memberPassword.set")}
        </Button>
      )}
    >
      {/* The reminder (task 9), shown only while NO credential exists AND the probe
          has answered: `null` is also the value before `memberUnlockStatus` resolves,
          so without the `loaded` gate this flashed on a vault that does have a
          credential. It is copy, not a control; the Set button above is the action. */}
      {loaded && !hasAny && !reminderDismissed ? (
        <p data-testid="settings.member-password-reminder" style={REMINDER_STYLE}>
          {t("settings.memberPassword.reminder")}{" "}
          <Button
            variant="ghost"
            type="button"
            data-testid="settings.member-password-reminder-dismiss"
            onClick={() => setReminderDismissed(true)}
            style={LINK_STYLE}
          >
            {t("common.notnow")}
          </Button>
        </p>
      ) : null}
      {fast !== null && !hasPassword ? (
        <p data-testid="settings.member-password-legacy" style={REMINDER_STYLE}>
          {t("settings.memberPassword.setPasswordFirst", { method: methodLabel(fast) })}
        </p>
      ) : null}
      {editing === "password" && (
        <div style={SETUP_STYLE}>
          <PasswordInput
            label={t("settings.memberPassword.label")}
            value={password}
            onChange={(next) => {
              setError(null);
              setPassword(next);
            }}
            show={show}
            onToggleShow={() => setShow((s) => !s)}
            disabled={busy}
            autoFocus
            testId="settings.member-password-input"
          />
          <div style={ACTIONS_STYLE}>
            <Button
              variant="primary"
              disabled={busy || !passwordValid}
              onClick={() => void run(() => setMemberPassword(password))}
              data-testid="settings.member-password-save"
            >
              {t("settings.memberPassword.set")}
            </Button>
          </div>
          <p style={HELPER_STYLE}>{t("settings.memberPassword.setupHelper", { count: MIN_PASSWORD_LEN })}</p>
        </div>
      )}
      {editing === "pin" && (
        <div style={SETUP_STYLE}>
          <Input
            type="password"
            inputMode="numeric"
            value={pin}
            onChange={(e) => {
              setError(null);
              setPin(e.target.value);
            }}
            placeholder={t("settings.memberPassword.pinPlaceholder", { count: MIN_PIN_LEN })}
            aria-label={t("settings.memberPassword.pinLabel")}
            disabled={busy}
            data-testid="settings.member-pin-input"
          />
          <div style={ACTIONS_STYLE}>
            <Button
              variant="primary"
              disabled={busy || !pinValid}
              onClick={() => void run(() => setMemberPin(pin))}
              data-testid="settings.member-pin-save"
            >
              {t("settings.memberPassword.set")}
            </Button>
          </div>
          <p style={HELPER_STYLE}>{t("settings.memberPassword.pinSetupHelper", { count: MIN_PIN_LEN })}</p>
        </div>
      )}
      {editing !== "pin" && hasPassword && (
        <div style={{ ...ACTIONS_STYLE, marginTop: "var(--space-2)" }}>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setEditing("pin");
              setPassword("");
              setError(null);
            }}
            data-testid="settings.member-password-to-pin"
          >
            {t("settings.memberPassword.usePin")}
          </Button>
          {capabilities.has("biometricQuickUnlock") && isMacPlatform() && !biometricUnavailable && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  try {
                    await setMemberBiometric();
                  } catch (e) {
                    if ((e as { kind?: string } | null)?.kind === "BadRequest") {
                      setBiometricUnavailable(true);
                    }
                    throw e;
                  }
                })
              }
              data-testid="settings.member-password-biometric"
            >
              {t("settings.memberPassword.useBiometric")}
            </Button>
          )}
          {fast !== null && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void run(() => clearMemberFastUnlock())}
              data-testid="settings.member-password-fast-off"
            >
              {t("settings.memberPassword.turnOffFast")}
            </Button>
          )}
        </div>
      )}
    </SettingRow>
  );
}
