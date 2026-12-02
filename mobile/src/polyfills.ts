// Runtime polyfills for the Android WebView floor.
//
// `build.target` in `vite.config.ts` fixes SYNTAX (optional chaining, `??`,
// class fields) by downlevelling it, but it cannot fix an API that simply does
// not exist on the engine at run time: esbuild has no idea `crypto.randomUUID`
// is missing, so it leaves the call alone and the app throws on first use.
//
// The floor is the one the app already declares: `minSdk = 24` (Android 7) on
// every Android plugin, which is also the WebView a de-Googled F-Droid install
// can be stuck on. The two entries below are the only runtime APIs this bundle
// uses that are newer than that floor — measured, not assumed:
//
//   crypto.randomUUID      Chrome 92   43 call sites (ids for notes, conflicts,
//                                      events, agent turns)
//   Promise.allSettled     Chrome 76   EditorFlow's parallel saves
//
// Everything else in the tree was checked and needs nothing: `Object.hasOwn`,
// `String.replaceAll` and `structuredClone` appear only in comments or in
// desktop-only modules, and `Array.prototype.at`, `findLast`, `toSorted`,
// `Object.groupBy` and `Promise.withResolvers` have no call sites at all.
//
// Imported FIRST from `main.tsx`, before the i18n runtime and before React:
// both of them mint ids during module initialisation.
//
// A hand-written shim rather than a `core-js` dependency, per
// `myne-agents/docs/dependency-policy.md` §"Is there a way to do this without
// the dep?": twenty lines of spec text against a polyfill library that would
// bring a few hundred KB into a bundle shipped to phones.

/* eslint-disable @typescript-eslint/no-unnecessary-condition */

type CryptoWithUuid = Crypto & { randomUUID?: () => string };

function installRandomUuid(): void {
  if (typeof crypto === "undefined") return;
  const c = crypto as CryptoWithUuid;
  if (typeof c.randomUUID === "function") return;

  // RFC 4122 version 4. `getRandomValues` predates every engine this app
  // supports (Chrome 11), so it is the one source of randomness to rely on.
  // Deliberately NOT a Math.random fallback: these ids name files and conflict
  // copies, and a predictable id is worse than a loud failure.
  const uuid = (): string => {
    if (typeof c.getRandomValues !== "function") {
      throw new Error("crypto.getRandomValues is unavailable: cannot mint an id");
    }
    const b = new Uint8Array(16);
    c.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40; // version 4
    b[8] = (b[8] & 0x3f) | 0x80; // variant 10
    const h = Array.prototype.map.call(b, (x: number) => (x + 0x100).toString(16).slice(1)) as string[];
    return `${h[0]}${h[1]}${h[2]}${h[3]}-${h[4]}${h[5]}-${h[6]}${h[7]}-${h[8]}${h[9]}-${h[10]}${h[11]}${h[12]}${h[13]}${h[14]}${h[15]}`;
  };

  Object.defineProperty(c, "randomUUID", { value: uuid, configurable: true, writable: true });
}

function installAllSettled(): void {
  if (typeof Promise === "undefined" || typeof Promise.allSettled === "function") return;
  // ECMA-262 `Promise.allSettled`, reduced to what the spec guarantees:
  // settle in input order, never reject.
  const allSettled = function <T>(iterable: Iterable<T | PromiseLike<T>>) {
    const items = Array.from(iterable);
    return Promise.all(
      items.map((item) =>
        Promise.resolve(item).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        ),
      ),
    );
  };
  Object.defineProperty(Promise, "allSettled", {
    value: allSettled,
    configurable: true,
    writable: true,
  });
}

installRandomUuid();
installAllSettled();
