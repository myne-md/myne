// SPDX-License-Identifier: AGPL-3.0-only
//
// Settings -> Vault -> Shared vault unlock block (myne-md/myne#711, #31). Shown
// only while a B2B member vault is the active vault. A member holds no owner
// vault password: this device's persistent password opens the vault, and an
// optional PIN or biometric fast slot can be layered over it. The device password
// is the fallback; there is no credential-wide Remove action.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MIN_PASSWORD_LEN, passwordLength } from "@myne/client-core/password-policy";
import {
  clearMemberFastUnlock,
  memberUnlockStatus,
  memberVaultStatus,
  setMemberBiometric,
  setMemberPassword,
  setMemberPin,
  type MemberUnlockMethod,
  type MemberUnlockStatus,
} from "../lib/personAccount";
import { soleVaultId } from "../lib/vault-list";
import { usePlatform } from "../formfactor/PlatformContext";
import { Button } from "./Button";

/** Mirror of the Rust `pin::MIN_PIN_LEN` / `MIN_PASSWORD_LEN`. */
const MIN_PIN_LEN = 6;

const CARD = {
  border: "1px solid var(--line-1)",
  borderRadius: "var(--radius-3)",
  background: "var(--bg-2)",
  padding: "var(--space-4)",
  display: "flex",
  flexDirection: "column" as const,
  gap: "var(--space-3)",
};

const INPUT = {
  width: "100%",
  boxSizing: "border-box" as const,
  border: "1px solid var(--line-2)",
  borderRadius: "var(--radius-2)",
  background: "var(--bg-1)",
  padding: "var(--space-3) var(--space-4)",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--text-md)",
  color: "var(--fg-1)",
};

export function MemberUnlockBlock() {
  const { t } = useTranslation();
  const { isAndroid } = usePlatform();
  const [isMember, setIsMember] = useState(false);
  const [status, setStatus] = useState<MemberUnlockStatus | null>(null);
  const [editing, setEditing] = useState<"password" | "pin" | null>(null);
  const [password, setPassword] = useState("");
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function refresh(id: string): Promise<void> {
    setStatus(await memberUnlockStatus(id));
  }

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const id = await soleVaultId();
        if (!id) return;
        const member = await memberVaultStatus(id);
        if (!alive) return;
        setIsMember(member === true);
        if (member === true) {
          const next = await memberUnlockStatus(id);
          if (alive) setStatus(next);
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
  const passwordValid = passwordLength(password) >= MIN_PASSWORD_LEN;
  const pinValid = /^\d+$/.test(pin) && pin.length >= MIN_PIN_LEN;

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(false);
    try {
      const id = await soleVaultId();
      if (!id) return;
      await action();
      setPassword("");
      setPin("");
      setEditing(null);
      await refresh(id);
    } catch {
      setError(true);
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
    <div style={CARD} data-testid="settings.member-password">
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-1)" }}>
        <span style={{ fontSize: "var(--text-base)", fontWeight: "var(--weight-semibold)", color: "var(--fg-1)" }}>
          {t("settings.memberPassword.title")}
        </span>
        <span style={{ fontSize: "var(--text-sm)", color: "var(--fg-3)" }} data-testid="settings.member-password-status">
          {helper}
        </span>
        {fast !== null && !hasPassword && (
          <span style={{ fontSize: "var(--text-sm)", color: "var(--fg-2)" }} data-testid="settings.member-password-legacy">
            {t("settings.memberPassword.setPasswordFirst", { method: methodLabel(fast) })}
          </span>
        )}
      </div>
      {editing === "password" && (
        <>
          <input
            type="password"
            value={password}
            onChange={(e) => {
              setError(false);
              setPassword(e.target.value);
            }}
            placeholder={t("settings.memberPassword.label")}
            aria-label={t("settings.memberPassword.label")}
            disabled={busy}
            data-testid="settings.member-password-input"
            style={INPUT}
          />
          <div style={{ display: "flex", flexDirection: "row", gap: "var(--space-2)", flexWrap: "wrap" }}>
            <Button disabled={busy || !passwordValid} onClick={() => void run(() => setMemberPassword(password))} data-testid="settings.member-password-save">
              {t("settings.memberPassword.set")}
            </Button>
          </div>
        </>
      )}
      {editing === "pin" && (
        <>
          <input
            type="password"
            inputMode="numeric"
            value={pin}
            onChange={(e) => {
              setError(false);
              setPin(e.target.value);
            }}
            placeholder={t("settings.memberPassword.pinPlaceholder", { count: MIN_PIN_LEN })}
            aria-label={t("settings.memberPassword.pinLabel")}
            disabled={busy}
            data-testid="settings.member-pin-input"
            style={INPUT}
          />
          <div style={{ display: "flex", flexDirection: "row", gap: "var(--space-2)", flexWrap: "wrap" }}>
            <Button disabled={busy || !pinValid} onClick={() => void run(() => setMemberPin(pin))} data-testid="settings.member-pin-save">
              {t("settings.memberPassword.set")}
            </Button>
          </div>
        </>
      )}
      {editing === null && (
        <div style={{ display: "flex", flexDirection: "row", gap: "var(--space-2)", flexWrap: "wrap" }}>
          <Button disabled={busy} onClick={() => { setError(false); setEditing("password"); }} data-testid="settings.member-password-set">
            {hasPassword ? t("settings.memberPassword.change") : t("settings.memberPassword.set")}
          </Button>
          {hasPassword && (
            <>
              <Button disabled={busy} onClick={() => { setError(false); setEditing("pin"); }} data-testid="settings.member-password-to-pin">
                {t("settings.memberPassword.usePin")}
              </Button>
              {!isAndroid && (
                <Button
                  disabled={busy}
                  onClick={() => void run(() => setMemberBiometric())}
                  data-testid="settings.member-password-biometric"
                >
                  {t("settings.memberPassword.useBiometric")}
                </Button>
              )}
              {fast !== null && (
                <Button
                  disabled={busy}
                  onClick={() => void run(() => clearMemberFastUnlock())}
                  data-testid="settings.member-password-fast-off"
                >
                  {t("settings.memberPassword.turnOffFast")}
                </Button>
              )}
            </>
          )}
        </div>
      )}
      {error && (
        <span role="alert" style={{ fontSize: "var(--text-sm)", color: "var(--danger)" }}>
          {t("settings.memberPassword.errorGeneric")}
        </span>
      )}
    </div>
  );
}
