#!/usr/bin/env bash
# The guard battery that gates both the PR lane and the full battery.
#
# `ci.yml` and `ci-full.yml` both call this file, so the two lanes cannot drift
# apart. Guards that need a private companion, a built artifact, macOS, a
# registry or a store credential are deliberately not here; the `Fires in`
# column in scripts/repo-guards.md is the authority for those.
#
# Keep this list in step with the rows in scripts/repo-guards.md that say they
# run in CI. A guard added to that roster as CI-gated but missing here is a bug.
set -u

fail=0
skipped=0

run() {
  printf '== %s\n' "$*"
  if ! "$@"; then
    fail=1
  fi
}

# Run a guard whose subject may be a PRIVATE companion repository, and refuse to
# let its "nothing to compare" line read as a pass.
#
# Five guards in this tree answer `ok: NOTHING COMPARED ...` and exit 0 when the
# companion they compare against is not cloned, which is the default for a public
# checkout and for every public CI run. A green exit code from a guard that
# compared nothing is the failure mode this whole file exists to close, so the
# line is reprinted as `SKIP` — not `ok` — and counted separately in the summary.
# The exit code stays 0 on purpose: a missing companion is not a defect of this
# repository, and making it one would leave the public battery permanently red.
run_or_skip() {
  local guard="$1"
  shift
  local out rc
  out=$(node "$guard" "$@" 2>&1)
  rc=$?
  printf '== %s %s\n' "$guard" "$*"
  printf '%s\n' "$out"
  if [ "$rc" -ne 0 ]; then
    fail=1
    return
  fi
  case "$out" in
    *"NOTHING COMPARED"*)
      printf -- '-- SKIP %s: no companion checkout, so NOTHING was compared. This line is not a pass.\n' "$guard"
      skipped=$((skipped + 1))
      ;;
  esac
}

# The original ci-full guard set.
run node scripts/check-platform-seam.mjs
run node scripts/check-plain-surface-imports.mjs
run node scripts/check-core-task-seam.mjs
run node scripts/check-core-io-seam.mjs
run node scripts/check-version-routing.mjs
run node scripts/check-crypto-registries.mjs
run node scripts/check-prefs-nonce.mjs
run node scripts/check-device-actor.mjs
run node scripts/check-sync-authority.mjs
run node scripts/check-datetime-display-publisher.mjs
run node scripts/check-clipboard-feedback.mjs
run node scripts/check-unwired.mjs
run node scripts/check-ipc-binding-callers.mjs
run node scripts/check-export-callers.mjs
run node scripts/check-tracing-discipline.mjs
run node scripts/check-comment-density.mjs
run node scripts/check-copy-membership.mjs
run node scripts/check-private-path-refs.mjs
run node scripts/check-fdroid-metadata.mjs
run bash scripts/hooks-parity-check.sh

# Guards that were left only in lefthook's local battery. All of these are
# public-tree-safe and were verified against a clean checkout.
run node scripts/check-mcp-tool-surface.mjs
run node scripts/check-story-catalogue.mjs
run node scripts/check-ignored-tests.mjs
run node scripts/check-test-typecheck.mjs
run node scripts/check-icons.mjs
run node scripts/check-ornament-vocabulary.mjs
run node scripts/check-token-parity.mjs
run node scripts/check-token-adoption.mjs
run node scripts/check-primitive-adoption.mjs
run node scripts/check-mobile-focus-zoom.mjs
run node scripts/check-hex-helpers.mjs
run node scripts/check-story-coverage.mjs
run node scripts/check-foundations-coverage.mjs
run node scripts/check-twin-inventory.mjs --check
run node scripts/check-twin-drift-ratchet.mjs
run node scripts/check-npm-license-mirror.mjs

# The meta-guard over scripts/repo-guards.md. Every row that claims CI is
# checked against THIS file, every workflow file and the scripts `pnpm` runs, so
# a row cannot say "CI gates this" about a guard nothing invokes. It runs last
# because its answer is about the roster the lines above are supposed to match.
# Guards whose roster row claimed CI while nothing anywhere invoked them: the
# audit measured 26 such rows against this file and the workflows. Each one below
# was verified public-tree-safe and fast before it was added; the rows that could
# not be are `pre-commit only` with the reason in the roster rather than here.
run node scripts/check-lock-teardown.mjs
run node scripts/check-frontend-lock-teardown.mjs
run node scripts/check-mobile-export-backup.mjs
run node scripts/check-mobile-plugin-acl.mjs
run node scripts/check-embed-layout-drift.mjs
run node scripts/check-update-channel.mjs
run node scripts/check-e2e-menu-testids.mjs
run node scripts/check-e2e-toolchain.mjs
run node scripts/check-playwright-image.mjs
run node scripts/check-pinned-ci-tools.mjs
run node scripts/check-arch-pkgbuild.mjs
run node scripts/check-ci-image.mjs
run node scripts/check-store-publishable.mjs
run node scripts/check-store-frame-identifiers.mjs
run node scripts/check-store-set-freshness.mjs
run node scripts/check-i18n.mjs
run node scripts/check-copy-budget.mjs
run node scripts/check-cli-sidecar.mjs
run node scripts/check-token-consumers.mjs
run node scripts/check-desktop-payload-budget.mjs

# The published bundle-hash record's history gate, phase3-web-client task 56. It
# compares the record as it stands against the base ref, which is the half that
# catches a rewritten row. A checkout with no `origin/develop` has nothing to
# compare, and says so rather than passing quietly.
if git rev-parse -q --verify origin/develop >/dev/null 2>&1; then
  run node scripts/check-bundle-record.mjs --append-only origin/develop
else
  printf -- '-- SKIP scripts/check-bundle-record.mjs --append-only: no origin/develop ref here, so no history was compared. This line is not a pass.\n'
  skipped=$((skipped + 1))
fi

# Cross-repo drift: the companion repositories are not checked out in the public
# tree, so these compare nothing there. `run_or_skip` keeps that out of the `ok`
# column instead of hiding it.
run_or_skip scripts/check-stream-timeout-drift.mjs
run_or_skip scripts/check-selfhost-bundle-drift.mjs


# The rest of the public-tree-safe guards the local pre-commit battery owned;
# the meta-guard runs after these so its roster answer covers the whole list.
run node scripts/check-beta-terms-version.mjs
run node scripts/check-i18n-duplicates.mjs
run node scripts/check-ios-extensions.mjs
run node scripts/check-motion-canon.mjs
run node scripts/check-native-buttons.mjs
run node scripts/check-stories-isolation.mjs
run node scripts/check-story-tree.mjs
run node scripts/check-sync-timeout-drift.mjs
run node scripts/check-target-size.mjs
run node scripts/check-tooltip-convention.mjs
run node scripts/check-web-capabilities.mjs
run node scripts/gen-story-source-map.mjs --check

run node scripts/check-guard-roster.mjs

if [ "$skipped" -ne 0 ]; then
  printf 'ci-guards: %d guard(s) SKIPPED because a companion is absent. Those are not passes.\n' "$skipped"
fi

# The QA pre-walk resolver and sandbox tests: the negative cases that protect
# the curated roster refs and the permission confinement, run here rather than
# only by hand.
run node --test qa/agent/*.test.mjs

exit "$fail"
