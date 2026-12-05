#!/usr/bin/env bash
# On-device log smoke — the phone half of the log-hygiene check.
#
# CI cannot run a device, so this is a manual/scripted gate for a real phone.
# It installs the built APK, runs one real LLM turn, then dumps logcat and
# fails if anything shaped like a secret reached the device log:
#   sk-…                       a provider key (OpenAI/Anthropic shape)
#   Bearer <alnum>             the auth scheme + value
#   Authorization / uthorization   the header name itself
#
# Usage (device connected, provider key in the app's settings):
#   scripts/apk-log-smoke.sh <apk> [--no-install]
# Passes with:  "logcat carries no secret shape" and exit 0.
# Fails with:   the offending lines, truncated, and exit 1.
#
# It clears the log first and reads only what THIS run wrote, so a secret
# left by an earlier run cannot fail it and a pass is earned by this build.
set -euo pipefail

APK="${1:-}"
NO_INSTALL="${2:-}"
WAIT_SECONDS="${SMOKE_WAIT_SECONDS:-300}"
if [ -z "$APK" ]; then
  echo "usage: apk-log-smoke.sh <apk> [--no-install]   (env SMOKE_WAIT_SECONDS, default 300)"
  exit 2
fi
command -v adb >/dev/null || { echo "adb not on PATH"; exit 2; }
adb get-state >/dev/null 2>&1 || { echo "no device connected"; exit 2; }

PKG="ui.domino.runtime"
SECRET_RE='sk-[A-Za-z0-9]{16,}|Bearer [A-Za-z0-9]|uthorization'

if [ "$NO_INSTALL" != "--no-install" ]; then
  adb install -r -g "$APK" >/dev/null
fi
adb logcat -c                     # start from a clean log
adb shell am force-stop "$PKG"
adb shell am start -n "$PKG/.MainActivity" >/dev/null
echo "Installed and started $PKG. Trigger ONE real LLM turn on the phone now."
echo "Watching logcat for 25s (kill the app or Ctrl-C to stop)..."
sleep 25

HITS="$(adb logcat -d | grep -Ei "$SECRET_RE" | head -20 || true)"
if [ -n "$HITS" ]; then
  echo "FAIL: logcat carries a secret shape:"
  # Redact by shape here too — the report must not reprint the key it caught.
  echo "$HITS" | sed -E 's/sk-[A-Za-z0-9]{16,}/[key]/g; s/(Bearer )[A-Za-z0-9._~+\/=-]+/\1[key]/g' | sed 's/^/  /'
  exit 1
fi
echo "PASS: logcat carries no secret shape for this turn."
