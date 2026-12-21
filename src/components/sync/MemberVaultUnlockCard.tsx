// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState, type CSSProperties, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { CredentialField } from "../primitives/CredentialField";
import { DestructiveBanner } from "../DestructiveBanner";
import { ctaStyle } from "../primitives/CenteredCard";
import { Spinner } from "../Spinner";
import {
  memberUnlockStatus,
  personStatus,
  personUnlockMemberVaultWithBiometric,
  personUnlockMemberVaultWithPassword,
  personUnlockMemberVaultWithPin,
  type MemberUnlockMethod,
  type MemberUnlockStatus,
} from "../../lib/personAccount";
import type { VaultId } from "../../lib/stage";
import { setPersonIdentityState } from "./personIdentityState";

/** Minimum PIN length, mirroring the Rust `pin::MIN_PIN_LEN`. */
const MIN_PIN_LEN = 6;

/** The shell supplies the card, so the body only lays out its own rows. */
const MEMBER_FORM: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-3)",
  marginTop: "var(--space-2)",
};

const ALT_ROW_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  gap: "var(--space-2)",
  marginTop: "var(--space-2)",
};

const RECOVER_LINK_STYLE: CSSProperties = {
  background: "transparent",
  border: 0,
  padding: 0,
  fontFamily: "var(--font-sans)",
  fontSize: "var(--text-sm)",
  fontWeight: "var(--weight-medium)" as CSSProperties["fontWeight"],
  color: "var(--accent)",
  cursor: "pointer",
};

const HINT_STYLE: CSSProperties = {
  fontSize: "var(--text-sm)",
  color: "var(--fg-3)",
  margin: 0,
};

const WAITING_HINT_STYLE: CSSProperties = {
  fontSize: "var(--text-sm)",
  color: "var(--fg-3)",
  textAlign: "center",
};

export type MemberUnlockSurface = "pending" | MemberUnlockMethod | "none";

/**
 * The unlock surface for a B2B member vault. A member vault carries a persistent
 * device-local password and at most one optional PIN/biometric fast slot
 * (`vault.member-unlock`, decisions/protocol/0653). When both exist this card
 * offers the fast slot first and a "Use password instead" link; a v1 fast-only
 * store has no password slot so no fallback link appears.
 *
 * **There is no recovery-phrase arm, and that is deliberate** (myne-md/myne#938
 * task 12, `0763`). `vault.member-key`, the phrase-sealed sibling that made the
 * phrase a second way in, is retired. A device with no credential is therefore
 * not "waiting for the phrase": it needs a fresh invite, and the card says so
 * instead of offering a form that would fail.
 *
 * **It is a BODY, not a screen** (Aşama 2b). It renders into `AuthShell` like the
 * owner's unlock surfaces, using the same field, CTA, banner and alt-row shapes
 * so the two differ only in the credential they offer.
 */
export function MemberVaultUnlockCard({
  vaultId,
  onUnlocked,
  onSurfaceChange,
}: {
  vaultId: VaultId;
  onUnlocked: () => void;
  onSurfaceChange?: (surface: MemberUnlockSurface) => void;
}) {
  const { t } = useTranslation();
  // `undefined` = probe in flight (render no credential, so a configured method
  // never flashes the wrong form).
  const [status, setStatus] = useState<MemberUnlockStatus | undefined>(undefined);
  const [usePassword, setUsePassword] = useState(false);
  const [password, setPassword] = useState("");
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setStatus(undefined);
    setUsePassword(false);
    void Promise.resolve(memberUnlockStatus(vaultId)).then(
      (next) => {
        if (!cancelled) setStatus(next);
      },
      () => {
        if (!cancelled) setStatus({ password: false, fast: null });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [vaultId]);

  const surface: MemberUnlockSurface =
    status === undefined
      ? "pending"
      : status.fast !== null && !usePassword
        ? status.fast
        : status.password
          ? "password"
          : status.fast ?? "none";

  useEffect(() => {
    onSurfaceChange?.(surface);
  }, [onSurfaceChange, surface]);

  const hasPassword = status?.password === true;
  const showUsePassword =
    hasPassword &&
    surface !== "pending" &&
    surface !== "none" &&
    surface !== "password";
  const canSubmit =
    surface === "password"
      ? password.length > 0
      : surface === "pin"
        ? pin.length >= MIN_PIN_LEN
        : surface === "biometric";

  const finish = async () => {
    try {
      const person = await personStatus();
      setPersonIdentityState({
        ready: person.identity_unlocked,
        ownerCode: person.identity_code,
      });
    } catch {
      setPersonIdentityState({ ready: false, ownerCode: null });
    }
    onUnlocked();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !canSubmit) return;
    setBusy(true);
    setError(false);
    try {
      if (surface === "password") {
        await personUnlockMemberVaultWithPassword(vaultId, password);
        setPassword("");
      } else if (surface === "pin") {
        await personUnlockMemberVaultWithPin(vaultId, pin);
        setPin("");
      } else if (surface === "biometric") {
        await personUnlockMemberVaultWithBiometric(vaultId);
      }
      await finish();
    } catch {
      setError(true);
      setBusy(false);
    }
  };

  const hint: string | null = (() => {
    switch (surface) {
      case "password":
        return t("unlock.memberPasswordHint");
      case "pin":
        return t("unlock.memberPinHint");
      case "biometric":
        return t("unlock.memberBiometricHint");
      case "pending":
      case "none":
        return null;
    }
  })();

  if (surface === "none") {
    return (
      <p
        data-testid="unlock.member-no-credential"
        style={{ fontFamily: "var(--font-sans)", fontSize: "var(--text-sm)", color: "var(--fg-2)" }}
      >
        {t("unlock.memberNoCredential")}
      </p>
    );
  }

  if (surface === "pending") return null;

  const errorBanner = error ? (
    <DestructiveBanner testId="unlock.member-error">
      {surface === "password"
        ? t("unlock.memberPasswordError")
        : t("unlock.unlockFailedGeneric")}
    </DestructiveBanner>
  ) : undefined;

  if (surface === "biometric") {
    const disabled = busy || !canSubmit;
    return (
      <>
        <form onSubmit={submit} data-testid="unlock.member-form" style={MEMBER_FORM}>
          <button
            type="submit"
            data-testid="unlock.member-submit"
            disabled={disabled}
            style={ctaStyle(disabled)}
          >
            {busy && <Spinner size={14} style={{ borderWidth: 2 }} />}
            <span>
              {busy
                ? t("unlock.quickUnlock.waitingForTouchId")
                : t("unlock.quickUnlock.unlockWithTouchId")}
            </span>
          </button>
          {busy && (
            <p role="status" style={WAITING_HINT_STYLE}>
              {t("unlock.quickUnlock.waitingForTouchIdHint")}
            </p>
          )}
          {errorBanner}
        </form>
        <div style={ALT_ROW_STYLE}>
          {showUsePassword ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setError(false);
                setPin("");
                setUsePassword(true);
              }}
              style={RECOVER_LINK_STYLE}
              className="myne-text-link"
              data-testid="unlock.member-use-password"
            >
              {t("unlock.usePasswordInstead")}
            </button>
          ) : null}
          {hint === null ? null : (
            <p data-testid="unlock.member-hint" style={HINT_STYLE}>
              {hint}
            </p>
          )}
        </div>
      </>
    );
  }

  const useFastLink =
    surface === "password" && status?.fast != null ? (
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setError(false);
          setPassword("");
          setUsePassword(false);
        }}
        style={RECOVER_LINK_STYLE}
        className="myne-text-link"
        data-testid="unlock.member-use-fast"
      >
        {status.fast === "biometric"
          ? t("unlock.useBiometricInstead", {
              biometric: t("settings.quickUnlock.methodTouchId"),
            })
          : t("unlock.unlockWithPinInstead")}
      </button>
    ) : null;

  return (
    <>
      <form onSubmit={submit} data-testid="unlock.member-form" style={MEMBER_FORM}>
        {surface === "password" ? (
          <CredentialField
            key="password"
            value={password}
            onChange={(next) => {
              setError(false);
              setPassword(next);
            }}
            busy={busy}
            invalid={error}
            ariaLabel={t("unlock.passwordLabel")}
            placeholder={t("unlock.passwordPlaceholder")}
            submitLabel={t("unlock.submit")}
            busyLabel={t("unlock.decrypting")}
            testId="unlock.member-password"
            submitTestId="unlock.member-submit"
            reveal={{ show: t("password.input.show"), hide: t("password.input.hide") }}
            inputProps={{
              type: "password",
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus: true,
              autoComplete: "current-password",
            }}
            footer={errorBanner}
          />
        ) : (
          <CredentialField
            key="pin"
            value={pin}
            onChange={(next) => {
              setError(false);
              setPin(next);
            }}
            busy={busy}
            invalid={error}
            ariaLabel={t("unlock.quickUnlock.pinAriaLabel")}
            placeholder={t("unlock.quickUnlock.pinPlaceholder")}
            submitLabel={t("unlock.quickUnlock.unlockWithPin")}
            submitDisabled={pin.length < MIN_PIN_LEN}
            busyLabel={t("unlock.decrypting")}
            testId="unlock.member-pin"
            submitTestId="unlock.member-submit"
            reveal={{ show: t("unlock.quickUnlock.showPin"), hide: t("unlock.quickUnlock.hidePin") }}
            inputProps={{
              type: "password",
              inputMode: "numeric",
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus: true,
              autoComplete: "off",
            }}
            footer={errorBanner}
          />
        )}
      </form>
      <div style={ALT_ROW_STYLE}>
        {useFastLink}
        {showUsePassword ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setError(false);
              setPin("");
              setUsePassword(true);
            }}
            style={RECOVER_LINK_STYLE}
            className="myne-text-link"
            data-testid="unlock.member-use-password"
          >
            {t("unlock.usePasswordInstead")}
          </button>
        ) : null}
        {hint === null ? null : (
          <p data-testid="unlock.member-hint" style={HINT_STYLE}>
            {hint}
          </p>
        )}
      </div>
    </>
  );
}
