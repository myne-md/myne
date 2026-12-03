#!/usr/bin/env bash
# The desktop half of the pre-walk lane, run inside
# `xvfb-run -a dbus-run-session --` by .github/workflows/qa-agent.yml.
#
# It starts a window manager (the AppImage's window has to be maximised and
# moved, and there is no compositor in Xvfb), finds the AppImage the build job
# uploaded, and hands both to the runner.
#
# NOT A RELEASE GATE: nothing here writes scripts/manual-test-verified.json, and
# nothing here marks a roster item verified.
set -euo pipefail

MODEL="${MODEL:-opencode-go/deepseek-v4.1-flash}"
APP_DIR="${APP_DIR:-.}"

openbox >/dev/null 2>&1 &
WM_PID=$!

# openbox needs a moment to own the root window: a maximise issued before then
# is silently dropped, and the walker then reads a 1024x768 corner of the app.
for _ in $(seq 1 40); do
  if wmctrl -m >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done
if ! wmctrl -m >/dev/null 2>&1; then
  echo "entry: openbox did not answer wmctrl -m; the window will not be maximised" >&2
fi

APP_IMAGE="${APP_IMAGE:-$(find "$APP_DIR" -maxdepth 2 -name '*.AppImage' -print -quit)}"
if [ -z "$APP_IMAGE" ] || [ ! -f "$APP_IMAGE" ]; then
  echo "entry: no AppImage under $APP_DIR (maxdepth 2). Download the app-desktop artifact first." >&2
  exit 1
fi
chmod +x "$APP_IMAGE"

echo "entry: app $APP_IMAGE"
echo "entry: model $MODEL"
echo "entry: locale ${LANG:-unset}, TESSERACT_LANG ${TESSERACT_LANG:-unset}, DISPLAY ${DISPLAY:-unset}"

set +e
node qa/agent/run.mjs --client desktop-linux --app "$APP_IMAGE" --model "$MODEL"
STATUS=$?
set -e

# The window manager is this script's child; the job's upload steps run after
# it, and a stray openbox keeps the display busy for nothing.
kill "$WM_PID" 2>/dev/null || true
exit "$STATUS"
