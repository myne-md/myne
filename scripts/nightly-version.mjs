#!/usr/bin/env node
// Compute the version string a nightly build carries.
//
// A nightly is not "the next release, pre-release". The team asked for a
// build identity that does not say the upcoming release's number on every
// surface, so the version is a calendar version:
//
//     2026.12.5-nightly.t2142.g88e8290
//     (UTC year.month.day)-nightly.t(UTC HHMM).g(short commit)
//
// * `2026.12.5` is three numeric SemVer identifiers with no leading zeros.
// * `t2142` carries the `t` prefix because a numeric `0042` would have a
//   leading zero and is not a valid SemVer pre-release identifier; the prefix
//   also keeps the field readable as a clock time.
// * `g` prefixes the commit: a short SHA such as `0123456` would otherwise be
//   a numeric identifier with a leading zero.
//
// The cost, stated where it will be read: `2026.12.5` sorts AFTER `0.19.0`, so
// a nightly install is never offered a release as an update. That is already
// true of a channel-scoped build (`nightly` reads `latest-nightly.json`, not
// `latest.json`); moving a nightly install to stable is a manual reinstall.
// The release version committed to the tree stays the release number.
//
// TestFlight's `CFBundleShortVersionString` accepts exactly three numeric
// components, so the iOS nightly marketing version is `2026.12.5` (no
// `-nightly`); the build number carries `YYYY.MM.DD.HHMM`.
//
// `--stamp` writes the desktop version into package.json, tauri.conf.json and
// the Rust crate whose `env!("CARGO_PKG_VERSION")` the log header prints.
// `--stamp-mobile` writes the same three files under `mobile/` for the iOS
// TestFlight marketing version or the Android versionName. The workflow passes
// the SAME value to every job so one night has one version.
//
// Usage:
//   node scripts/nightly-version.mjs
//   node scripts/nightly-version.mjs --at 2026-12-05T21:42:00Z --sha 88e8290
//   node scripts/nightly-version.mjs --marketing --at 2026-12-05T21:42:00Z
//   node scripts/nightly-version.mjs --stamp 2026.12.5-nightly.t2142.g88e8290
//   node scripts/nightly-version.mjs --stamp-mobile 2026.12.5
//   node scripts/nightly-version.mjs --root /path/to/tree   (used by tests)

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** A SemVer 2.0.0 string, pre-release and build metadata included. */
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** The UTC calendar date as SemVer's three numeric components, no leading zeros. */
export function calendarVersion(at) {
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) {
    throw new Error(`nightly-version: --at is not a parseable timestamp: ${JSON.stringify(at)}`);
  }
  return `${when.getUTCFullYear()}.${when.getUTCMonth() + 1}.${when.getUTCDate()}`;
}

/**
 * The version string for one nightly build.
 *
 * `at` is an RFC 3339 timestamp (the workflow passes the run's `created_at`);
 * `sha` is a full or short commit hash. Both are parameters rather than reads
 * so a test can pin the output.
 */
export function nightlyVersion({ at, sha }) {
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) {
    throw new Error(`nightly-version: --at is not a parseable timestamp: ${JSON.stringify(at)}`);
  }
  if (typeof sha !== "string" || !/^[0-9a-f]{7,40}$/i.test(sha)) {
    throw new Error(`nightly-version: --sha is not a 7-40 character hex commit: ${JSON.stringify(sha)}`);
  }
  const time = `t${String(when.getUTCHours()).padStart(2, "0")}${String(
    when.getUTCMinutes(),
  ).padStart(2, "0")}`;
  const version = `${calendarVersion(at)}-nightly.${time}.g${sha.slice(0, 7).toLowerCase()}`;
  if (!SEMVER_RE.test(version)) {
    throw new Error(`nightly-version: computed version is not SemVer: ${version}`);
  }
  return version;
}

/** Replace the first match and fail loudly when the shape has moved. */
function replaceOnce(text, pattern, replacement, file) {
  if (!pattern.test(text)) {
    throw new Error(`nightly-version: could not find the version field in ${file}`);
  }
  return text.replace(pattern, replacement);
}

/**
 * Write `version` into the three files that carry it under `root`.
 *
 * A whole-file `JSON.parse`/`JSON.stringify` would rewrite `tauri.conf.json`'s
 * escaped unicode and turn a one-line version bump into a large diff, so each
 * file gets a first-match substitution instead.
 */
function stampFiles(root, version, { mobile = false } = {}) {
  if (typeof version !== "string" || !SEMVER_RE.test(version)) {
    throw new Error(`nightly-version: refusing to stamp a non-SemVer version: ${version}`);
  }
  const base = mobile ? join(root, "mobile") : root;
  const files = [
    {
      path: join(base, "package.json"),
      pattern: /^(\s*"version"\s*:\s*")[^"]*(")/m,
      replacement: `$1${version}$2`,
    },
    {
      path: join(base, "src-tauri/tauri.conf.json"),
      pattern: /^(\s*"version"\s*:\s*")[^"]*(")/m,
      replacement: `$1${version}$2`,
    },
    {
      path: join(base, "src-tauri/Cargo.toml"),
      pattern: /^version\s*=\s*"[^"]*"/m,
      replacement: `version = "${version}"`,
    },
  ];
  for (const file of files) {
    const text = readFileSync(file.path, "utf8");
    writeFileSync(file.path, replaceOnce(text, file.pattern, file.replacement, file.path));
  }
  return version;
}

/** Stamp the desktop tree (`package.json`, `src-tauri/*`). */
export function stampTree(root, version) {
  return stampFiles(root, version);
}

/** Stamp the mobile tree (`mobile/package.json`, `mobile/src-tauri/*`). */
export function stampMobile(root, version) {
  return stampFiles(root, version, { mobile: true });
}

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    // `--marketing` is a boolean. Without this branch the generic parser below
    // would read the NEXT flag as its value, so `--marketing` alone would fall
    // through to the nightly shape.
    if (argv[i] === "--marketing") {
      args.marketing = true;
      continue;
    }
    if (argv[i].startsWith("--")) {
      args[argv[i].slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  const root = args.root ? resolve(args.root) : REPO_ROOT;
  if (args.stamp) {
    console.log(stampTree(root, args.stamp));
    return;
  }
  if (args["stamp-mobile"]) {
    console.log(stampMobile(root, args["stamp-mobile"]));
    return;
  }
  const at = args.at ?? new Date().toISOString();
  if (args.marketing) {
    console.log(calendarVersion(at));
    return;
  }
  const sha =
    args.sha ??
    process.env.GITHUB_SHA ??
    execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: root })
      .toString()
      .trim();
  console.log(nightlyVersion({ at, sha }));
}

// pathToFileURL, not string-concatenating "file://" with argv[1]: on Windows
// argv[1] is `D:\a\myne\myne\scripts\nightly-version.mjs`, so the concatenated
// string is not a file URL and the comparison was false. The CLI then exited 0
// without stamping anything and the Windows nightly kept the release version.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
