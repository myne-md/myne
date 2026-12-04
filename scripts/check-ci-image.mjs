#!/usr/bin/env node
// `ci/Dockerfile` must bake the versions the rest of the repo pins, and the
// workflows must reference the digest that was actually published from it.
//
// WHAT THIS PREVENTS. The image exists to stop five CI steps apt-installing the
// same eleven Tauri sysdeps on every push, and it does that by moving a
// toolchain out of the steps and into a prebuilt artefact. That trade has one
// failure mode, and it is silent in both directions.
//
// Silent forward: somebody bumps `rust-toolchain.toml`, `.nvmrc` or the root
// `packageManager` field, the image stays on the old version, and every step
// then runs on a toolchain the repo does not pin. For Rust that is not even
// loud: rustup honours `rust-toolchain.toml` at runtime, so it silently
// RE-PROVISIONS the pinned toolchain inside whichever step makes the first
// cargo call, which is slow and, as `check-e2e-toolchain.mjs` records, not
// crash-safe. One run raced that provisioning into
// `failed to install component ... detected conflict` and reported 255 failures
// in 266 s, 245 of them one infrastructure error wearing a test's name.
//
// Silent backward: somebody edits `ci/Dockerfile` and does not republish, so
// the digest in the workflows describes an image the file no longer produces.
// The file then reads as the source of truth for something nobody is running.
//
// Same shape as `check-e2e-toolchain.mjs` (which holds `e2e/Dockerfile`'s Rust
// version to `rust-toolchain.toml`) and `check-playwright-image.mjs` (which
// holds a CI image tag to `pnpm-lock.yaml`). Like both, it compares in BOTH
// directions and fails BY NAME when an input cannot be found, rather than
// reporting ok on something it never read.
//
// DELIBERATELY NOT CHECKED: the Go version. Its only counterpart is
// `myne-server`'s `go.mod`, which lives in a companion repo that is absent from
// CI and from a fresh clone. A check that skips on a missing input is a check
// that reads as a pass, which is the failure this whole family exists to avoid,
// so the Go pin is left to review and said so out loud here rather than
// half-guarded.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readCiWorkflows } from "./lib/ci-workflows.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOCKERFILE = join(ROOT, "ci", "Dockerfile");
const RECORD = join(ROOT, "ci", "image.json");
/** The image that inherits this one. It is a **reference site** for
 *  `ci/image.json`'s digest: `ci/e2e/Dockerfile` builds `FROM
 *  ghcr.io/myne-md/myne-ci@sha256:…`, so the recorded digest is not a record of
 *  nothing once the workflows stop naming the base image directly (they do not:
 *  the GitHub lane runs on `ubuntu-24.04` runners, not on this container). */
const E2E_DOCKERFILE = join(ROOT, "ci", "e2e", "Dockerfile");

/** The image repository the workflows are allowed to reference. */
export const IMAGE_REPO = "ghcr.io/myne-md/myne-ci";

/** Escape a literal for use inside a RegExp, backslashes included. */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The second published image, and where it is pinned.
 *
 *  Two images, two records, two reference sites: the base image is referenced by
 *  `ci/e2e/Dockerfile`'s `FROM`, and the E2E image is referenced by the
 *  `container:` block of the nightly workflow. Holding only the first would leave
 *  the digest the E2E lane actually runs on unchecked, which is the one a broken
 *  publish would reach first. */
export const IMAGE_RECORDS = [
  { image: IMAGE_REPO, record: "ci/image.json", referencedFrom: "ci/e2e/Dockerfile" },
  {
    image: "ghcr.io/myne-md/myne-ci-e2e",
    record: "ci/e2e/image.json",
    referencedFrom: ".github/workflows/e2e-nightly.yml",
  },
];

/** `FROM rust:<version>-slim` from the Dockerfile. */
export function dockerfileRust(text) {
  const m = text.match(/^FROM\s+rust:([\d.]+)-slim\s*$/m);
  return m ? m[1] : null;
}

/** An `ARG <NAME>=<value>` from the Dockerfile. */
export function dockerfileArg(text, name) {
  const m = text.match(new RegExp(`^ARG\\s+${name}=([\\w.\\-]+)\\s*$`, "m"));
  return m ? m[1] : null;
}

/** `channel = "<version>"` from rust-toolchain.toml. */
export function toolchainChannel(text) {
  const m = text.match(/^\s*channel\s*=\s*"([\d.]+)"/m);
  return m ? m[1] : null;
}

/** The version half of `"packageManager": "pnpm@<version>"`. */
export function packageManagerVersion(text) {
  const m = text.match(/"packageManager"\s*:\s*"pnpm@([\w.\-]+)"/);
  return m ? m[1] : null;
}

/** Every `<image>@sha256:<digest>` reference in the CI config. */
export function referencedDigests(yml, image = IMAGE_REPO) {
  const re = new RegExp(`${escapeRegExp(image)}@(sha256:[0-9a-f]{64})`, "g");
  return [...yml.matchAll(re)].map((m) => m[1]);
}

/** A reference to the image by TAG rather than by digest, which is the mutable
 *  form this guard exists to keep out: a republished tag changes what a gate ran
 *  on without changing a single tracked byte. */
export function taggedReferences(yml, image = IMAGE_REPO) {
  const re = new RegExp(`${escapeRegExp(image)}:[\\w.\\-]+`, "g");
  return [...yml.matchAll(re)].map((m) => m[0]);
}

/** A `myne-ci@...` reference whose digest is not a well-formed `sha256:<64 hex>`.
 *
 *  Separate from `referencedDigests` because of how the first version of this
 *  guard read: a placeholder left in a workflow matched neither the digest
 *  pattern nor the tag pattern, so the scan found nothing and the guard reported
 *  "no workflow references the image", which points the reader at a missing
 *  reference when what is actually there is a broken one. A guard that names the
 *  wrong problem costs more than one that names none. */
export function malformedReferences(yml, image = IMAGE_REPO) {
  const re = new RegExp(`${escapeRegExp(image)}@(\\S+)`, "g");
  return [...yml.matchAll(re)]
    .map((m) => m[1])
    .filter((d) => !/^sha256:[0-9a-f]{64}$/.test(d));
}

function fail(message) {
  console.error(`ci image: FAIL — ${message}`);
  process.exit(1);
}

function main() {
  if (!existsSync(DOCKERFILE)) {
    fail(
      `no ci/Dockerfile at ${DOCKERFILE}. Either the base image was removed (then ` +
        "drop this guard, ci/image.json and every workflow reference in the same " +
        "change) or it moved and this guard is now reading nothing.",
    );
  }
  if (!existsSync(RECORD)) {
    fail(
      `no ci/image.json at ${RECORD}. That file is what records the published ` +
        "digest; without it nothing states which build of ci/Dockerfile the " +
        "workflows are actually running.",
    );
  }

  const dockerfile = readFileSync(DOCKERFILE, "utf8");
  const record = JSON.parse(readFileSync(RECORD, "utf8"));
  // The corpus is every GitHub workflow plus `ci/e2e/Dockerfile`, because those
  // are the two places a published image can be referenced from. The Woodpecker
  // workflow files used to be the whole of it; they left the public tree in
  // commit 4633890e6, and the references moved with the lane rather than
  // disappearing — the base image is now named by the image that inherits it,
  // and the E2E image by the nightly workflow's `container:` block.
  const yml = [
    ...readCiWorkflows().map(({ text }) => text),
    existsSync(E2E_DOCKERFILE) ? readFileSync(E2E_DOCKERFILE, "utf8") : "",
  ].join("\n");

  // ── 1. Pinned versions, Dockerfile against their sources ──────────────────
  const checks = [
    {
      what: "rust",
      baked: dockerfileRust(dockerfile),
      bakedFrom: "ci/Dockerfile `FROM rust:<version>-slim`",
      pinned: toolchainChannel(readFileSync(join(ROOT, "rust-toolchain.toml"), "utf8")),
      pinnedFrom: "rust-toolchain.toml `channel`",
    },
    {
      what: "node",
      baked: dockerfileArg(dockerfile, "NODE_VERSION"),
      bakedFrom: "ci/Dockerfile `ARG NODE_VERSION`",
      pinned: readFileSync(join(ROOT, ".nvmrc"), "utf8").trim(),
      pinnedFrom: ".nvmrc",
    },
    {
      what: "pnpm",
      baked: dockerfileArg(dockerfile, "PNPM_VERSION"),
      bakedFrom: "ci/Dockerfile `ARG PNPM_VERSION`",
      pinned: packageManagerVersion(readFileSync(join(ROOT, "package.json"), "utf8")),
      pinnedFrom: "package.json `packageManager`",
    },
  ];

  for (const c of checks) {
    if (c.baked === null) fail(`could not read ${c.what} version from ${c.bakedFrom}.`);
    if (!c.pinned) fail(`could not read ${c.what} version from ${c.pinnedFrom}.`);
    if (c.baked !== c.pinned) {
      fail(
        `${c.what} ${c.baked} in ${c.bakedFrom} against ${c.pinned} in ${c.pinnedFrom}.\n` +
          "  The image is what every sysdeps step runs on. Rebuild and republish it\n" +
          "  (runbook/runbooks/ci-base-image.md), then update ci/image.json and the\n" +
          "  digest in the workflow files.",
      );
    }
  }

  // ── 2. Digest, the corpus against each record, both directions ────────────
  const summaries = [];
  for (const { image, record: recordPath, referencedFrom } of IMAGE_RECORDS) {
    const path = join(ROOT, recordPath);
    if (!existsSync(path)) {
      fail(
        `no ${recordPath}. That file is what records the published digest; without ` +
          `it nothing states which build of the image ${referencedFrom} runs.`,
      );
    }
    const entry = JSON.parse(readFileSync(path, "utf8"));
    if (!/^sha256:[0-9a-f]{64}$/.test(entry.digest ?? "")) {
      fail(`${recordPath} carries no \`digest\` of the form sha256:<64 hex>.`);
    }

    const tagged = taggedReferences(yml, image);
    if (tagged.length > 0) {
      fail(
        `${[...new Set(tagged)].join(", ")} referenced by TAG rather than by digest.\n` +
          "  A tag is mutable: republishing it changes what a gate ran on without\n" +
          `  changing a tracked byte. Use ${image}@${entry.digest}.`,
      );
    }

    const malformed = malformedReferences(yml, image);
    if (malformed.length > 0) {
      fail(
        `${[...new Set(malformed)].join(", ")} is not a well-formed sha256 digest.\n` +
          `  Expected ${image}@${entry.digest}. A placeholder left here would\n` +
          "  otherwise read to this guard as no reference at all.",
      );
    }

    const referenced = referencedDigests(yml, image);
    if (referenced.length === 0) {
      fail(
        `${recordPath} records ${entry.digest} but nothing in the CI corpus references ` +
          `${image}@<digest>. A recorded image nothing runs is a record of ` +
          "nothing, so this fails rather than passing on an empty scan.",
      );
    }

    const stale = referenced.filter((d) => d !== entry.digest);
    if (stale.length > 0) {
      fail(
        `${recordPath}'s reference site(s) carry ${[...new Set(stale)].join(", ")} ` +
          `against ${entry.digest} in ${recordPath}.`,
      );
    }

    summaries.push(`${image.split("/").pop()} ${referenced.length}x at ${entry.digest.slice(0, 19)}…`);
  }

  console.log(
    `ci image: ok (rust ${checks[0].baked}, node ${checks[1].baked}, pnpm ${checks[2].baked}; ` +
      `${summaries.join("; ")})`,
  );
}

if (process.argv[1] && process.argv[1].endsWith("check-ci-image.mjs")) {
  main();
}
