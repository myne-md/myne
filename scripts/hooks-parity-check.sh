#!/usr/bin/env bash
# CI backstop for the cheap tree checks that otherwise have no remote gate:
# SPDX headers, EOF newlines, trailing whitespace and the single workspace
# Cargo.lock. The first three also run in lefthook's pre-commit hook, where
# --no-verify / LEFTHOOK=0 / a clone that never ran `lefthook install` can skip
# them; the Cargo.lock singleton moved here when the local hook was slimmed.
# AGENTS.md's model is "hooks are the local net, CI is the remote gate" — these
# now have both. It needs THREE tools, and the list is not incidental: `git`
# (candidate set), `file` (the binary sniff that skips vendored blobs in the
# EOF-newline scan), and `node` — the SPDX half is
# `scripts/check-spdx-headers.mjs`, one file shared with the pre-commit hook,
# NOT the shell loop it used to be. The CI step installs all three.
#
# Deliberately NOT covered here:
#   - i18n-catalog, platform-seam, core-task-seam, core-io-seam,
#     web-command-coverage, web-capabilities -> checked by
#     `scripts/ci-guards.sh`, the `guards` job both lanes call.
#   - clippy-wasm   -> already has a remote gate: the same
#                      `cargo clippy -p myne-core -p protocol --target
#                      wasm32-unknown-unknown -- -D warnings` runs in ci-full's
#                      `rust` job (phase3-web-client task 77). Listed
#                      here anyway, because "not in this script" and "not gated
#                      remotely" are different facts and only one of them is a
#                      hole — the point of this list is that a reader can tell
#                      which.
#   - damm32 table  -> VALUE drift is already caught by `cargo test -p protocol`
#                      (damm32_table_matches_runtime_construction, a normal
#                      #[test]); only the hook's TEXTUAL sentinel-block sync is
#                      hook-exclusive, and that low-stakes formatting check is
#                      not worth porting the generator+diff into a CI image.
#   - protected-branch -> NO LONGER A HOOK IN THIS REPOSITORY. `lefthook.yml`'s
#                      pre-push block was removed in 56e7d2eff ("now that
#                      server-side protection exists"), and that reason does not
#                      hold: the org is on the GitHub free plan, where both the
#                      branch-protection and the rulesets API answer 403 on every
#                      private repo, so there was nothing server-side to replace
#                      it. A CI check cannot stand in either, because CI runs after
#                      the push has landed. The gap is stated rather than implied:
#                      a direct push to `develop` is stopped by review alone today,
#                      and `scripts/lib/branch-rulesets.mjs` holds the definitions
#                      that close it the day a repo goes public or the plan changes.
#                      `tests/scripts/protectedBranchGuard.test.ts` was retired with
#                      the block: it skipped in every public checkout (the manifest
#                      it read is untracked) and would have gone red 29 times with
#                      nothing left to assert.
#
#                      The hook IS still hand-copied into ten OTHER repos, with
#                      nothing holding those copies identical.
#                      That is deliberate and not a factoring waiting to happen:
#                      they are separate git repos, `scripts/` ships only in this
#                      one, and a comparison script here could inspect only the
#                      clones that happen to be on the machine running it, which
#                      is a check that skips on missing input, and that reads as a
#                      pass. The copies are compared by hand at review. #592.
#
# Kept in lockstep with lefthook.yml: the exclusion lists below MUST match the
# eof-newline / whitespace hooks there.
set -u
fail=0

echo "== SPDX header on every tracked Rust source file =="
if ! node scripts/check-spdx-headers.mjs; then
  fail=1
fi

echo "== one Cargo.lock at the workspace root =="
extra=$(find . -name Cargo.lock -not -path './target/*' -not -path './node_modules/*' -not -path './Cargo.lock' 2>/dev/null \
  | while read -r f; do git check-ignore -q "$f" || echo "$f"; done)
if [ -n "$extra" ]; then
  echo "  extra Cargo.lock files outside the workspace root:"
  printf '%s\n' "$extra"
  fail=1
else
  echo "  ok"
fi

echo "== EOF newline (tracked tree; hook exclusions) =="
eof_fail=0
while IFS= read -r f; do
  case "$f" in
    design/icons/*|design/assets/*|design/preview/*) continue ;;
    src-tauri/icons/*|public/*.svg) continue ;;
    src-tauri/resources/dictionaries/*) continue ;;
    src-tauri/resources/models/*) continue ;;
    */permissions/schemas/schema.json) continue ;;
  esac
  [ -f "$f" ] || continue
  if file --mime "$f" | grep -q 'charset=binary'; then continue; fi
  if [ -n "$(tail -c1 "$f")" ]; then
    echo "  missing EOF newline: $f"
    eof_fail=1
  fi
done < <(git ls-files)
if [ "$eof_fail" -ne 0 ]; then fail=1; else echo "  ok"; fi

echo "== trailing whitespace (diff-scoped, matches the pre-commit hook) =="
# The pre-commit hook is `git diff --cached --check` — diff-scoped by design, so
# it never flags intentional trailing whitespace (e.g. markdown hard-break test
# fixtures). A whole-tree scan WOULD flag those, so mirror the diff scope here
# using the CI commit range. If the range can't be resolved (shallow clone,
# first push), skip cleanly — the pre-commit hook already covers staged diffs.
base="${CI_PREV_COMMIT_SHA:-}"
tip="${CI_COMMIT_SHA:-HEAD}"
if [ -n "$base" ] && git rev-parse -q --verify "${base}^{commit}" >/dev/null 2>&1; then
  # Exclusions mirror lefthook.yml's `whitespace` job, which carries the
  # rationale for each: vendored upstream data, and the captured theme-preview
  # snapshot (generated, do-not-hand-edit).
  if git diff --check "$base" "$tip" -- ':(exclude)src-tauri/resources/dictionaries/**' ':(exclude)src-tauri/resources/models/**' ':(exclude)preview/src/preview.html' ':(exclude)preview/src/preview.css'; then
    echo "  ok"
  else
    fail=1
  fi
else
  echo "  no resolvable commit range -> skipped (pre-commit hook covers staged diffs)"
fi

exit $fail
