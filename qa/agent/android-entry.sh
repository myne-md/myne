#!/usr/bin/env bash
# The Android half of the pre-walk lane, run as the `script:` of
# reactivecircus/android-emulator-runner in .github/workflows/qa-agent.yml.
#
# The emulator is already booted by the action, so this only locates the APK the
# build job uploaded and hands it to the runner, which installs it, clears the
# app's data and launches the launcher activity.
#
# NOT A RELEASE GATE: nothing here writes scripts/manual-test-verified.json, and
# nothing here marks a roster item verified.
set -euo pipefail

MODEL="${MODEL:-opencode-go/deepseek-v4.1-flash}"
APP_DIR="${APP_DIR:-.}"

APK="${APK:-$(find "$APP_DIR" -maxdepth 2 -name '*.apk' -print -quit)}"
if [ -z "$APK" ] || [ ! -f "$APK" ]; then
  echo "entry: no APK under $APP_DIR (maxdepth 2). Download the app-android artifact first." >&2
  exit 1
fi

echo "entry: apk $APK"
echo "entry: model $MODEL"
adb devices

node qa/agent/run.mjs --client android --app "$APK" --model "$MODEL"
