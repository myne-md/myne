// The create-vault password gate: the floor, the unit, and the confirmation.
//
// # Why this is not the strength meter
//
// `password-strength.ts` is presentational and says so: a meter that reads
// "Strong" has never admitted a password. This module is the half that ADMITS,
// so it lives beside the meter rather than inside it, and both read the same
// `MIN_PASSWORD_LEN` from `client-core` for the reason that module records.
//
// # The two defects it closes
//
// `CreateVaultFlow` gated on `pwd.length >= 8`. Two things were wrong with that
// one line, and each one is invisible from the screen that showed it:
//
//   * the floor was 8, while the backend enforces
//     `protocol::MIN_PASSWORD_LEN = 12`. The form said "fine" and the ceremony
//     said "too short" — the failure arrived after the Argon2id pipeline, not
//     before it;
//   * `.length` counts UTF-16 code units, while the backend counts Unicode
//     scalar values, so six emoji read as twelve characters to the form and as
//     six to the gate that matters. `passwordLength` exists for exactly this
//     half and every other mobile caller already used it; this flow was the one
//     that did not.
//
// So the predicate takes both the password and its confirmation, because "the
// two fields agree" is part of the same admission decision and a caller that
// re-checks it separately is how one screen ends up with two answers.

import { MIN_PASSWORD_LEN, passwordLength } from "@myne/client-core/password-policy";

/**
 * Whether the create-vault password step may be left.
 *
 * `true` when the password meets the backend floor counted in Unicode scalar
 * values and the confirmation matches it exactly. An empty confirmation never
 * passes, because an empty string equals an empty password and that is not a
 * confirmation of anything.
 */
export function passwordAccepted(password: string, confirm: string): boolean {
  return (
    passwordLength(password) >= MIN_PASSWORD_LEN &&
    confirm.length > 0 &&
    password === confirm
  );
}
