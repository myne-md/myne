// Mobile Sync settings: the endpoint panel.
//
// Split out of `SyncSettingsPanels.tsx` (audit 8.1 #22), which stays the import
// surface for the whole family and documents the honesty discipline they share.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { syncGetEndpoint, syncSetEndpoint } from "../lib/sync";
import { HAS_TAURI } from "../lib/app-window";
import { FieldLabel } from "@myne/field-label";
import { INPUT_STYLE, primaryBtn, NOTICE } from "./syncPanelChrome";

// ── SY-02 · Endpoint config ──────────────────────────────────────────────────

/** SY-02: set/get the endpoint; public-CA HTTPS is required off loopback. */
export function SyncEndpointPanel() {
  const { t } = useTranslation();
  const [url, setUrl] = useState("");
  // The endpoint this device is currently connected to, so the invite field can
  // hide once connected (myne-md/myne#822) — the same behaviour desktop/web
  // gained in #815, mirrored here so the mobile twin does not drift.
  const [connectedUrl, setConnectedUrl] = useState<string | null>(null);
  // The shared admission code for a gated server (empty = open server).
  const [inviteCode, setInviteCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!HAS_TAURI) return;
    void syncGetEndpoint()
      .then((c) => {
        if (c.endpoint_url) {
          setUrl(c.endpoint_url);
          setConnectedUrl(c.endpoint_url);
        }
        setInviteCode(c.invite_code ?? "");
      })
      .catch(() => {
        /* unconfigured — leave the field empty */
      });
  }, []);

  const connect = () => {
    const trimmed = url.trim();
    if (trimmed.length === 0) return;
    setBusy(true);
    setMsg(null);
    void syncSetEndpoint(trimmed, inviteCode.trim())
      .then((r) => {
        setConnectedUrl(trimmed);
        setMsg(t(r.pin_source === "platform_trust_store" ? "sync.settings.connectedTls" : "sync.settings.connectedLocal"));
      })
      .catch((e: unknown) => setMsg(t((e as { kind?: string } | null)?.kind === "TlsFailure"
        ? "sync.endpoint.tlsFailure"
        : "sync.settings.connectError")))
      .finally(() => setBusy(false));
  };

  // Connected & unedited: the input still matches the endpoint in use, so the
  // invite field is hidden (it is for admission only) and the button rests as a
  // disabled "Connected".
  const trimmedUrl = url.trim();
  const isConnectedUnedited =
    connectedUrl !== null && trimmedUrl.length > 0 && trimmedUrl === connectedUrl;

  return (
    <div style={{ marginTop: 4 }} data-testid="sync.endpoint-config">
      <FieldLabel mt={6}>{t("sync.settings.serverAddressLabel")}</FieldLabel>
      <input
        value={url}
        onChange={(e) => {
          setUrl(e.target.value);
          // Changing the address invalidates a code issued for the old server.
          setInviteCode("");
        }}
        placeholder={t("sync.settings.serverAddressPlaceholder")}
        spellCheck={false}
        autoCapitalize="none"
        autoCorrect="off"
        inputMode="url"
        style={{ ...INPUT_STYLE, fontFamily: "var(--font-mono)", fontSize: 16 }}
        data-testid="sync.endpoint-input"
      />
      {!isConnectedUnedited && (
        <>
          <FieldLabel mt={14}>{t("sync.endpoint.inviteLabel")}</FieldLabel>
          <input
            value={inviteCode}
            onChange={(e) => setInviteCode(e.target.value)}
            placeholder={t("sync.endpoint.invitePlaceholder")}
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            style={{ ...INPUT_STYLE, fontFamily: "var(--font-mono)" }}
            data-testid="sync.endpoint-invite-input"
          />
        </>
      )}
      <div style={{ marginTop: 14 }}>
        {isConnectedUnedited ? (
          <button
            type="button"
            disabled
            style={primaryBtn(busy)}
            data-testid="sync.endpoint-connect"
          >
            {t("sync.endpoint.connected")}
          </button>
        ) : (
          <button
            type="button"
            onClick={connect}
            disabled={busy}
            style={primaryBtn(busy)}
            data-testid="sync.endpoint-connect"
          >
            {busy ? t("sync.endpoint.connecting") : t("sync.endpoint.connect")}
          </button>
        )}
      </div>

      {msg && (
        <p style={NOTICE} data-testid="sync.endpoint-msg">
          {msg}
        </p>
      )}

    </div>
  );
}
