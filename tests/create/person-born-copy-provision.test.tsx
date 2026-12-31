// @vitest-environment jsdom
//
// Where sync is required (web), a creation failure during provisioning routes
// to the dedicated session-lost screen. Its title and body are chosen from
// `state.phrase !== null`, not from the `expectsPhrase` prop, so it tells an
// identity-born user nothing was left to open without claiming a recovery
// phrase was never shown. These tests fail a non-AppError after `commit` to
// exercise that catch building `provisionFailedError(state.phrase !== null)`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../../src/platform/capabilities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/platform/capabilities")>();
  return {
    ...actual,
    has: (cap: string) => cap !== "localOnlyVault" && actual.has(cap as never),
  };
});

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
const PHRASE = Array.from({ length: 24 }, (_, i) => `word${i + 1}`);
const TOKEN = "11111111-2222-4333-8444-555555555555";

function mockProvisioningFailure(phrase: string[] | null): void {
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd) => {
    switch (cmd) {
      case "plugin:vault-creation|begin":
        // secret-scan:allow — test fixture, not a credential
        return Promise.resolve({
          phrase,
          account_number: "MY-0000-0000-0000-0000-0000-0000",
          session_token: TOKEN,
        });
      case "plugin:vault-creation|commit":
        return Promise.reject(new Error("network down"));
      default:
        return Promise.resolve(undefined);
    }
  });
}

async function reachProvisioningFailure(): Promise<void> {
  render(
    <CreateVault
      withBriefing
      expectsPhrase={false}
      onBack={() => {}}
      onAutoUnlockSuccess={() => {}}
      onAutoUnlockFailed={() => {}}
    />,
  );

  screen.getAllByTestId("create.briefing-ack").forEach((ack) => fireEvent.click(ack));
  fireEvent.click(screen.getByTestId("create.briefing-continue"));

  fireEvent.change(await screen.findByTestId("create.name-input"), {
    target: { value: "Research" },
  });
  fireEvent.click(screen.getByTestId("create.name-continue"));

  fireEvent.change(await screen.findByTestId("create.password-input"), {
    target: { value: PASSWORD },
  });
  fireEvent.change(screen.getByTestId("create.confirm-input"), {
    target: { value: PASSWORD },
  });
  const submit = screen.getByTestId("create.submit") as HTMLButtonElement;
  await waitFor(() => expect(submit.disabled).toBe(false));
  fireEvent.click(submit);
}

beforeEach(() => {
  invokeMock.mockReset();
});
afterEach(cleanup);

describe("provisioning failure copy on a sync-required client", () => {
  it("uses the no-phrase title and body when begin returned no phrase", async () => {
    mockProvisioningFailure(null);
    await reachProvisioningFailure();

    expect(await screen.findByText("Your vault was not created")).toBeTruthy();
    expect(
      screen.getByText(
        "We could not reach the sync server, so this browser was left with nothing to open. Start again when you are back online.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("Your account was not created")).toBeNull();
    expect(document.body.textContent ?? "").not.toContain(
      "recovery phrase was never shown",
    );
  });

  it("uses the phrase-bearing title when begin returned a phrase", async () => {
    mockProvisioningFailure(PHRASE);
    await reachProvisioningFailure();

    expect(await screen.findByText("Your account was not created")).toBeTruthy();
    expect(document.body.textContent ?? "").toContain("recovery phrase was never shown");
    expect(screen.queryByText("Your vault was not created")).toBeNull();
  });
});
