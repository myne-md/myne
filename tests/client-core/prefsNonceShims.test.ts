// Both clients resolve the prefs nonce to ONE module (myne-md/myne#97).
//
// The module used to exist twice, byte-identically, at `src/notes/prefsNonce.ts`
// and `mobile/src/lib/prefsNonce.ts`, and only mobile called `withPrefsBatch`:
// the desktop copy was real code with no desktop caller, kept equal to its twin
// by a comment. The implementation now lives in `client-core/src/prefsNonce.ts`
// and each client keeps a one-line re-export shim at its old path, so what this
// file guards is that the two shims are still resolved to the SAME module rather
// than to two copies that happen to agree today.
//
// Identity, not equality, and not behaviour. A copy that matched function by
// function would pass an equality check and still give each client its own
// `nonce` and its own subscriber set, which is the defect a second
// implementation produces the day one side is edited. The batching, watchdog and
// coalescing behaviour is already pinned by `tests/notes/prefsNonce.test.ts` and
// `mobile/tests/prefs-nonce.test.ts`; none of it is restated here.

import { describe, expect, it } from "vitest";

import * as core from "../../client-core/src/prefsNonce";
import * as desktop from "../../src/notes/prefsNonce";
import * as mobile from "../../mobile/src/lib/prefsNonce";

const EXPORTED = Object.keys(core).sort();

/**
 * The same name list on both sides, then `===` per name.
 *
 * A shim that dropped one export would leave the two clients able to reach
 * different halves of the API, and a `for` over the intersection would never see
 * it. The list check is what makes the identity loop complete.
 */
function expectSameModule(shim: typeof core, label: string): void {
  expect(Object.keys(shim).sort(), `${label} re-exports a different set of names`).toEqual(
    EXPORTED,
  );
  for (const name of EXPORTED) {
    expect(shim[name as keyof typeof shim], `${label} re-exports its own ${name}`).toBe(
      core[name as keyof typeof core],
    );
  }
}

describe("prefs nonce shims", () => {
  it("has an implementation with the API the clients import", () => {
    // Guards the loop below: an empty implementation module would satisfy it.
    expect(EXPORTED).toEqual([
      "__resetPrefsNonceForTest",
      "bumpPrefsNonce",
      "getPrefsNonce",
      "subscribePrefsNonce",
      "usePrefsNonce",
      "withPrefsBatch",
    ]);
  });

  it("resolves the desktop shim to the client-core implementation", () => {
    expectSameModule(desktop, "src/notes/prefsNonce.ts");
  });

  it("resolves the mobile shim to the client-core implementation", () => {
    expectSameModule(mobile, "mobile/src/lib/prefsNonce.ts");
  });

  it("shares one counter between the two clients' import paths", async () => {
    // The consequence of identity, read through both shims: a bump made through
    // the desktop path is observed on the mobile one. Two copies would each hold
    // their own `nonce` and this would read 0 on the other side.
    core.__resetPrefsNonceForTest();
    expect(mobile.getPrefsNonce()).toBe(0);
    desktop.bumpPrefsNonce();
    expect(mobile.getPrefsNonce()).toBe(1);
    expect(core.getPrefsNonce()).toBe(1);
    await Promise.resolve();
    core.__resetPrefsNonceForTest();
  });
});
