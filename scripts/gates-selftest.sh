#!/usr/bin/env bash
# Gates self-test — automated negative proofs for the release gates, so a
# fix-open regression fails CI instead of silently clearing a garbage APK.
# No device and no network: committed fixtures (scripts/fixtures/), stubbed
# apksigner (APKSIGNER_BIN seam), and the device-free parts of the on-device
# smoke sourced as a library (APK_LOG_SMOKE_LIB=1). Chosen over a vitest so
# the gates keep being tested as the bash programs CI actually runs.
#
# Usage: bash scripts/gates-selftest.sh
#   env SELFTEST_REQUIRE_SDK=1  treat a missing aapt as a failure (CI does;
#                               ubuntu-latest ships the Android SDK)
# Prints one line per case (PASS/FAIL/SKIP <name>), a summary, and exits 1
# when any case regressed.
set -uo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)"

FIX="scripts/fixtures"
GATE_DEBUG="scripts/assert-apk-not-debuggable.sh"
GATE_SIGN="scripts/assert-apk-signed-by.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
PASSED=0
FAILED=0
SKIPPED=0

# expect_exit <name> <want-exit> <cmd...> — run the command, require the code.
expect_exit() {
  local name="$1" want="$2" out code
  shift 2
  out="$("$@" 2>&1)"
  code=$?
  if [ "$code" = "$want" ]; then
    echo "PASS $name (exit $code)"
    PASSED=$((PASSED + 1))
  else
    echo "FAIL $name: exit $code want $want"
    printf '%s\n' "$out" | sed 's/^/      | /'
    FAILED=$((FAILED + 1))
  fi
}

# expect_true/expect_false <name> <desc> <cmd...> — judgement helpers.
expect_true() {
  local name="$1" desc="$2"
  shift 2
  if "$@" >/dev/null 2>&1; then
    echo "PASS $name ($desc)"
    PASSED=$((PASSED + 1))
  else
    echo "FAIL $name: $desc"
    FAILED=$((FAILED + 1))
  fi
}
expect_false() {
  local name="$1" desc="$2"
  shift 2
  if "$@" >/dev/null 2>&1; then
    echo "FAIL $name: $desc"
    FAILED=$((FAILED + 1))
  else
    echo "PASS $name ($desc)"
    PASSED=$((PASSED + 1))
  fi
}
expect_eq() { # expect_eq <name> <want> <got>
  if [ "$2" = "$3" ]; then
    echo "PASS $1 ($3)"
    PASSED=$((PASSED + 1))
  else
    echo "FAIL $1: got '$3' want '$2'"
    FAILED=$((FAILED + 1))
  fi
}

# ---------------------------------------------------------------------------
# Gate 1: assert-apk-not-debuggable.sh (needs aapt; usage errors do not)
# ---------------------------------------------------------------------------
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
HAVE_AAPT=0
if [ -n "$SDK" ]; then
  AAPT_CANDIDATE="$(ls -d "$SDK"/build-tools/*/ 2>/dev/null | sort -V | tail -1)aapt"
  [ -x "$AAPT_CANDIDATE" ] && HAVE_AAPT=1
fi
if [ "$HAVE_AAPT" = "1" ]; then
  expect_exit gate1.not-an-apk-text-exits-2 2 bash "$GATE_DEBUG" "$FIX/not-an-apk.txt"
  expect_exit gate1.debuggable-apk-exits-1 1 bash "$GATE_DEBUG" "$FIX/debuggable.apk"
  expect_exit gate1.wrong-package-exits-2 2 bash "$GATE_DEBUG" "$FIX/wrong-package.apk"
  expect_exit gate1.expected-package-arg-mismatch-exits-2 2 bash "$GATE_DEBUG" "$FIX/release-shape.apk" com.example.wrong
  expect_exit gate1.release-shape-passes-0 0 bash "$GATE_DEBUG" "$FIX/release-shape.apk"
else
  for c in not-an-apk-text-exits-2 debuggable-apk-exits-1 wrong-package-exits-2 expected-package-arg-mismatch-exits-2 release-shape-passes-0; do
    echo "SKIP gate1.$c (needs aapt: no SDK under ANDROID_HOME/ANDROID_SDK_ROOT)"
    SKIPPED=$((SKIPPED + 1))
  done
fi
expect_exit gate1.no-argument-exits-2 2 bash "$GATE_DEBUG"
expect_exit gate1.missing-file-exits-2 2 bash "$GATE_DEBUG" "$FIX/no-such-file.apk"

# ---------------------------------------------------------------------------
# Gate 2: assert-apk-signed-by.sh (apksigner stubbed: no SDK needed)
# ---------------------------------------------------------------------------
STUB_DIGEST="aa11bb22cc33dd44ee55ff6600112233aa11bb22cc33dd44ee55ff6600112233"
{
  echo '#!/usr/bin/env bash'
  echo 'echo "Verifies"'
  echo "echo \"Signer #1 certificate SHA-256 digest: $STUB_DIGEST\""
} > "$TMP/apksigner-ok"
{
  echo '#!/usr/bin/env bash'
  echo 'echo "Verifies"'
  echo "echo \"Signer #1 certificate SHA-256 digest: bb22cc33dd44ee55ff6600112233aa11bb22cc33dd44ee55ff6600112233\""
} > "$TMP/apksigner-wrong"
{
  echo '#!/usr/bin/env bash'
  echo 'echo "Verifies"'
} > "$TMP/apksigner-nodigest"
{
  echo '#!/usr/bin/env bash'
  echo 'echo "DOES NOT VERIFY" >&2'
  echo 'exit 1'
} > "$TMP/apksigner-fail"
# Passes the --print-certs call, fails any --min-sdk-version verify: the
# v1-validity leg of the gate must turn a corrupt/forged v1 block into exit 1.
{
  echo '#!/usr/bin/env bash'
  echo 'case "$*" in'
  echo '  *--min-sdk-version*) echo "DOES NOT VERIFY" >&2; exit 1;;'
  echo 'esac'
  echo 'echo "Verifies"'
  echo "echo \"Signer #1 certificate SHA-256 digest: $STUB_DIGEST\""
} > "$TMP/apksigner-v1broken"
chmod +x "$TMP"/apksigner-ok "$TMP"/apksigner-wrong "$TMP"/apksigner-nodigest "$TMP"/apksigner-fail "$TMP"/apksigner-v1broken

expect_exit gate2.cert-unset-exits-2 2 env -u ANDROID_CERT_SHA256 bash "$GATE_SIGN" "$FIX/release-shape.apk"
env -u ANDROID_CERT_SHA256 bash "$GATE_SIGN" "$FIX/release-shape.apk" > "$TMP/unset.out" 2>&1 || true
expect_true gate2.cert-unset-has-clear-error "clear ::error naming ANDROID_CERT_SHA256" grep -qF '::error::ANDROID_CERT_SHA256 is not set' "$TMP/unset.out"
expect_exit gate2.cert-empty-exits-2 2 env ANDROID_CERT_SHA256= bash "$GATE_SIGN" "$FIX/release-shape.apk"
expect_exit gate2.apksigner-verify-fails-exits-1 1 env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/apksigner-fail" bash "$GATE_SIGN" "$FIX/release-shape.apk"
expect_exit gate2.digest-extraction-fails-exits-1 1 env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/apksigner-nodigest" bash "$GATE_SIGN" "$FIX/release-shape.apk"
expect_exit gate2.digest-mismatch-exits-1 1 env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/apksigner-wrong" bash "$GATE_SIGN" "$FIX/release-shape.apk"
expect_exit gate2.cert-match-passes-0 0 env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/apksigner-ok" bash "$GATE_SIGN" "$FIX/release-shape.apk"
expect_exit gate2.apksigner-missing-exits-2 2 env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/no-such-apksigner" bash "$GATE_SIGN" "$FIX/release-shape.apk"
# A v2+-only archive (no META-INF/CERT.SF) clears the stubbed digest checks
# and must still exit 1 — API 24-27 devices read the certificate through
# GET_SIGNATURES from META-INF only, so that APK would ship and then read as
# UNSIGNED on the update path. The failure must name the missing entry.
expect_exit gate2.v1-entry-missing-exits-1 1 env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/apksigner-ok" bash "$GATE_SIGN" "$FIX/v1-missing.apk"
env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/apksigner-ok" bash "$GATE_SIGN" "$FIX/v1-missing.apk" > "$TMP/nov1.out" 2>&1 || true
expect_true gate2.v1-entry-missing-names-the-reason "clear ::error naming META-INF/CERT.SF" grep -qF 'META-INF/CERT.SF' "$TMP/nov1.out"
# A present-but-invalid v1 block (validity verify fails) must exit 1 with a
# reason too — presence alone is not enough for a pre-N device.
expect_exit gate2.v1-signature-invalid-exits-1 1 env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/apksigner-v1broken" bash "$GATE_SIGN" "$FIX/release-shape.apk"
env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/apksigner-v1broken" bash "$GATE_SIGN" "$FIX/release-shape.apk" > "$TMP/v1invalid.out" 2>&1 || true
expect_true gate2.v1-signature-invalid-names-the-reason "clear ::error naming the v1 verification" grep -qF 'v1 signature that does not verify' "$TMP/v1invalid.out"

# ---------------------------------------------------------------------------
# apk-log-smoke.sh: masking + control judgement, tested directly (no device)
# ---------------------------------------------------------------------------
APK_LOG_SMOKE_LIB=1 . scripts/apk-log-smoke.sh

# Fixture keys are obvious sentinels (sk-testEXAMPLE… / gho_testEXAMPLE…), so
# secret scanning does not flag them; they keep the sk-/gho_ prefix plus an
# unbroken alphanumeric run behind it because that is exactly what SECRET_RE
# in apk-log-smoke.sh matches — an extra hyphen would silently drop hits.
LEAKY_LOG="$(printf '%s\n' \
  '01-01 00:00:01.000 1234 1235 I OkHttp: --> POST /v1/messages Authorization: Basic dXNlcjpwYXNzd29yZA==' \
  '01-01 00:00:02.000 1234 1235 I OkHttp: x-api-key: sk-testEXAMPLEselftestkey01' \
  '01-01 00:00:03.000 1234 1235 I OkHttp: Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.Zm9vYmFyYmF6c2VsZg' \
  '01-01 00:00:04.000 1234 1235 I gh: upload token=gho_testEXAMPLEselftest0123 accepted' \
  '01-01 00:00:05.000 1234 1235 I app: using sk-testEXAMPLEproviderkey0123 for the turn' \
  '01-01 00:00:06.000 1234 1235 I app: jwt segment eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 seen in cache' \
  '01-01 00:00:07.000 1234 1235 I OkHttp: missing uthorization header on response')"
CLEAN_LOG="$(printf '%s\n' \
  '01-01 00:00:01.000 1234 1235 I app: turn complete, 42 tokens, model claude' \
  '01-01 00:00:02.000 1234 1235 I Capacitor: bridged activity')"

ct_leaky() { printf '%s\n' "$LEAKY_LOG" | control_tripped; }
ct_clean() { printf '%s\n' "$CLEAN_LOG" | control_tripped; }
expect_true smoke.judgement-trips-on-leak-log "positive control trips on the leaky fixture" ct_leaky
expect_false smoke.judgement-quiet-on-clean-log "clean fixture carries no secret shape" ct_clean

printf '%s\n' "$LEAKY_LOG" | scan_log > "$TMP/hits.txt"
printf '%s\n' "$LEAKY_LOG" | scan_log | redact_report > "$TMP/report.txt"
expect_eq smoke.scan-finds-all-secret-shapes 7 "$(grep -c '' "$TMP/hits.txt" || true)"
expect_eq smoke.report-one-redacted-line-per-hit 7 "$(grep -c '\[REDACTED\]' "$TMP/report.txt" || true)"
expect_true smoke.tag-x-api-key "x-api-key line tagged by shape" grep -qF '[shape:x-api-key]' "$TMP/report.txt"
expect_true smoke.tag-auth-scheme "Basic/Bearer lines tagged by shape" grep -qF '[shape:auth-scheme]' "$TMP/report.txt"
expect_true smoke.tag-jwt "bare JWT tagged by shape" grep -qF '[shape:jwt]' "$TMP/report.txt"
expect_true smoke.tag-key-prefix "sk-/gho_ key prefixes tagged by shape" grep -qF '[shape:key-prefix]' "$TMP/report.txt"
expect_true smoke.tag-header-name "header name alone tagged by shape" grep -qF '[shape:header-name]' "$TMP/report.txt"
expect_false smoke.mask-basic-value "no Authorization Basic value reprinted" grep -qF 'dXNlcjpwYXNzd29yZA==' "$TMP/report.txt"
expect_false smoke.mask-xapikey-value "no x-api-key value reprinted" grep -qF 'sk-testEXAMPLEselftestkey01' "$TMP/report.txt"
expect_false smoke.mask-jwt-value "no JWT reprinted" grep -qF 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' "$TMP/report.txt"
expect_false smoke.mask-gho-value "no gho_ token reprinted" grep -qF 'gho_testEXAMPLEselftest0123' "$TMP/report.txt"
expect_false smoke.mask-provider-key "no provider key reprinted" grep -qF 'sk-testEXAMPLEproviderkey0123' "$TMP/report.txt"

# Positive-control semantics, device-free: the debug apk MUST fail the
# debuggable gate with exactly exit 1 — that pairing is what --control
# requires before a release PASS means anything (assert_control_apk is the
# same function the script itself calls).
ac_debug() { assert_control_apk "$FIX/debuggable.apk"; }
ac_release() { assert_control_apk "$FIX/release-shape.apk"; }
ac_text() { assert_control_apk "$FIX/not-an-apk.txt"; }
if [ "$HAVE_AAPT" = "1" ]; then
  expect_true smoke.control-accepts-debuggable-apk "debug apk fails the debuggable gate, so it can serve as the control" ac_debug
  expect_false smoke.control-rejects-release-apk "release-shape apk passes the debuggable gate, so it cannot serve as the control" ac_release
  expect_false smoke.control-rejects-non-apk "a text file cannot serve as the control" ac_text
else
  for c in control-accepts-debuggable-apk control-rejects-release-apk control-rejects-non-apk; do
    echo "SKIP smoke.$c (needs aapt: no SDK under ANDROID_HOME/ANDROID_SDK_ROOT)"
    SKIPPED=$((SKIPPED + 1))
  done
fi

# ---------------------------------------------------------------------------
echo "gates-selftest: $PASSED passed, $SKIPPED skipped, $FAILED failed"
if [ "$SKIPPED" != 0 ] && [ "${SELFTEST_REQUIRE_SDK:-0}" = "1" ]; then
  echo "::error::$SKIPPED cases were skipped but SELFTEST_REQUIRE_SDK=1: no aapt under ANDROID_HOME='$SDK'"
  FAILED=$((FAILED + 1))
fi
[ "$FAILED" = 0 ] || exit 1
