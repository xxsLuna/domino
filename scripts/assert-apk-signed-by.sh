#!/usr/bin/env bash
# Release-signing gate — proves the packaged APK was signed with the domino
# release key, i.e. that its signing certificate digests to the expected
# SHA-256 (job env ANDROID_CERT_SHA256: a public certificate digest, not a
# secret, so it lives inline in the workflow). Extracted from build.yml so
# the failure paths are testable: a bare $ANDROID_CERT_SHA256 reference died
# as an unbound variable when the env was missing, and an empty one would
# have compared vacuously.
#
# Usage: scripts/assert-apk-signed-by.sh <apk>
#        env ANDROID_CERT_SHA256   expected certificate SHA-256 (required)
#        env APKSIGNER_BIN         apksigner override (test seam; the SDK
#                                  lookup is skipped when it is set)
# Exit codes (pinned by scripts/gates-selftest.sh):
#   0  signed with the expected certificate
#   1  apksigner could not verify, the digest could not be extracted, or the
#      digest does not match the expected one
#   2  usage/IO error: ANDROID_CERT_SHA256 unset or empty, the APK is
#      missing, or neither APKSIGNER_BIN nor the SDK provides apksigner
set -euo pipefail

APK="${1:-}"
if [ -z "$APK" ] || [ ! -f "$APK" ]; then
  echo "::error::usage: assert-apk-signed-by.sh <apk> (file not found: '$APK')"
  exit 2
fi

# Read the expected digest via :- so an unset value fails here, with this
# message and code, instead of the shell dying on an unbound variable or an
# empty string matching an empty digest.
EXPECTED_CERT="${ANDROID_CERT_SHA256:-}"
if [ -z "$EXPECTED_CERT" ]; then
  echo "::error::ANDROID_CERT_SHA256 is not set — cannot verify the release signing certificate"
  exit 2
fi

if [ -n "${APKSIGNER_BIN:-}" ]; then
  APKSIGNER="$APKSIGNER_BIN"
else
  SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
  if [ -z "$SDK" ]; then
    echo "::error::ANDROID_HOME is not set and APKSIGNER_BIN is empty; cannot locate apksigner."
    exit 2
  fi
  BT_DIR="$(ls -d "$SDK"/build-tools/*/ 2>/dev/null | sort -V | tail -1 || true)"
  if [ -z "$BT_DIR" ]; then
    echo "::error::no build-tools under '$SDK/build-tools' — ANDROID_HOME points somewhere without an apksigner."
    exit 2
  fi
  APKSIGNER="${BT_DIR}apksigner"
fi
if [ ! -x "$APKSIGNER" ]; then
  echo "::error::apksigner not found or not executable: '$APKSIGNER'"
  exit 2
fi

if ! CERTS="$("$APKSIGNER" verify --print-certs "$APK" 2>&1)"; then
  echo "$CERTS"
  echo "::error::apksigner could not verify the release APK"
  exit 1
fi
echo "$CERTS"
# "Signer #1 certificate SHA-256 digest: …" or "V2 Signer: certificate SHA-256 digest: …"
DIGEST=$(echo "$CERTS" | grep -m1 -oE 'certificate SHA-256 digest: [0-9a-f]+' | awk '{print $NF}')
if [ -z "$DIGEST" ]; then
  echo "::error::apksigner reported no certificate SHA-256 digest for $APK — cannot verify the release signing certificate"
  exit 1
fi
echo "APK signing certificate SHA-256: $DIGEST"
if [ "$DIGEST" != "$EXPECTED_CERT" ]; then
  echo "::error::release APK is not signed with the domino release key"
  exit 1
fi
echo "release APK is signed with the expected certificate: $APK"
