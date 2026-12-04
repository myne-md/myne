// The ONE place that knows where this repository's CI config lives, and which
// workflow files it is supposed to consist of.
//
// # Why this module exists
//
// The config was Woodpecker's `.woodpecker/` directory until the public-tree
// cleanup (commit 4633890e6) removed it: the public lane is GitHub Actions, and the
// Woodpecker files described a private Forgejo mirror a contributor cannot run.
// Four guards read the config — `check-ci-image.mjs`, `check-e2e-toolchain.mjs`,
// `check-pinned-ci-tools.mjs` and `check-playwright-image.mjs` — and they read it
// through one roster rather than four literals. So the roster moved with the
// config instead of each guard growing its own glob.
//
// # The two properties, kept from the module's predecessor
//
// The roster is NAMED, because a purely derived list cannot notice a file going
// away. `.github/workflows/ci.yml` is the pull-request lane and `ci-full.yml` is
// the push battery; a rename or a delete of either removes every gate this
// repository has on the change in question, and a derived list would just scan a
// smaller corpus and print ok.
//
// The SCAN is the union of that roster and every workflow file actually in the
// directory, because a purely named list cannot notice a file ARRIVING. A new
// workflow that carries a pinned image tag, an apt list or a `/cache` reference
// is a file the guards below must open. The predecessor of this module shipped
// one review round returning its roster alone, and a third workflow file carried
// two of the defects the guards exist to catch.
//
// Adding a workflow file stays a legitimate change and is not a failure. It
// simply gets scanned like the others.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const CONFIG_DIR = ".github/workflows";

/** The workflow files this repository is supposed to have, by name.
 *
 *  Named rather than derived for the reason in the header: these two are the
 *  lanes that gate a change, and their disappearance is not "a smaller corpus",
 *  it is the loss of every gate on it. */
export const REQUIRED_CONFIGS = ["ci.yml", "ci-full.yml"];

/**
 * Repo-relative paths of every CI workflow file, sorted.
 *
 * `root` exists so a caller can point this at a fixture directory; production
 * callers take the default.
 */
export function ciWorkflowPaths(root = ROOT) {
  const dir = join(root, CONFIG_DIR);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(
      `ci-workflows: ${CONFIG_DIR}/ does not exist under ${root}. GitHub Actions ` +
        "reads its workflows from that directory, so its absence means this " +
        "repository has no CI at all rather than nothing to check.",
    );
  }

  const missing = REQUIRED_CONFIGS.filter((n) => !existsSync(join(root, CONFIG_DIR, n)));
  if (missing.length > 0) {
    throw new Error(
      `ci-workflows: ${CONFIG_DIR}/{${missing.join(", ")}} missing. Both files are ` +
        "named on purpose. `ci.yml` is the fork-safe pull-request lane and " +
        "`ci-full.yml` is the push battery, and losing either removes the gate " +
        "rather than shrinking a scan. Removing one is a decision to argue for in " +
        "REQUIRED_CONFIGS, not a rename to make quietly.",
    );
  }

  const present = readdirSync(dir).filter(
    (n) => (n.endsWith(".yml") || n.endsWith(".yaml")) && statSync(join(dir, n)).isFile(),
  );
  const names = [...new Set([...REQUIRED_CONFIGS, ...present])].sort();
  return names.map((n) => `${CONFIG_DIR}/${n}`);
}

/** `[{ rel, text }]` for every workflow file. */
export function readCiWorkflows(root = ROOT) {
  return ciWorkflowPaths(root).map((rel) => ({
    rel,
    text: readFileSync(join(root, rel), "utf8"),
  }));
}

/**
 * Every workflow file's text, joined, for the guards that look for a pattern and
 * do not need to know which file it came from.
 *
 * A separate helper rather than a `.map(...).join("\n")` at each call site, so
 * a fourth reader cannot forget the roster and reach for a literal glob.
 */
export function readCiWorkflowCorpus(root = ROOT) {
  return readCiWorkflows(root)
    .map(({ text }) => text)
    .join("\n");
}
