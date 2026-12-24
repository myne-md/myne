// @vitest-environment jsdom
//
// The desktop CreateVault orchestrator must actually hand `expectsPhrase` down
// to the steps that own the copy, not merely accept the prop. Mounting each
// leaf step in isolation cannot catch a dropped prop in the orchestrator, so
// this walks the real flow through the identity-born (no-phrase) path and pins
// the briefing, password, and ready copy it produces.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const invokeMock = vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("../../src/lib/app-window", () => ({ HAS_TAURI: true }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: async () => true }));
vi.mock("@tauri-apps/api/path", () => ({
  appDataDir: async () => "/tmp/app-data",
  join: async (...parts: string[]) => parts.join("/"),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: async () => {} }));

import { CreateVault } from "../../src/screens/CreateVault";

const PASSWORD = "Tk9#mQ4!wX7&zR2p-cmp";
const TOKEN = "11111111-2222-4333-8444-555555555555";
const VAULT_ID = "00000000-0000-7000-8000-0000000000aa";

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd) => {
    switch (cmd) {
      case "plugin:vault-creation|begin":
        // secret-scan:allow — test fixture, not a credential
        return Promise.resolve({
          phrase: null,
          account_number: "MY-0000-0000-0000-0000-0000-0000",
          session_token: TOKEN,
        });
      case "plugin:vault-creation|commit":
        return Promise.resolve(VAULT_ID);
      default:
        return Promise.resolve(undefined);
    }
  });
});
afterEach(cleanup);

describe("an identity-born vault from the real CreateVault orchestrator", () => {
  it("renders the no-phrase briefing, password, and ready copy", async () => {
    const { container } = render(
      <CreateVault
        withBriefing
        expectsPhrase={false}
        onBack={() => {}}
        onAutoUnlockSuccess={() => {}}
        onAutoUnlockFailed={() => {}}
      />,
    );

    expect(
      screen.getByText("Your password is the only way into this vault."),
    ).toBeTruthy();
    expect(
      screen.getByText("I understand there is no recovery phrase for this vault."),
    ).toBeTruthy();
    expect(container.textContent ?? "").not.toContain("Keep whatever Myne shows you");
    expect(container.textContent ?? "").not.toContain(
      "lose both your password and recovery phrase",
    );

    screen.getAllByTestId("create.briefing-ack").forEach((ack) => fireEvent.click(ack));
    fireEvent.click(screen.getByTestId("create.briefing-continue"));

    fireEvent.change(await screen.findByTestId("create.name-input"), {
      target: { value: "Research" },
    });
    fireEvent.click(screen.getByTestId("create.name-continue"));

    const submit = (await screen.findByTestId("create.submit")) as HTMLButtonElement;
    expect(submit.textContent).toBe("Create vault");
    expect(submit.textContent).not.toBe("Generate recovery phrase");
    expect(container.textContent ?? "").toContain("Myne does not store your password.");
    expect(container.textContent ?? "").not.toContain("or recovery phrase");

    fireEvent.change(screen.getByTestId("create.password-input"), {
      target: { value: PASSWORD },
    });
    fireEvent.change(screen.getByTestId("create.confirm-input"), {
      target: { value: PASSWORD },
    });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);

    await screen.findByTestId("create.ready-done");
    expect(screen.queryByTestId("create.phrase-grid")).toBeNull();
    expect(screen.queryByTestId("create.confirm-continue")).toBeNull();
    expect(container.textContent ?? "").toContain(
      "Keep your password somewhere safe: it is the only way back in.",
    );
    expect(container.textContent ?? "").not.toContain("recovery kit");
  });
});
