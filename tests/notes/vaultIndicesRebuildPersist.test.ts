// myne#207 — a hydrate that rebuilds the whole index must persist the rebuilt
// snapshot itself, instead of waiting for a graceful lock/exit.
//
// The on-disk blob can be unusable (an `index_format_version` the build rejects,
// a torn slot, a foreign vault), and every hydrate then reports every on-disk
// note stale. Rust no longer empties the live index in that case, but the price
// of not persisting the rebuild was still a full re-parse of the vault on every
// unlock for the life of the process. A full sweep is the one case where the
// rebuilt index is worth writing immediately.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const { hydrateVaultIndicesOnUnlock } = await import("../../src/notes/vaultIndices");
const { getIndexNonce, __resetIndexNonceForTest } = await import(
  "../../src/notes/indexNonce"
);

const PERSIST = "plugin:vault-indices|vault_indices_persist";
const HYDRATE = "plugin:vault-indices|vault_indices_hydrate";

beforeEach(() => {
  invokeMock.mockReset();
  __resetIndexNonceForTest();
});
afterEach(() => invokeMock.mockReset());

function persistCalls(): number {
  return invokeMock.mock.calls.filter(([cmd]) => cmd === PERSIST).length;
}

/** Hydrate reporting `stale` ids; persist answers per `persist`. */
function hostReports(
  stale: readonly string[],
  persist: () => Promise<void> = async () => undefined,
): void {
  invokeMock.mockImplementation(async (cmd: string) => {
    if (cmd === HYDRATE) return stale;
    if (cmd === "plugin:notes|note_read") return "";
    if (cmd === PERSIST) return await persist();
    return undefined;
  });
}

describe("hydrateVaultIndicesOnUnlock persists a full rebuild", () => {
  it("persists exactly once when every note is stale", async () => {
    hostReports(["n1", "n2"]);
    await hydrateVaultIndicesOnUnlock(["n1", "n2"]);
    expect(persistCalls()).toBe(1);
  });

  it("persists nothing when the hydrate is a delta", async () => {
    hostReports(["n2"]);
    await hydrateVaultIndicesOnUnlock(["n1", "n2", "n3"]);
    expect(persistCalls()).toBe(0);
  });

  it("survives a persist that throws, and still bumps the nonce", async () => {
    hostReports(["n1", "n2"], async () => {
      throw new Error("persist failed");
    });
    const before = getIndexNonce();
    await expect(hydrateVaultIndicesOnUnlock(["n1", "n2"])).resolves.toBeUndefined();
    expect(persistCalls()).toBe(1);
    expect(getIndexNonce()).toBeGreaterThan(before);
  });

  it("persists nothing when there is nothing to rebuild", async () => {
    hostReports([]);
    await hydrateVaultIndicesOnUnlock([]);
    expect(persistCalls()).toBe(0);
  });

  it("skips the persist when a reindex in the full sweep fails", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === HYDRATE) return ["n1", "n2"];
      if (cmd === "plugin:notes|note_read") throw new Error("note read failed");
      return undefined;
    });
    const before = getIndexNonce();
    await expect(hydrateVaultIndicesOnUnlock(["n1", "n2"])).resolves.toBeUndefined();
    expect(persistCalls()).toBe(0);
    expect(getIndexNonce()).toBeGreaterThan(before);
  });
});
