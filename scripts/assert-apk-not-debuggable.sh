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
# Fail-closed: a file that is not an APK makes `aapt dump badging` fail, and
# a grep over that empty output finds no `application-debuggable` — the old
# check then "passed" on garbage. So the aapt exit status and the `package:`
# line are checked first as the proof the file is an APK at all, and the
# declared package must be the expected one (default ui.domino.runtime) so a
# wrong-but-valid APK is caught too. Only then is the debuggable flag read.
#
# Usage: scripts/assert-apk-not-debuggable.sh <apk> [expected-package]
#        expected-package defaults to ui.domino.runtime
# Exit codes (pinned by scripts/gates-selftest.sh):
#   0  release APK is not debuggable
#   1  the APK is debuggable (a debug build wearing a release name)
#   2  usage/IO error, or the file is not the APK this gate was pointed at
#      (aapt failed, no package: line, or an unexpected package)
set -euo pipefail

APK="${1:-}"
EXPECTED_PACKAGE="${2:-ui.domino.runtime}"
if [ -z "$APK" ] || [ ! -f "$APK" ]; then
  echo "::error::usage: assert-apk-not-debuggable.sh <apk> [expected-package] (file not found: '$APK')"
  exit 2
fi

SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [ -z "$SDK" ]; then
  echo "::error::ANDROID_HOME is not set; cannot locate aapt to read the APK manifest."
  exit 2
fi
AAPT_DIR="$(ls -d "$SDK"/build-tools/*/ 2>/dev/null | sort -V | tail -1 || true)"
if [ -z "$AAPT_DIR" ]; then
  echo "::error::no build-tools under '$SDK/build-tools' — ANDROID_HOME points somewhere without an aapt."
  exit 2
fi
AAPT="${AAPT_DIR}aapt"
if [ ! -x "$AAPT" ]; then
  echo "::error::no aapt found under $SDK/build-tools."
  exit 2
fi

# Proof of "this is an APK": aapt must succeed, and its badging output must
# carry the `package:` line a real manifest always produces. Either missing
# is a hard fail — a vacuous "not debuggable" on a non-APK proves nothing.
if ! BADGING="$("$AAPT" dump badging "$APK" 2>&1)"; then
  echo "$BADGING"
  echo "::error::aapt dump badging failed on $APK — not an APK (or unreadable), so it cannot be cleared as a release build."
  exit 2
fi
PKG="$(printf '%s\n' "$BADGING" | sed -n "s/^package: name='\([^']*\)'.*/\1/p" | head -1)"
if [ -z "$PKG" ]; then
  echo "::error::aapt badging output for $APK has no package: line — not an APK, so it cannot be cleared as a release build."
  exit 2
fi
if [ "$PKG" != "$EXPECTED_PACKAGE" ]; then
  echo "::error::APK $APK declares package '$PKG', expected '$EXPECTED_PACKAGE' — wrong file reached the release gate."
  exit 2
fi

if printf '%s\n' "$BADGING" | grep -q '^application-debuggable'; then
  echo "::error::release APK $APK is debuggable — a debug build was packaged as a release asset, and its logcat carries the Authorization header."
  exit 1
fi
echo "release APK is not debuggable: $APK (aapt parsed=ok debuggable=no pkg=$PKG)"
