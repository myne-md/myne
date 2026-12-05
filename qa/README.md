# `qa/` — the agent pre-walk

An opencode agent walks the curated roster items for **desktop-linux** and
**android** on a synthetic, disposable vault before a human does, and leaves one
result file per item.

**This is not a release gate.** It never writes
`scripts/manual-test-verified.json`, never commits, and never marks a roster item
verified. A human still walks the same items and still decides. The lane exists
to make that walk shorter: it finds the obviously broken item and the obviously
fine one, so the human spends the release day on the ones that need eyes.

iOS is out of scope. No personas: one fixed profile per client, because a matrix
multiplies model cost without multiplying the evidence a pre-walk is worth.

## The fixed profiles

| Client | Profile |
|---|---|
| `desktop-linux` | Linux AppImage, Xvfb 1920x1080, openbox, maximised window, `de_DE.UTF-8`, Tesseract `deu`, Noto fonts for the scripts the markdown-rendering item asks about |
| `android` | API 34 `google_apis` x86_64 emulator, Pixel 7 profile, `en-US`, gesture navigation, animations on |

One locale each, chosen for the property the roster asks about most: German
compound words on the desktop (the identity phrase step and the settings
disclosure row), the stock English keyboard on Android.

## The roster slice

Nine items for `desktop-linux` and thirteen for `android`, in walk order.
`qa/agent-scope.json` holds the curated refs and the SHA-256 of each item's `see`
text. `qa/agent/plan.mjs` resolves them against `scripts/manual-test-roster.mjs`
and refuses a ref whose instruction text changed: an agent must not walk text the
roster no longer says. Re-pinning a changed item is a deliberate edit in the diff.

Editing the roster item text does not silently change what the agent reads. It
fails `node qa/agent/plan.mjs --client <client> --check`, which the `plan` job
runs before anything is built.

## How to dispatch

Actions → **qa-agent** → *Run workflow*:

| Input | Default | Meaning |
|---|---|---|
| `client` | `all` | `all`, `desktop-linux` or `android` |
| `ref` | `develop` | The ref that is built and walked: branch, tag or SHA |
| `model` | `opencode-go/deepseek-v4.1-flash` | `provider/model`, passed to `opencode run --model` |

The run needs one repository secret, `OPENCODE_API_KEY`: an opencode Go key, the
same one the PR reviewer uses. Without it the agent job fails at the first model
call, with the reason in `opencode-stderr.log`.

Jobs: `plan` (validates the refs and runs the lane's own tests) →
`build-desktop` and/or `build-android` → `agent-desktop` and/or `agent-android` →
`report`.

## How to read the report

`qa-summary/summary.md` is on the run page and in the `qa-summary` artifact.
`summary.json` is the same content for a machine.

One table per client, one row per assigned item:

| Status | Meaning |
|---|---|
| `pass` | The agent saw the item's stated pass condition hold. |
| `fail` | The agent saw it not hold, and cited at least one screenshot. |
| `blocked` | It could not reach the state after four different attempts. This is a normal outcome: it marks where the human's walk starts. |
| `stale` | The item's premise is not what the product does now, so there was nothing to walk. The agent names the roster line and what the product does instead. This is a roster defect, not a product one, and it needs no screenshot. |
| `not_run` | No result file. Nobody looked, so it is not a pass. |
| `invalid` | A result file that fails a check: the ref is not the assigned one, the status is not in the enum, the evidence is not screenshot numbers, or a cited screenshot is not on disk. Not counted as a pass. |

The **exit code** is 1 when a non-advisory item is `fail`, `not_run` or
`invalid`, and 0 otherwise. Advisory items (the `core` items, which the human
gate treats as blocking) are reported and never gate this lane; `blocked` never
gates it either, and `stale` does not: a walk whose only non-pass rows are stale
has reported the roster's own drift rather than a ship gate that failed.

Screenshots are in the run artifacts, numbered in the order they were taken; an
item's `evidence` lists the numbers it relies on. A walk spends at most **six
screenshots on any one item**, and `max(120, items x 6)` in total: the 2026-12-03
pilot shared one pool of 70 across 17 items, four items spent a dozen each on one
screen, and the walk never reached its last item. The per-item cap is what stops
one stubborn item from spending the run.

## The crash and accessibility output

On Android, `qa/harness/android/screen.py` prints three logcat buffers since the
previous screenshot: the crash buffer, the error tags, and `RustStdoutStderr`. A
tombstone's header is 9 to 24 lines long, so a fixed head cannot hold what names
a panic. The command therefore prints the first 40 lines, the last 15, **and
every line matching `signal`, `Abort message`, `pid:`, `tid:`, `backtrace` or
`#NN`**, with a counted gap between the pieces and a 160-line cap on the whole
block. It also prints the app's own `crash.log` when the panic hook wrote one:
that file carries `# location: file:line:col`, which no logcat buffer does. The
buffers are cleared afterwards. It also prints the accessibility check when a
screen fails one: a control with no name, a touch target under 48 dp, or a
control laid out wholly below the open keyboard, which cannot be seen or tapped
on the phone.

## The safety contract

- **Synthetic, disposable vault.** Vault name `QA Vault`, password
  `myne-test-1234`. It protects nothing, it is created fresh in every run, and
  the app's data is cleared before the walk (`adb shell pm clear`; a throwaway
  `HOME` and `XDG_*` for the desktop).
- **No sync, no AI, no egress.** No item asks for it, the prompt forbids it, and
  the permission list allows only local shell commands: no `curl`, no `git`, no
  network tool.
- **The agent's writes are confined.** The opencode permission list is a blanket
  deny with four exceptions: read, grep, glob, and `edit` under `qa/results/*`.
  There is no `--auto`. After the child exits, the runner runs
  `git status --porcelain` and fails the job if the walk added anything.
- **The screen-guard patch is test-only.** `qa/patches/test-only-no-screen-guard.patch`
  disables the iOS secure-field splice and Android's `FLAG_SECURE` so a
  screenshot shows the app at all. It is applied by `build-android` in this lane
  and by no release workflow. The APK it produces is a test build that is never
  distributed.
- **No verification is recorded.** The lane has no path to
  `scripts/manual-test-verified.json`; `qa/results/` is gitignored; the report
  states that it verifies nothing.
- **A human still walks the gate.** Every item here is a ship gate in the roster,
  and passing here does not discharge it. The release walk is unchanged.

### The one documented exception: a hosted runner

The roster's "no cloud device farms" rule governs the **human release walk**: a
real vault, real account numbers, nothing leaving the machine. This pre-walk runs
a **synthetic vault** in a **throwaway container** on a GitHub-hosted runner, the
test build is never distributed, and the run records no verdict. The maintainer
approved this narrow exception, and it covers the pre-walk only: the human walk
stays off cloud device farms.

## Files

| Path | What it is |
|---|---|
| `qa/agent-scope.json` | The curated refs, per client, with the pinned `see` hash. |
| `qa/agent/plan.mjs` | Resolves the refs against the roster. `--check` is the gate the `plan` job runs. |
| `qa/agent/run.mjs` | Launches the app, spawns `opencode run`, collects the result files. |
| `qa/agent/report.mjs` | Builds `summary.json` and `summary.md`; sets the exit code. |
| `qa/agent/prompt.md` | The walker prompt, with `{{CLIENT}}`, `{{PLATFORM}}`, `{{ASSIGNMENT}}`, `{{FIXTURE}}` and `{{SCREENSHOT_BUDGET}}`. |
| `qa/agent/desktop-entry.sh`, `qa/agent/android-entry.sh` | What the two agent jobs run once the display or the emulator is up. |
| `qa/patches/test-only-no-screen-guard.patch` | Test-only; applied by `build-android` only. |
| `qa/harness/` | The screenshot and typing drivers, vendored, plus the a11y fixtures. |
| `qa/results/` | Run output. Gitignored; uploaded as an artifact. |

## The vendored harness

`qa/harness/` is a vendored subset of
[`myne-md/mobile-agent-testers`](https://github.com/myne-md/mobile-agent-testers)
at commit `92403feb364cb3a5e6bf6c747bbb210d9394daea`, MIT, licence in
`qa/harness/LICENSE`:

| Upstream | Here | Change |
|---|---|---|
| `scripts/android/screen.py` | `qa/harness/android/screen.py` | `sys.path` insert points at the script's own directory; usage path; the crash block keeps the head, the tail and every line naming a panic, reads the app's own `crash.log` through `run-as`, and reads `RustStdoutStderr` |
| `scripts/android/type.py` | `qa/harness/android/type.py` | usage path |
| `scripts/a11y.py` | `qa/harness/android/a11y.py` | adds the Android IME-occlusion check and its `a11y_test.py` |
| (none) | `qa/harness/android/screen_test.py` | new: the crash-capture fixtures and their assertions |
| `scripts/color_filter.py` | `qa/harness/android/color_filter.py` | none (sits beside `screen.py`) |
| `scripts/desktop/screen.py` | `qa/harness/desktop/screen.py` | usage path and the `results/<persona>` wording |
| `scripts/desktop/type.py` | `qa/harness/desktop/type.py` | usage path |
| `patches/myne-no-screen-guard.patch` | `qa/patches/test-only-no-screen-guard.patch` | renamed only |

Upstream's persona matrix, its Claude Code runner, its iOS and web scripts and
its model plumbing are deliberately not vendored: this lane has one profile per
client and drives opencode directly. The optional upstream replay hooks
(`ECR_ACTION_LOG`, `DESKTOP_ACTION_LOG`) are inert here because the lane sets no
such variable.

## Running it locally

Both commands are safe: they write `qa/results/<client>/assignment.json` and
print the launch and the opencode command without running either.

```bash
node qa/agent/plan.mjs --client desktop-linux --check
node qa/agent/run.mjs --client desktop-linux --app /tmp/Myne.AppImage --dry-run
node qa/agent/run.mjs --client android --app app-debug.apk --dry-run
```

The lane's own end-to-end check is a workflow dispatch after merge. A local
dry-run plus `actionlint` is the honest pre-merge verification: the model, the
emulator and the AppImage are the run's dependencies, and none of them belong in
a pull-request check.
