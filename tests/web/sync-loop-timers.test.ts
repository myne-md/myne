// The web scheduler tick stays at 1 s while awareness gets its own 100 ms flush
// interval (issue #49 item 6).

import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("web sync-loop timers", () => {
  it("keeps the main tick at 1 s and runs awareness flush at 100 ms", async () => {
    vi.useFakeTimers();
    const registrations: { fn: () => void; ms: number }[] = [];
    vi.spyOn(globalThis, "setInterval").mockImplementation(
      ((fn: () => void, ms: number) => {
        registrations.push({ fn, ms });
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval,
    );
    const mod = await import("../../web/src/worker/sync-loop");
    const tick = vi.fn(async () => "idle");
    const awarenessFlush = vi.fn(async () => {});
    mod.startSyncLoop({
      tick,
      signal: vi.fn(),
      pokeTarget: async () => undefined,
      awarenessFrame: vi.fn(),
      awarenessFlush,
    });

    expect(mod.TICK_MS).toBe(1_000);
    expect(mod.AWARENESS_FLUSH_MS).toBe(100);
    const delays = registrations.map((r) => r.ms);
    expect(delays).toContain(1_000);
    expect(delays).toContain(100);

    registrations.find((r) => r.ms === 1_000)!.fn();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(awarenessFlush).not.toHaveBeenCalled();

    registrations.find((r) => r.ms === 100)!.fn();
    expect(awarenessFlush).toHaveBeenCalledTimes(1);
    expect(tick).toHaveBeenCalledTimes(1);
  });
});
