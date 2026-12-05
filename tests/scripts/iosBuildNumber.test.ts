import { describe, expect, it } from "vitest";

import { buildNumbers } from "../../mobile/scripts/ios-build-number.mjs";

describe("ios-build-number", () => {
  it("returns the u32 the CLI accepts and the four-part value TestFlight shows", () => {
    expect(buildNumbers("2026-12-05T21:42:00Z")).toEqual({
      arg: "2612052142",
      cfbundle: "2026.12.05.2142",
    });
  });

  it("keeps both forms on the same instant, including midnight", () => {
    expect(buildNumbers("2026-12-06T00:05:00Z")).toEqual({
      arg: "2612060005",
      cfbundle: "2026.12.06.0005",
    });
  });

  it("starts above every 0.19.0.<epoch> upload already in App Store Connect", () => {
    // The old allocator was seconds since 2026-01-01 (about 31 million); the
    // four-part value starts at 2026, and 2026 > 0 is what makes the first
    // upload after this change higher rather than a rejection.
    const { cfbundle } = buildNumbers("2027-01-01T00:00:00Z");
    expect(Number(cfbundle.split(".")[0])).toBeGreaterThan(0);
  });

  it("refuses an unparsable instant", () => {
    expect(() => buildNumbers("not-a-date")).toThrow(/timestamp/);
  });
});
