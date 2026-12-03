// The two runtime shims in `src/polyfills.ts` cover APIs the Android WebView
// floor (Chrome 74) predates. They are the difference between a bundle that
// parses and an app that boots, so the shape they promise is worth pinning:
// `randomUUID` mints file-naming ids, and a malformed one would be a silent data
// bug rather than a visible failure.
import { describe, expect, it } from "vitest";
import "../src/polyfills";

describe("crypto.randomUUID shim", () => {
  it("is present and returns a v4 UUID", () => {
    const id = crypto.randomUUID();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("does not repeat", () => {
    const ids = new Set(Array.from({ length: 200 }, () => crypto.randomUUID()));
    expect(ids.size).toBe(200);
  });
});

describe("Promise.allSettled shim", () => {
  it("settles in input order and never rejects", async () => {
    const out = await Promise.allSettled([
      Promise.resolve(1),
      Promise.reject(new Error("no")),
      Promise.resolve(3),
    ]);
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual({ status: "fulfilled", value: 1 });
    expect(out[1].status).toBe("rejected");
    expect(out[2]).toEqual({ status: "fulfilled", value: 3 });
  });

  it("accepts plain values as well as promises", async () => {
    const out = await Promise.allSettled([1, 2]);
    expect(out).toEqual([
      { status: "fulfilled", value: 1 },
      { status: "fulfilled", value: 2 },
    ]);
  });
});
