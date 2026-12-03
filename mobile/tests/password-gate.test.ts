// The create-vault password gate (the 2026-12-01 codebase audit).
//
// The flow gated on `pwd.length >= 8`: eight UTF-16 units, against a backend
// floor of twelve Unicode scalar values. Both halves of that were wrong and
// both were untested — the form's own idea of "long enough" was the only thing
// that had ever been checked, because the check WAS the form.
//
// Everything here is a case a real person can produce by typing: short
// passwords, and passwords made of astral scalars, which is the case where the
// two units disagree.

import { describe, expect, it } from "vitest";
import { MIN_PASSWORD_LEN } from "@myne/client-core/password-policy";
import { passwordAccepted } from "../src/lib/password-gate";

/** Six astral scalars, each two UTF-16 code units: 12 units, 6 scalars. */
const SIX_EMOJI = "🔐🔑🗝🗄🔒🔓";
/** Twelve astral scalars, each two UTF-16 code units: 24 units, 12 scalars. */
const EMOJI12 = "🔐🔑🗝🗄🔒🔓🛡🔏🗃📦🧰🔨";

describe("the create-vault password gate", () => {
  it("rejects eight ASCII characters, which the old `.length >= 8` admitted", () => {
    expect(passwordAccepted("abcd1234", "abcd1234")).toBe(false);
  });

  it("rejects eleven ASCII characters, one short of the backend floor", () => {
    expect(passwordAccepted("abcdefghijk", "abcdefghijk")).toBe(false);
  });

  it("accepts twelve ASCII characters, exactly the floor", () => {
    expect(passwordAccepted("abcdefghijkl", "abcdefghijkl")).toBe(true);
  });

  it("rejects six emoji: six scalar values reads as twelve UTF-16 units", () => {
    // The unit half of the defect. `pwd.length` here is 12, so a `.length`
    // gate admits it while `protocol::validate_min_length` refuses it.
    expect(SIX_EMOJI.length).toBe(12);
    expect([...SIX_EMOJI].length).toBe(6);
    expect(passwordAccepted(SIX_EMOJI, SIX_EMOJI)).toBe(false);
  });

  it("accepts twelve emoji, so the gate counts scalars rather than refusing every astral character", () => {
    expect(EMOJI12.length).toBe(MIN_PASSWORD_LEN * 2);
    expect([...EMOJI12].length).toBe(MIN_PASSWORD_LEN);
    expect(passwordAccepted(EMOJI12, EMOJI12)).toBe(true);
  });

  it("rejects a confirmation that does not match, even at a valid length", () => {
    expect(passwordAccepted("abcdefghijkl", "abcdefghijkm")).toBe(false);
  });

  it("rejects an empty confirmation rather than treating two blanks as agreement", () => {
    expect(passwordAccepted("", "")).toBe(false);
    expect(passwordAccepted("abcdefghijkl", "")).toBe(false);
  });
});
