#!/usr/bin/env node
// The browsers CI runs must be the ones the lockfile-pinned Playwright installs,
// and if a Playwright image tag ever comes back it must name that same version.
//
// **The failure this prevents is total and reads like something else.** A
// `mcr.microsoft.com/playwright:vX.Y.Z-noble` image bakes browser binaries at
// `/ms-playwright/<name>-<revision>/`, and the revision a Playwright release
// looks for is compiled into that release. A tag one minor version behind the
// lockfile is therefore not "slightly stale": the installed Playwright asks for
// a revision the image does not carry, and every test dies inside
// `browserType.launch` before reaching its first assertion.
//
// It shipped exactly that way. `mobile/package.json` asked for `^1.61.1`, the
// lockfile drifted to `1.62.1`, the image tag stayed at `v1.61.1`, and all 179
// `mobile-flow-logic` tests across 44 spec files failed with
// `Executable doesn't exist at /ms-playwright/chromium_headless_shell-1234/...`
// on develop and on every branch cut from it. Nothing else in the tree compared
// the two numbers: `pnpm install --frozen-lockfile` is happy, the image pulls,
// the step runs, and the lane is uniformly red for a reason that looks like a
// broken test suite rather than a missing binary.
//
// # What changed, and why this guard is still here
//
// The GitHub Actions lane does not use that image. It runs
// `pnpm --filter myne-mobile exec playwright install --with-deps chromium`,
// which downloads exactly the revision the lockfile-resolved `@playwright/test`
// asks for — so the mismatch class that motivated this guard is closed BY
// CONSTRUCTION rather than by a comparison, and the guard's old subject (a tag
// in a workflow file) no longer exists anywhere in the tree.
//
// That is worth keeping a guard for rather than deleting one, in both
// directions:
//
//   * if somebody reintroduces a baked Playwright image — a `container:` block,
//     a `services:` entry, a Dockerfile reference — its tag is compared against
//     the lockfile again, and it fails by name when it disagrees;
//   * if the lockfile-driven install disappears while the lockfile still
//     resolves `@playwright/test`, this fails by name, because a browser that
//     nothing installs is a lane that fails at launch.
//
// Deliberately narrow: it compares versions and fails BY NAME when either side
// cannot be found, rather than reporting ok on an input it could not read. A
// guard that answers "fine" when its own regex missed is the failure mode this
// repo keeps rediscovering.
//
// Same shape and same rationale as `check-e2e-toolchain.mjs`, which holds
// `e2e/Dockerfile`'s Rust version to `rust-toolchain.toml`: two halves of one
// pinned toolchain, kept in step by hand, with the drift invisible to every
// compiler.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readCiWorkflows } from "./lib/ci-workflows.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Every `mcr.microsoft.com/playwright:v<version>-<variant>` tag in CI config. */
export function imageTags(workflowText) {
  return [...workflowText.matchAll(/mcr\.microsoft\.com\/playwright:v([\d.]+)-\w+/g)].map(
    (m) => m[1],
  );
}

/** The version `pnpm-lock.yaml` resolves for `@playwright/test`.
 *
 *  Read from the `packages:` section's resolution key rather than from any
 *  `package.json` specifier, because the specifier is what LIED: a caret range
 *  is not a version, and the caret is precisely how the two halves drifted. */
export function lockedVersion(lockYaml) {
  const m = lockYaml.match(/^\s+'@playwright\/test@([\d.]+)':/m);
  return m ? m[1] : null;
}

/** The CI steps that install browsers through the lockfile-resolved package.
 *
 *  `pnpm ... exec playwright install` resolves the package from
 *  `pnpm-lock.yaml`, which is what makes the installed browser revision follow
 *  the pin. A bare `npx playwright` or a `playwright@1.61.1` specifier does not,
 *  and is not counted here. */
export function lockfileInstallSteps(workflowText) {
  return workflowText.split("\n").flatMap((line) => {
    let step = line.trim();
    if (step.startsWith("#")) return [];
    step = step.replace(/^-\s*/, "").replace(/^run:\s*/, "");
    if (step.startsWith("#")) return [];
    return /^pnpm(?:\s+[^\s]+)*\s+exec\s+playwright\s+install\b/.test(step) ? [step] : [];
  });
}

function main() {
  // EVERY workflow file. The roster fails by name when it cannot find the
  // config, rather than scanning nothing and reporting ok.
  const files = readCiWorkflows();
  const yml = files.map(({ text }) => text).join("\n");
  const lock = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");

  const locked = lockedVersion(lock);
  if (locked === null) {
    console.error(
      "playwright image: FAIL — no `@playwright/test@<version>` entry found in " +
        "pnpm-lock.yaml. Either the dependency is gone (then drop the browser " +
        "install step and this guard together) or the lockfile format moved and " +
        "this guard is now reading nothing.",
    );
    process.exit(1);
  }

  // Direction one: any baked image tag must name the lockfile's version.
  const tags = imageTags(yml);
  const wrong = tags.filter((t) => t !== locked);
  if (wrong.length > 0) {
    console.error(
      `playwright image: FAIL — image tag(s) ${[...new Set(wrong)].join(", ")} ` +
        `against @playwright/test@${locked} in pnpm-lock.yaml.\n` +
        "  The image bakes browsers for its own version, so a mismatch is not a\n" +
        "  slightly-old toolchain: every test fails in browserType.launch with\n" +
        "  `Executable doesn't exist at /ms-playwright/...`, before its first\n" +
        "  assertion. Move the tag to match the lockfile, or stop baking the image\n" +
        "  and install the browser from the lockfile instead.",
    );
    process.exit(1);
  }

  // Direction two: with no image, the browser has to come from the lockfile.
  const installs = lockfileInstallSteps(yml);
  if (tags.length === 0 && installs.length === 0) {
    console.error(
      "playwright image: FAIL — no Playwright browser is installed by any " +
        `.github/workflows file, and no baked image tag carries one, while ` +
        `pnpm-lock.yaml still resolves @playwright/test@${locked}.\n` +
        "  Either add a `pnpm exec playwright install` step or a pinned image; a\n" +
        "  lane that launches a browser nothing installed fails at launch, which\n" +
        "  reads like a broken test suite.",
    );
    process.exit(1);
  }

  const how =
    tags.length > 0
      ? `${tags.length} baked image tag(s) at v${locked}`
      : `${installs.length} lockfile-driven install step(s)`;
  console.log(
    `playwright image: ok (${how}, matching @playwright/test@${locked} in pnpm-lock.yaml)`,
  );
}

if (process.argv[1] && process.argv[1].endsWith("check-playwright-image.mjs")) {
  main();
}
