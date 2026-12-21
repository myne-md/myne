// @vitest-environment jsdom
//
// The identity-phrase credential is one body in two hosts: inside AuthShell on
// the unlock screen (so the mark and vault title stay above it) and inside
// CenteredCard on the recovery screen.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const invokeMock = vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ show: async () => {} }),
}));
vi.mock("@tauri-apps/api/path", () => ({
  appDataDir: async () => "/tmp/app-data",
  join: async (...parts: string[]) => parts.join("/"),
}));

import { Unlock } from "../../src/screens/Unlock";
import { VaultRecover } from "../../src/screens/VaultRecover";
import i18n from "../../src/i18n";
import type { VaultId } from "../../src/lib/stage";

const STATUS_CMD = "plugin:quick-unlock|quick_unlock_status";
const VAULT_LIST_CMD = "plugin:vault-unlock|vault_list";
const PROBE_CMD = "plugin:vault-unlock|vault_is_person_wrapped";
const ACCOUNT_LIST_CMD = "plugin:account|account_list";

const A = "00000000-0000-7000-8000-00000000000a";
const B = "00000000-0000-7000-8000-00000000000b";

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd) => {
    if (cmd === STATUS_CMD) {
      return Promise.resolve({ configured: false, method: null, available: false });
    }
    if (cmd === VAULT_LIST_CMD) {
      return Promise.resolve([
        { id: A, status: { kind: "Exists" }, label: "Work", icon: null, last_unlock: null, published: false },
        { id: B, status: { kind: "Exists" }, label: "Home", icon: null, last_unlock: null, published: false },
      ]);
    }
    if (cmd === PROBE_CMD) return Promise.resolve(true);
    if (cmd === ACCOUNT_LIST_CMD) return Promise.resolve([]);
    return Promise.resolve(undefined);
  });
});

afterEach(() => cleanup());

function hasMaxWidthAncestor(el: HTMLElement, width: string): boolean {
  let current: HTMLElement | null = el;
  while (current !== null) {
    if (current.style.maxWidth === width) return true;
    current = current.parentElement;
  }
  return false;
}

describe("identity-phrase unlock placement", () => {
  it("renders the body inside AuthShell on Unlock, keeping the mark and vault title", async () => {
    render(
      <Unlock
        initialStatus={{ kind: "Exists" }}
        vaultId={A as VaultId}
        onUnlocked={() => {}}
        onStartRecovery={() => {}}
        onResumeRecovery={() => {}}
        onDeleteVaultSuccess={() => {}}
        onRestoreBackup={() => {}}
        onBack={() => {}}
      />,
    );
    await screen.findByTestId("unlock.form");
    const link = await screen.findByTestId("unlock.recovery-link");
    fireEvent.click(link);

    const shell = screen.getByTestId("unlock.root");
    expect(shell).toBeTruthy();
    expect(shell.contains(screen.getByTestId("unlock.identity-phrase-grid"))).toBe(true);
    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0].textContent).toContain("Work");
    expect(screen.queryByText(i18n.t("unlock.subtitle"))).toBeNull();
    const subtitle = screen.getByText(i18n.t("unlock.identityPhrase.title"));
    expect(subtitle.tagName).toBe("P");
    expect(screen.getByTestId("unlock.identity-phrase-grid").closest(".myne-auth-view")).not.toBeNull();
  });

  it("renders the body inside CenteredCard on VaultRecover", async () => {
    render(
      <VaultRecover
        initialSubStep="phrase-entry"
        onCancel={() => {}}
        onCompleteSuccess={() => {}}
        onDeleteVaultSuccess={() => {}}
      />,
    );
    const rows = await screen.findAllByTestId("recover.select-row");
    fireEvent.click(rows[0]);

    const title = await screen.findByRole("heading", {
      level: 1,
      name: i18n.t("unlock.identityPhrase.title"),
    });
    expect(title).toBeTruthy();
    const grid = screen.getByTestId("unlock.identity-phrase-grid");
    expect(screen.queryByTestId("unlock.root")).toBeNull();
    expect(grid.closest(".myne-auth-view")).toBeNull();
    expect(hasMaxWidthAncestor(grid, "480px")).toBe(true);
  });

  it("clears a stale identity-phrase failure when a word is edited", async () => {
    invokeMock.mockImplementation((cmd) => {
      if (cmd === "plugin:vault-unlock|unlock_with_person_phrase") {
        return Promise.reject({ kind: "InvalidCredentialOrVault" });
      }
      if (cmd === STATUS_CMD) {
        return Promise.resolve({ configured: false, method: null, available: false });
      }
      if (cmd === VAULT_LIST_CMD) {
        return Promise.resolve([
          { id: A, status: { kind: "Exists" }, label: "Work", icon: null, last_unlock: null, published: false },
        ]);
      }
      if (cmd === PROBE_CMD) return Promise.resolve(true);
      return Promise.resolve(undefined);
    });
    render(
      <Unlock
        initialStatus={{ kind: "Exists" }}
        vaultId={A as VaultId}
        onUnlocked={() => {}}
        onStartRecovery={() => {}}
        onResumeRecovery={() => {}}
        onDeleteVaultSuccess={() => {}}
        onRestoreBackup={() => {}}
        onBack={() => {}}
      />,
    );
    await screen.findByTestId("unlock.form");
    fireEvent.click(await screen.findByTestId("unlock.recovery-link"));
    for (let index = 0; index < 24; index += 1) {
      const testId =
        index === 0
          ? "unlock.identity-phrase-input"
          : `unlock.identity-phrase-cell-${index + 1}`;
      fireEvent.change(screen.getByTestId(testId), { target: { value: `word${index + 1}` } });
    }
    fireEvent.click(screen.getByTestId("unlock.identity-phrase-submit"));
    await screen.findByTestId("unlock.identity-phrase-error");

    fireEvent.change(screen.getByTestId("unlock.identity-phrase-input"), {
      target: { value: "abandon" },
    });
    expect(screen.queryByTestId("unlock.identity-phrase-error")).toBeNull();
  });

  it("clears the typed words on a failed phrase while keeping the error", async () => {
    invokeMock.mockImplementation((cmd) => {
      if (cmd === "plugin:vault-unlock|unlock_with_person_phrase") {
        return Promise.reject({ kind: "InvalidCredentialOrVault" });
      }
      if (cmd === STATUS_CMD) {
        return Promise.resolve({ configured: false, method: null, available: false });
      }
      if (cmd === VAULT_LIST_CMD) {
        return Promise.resolve([
          { id: A, status: { kind: "Exists" }, label: "Work", icon: null, last_unlock: null, published: false },
        ]);
      }
      if (cmd === PROBE_CMD) return Promise.resolve(true);
      return Promise.resolve(undefined);
    });
    render(
      <Unlock
        initialStatus={{ kind: "Exists" }}
        vaultId={A as VaultId}
        onUnlocked={() => {}}
        onStartRecovery={() => {}}
        onResumeRecovery={() => {}}
        onDeleteVaultSuccess={() => {}}
        onRestoreBackup={() => {}}
        onBack={() => {}}
      />,
    );
    await screen.findByTestId("unlock.form");
    fireEvent.click(await screen.findByTestId("unlock.recovery-link"));
    for (let index = 0; index < 24; index += 1) {
      const testId =
        index === 0
          ? "unlock.identity-phrase-input"
          : `unlock.identity-phrase-cell-${index + 1}`;
      fireEvent.change(screen.getByTestId(testId), { target: { value: `word${index + 1}` } });
    }
    fireEvent.click(screen.getByTestId("unlock.identity-phrase-submit"));
    expect(await screen.findByTestId("unlock.identity-phrase-error")).toBeTruthy();
    for (let index = 0; index < 24; index += 1) {
      const testId =
        index === 0
          ? "unlock.identity-phrase-input"
          : `unlock.identity-phrase-cell-${index + 1}`;
      expect((screen.getByTestId(testId) as HTMLInputElement).value).toBe("");
    }
  });
});
