// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
const prefsState = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock("../../src/platform/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));
vi.mock("../../src/lib/app-window", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/lib/app-window")>();
  return { ...real, HAS_TAURI: true };
});
vi.mock("../../src/hooks/useMemberVault", () => ({ useMemberVault: () => "owner" }));
vi.mock("../../src/lib/use-sync-status", () => ({
  useSyncStatus: () => ({
    status: null,
    reconciling: false,
    dismissReconcile: () => {},
    integrityAlert: false,
    syncNow: async () => {},
    busy: false,
  }),
}));
vi.mock("../../src/lib/use-prefs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/lib/use-prefs")>();
  return {
    ...real,
    usePrefs: () => ({
      prefs: prefsState.current,
      loading: false,
      loaded: true,
      error: false,
      reload: () => {},
    }),
  };
});
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
    i18n: { language: "en", resolvedLanguage: "en" },
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { DEFAULT_PREFS } from "../../src/lib/use-prefs";
import { SettingsSheet } from "../../src/app/flows/SettingsSheet";

type CustomView = {
  url: string;
  authority: string | null;
  consent_current: boolean;
  has_key: boolean;
  model: string | null;
};

let customView: CustomView | null = null;
let nextUrlError: unknown = null;

function setPrefs(overrides: Record<string, unknown>) {
  prefsState.current = {
    ...DEFAULT_PREFS,
    ai_enabled: true,
    ...overrides,
  };
}

function renderAiSheet() {
  render(
    <SettingsSheet
      vaultId={null}
      onClose={() => {}}
      onLock={() => {}}
      onDeleteVaultSuccess={() => {}}
      initialPanel="ai"
    />,
  );
}

function calls(cmd: string): Record<string, unknown>[] {
  return invoke.mock.calls
    .filter((c) => (c as [string])[0] === cmd)
    .map((c) => ((c as [string, Record<string, unknown>])[1] ?? {}) as Record<string, unknown>);
}

beforeEach(() => {
  vi.stubGlobal("__APP_VERSION__", "0.14.0");
  vi.stubGlobal("__BUILD_COMMIT__", "unknown");
  customView = null;
  nextUrlError = null;
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
    switch (cmd) {
      case "plugin:prefs|ai_provider_has_key":
        return false;
      case "plugin:agent|agent_get_custom_provider":
        return customView;
      case "plugin:agent|agent_set_custom_provider_url": {
        if (nextUrlError !== null) throw nextUrlError;
        const url = String(args.url ?? "").trim();
        if (!url.startsWith("https://")) {
          throw { kind: "Rejected", detail: { reason: "not_https" } };
        }
        const host = url.slice("https://".length).split("/")[0];
        const keep = customView !== null && customView.authority === host && customView.consent_current;
        customView = {
          url,
          authority: host,
          consent_current: keep,
          has_key: customView?.has_key ?? false,
          model: customView?.model ?? null,
        };
        return customView;
      }
      case "plugin:agent|agent_set_custom_provider_key": {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        customView = {
          ...(customView ?? {
            url: "",
            authority: null,
            consent_current: false,
            has_key: false,
            model: null,
          }),
          has_key: key !== "",
        };
        return customView;
      }
      case "plugin:agent|agent_set_custom_provider_model": {
        const model = typeof args.model === "string" ? args.model : null;
        customView = {
          ...(customView ?? {
            url: "",
            authority: null,
            consent_current: false,
            has_key: false,
            model: null,
          }),
          model,
        };
        return customView;
      }
      case "plugin:agent|agent_set_custom_provider_consent": {
        if (!customView?.authority) {
          throw { kind: "Rejected", detail: { reason: "empty" } };
        }
        customView = { ...customView, consent_current: true };
        return customView;
      }
      case "plugin:agent|agent_list_provider_models":
        return [{ id: "a/model" }];
      default:
        return undefined;
    }
  });
});

afterEach(cleanup);

describe("mobile custom provider settings", () => {
  it("selecting custom shows the custom fields and no consent screen", async () => {
    setPrefs({
      ai_provider: "openrouter",
      ai_provider_consent: "openrouter@device",
    });
    renderAiSheet();

    fireEvent.click(screen.getByTestId("settings.ai-provider"));
    fireEvent.click(screen.getByTestId("settings.ai-provider-custom"));

    expect(screen.getByTestId("settings.ai-provider-value").textContent).toBe(
      "Custom provider",
    );
    expect(screen.getByTestId("settings.ai-custom-url")).toBeTruthy();
    expect(screen.getByTestId("settings.ai-custom-key")).toBeTruthy();
    expect(screen.getByTestId("settings.ai-models-load")).toBeTruthy();
    expect(screen.queryByTestId("settings.ai-key-save")).toBeNull();
    expect(screen.queryByTestId("ai-consent.screen")).toBeNull();
    await waitFor(() =>
      expect(calls("plugin:prefs|set_ai_provider").at(-1)).toMatchObject({
        provider: "custom",
      }),
    );
  });

  it("shows the closed rejection message when the URL is refused", async () => {
    setPrefs({ ai_provider: "custom" });
    renderAiSheet();
    await waitFor(() => expect(screen.getByTestId("settings.ai-custom-url")).toBeTruthy());

    const input = screen.getByTestId("settings.ai-custom-url");
    fireEvent.change(input, { target: { value: "http://api.example.com/v1" } });
    fireEvent.blur(input);

    await waitFor(() =>
      expect(screen.getByTestId("settings.ai.custom-url-error").textContent).toBe(
        "settings.ai.customProviderRejected.notHttps",
      ),
    );
  });

  it("saves the key and model through the custom provider commands", async () => {
    customView = {
      url: "https://api.example.com/v1",
      authority: "api.example.com",
      consent_current: true,
      has_key: false,
      model: null,
    };
    setPrefs({ ai_provider: "custom" });
    renderAiSheet();

    const keyInput = await screen.findByTestId("settings.ai-custom-key");
    fireEvent.change(keyInput, { target: { value: "sk-test" } });
    fireEvent.click(
      within(screen.getByTestId("settings.ai-custom-key-save")).getByRole("button"),
    );
    await waitFor(() =>
      expect(calls("plugin:agent|agent_set_custom_provider_key").at(-1)).toMatchObject({
        key: "sk-test",
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("settings.ai-custom-key-revoke")).toBeTruthy(),
    );

    fireEvent.click(screen.getByTestId("settings.ai-models-load"));
    fireEvent.click(await screen.findByTestId("settings.ai-model"));
    fireEvent.click(screen.getByTestId("settings.ai-model-a/model"));
    await waitFor(() =>
      expect(calls("plugin:agent|agent_set_custom_provider_model").at(-1)).toMatchObject({
        model: "a/model",
      }),
    );
    expect(screen.getByTestId("settings.ai-model-value").textContent).toBe("a/model");
  });

  it("names the authority on the consent screen and records consent on accept", async () => {
    customView = {
      url: "https://api.example.com/v1",
      authority: "api.example.com",
      consent_current: false,
      has_key: true,
      model: null,
    };
    setPrefs({ ai_provider: "custom" });
    renderAiSheet();

    const approve = await screen.findByTestId("settings.ai-custom-approve-here");
    fireEvent.click(approve);
    expect(screen.getByTestId("ai-consent.screen")).toBeTruthy();
    expect(screen.getByTestId("ai-consent.who").textContent).toContain("api.example.com");
    expect(screen.getByTestId("ai-consent.who").textContent).not.toContain("Custom provider");
    // The custom config never syncs, so the scope clause is the device-local one.
    expect(screen.getByTestId("ai-consent.scope").textContent).toContain(
      "never reach your other devices",
    );

    fireEvent.click(screen.getByTestId("ai-consent.accept"));

    await waitFor(() =>
      expect(calls("plugin:agent|agent_set_custom_provider_consent")).toHaveLength(1),
    );
    await waitFor(() =>
      expect(screen.getByTestId("settings.ai.custom-consent-current").textContent).toContain(
        "api.example.com",
      ),
    );
    expect(screen.queryByTestId("settings.ai-custom-approve-here")).toBeNull();
  });

  it("re-prompts when a save changes the host", async () => {
    customView = {
      url: "https://api.example.com/v1",
      authority: "api.example.com",
      consent_current: true,
      has_key: true,
      model: "a/model",
    };
    setPrefs({ ai_provider: "custom" });
    renderAiSheet();

    await waitFor(() =>
      expect(screen.getByTestId("settings.ai.custom-consent-current")).toBeTruthy(),
    );
    expect(screen.queryByTestId("settings.ai-custom-approve-here")).toBeNull();

    const input = screen.getByTestId("settings.ai-custom-url");
    fireEvent.change(input, { target: { value: "https://example.org/v1" } });
    // Wait for the controlled input to render the draft before blurring, so
    // the blur commits the new value rather than the stale pre-change one.
    await waitFor(() =>
      expect((input as HTMLInputElement).value).toBe("https://example.org/v1"),
    );
    fireEvent.blur(input);

    await waitFor(() =>
      expect(calls("plugin:agent|agent_set_custom_provider_url").at(-1)).toMatchObject({
        url: "https://example.org/v1",
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("settings.ai-custom-approve-here")).toBeTruthy(),
    );
    expect(screen.queryByTestId("settings.ai.custom-consent-current")).toBeNull();
  });

  it("resets the custom state when the provider switches away", async () => {
    customView = {
      url: "https://api.example.com/v1",
      authority: "api.example.com",
      consent_current: true,
      has_key: true,
      model: "a/model",
    };
    setPrefs({ ai_provider: "custom", ai_provider_consent: "openrouter@device" });
    renderAiSheet();
    await waitFor(() =>
      expect(screen.getByTestId("settings.ai.custom-consent-current")).toBeTruthy(),
    );

    fireEvent.click(screen.getByTestId("settings.ai-provider"));
    fireEvent.click(screen.getByTestId("settings.ai-provider-openrouter"));

    await waitFor(() => expect(screen.queryByTestId("settings.ai-custom-url")).toBeNull());
    expect(screen.queryByTestId("settings.ai.custom-consent-current")).toBeNull();

    customView = null;
    fireEvent.click(screen.getByTestId("settings.ai-provider"));
    fireEvent.click(screen.getByTestId("settings.ai-provider-custom"));
    await waitFor(() =>
      expect((screen.getByTestId("settings.ai-custom-url") as HTMLInputElement).value).toBe(""),
    );
    expect(screen.queryByTestId("settings.ai.custom-consent-current")).toBeNull();
  });
});
