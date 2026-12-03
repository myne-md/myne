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

run() {
  printf '== %s\n' "$*"
  if ! "$@"; then
    fail=1
  fi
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
run node scripts/check-hex-helpers.mjs
run node scripts/check-story-coverage.mjs
run node scripts/check-foundations-coverage.mjs
run node scripts/check-twin-inventory.mjs
run node scripts/check-twin-drift-ratchet.mjs
run node scripts/check-npm-license-mirror.mjs

# The rest of the public-tree-safe guards the local pre-commit battery owned.
# They gate PRs here now, because the pre-commit roster is being slimmed and a
# guard that only ever runs on one developer's machine is not a gate. A guard
# that needs a private companion, the network or a private docs tree stays out
# of this list and is named in scripts/repo-guards.md.
run node scripts/check-arch-pkgbuild.mjs
run node scripts/check-beta-terms-version.mjs
run node scripts/check-cli-sidecar.mjs
run node scripts/check-copy-budget.mjs
run node scripts/check-e2e-menu-testids.mjs
run node scripts/check-embed-layout-drift.mjs
run node scripts/check-frontend-lock-teardown.mjs
run node scripts/check-i18n.mjs
run node scripts/check-i18n-duplicates.mjs
run node scripts/check-ios-extensions.mjs
run node scripts/check-lock-teardown.mjs
run node scripts/check-mobile-export-backup.mjs
run node scripts/check-mobile-plugin-acl.mjs
run node scripts/check-motion-canon.mjs
run node scripts/check-native-buttons.mjs
run node scripts/check-store-frame-identifiers.mjs
run node scripts/check-store-publishable.mjs
run node scripts/check-store-set-freshness.mjs
run node scripts/check-stories-isolation.mjs
run node scripts/check-story-tree.mjs
run node scripts/check-sync-timeout-drift.mjs
run node scripts/check-target-size.mjs
run node scripts/check-token-consumers.mjs
run node scripts/check-tooltip-convention.mjs
run node scripts/check-update-channel.mjs
run node scripts/check-web-capabilities.mjs
run node scripts/gen-story-source-map.mjs --check

# The QA pre-walk resolver and sandbox tests: the negative cases that protect
# the curated roster refs and the permission confinement, run here rather than
# only by hand.
run node --test qa/agent/*.test.mjs

exit "$fail"
