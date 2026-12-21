// @vitest-environment jsdom
//
// jsdom, not node, because the person join's answer is persisted in `localStorage`
// (`@myne/client-core/approval-wait`) and node's store is absent without
// `--localstorage-file`, which would make the marker silently a no-op.
//
// The awaiting-approval verdict has exactly two true rows:
//   * this vault carries the person-device join's approval-wait marker; or
//   * `sync_status` reports `pending` (identity present, token absent).
//
// Every token-holding status is false, with or without a head baseline. That row is
// what keeps an accepted or claimed-invite member vault in its editor: membership
// and its token are already bound, so no device approval is outstanding. An
// unenrolled or disabled container, a status-read failure, and a host with no IPC
// are false too. The marker answers before IPC and is per vault.

import { beforeEach, describe, expect, it, vi } from "vitest";

let hasTauri = true;
vi.mock("../src/lib/app-window", () => ({
  get HAS_TAURI() {
    return hasTauri;
  },
}));

const invoke = vi.fn();
vi.mock("../src/platform/core", () => ({
  invoke: (...a: unknown[]) => invoke(...a),
}));

import { clearApprovalWait, isApprovalWait, markApprovalWait } from "@myne/client-core/approval-wait";
import { awaitingApprovalVerdict } from "../src/lib/pending-approval";
import { initialStageFromProbe } from "../src/lib/stage";

/** Answer the verdict's one IPC read, or reject it. */
function answer(status: { state: string } | Error): void {
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd !== "plugin:sync|sync_status") throw new Error(`unexpected command ${cmd}`);
    if (status instanceof Error) throw status;
    return status;
  });
}

beforeEach(() => {
  hasTauri = true;
  invoke.mockReset();
  clearApprovalWait("vault-a");
});

describe("awaitingApprovalVerdict", () => {
  it("answers true for a genuinely pending device, even with no vault id", () => {
    answer({ state: "pending" });
    return expect(awaitingApprovalVerdict()).resolves.toBe(true);
  });

  it.each(["idle", "syncing", "conflicts", "not_enrolled", "disabled"])(
    "answers false without a vault id when sync status is %s",
    async (state) => {
      answer({ state });
      await expect(awaitingApprovalVerdict()).resolves.toBe(false);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith("plugin:sync|sync_status");
    },
  );

  it("keeps a token-holding accepted vault with no head baseline in the editor", async () => {
    // There is deliberately no fingerprint answer: the verdict must not read one.
    // `idle` means the membership token is held, which is the accepted vault's fact.
    answer({ state: "idle" });
    await expect(awaitingApprovalVerdict("vault-a")).resolves.toBe(false);
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["plugin:sync|sync_status"]);
  });

  it("answers false when the status read fails", () => {
    answer(new Error("ipc down"));
    return expect(awaitingApprovalVerdict()).resolves.toBe(false);
  });

  it("does not touch IPC at all with no host (browser dev)", async () => {
    hasTauri = false;
    await expect(awaitingApprovalVerdict()).resolves.toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  describe("the person join's own answer", () => {
    it("routes to the wait from the marker without asking anything", async () => {
      markApprovalWait("vault-a");
      answer(new Error("IPC must not be read"));
      await expect(awaitingApprovalVerdict("vault-a")).resolves.toBe(true);
      expect(invoke).not.toHaveBeenCalled();
      expect(isApprovalWait("vault-a")).toBe(true);
    });

    it("keeps the marker authoritative when sync already holds a token", async () => {
      // A person join can finish its first pull before this verdict runs. Neither a
      // token nor an adopted head is the eye-compare the marker still owes.
      markApprovalWait("vault-a");
      answer(new Error("IPC must not be read"));
      await expect(awaitingApprovalVerdict("vault-a")).resolves.toBe(true);
      expect(invoke).not.toHaveBeenCalled();
    });

    it("is per vault, so one pending person join does not route another vault", async () => {
      markApprovalWait("vault-a");
      answer({ state: "idle" });
      await expect(awaitingApprovalVerdict("vault-b")).resolves.toBe(false);
    });
  });

  describe("the resume-editor boot path", () => {
    it("carries the unlocked vault id, so its marker routes the verdict true", async () => {
      // A person join whose WebView resumes over a live Unlocked slot reaches
      // the editor by the boot probe, not by an unlock action. The stage must
      // still name the unlocked vault or the verdict below receives undefined
      // and skips the marker. `idle` keeps the fallback false, so the marker is
      // the only thing that can make this pass.
      markApprovalWait("vault-a");
      answer({ state: "idle" });
      const stage = initialStageFromProbe({ ok: [] }, { "vault-b": "Empty", "vault-a": "Unlocked" });
      expect(stage).toEqual({ name: "editor", vaultId: "vault-a" });
      await expect(
        awaitingApprovalVerdict(stage.name === "editor" ? stage.vaultId : undefined),
      ).resolves.toBe(true);
      expect(invoke).not.toHaveBeenCalled();
    });

    it("picks the minimum unlocked vault id deterministically when several are unlocked", () => {
      const stage = initialStageFromProbe({ ok: [] }, { "vault-b": "Unlocked", "vault-a": "Unlocked" });
      expect(stage).toEqual({ name: "editor", vaultId: "vault-a" });
    });
  });
});
