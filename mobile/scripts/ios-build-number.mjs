#!/usr/bin/env node
// The one build-number allocator for iOS uploads.
//
// TestFlight refuses a CFBundleVersion that is not higher than the last build
// uploaded for the same marketing version (Apple TN2420). The archive needs a
// single u32 for `tauri ios build --build-number`, while the value TestFlight
// shows should say which night it came from. The two forms share one instant:
//
//   node mobile/scripts/ios-build-number.mjs             -> 2612052142
//   node mobile/scripts/ios-build-number.mjs --cfbundle  -> 2026.12.05.2142
//
// `YYMMDDHHMM` fits the u32 the flag accepts and sorts by minute; the
// four-part `YYYY.MM.DD.HHMM` is the App Store value, stamped onto the
// archive's Info.plist before export (the CLI's `--build-number` APPENDS its
// argument to the marketing version, so the archive alone always carries
// `0.19.0.<arg>`).
//
// The first component 2026 is greater than the `0` every earlier upload used,
// so switching from `0.19.0.<seconds-since-2026>` to this shape does not lower
// the build number for any existing marketing version.
//
// Both lanes read this: the nightly TestFlight lane and the release runbook.
// A hand-picked `.1` per release would be lower than a nightly uploaded earlier
// for the same version, and TestFlight would refuse it.
//
// `--at <RFC 3339>` pins the clock so the two forms describe the same minute;
// the CI lane and the runbook pass it once and read both forms.

/** Format one instant as the pair of build-number strings. */
export function buildNumbers(at) {
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) {
    throw new Error(`ios-build-number: --at is not a parseable timestamp: ${JSON.stringify(at)}`);
  }
  const year = when.getUTCFullYear();
  const month = String(when.getUTCMonth() + 1).padStart(2, "0");
  const day = String(when.getUTCDate()).padStart(2, "0");
  const time = `${String(when.getUTCHours()).padStart(2, "0")}${String(
    when.getUTCMinutes(),
  ).padStart(2, "0")}`;
  const cfbundle = `${year}.${month}.${day}.${time}`;
  const arg = `${String(year % 100).padStart(2, "0")}${month}${day}${time}`;
  if (Number(arg) > 0xffffffff) {
    throw new Error(`ios-build-number: ${arg} does not fit the u32 --build-number accepts`);
  }
  return { arg, cfbundle };
}

function main(argv) {
  const atIndex = argv.indexOf("--at");
  const at = atIndex === -1 ? new Date().toISOString() : argv[atIndex + 1];
  const { arg, cfbundle } = buildNumbers(at);
  process.stdout.write(`${argv.includes("--cfbundle") ? cfbundle : arg}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2));
}
