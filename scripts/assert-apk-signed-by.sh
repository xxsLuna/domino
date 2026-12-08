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
#   0  signed with the expected certificate and carries a verifying v1 signature
#   1  apksigner could not verify, the digest could not be extracted, the
#      digest does not match the expected one, the APK carries no v1
#      signature (META-INF/CERT.SF), or that v1 signature fails verification
#      (see the v1 gate below)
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
  APKSIGNER="$(ls -d "$SDK"/build-tools/*/ 2>/dev/null | sort -V | tail -1)apksigner"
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

# v1 (JAR) signature presence and validity. apksigner verifies whatever
# scheme is there, so a v2+-only APK passes every check above. The updater's
# API<28 branch learns a candidate's signers from GET_SIGNATURES
# (signerFlag() in DominoInstallPlugin, documented there as the META-INF
# path): keeping the shipped APK v1-shaped makes that read find the domino
# certificate on every 24-27 device, stock or vendor — a v2+-only release
# risks reading UNSIGNED on vendor builds whose pre-P archive parsing never
# consults the signing block (stock AOSP 24/26 does; SignerCompatTest
# measures it). AGP defaults v1 off at minSdk 24+, so without enableV1Signing
# this is exactly the APK that would silently ship. The listing is captured,
# not piped into `grep -q`: under pipefail a matching grep would exit early,
# SIGPIPE unzip, and fail the pipeline on a passing APK. Failure prints the
# reason and what META-INF actually carries.
if ! ENTRIES="$(unzip -l "$APK" 2>&1)"; then
  echo "::error::release APK $APK cannot be listed with unzip — not a readable zip archive, so its v1 signature cannot be asserted."
  printf '%s\n' "$ENTRIES"
  exit 1
fi
if ! printf '%s\n' "$ENTRIES" | grep -q 'META-INF/CERT.SF'; then
  echo "::error::release APK $APK carries no v1 signature (META-INF/CERT.SF missing): the API 24-27 GET_SIGNATURES fallback reads v1-shaped archives and a v2+-only APK risks reading UNSIGNED on devices without signing-block parsing there — breaking the update path. Check enableV1Signing in android/app/build.gradle."
  echo "META-INF entries in the archive:"
  printf '%s\n' "$ENTRIES" | grep 'META-INF' || echo "  (none — v2+-only archive)"
  exit 1
fi
echo "release APK carries a v1 signature (META-INF/CERT.SF present)"

# The block must also verify, the way a pre-N device consumes it: pinning the
# scheme requirement to API 21-23 (where v1 is the only scheme on offer)
# forces apksigner to validate META-INF itself, so a corrupt or forged v1
# block fails here instead of mid-update on a phone. apksigner's "not
# protected by signature" warnings — entries added after JAR signing, normal
# on release builds — stay green; only a non-zero exit is a failure.
if ! V1="$("$APKSIGNER" verify --min-sdk-version 21 --max-sdk-version 23 "$APK" 2>&1)"; then
  echo "$V1"
  echo "::error::release APK $APK carries a v1 signature that does not verify (apksigner at API 21-23): API 24-27 GET_SIGNATURES readers consume that META-INF block, so the update path would break exactly where the v1 block exists to protect it. Check enableV1Signing in android/app/build.gradle."
  exit 1
fi
echo "release APK v1 signature verifies (apksigner --min-sdk-version 21 --max-sdk-version 23)"
echo "release APK is signed with the expected certificate: $APK"
