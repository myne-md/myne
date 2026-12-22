import { describe, expect, it } from "vitest";

import { expectsVaultPhrase } from "../../src/lib/stage";

describe("expectsVaultPhrase", () => {
  it("is true with no identity facts", () => {
    expect(
      expectsVaultPhrase(undefined, false, { ready: false, ownerCode: null }),
    ).toBe(true);
  });

  it("is false when the boot probe found an enrolled person", () => {
    expect(
      expectsVaultPhrase(undefined, true, { ready: false, ownerCode: null }),
    ).toBe(false);
  });

  it("is false when the first-run personBorn arm is set", () => {
    expect(
      expectsVaultPhrase(true, false, { ready: false, ownerCode: null }),
    ).toBe(false);
  });

  it("is false when the shared identity store knows an identity", () => {
    expect(
      expectsVaultPhrase(undefined, false, {
        ready: true,
        ownerCode: "MYNE-PERSON-1:abc",
      }),
    ).toBe(false);
    expect(
      expectsVaultPhrase(undefined, false, {
        ready: false,
        ownerCode: "MYNE-PERSON-1:abc",
      }),
    ).toBe(false);
  });
});
