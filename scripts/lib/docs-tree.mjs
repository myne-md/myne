// Where the documentation a guard reads or writes lives, for every guard that needs it.
//
// Two trees, and they are not the same tree any more:
//
//   `docs/`   — the published documentation: the threat model and the protocol
//               specification, and nothing else. Present in every checkout.
//   dev-notes — the generated reports (duplication, twin inventory, i18n coverage,
//               settings parity, the manual-test roster, adversary coverage) and the
//               hand-written notes beside them. NOT published: they carry paths and
//               identifiers from repositories this one does not contain, so they are
//               kept beside the work rather than shipped with the code.
//
// A guard that needs a dev-notes file therefore resolves it in this order:
//
//   1. `MYNE_DEV_NOTES_ROOT`, when a checkout or a CI job names it;
//   2. a `myne-agents/docs/dev` directory beside this repository — the ordinary
//      development arrangement, where both clones sit in the same parent;
//   3. `dev-notes/` in this repository, which does not exist: the guard then runs the
//      half it can and says which file it could not read, rather than failing on a
//      document no reader of this repository can have.
//
// The third arm is a path rather than `null` on purpose: every caller asks
// `existsSync(...)` first, and a null would turn that answer into a TypeError in a
// bare checkout instead of the skip notice the guards are written to print.
//
// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The published documentation directory. */
export const DOCS_ROOT = join(REPO, "docs");

/** Join a path inside the published documentation tree. */
export const docsPath = (...parts) => join(DOCS_ROOT, ...parts);

/** Whether the published tree is readable from this checkout at all. */
export const docsPresent = () => existsSync(DOCS_ROOT);

/** The env override, or null when the caller did not name a tree. */
const ENV_DEV_NOTES = process.env.MYNE_DEV_NOTES_ROOT
  ? resolve(process.env.MYNE_DEV_NOTES_ROOT)
  : null;

/**
 * The generated-report directory this checkout resolves to.
 *
 * Deliberately NOT auto-detected from a sibling clone. The reports are generated
 * data that trails the tree, so a checkout that picks one up unasked starts
 * failing on staleness nobody in this repository introduced: measured on
 * 2026-12-07, the roster and prefs-parity reports were weeks behind the code and
 * would have blocked unrelated commits the moment they were read. A run that
 * wants them says so — `MYNE_DEV_NOTES_ROOT=../myne-agents/docs/dev` — and the
 * default falls back to a directory this repository does not have, which every
 * caller already treats as "run the half you can and say what you could not read".
 */
export const DEV_NOTES_ROOT = ENV_DEV_NOTES || join(REPO, "dev-notes");

/** Join a path inside the generated-report tree. */
export const devNotesPath = (...parts) => join(DEV_NOTES_ROOT, ...parts);

/** The one sentence a guard prints when it cannot check anything. */
export const DOCS_ABSENT =
  `the public docs/ tree is not in this checkout (looked in ${DOCS_ROOT}), so this ` +
  "documentation gate did not run";

/** The sentence for a guard that found no generated-report tree. */
export const DEV_NOTES_ABSENT =
  `no generated-report tree is readable from this checkout (looked in ${DEV_NOTES_ROOT}), ` +
  "so the half of this gate that compares a committed report did not run";
