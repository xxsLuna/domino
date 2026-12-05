#!/usr/bin/env bash
# Release-APK hygiene gate — the second Android half of the log-hygiene pin.
#
# The phone run proved a debug APK carries the Authorization header in its
# call log (Capacitor logs on when FLAG_DEBUGGABLE is set, and a debug build
# always is). The CI job that used to fall back to assembleDebug when signing
# secrets were missing published that debug APK under a release name, so the
# asset a user installed leaked every key to logcat. This gate fails the
# release path the moment the packaged APK is debuggable, so that fallback
# can never silently ship again.
#
# Detection: `aapt dump badging` prints `application-debuggable` exactly when
# android:debuggable is set. The release merged manifest carries no such
# attribute (verified against app-release.apk), so its absence is the pass.
#
# Usage: scripts/assert-apk-not-debuggable.sh <apk>
# Passes with:  "release APK is not debuggable" and exit 0
# Fails with:   a ::error line and exit 1 (or a usage/IO error)
set -euo pipefail

APK="${1:-}"
if [ -z "$APK" ] || [ ! -f "$APK" ]; then
  echo "::error::usage: assert-apk-not-debuggable.sh <apk> (file not found: '$APK')"
  exit 2
fi

SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [ -z "$SDK" ]; then
  echo "::error::ANDROID_HOME is not set; cannot locate aapt to read the APK manifest."
  exit 2
fi
AAPT="$(ls -d "$SDK"/build-tools/*/ 2>/dev/null | sort -V | tail -1)aapt"
if [ ! -x "$AAPT" ]; then
  echo "::error::no aapt found under $SDK/build-tools."
  exit 2
fi

if "$AAPT" dump badging "$APK" 2>/dev/null | grep -q '^application-debuggable'; then
  echo "::error::release APK $APK is debuggable — a debug build was packaged as a release asset, and its logcat carries the Authorization header."
  exit 1
fi
echo "release APK is not debuggable: $APK"
