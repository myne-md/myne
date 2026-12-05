#!/usr/bin/env node
// Compute the version string a nightly build carries.
//
// The version committed to the tree is the NEXT release (`0.19.0`). A nightly
// is a pre-release of it, not a second release: it must sort BEFORE the final
// `0.19.0` so the updater offers the release to a nightly install, and it must
// be unique per build so two nights are not the same version. The shape is
//
//     0.19.0-nightly.20261205.t2142.g88e8290
//     (release)-nightly.(UTC date).t(UTC HHMM).g(short commit)
//
// * `20261205` is numeric and has no leading zero, so SemVer compares it
//   numerically.
// * `t2142` carries the `t` prefix because a numeric `0042` would have a
//   leading zero and is not a valid SemVer pre-release identifier. The prefix
//   also keeps the field readable as a clock time.
// * `g` prefixes the commit for the same reason: a short SHA such as
//   `0123456` would otherwise be a numeric identifier with a leading zero.
//
// The value is computed at build time and never committed. `--stamp` writes it
// into the three files that carry the version (the frontend, the Tauri bundle
// and the Rust crate whose `env!("CARGO_PKG_VERSION")` the log header prints),
// and the workflow passes the SAME value to every platform job so one night has
// one version rather than one per runner.
//
// Usage:
//   node scripts/nightly-version.mjs
//   node scripts/nightly-version.mjs --at 2026-12-05T21:42:00Z --sha 88e8290
//   node scripts/nightly-version.mjs --stamp 0.19.0-nightly.20261205.t2142.g88e8290
//   node scripts/nightly-version.mjs --root /path/to/tree   (used by tests)

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** A SemVer 2.0.0 string, pre-release and build metadata included. */
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * The version string for one nightly build.
 *
 * `at` is an RFC 3339 timestamp (the workflow passes the run's `created_at`);
 * `sha` is a full or short commit hash. Both are parameters rather than reads
 * so a test can pin the output.
 */
export function nightlyVersion({ base, at, sha }) {
  if (typeof base !== "string" || !SEMVER_RE.test(base)) {
    throw new Error(`nightly-version: base version is not SemVer: ${JSON.stringify(base)}`);
  }
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) {
    throw new Error(`nightly-version: --at is not a parseable timestamp: ${JSON.stringify(at)}`);
  }
  if (typeof sha !== "string" || !/^[0-9a-f]{7,40}$/i.test(sha)) {
    throw new Error(`nightly-version: --sha is not a 7-40 character hex commit: ${JSON.stringify(sha)}`);
  }
  const date = [
    when.getUTCFullYear(),
    String(when.getUTCMonth() + 1).padStart(2, "0"),
    String(when.getUTCDate()).padStart(2, "0"),
  ].join("");
  const time = `t${String(when.getUTCHours()).padStart(2, "0")}${String(
    when.getUTCMinutes(),
  ).padStart(2, "0")}`;
  const version = `${base}-nightly.${date}.${time}.g${sha.slice(0, 7).toLowerCase()}`;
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
 * Write `version` into the three files that carry it.
 *
 * A whole-file `JSON.parse`/`JSON.stringify` would rewrite `tauri.conf.json`'s
 * escaped unicode and turn a one-line version bump into a large diff, so each
 * file gets a first-match substitution instead.
 */
export function stampTree(root, version) {
  if (typeof version !== "string" || !SEMVER_RE.test(version)) {
    throw new Error(`nightly-version: refusing to stamp a non-SemVer version: ${version}`);
  }
  const files = [
    {
      path: join(root, "package.json"),
      pattern: /^(\s*"version"\s*:\s*")[^"]*(")/m,
      replacement: `$1${version}$2`,
    },
    {
      path: join(root, "src-tauri/tauri.conf.json"),
      pattern: /^(\s*"version"\s*:\s*")[^"]*(")/m,
      replacement: `$1${version}$2`,
    },
    {
      path: join(root, "src-tauri/Cargo.toml"),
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

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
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
  const base =
    args.base ?? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const at = args.at ?? new Date().toISOString();
  const sha =
    args.sha ??
    process.env.GITHUB_SHA ??
    execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: root })
      .toString()
      .trim();
  console.log(nightlyVersion({ base, at, sha }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2));
}
