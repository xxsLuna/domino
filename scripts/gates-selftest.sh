#!/usr/bin/env bash
# Gates self-test — automated negative proofs for the release gates, so a
# fix-open regression fails CI instead of silently clearing a garbage APK.
# No device and no network: committed fixtures (scripts/fixtures/), stubbed
# adb/apksigner/node/sleep/gh, and steps lifted out of build.yml. Chosen
# over a vitest so the gates keep being tested as the bash programs CI
# actually runs.
#
# Usage: bash scripts/gates-selftest.sh
#   env SELFTEST_REQUIRE_SDK=1  treat a missing aapt as a failure (CI does;
#                               ubuntu-latest ships the Android SDK)
# Prints one line per case (PASS/FAIL/SKIP <name>), a summary, and exits 1
# when any case regressed.
#
# Row map to the reviewer's frozen runner
# (/Users/nfun/.orca/bots/security-check/fixtures/run-acceptance.sh):
#   1.1  gate1.not-an-apk-text-exits-2
#   1.2  gate1.release-shape-passes-0 (+ gate1.pass-line-names-verification)
#   1.3  gate1.debuggable-apk-exits-1
#   1.4  gate1.truncated-apk-exits-2
#   1.5  gate1.no-sdk-dir-exits-2                    (manual row there)
#   1.6  gate1.fake-sdk-exits-2 + gate1.fake-sdk-stderr-preserved
#   1.7  gate1.no-argument-exits-2                   (manual row there)
#   1.8  gate1.wrong-package-exits-2
#   2.1  smoke-cli.wait-honours-smoke-wait-seconds (env 2s, real sleep,
#        elapsed must land under 10s — the old hard-coded sleep 25 cannot)
#   2.4  smoke-cli.clean-release-passes-0 (+ control=absent record)
#   2.5  smoke-cli.debug-apk-refused-before-install-2
#   2.6  smoke-cli.secret-log-fails-1 (real log file through the script)
#   2.6b smoke-cli.no-secret-values-in-report (+ the sourced unit-level
#        smoke.mask-* rows)
#   2.7  smoke-cli.control-trips-release-passes-0 (+ control=detected)
#   2.8  smoke-cli.control-must-be-debuggable-2 (+ the sourced
#        smoke.control-* rows at function level)
#   3.1  step.cert-unset-exits-2 (full Build APK step lifted from build.yml;
#        gate2.cert-unset-* covers the script alone)
#   3.2  step.cert-empty-exits-2 (gate2.cert-empty-exits-2 at script level)
#   3.3  step.cert-match-passes-0 (gate2.cert-match-passes-0 at script level)
#   3.4  step.digest-mismatch-exits-1 (gate2.digest-mismatch-exits-1)
#   3.5  step.no-keystore-refused-exits-1
#   4.1  guard.empty-dist-release-exits-1 (+ names-the-error, created-no-release)
#   4.2  guard.six-assets-pass-0 (+ prints-count, created-draft)
#   4.3  guard.fifth-asset-missing-exits-1
#   extra  gate2.digest-extraction-fails-exits-1, gate2.apksigner-verify-fails-exits-1,
#          gate2.apksigner-missing-exits-2 (beyond the frozen rows)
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

SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
HAVE_AAPT=0
if [ -n "$SDK" ]; then
  AAPT_CANDIDATE="$(ls -d "$SDK"/build-tools/*/ 2>/dev/null | sort -V | tail -1)aapt"
  [ -x "$AAPT_CANDIDATE" ] && HAVE_AAPT=1
fi

# ---------------------------------------------------------------------------
# Gate 1: assert-apk-not-debuggable.sh
# ---------------------------------------------------------------------------
echo "--- assert-apk-not-debuggable.sh (rows 1.1-1.8) ---"
# Rows that need no machine SDK: usage errors and the fake SDK fixture.
expect_exit gate1.no-argument-exits-2 2 bash "$GATE_DEBUG"
expect_exit gate1.missing-file-exits-2 2 bash "$GATE_DEBUG" "$FIX/no-such-file.apk"
expect_exit gate1.no-sdk-dir-exits-2 2 env ANDROID_HOME=/nonexistent ANDROID_SDK_ROOT= bash "$GATE_DEBUG" "$FIX/release-shape.apk"
env ANDROID_HOME=/nonexistent ANDROID_SDK_ROOT= bash "$GATE_DEBUG" "$FIX/release-shape.apk" > "$TMP/nosdk.out" 2>&1 || true
expect_true gate1.no-sdk-dir-names-android-home "::error names ANDROID_HOME instead of a silent strict-mode death" grep -qF 'ANDROID_HOME' "$TMP/nosdk.out"
expect_exit gate1.fake-sdk-exits-2 2 env ANDROID_HOME="$PWD/$FIX/sdk-fail" ANDROID_SDK_ROOT= bash "$GATE_DEBUG" "$FIX/release-shape.apk"
env ANDROID_HOME="$PWD/$FIX/sdk-fail" ANDROID_SDK_ROOT= bash "$GATE_DEBUG" "$FIX/release-shape.apk" > "$TMP/fakesdk.out" 2>&1 || true
expect_true gate1.fake-sdk-stderr-preserved "the fake aapt's stderr line surfaces in the gate output" grep -qF 'aapt: error: failed to open test.apk' "$TMP/fakesdk.out"

if [ "$HAVE_AAPT" = "1" ]; then
  expect_exit gate1.not-an-apk-text-exits-2 2 bash "$GATE_DEBUG" "$FIX/not-an-apk.txt"
  expect_exit gate1.debuggable-apk-exits-1 1 bash "$GATE_DEBUG" "$FIX/debuggable.apk"
  expect_exit gate1.wrong-package-exits-2 2 bash "$GATE_DEBUG" "$FIX/wrong-package.apk"
  expect_exit gate1.expected-package-arg-mismatch-exits-2 2 bash "$GATE_DEBUG" "$FIX/release-shape.apk" com.example.wrong
  expect_exit gate1.truncated-apk-exits-2 2 bash "$GATE_DEBUG" "$FIX/truncated.apk"
  expect_exit gate1.release-shape-passes-0 0 bash "$GATE_DEBUG" "$FIX/release-shape.apk"
  bash "$GATE_DEBUG" "$FIX/release-shape.apk" > "$TMP/passline.out" 2>&1 || true
  expect_true gate1.pass-line-names-verification "PASS line states aapt parsed=ok debuggable=no pkg=ui.domino.runtime" grep -qF 'aapt parsed=ok debuggable=no pkg=ui.domino.runtime' "$TMP/passline.out"
else
  for c in not-an-apk-text-exits-2 debuggable-apk-exits-1 wrong-package-exits-2 expected-package-arg-mismatch-exits-2 truncated-apk-exits-2 release-shape-passes-0 pass-line-names-verification; do
    echo "SKIP gate1.$c (needs aapt: no SDK under ANDROID_HOME/ANDROID_SDK_ROOT)"
    SKIPPED=$((SKIPPED + 1))
  done
fi

# ---------------------------------------------------------------------------
# Gate 2 (script level): assert-apk-signed-by.sh (stubbed apksigner, no SDK)
# ---------------------------------------------------------------------------
echo "--- assert-apk-signed-by.sh (script level for rows 3.1-3.4) ---"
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
chmod +x "$TMP"/apksigner-ok "$TMP"/apksigner-wrong "$TMP"/apksigner-nodigest "$TMP"/apksigner-fail

expect_exit gate2.cert-unset-exits-2 2 env -u ANDROID_CERT_SHA256 bash "$GATE_SIGN" "$FIX/release-shape.apk"
env -u ANDROID_CERT_SHA256 bash "$GATE_SIGN" "$FIX/release-shape.apk" > "$TMP/unset.out" 2>&1 || true
expect_true gate2.cert-unset-has-clear-error "clear ::error naming ANDROID_CERT_SHA256" grep -qF '::error::ANDROID_CERT_SHA256 is not set' "$TMP/unset.out"
expect_exit gate2.cert-empty-exits-2 2 env ANDROID_CERT_SHA256= bash "$GATE_SIGN" "$FIX/release-shape.apk"
expect_exit gate2.apksigner-verify-fails-exits-1 1 env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/apksigner-fail" bash "$GATE_SIGN" "$FIX/release-shape.apk"
expect_exit gate2.digest-extraction-fails-exits-1 1 env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/apksigner-nodigest" bash "$GATE_SIGN" "$FIX/release-shape.apk"
expect_exit gate2.digest-mismatch-exits-1 1 env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/apksigner-wrong" bash "$GATE_SIGN" "$FIX/release-shape.apk"
expect_exit gate2.cert-match-passes-0 0 env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/apksigner-ok" bash "$GATE_SIGN" "$FIX/release-shape.apk"
expect_exit gate2.apksigner-missing-exits-2 2 env ANDROID_CERT_SHA256="$STUB_DIGEST" APKSIGNER_BIN="$TMP/no-such-apksigner" bash "$GATE_SIGN" "$FIX/release-shape.apk"

# ---------------------------------------------------------------------------
# apk-log-smoke.sh unit level: masking + judgements, sourced as a library
# ---------------------------------------------------------------------------
echo "--- apk-log-smoke.sh unit level (masks the values behind rows 2.6/2.6b) ---"
APK_LOG_SMOKE_LIB=1 . scripts/apk-log-smoke.sh

LEAKY_LOG="$(printf '%s\n' \
  '01-01 00:00:01.000 1234 1235 I OkHttp: --> POST /v1/messages Authorization: Basic dXNlcjpwYXNzd29yZA==' \
  '01-01 00:00:02.000 1234 1235 I OkHttp: x-api-key: sk-selftestkey0123456789' \
  '01-01 00:00:03.000 1234 1235 I OkHttp: Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.Zm9vYmFyYmF6c2VsZg' \
  '01-01 00:00:04.000 1234 1235 I gh: upload token=gho_1234567890AbCdEfGhIjKl accepted' \
  '01-01 00:00:05.000 1234 1235 I app: using sk-selftestproviderkey0123 for the turn' \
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
expect_false smoke.mask-xapikey-value "no x-api-key value reprinted" grep -qF 'sk-selftestkey0123456789' "$TMP/report.txt"
expect_false smoke.mask-jwt-value "no JWT reprinted" grep -qF 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' "$TMP/report.txt"
expect_false smoke.mask-gho-value "no gho_ token reprinted" grep -qF 'gho_1234567890AbCdEfGhIjKl' "$TMP/report.txt"
expect_false smoke.mask-provider-key "no provider key reprinted" grep -qF 'sk-selftestproviderkey0123' "$TMP/report.txt"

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
# apk-log-smoke.sh CLI level with the stub adb (rows 2.4-2.8): the script's
# real grep/masking/refusal code runs; only the device is faked.
# ---------------------------------------------------------------------------
echo "--- apk-log-smoke.sh CLI with stub adb (rows 2.4-2.8) ---"
mkdir -p "$TMP/bin" "$TMP/stubs"
cat > "$TMP/bin/adb" <<'EOF'
#!/usr/bin/env bash
# Offline stand-in for adb: logcat -d alternates $FIXTURE_LOGCAT (first dump)
# and $FIXTURE_LOGCAT2 (second); every call is recorded so rows can prove
# what ran before what.
STATE="${FIXTURE_STATE:-/tmp/domino-adb-stub.state}"
[ -n "${ADB_LOG:-}" ] && printf '%s\n' "$*" >> "$ADB_LOG"
case "$1" in
  logcat)
    case "$2" in
      -d)
        n=0; [ -f "$STATE" ] && n=$(cat "$STATE" 2>/dev/null || echo 0)
        echo $((n + 1)) > "$STATE"
        if [ "$n" = "0" ]; then cat "${FIXTURE_LOGCAT:-/dev/null}"; else cat "${FIXTURE_LOGCAT2:-/dev/null}"; fi
        exit 0 ;;
      *) exit 0 ;;
    esac ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$TMP/bin/adb"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TMP/stubs/sleep"
chmod +x "$TMP/stubs/sleep"

smoke_cli() { # smoke_cli <id> <want> <log1> <log2> <args...>
  local id="$1" want="$2" log1="$3" log2="$4" got
  shift 4
  rm -f "$TMP/adb.state" "$TMP/adb.calls"
  FIXTURE_LOGCAT="$log1" FIXTURE_LOGCAT2="$log2" FIXTURE_STATE="$TMP/adb.state" ADB_LOG="$TMP/adb.calls" \
    SMOKE_WAIT_SECONDS=1 PATH="$TMP/bin:$TMP/stubs:$PATH" \
    bash scripts/apk-log-smoke.sh "$@" > "$TMP/$id.out" 2>&1
  got=$?
  if [ "$got" = "$want" ]; then echo "PASS $id (exit $got)"; PASSED=$((PASSED + 1));
  else echo "FAIL $id: exit $got want $want"; sed 's/^/      | /' "$TMP/$id.out"; FAILED=$((FAILED + 1)); fi
}
if [ "$HAVE_AAPT" = "1" ]; then
  smoke_cli smoke-cli.clean-release-passes-0 0 /dev/null /dev/null "$PWD/$FIX/release-shape.apk"
  expect_true smoke-cli.clean-run-records-absent-control "clean run records control=absent (pass unproven)" grep -qF 'control=absent' "$TMP/smoke-cli.clean-release-passes-0.out"
  smoke_cli smoke-cli.secret-log-fails-1 1 "$PWD/$FIX/logcat-secret.log" /dev/null "$PWD/$FIX/release-shape.apk"
  expect_false smoke-cli.no-secret-values-in-report "none of the five reviewer values printed (2.6b)" grep -qE 'dXNlcjpwYXNzd29yZA==|eyJhbGciOiJIUzI1NiJ9|sk-ant-api03|gho_16C7|sk-proj-U8xY' "$TMP/smoke-cli.secret-log-fails-1.out"
  smoke_cli smoke-cli.debug-apk-refused-before-install-2 2 /dev/null /dev/null "$PWD/$FIX/debuggable.apk"
  expect_false smoke-cli.refusal-before-install "the refused release run never installed (no adb install)" grep -q 'install' "$TMP/adb.calls"
  smoke_cli smoke-cli.control-trips-release-passes-0 0 "$PWD/$FIX/logcat-secret.log" /dev/null "$PWD/$FIX/release-shape.apk" --control "$PWD/$FIX/debuggable.apk"
  expect_true smoke-cli.control-run-records-detected "control run records control=detected" grep -qF 'control=detected' "$TMP/smoke-cli.control-trips-release-passes-0.out"
  smoke_cli smoke-cli.control-must-be-debuggable-2 2 "$PWD/$FIX/logcat-secret.log" /dev/null "$PWD/$FIX/release-shape.apk" --control "$PWD/$FIX/release-shape.apk"
  # Row 2.2 (there) / 2.1 (new runner): the wait must FOLLOW SMOKE_WAIT_SECONDS.
  # Real sleep on PATH, env says 2s: elapsed in [2,10) proves the env was
  # honoured; the old hard-coded sleep 25 would blow past 10.
  rm -f "$TMP/adb.state"
  local_t0=$(date +%s)
  FIXTURE_LOGCAT=/dev/null FIXTURE_LOGCAT2=/dev/null FIXTURE_STATE="$TMP/adb.state" \
    SMOKE_WAIT_SECONDS=2 PATH="$TMP/bin:$PATH" \
    bash scripts/apk-log-smoke.sh "$PWD/$FIX/release-shape.apk" >/dev/null 2>&1
  local_t1=$(date +%s)
  expect_true "smoke-cli.wait-honours-smoke-wait-seconds" "SMOKE_WAIT_SECONDS=2 waited $((local_t1 - local_t0))s, not the old hard-coded 25" \
    test $((local_t1 - local_t0)) -ge 2 -a $((local_t1 - local_t0)) -lt 10
else
  for c in clean-release-passes-0 clean-run-records-absent-control secret-log-fails-1 no-secret-values-in-report debug-apk-refused-before-install-2 refusal-before-install control-trips-release-passes-0 control-run-records-detected control-must-be-debuggable-2; do
    echo "SKIP smoke-cli.$c (needs aapt: no SDK under ANDROID_HOME/ANDROID_SDK_ROOT)"
    SKIPPED=$((SKIPPED + 1))
  done
fi

# ---------------------------------------------------------------------------
# Workflow level: steps lifted out of build.yml (rows 3.1-3.5 + asset guard).
# ---------------------------------------------------------------------------
echo "--- build.yml steps (rows 3.1-3.5 + release asset guard) ---"
extract_step() { # <step name>: print the dedented run: | body
  awk -v want="$1" '
    index($0, want) {f = 1; next}
    f && !started && $0 ~ /^[[:space:]]*run: \|[[:space:]]*$/ {started = 1; next}
    started {
      if ($0 ~ /^          /) {print substr($0, 11); next}
      if ($0 ~ /^[[:space:]]*$/) {print ""; next}
      exit
    }
  ' .github/workflows/build.yml
}
extract_step '- name: Build APK' > "$TMP/step-build.sh"
extract_step '- name: Create release' > "$TMP/step-release.sh"
if [ ! -s "$TMP/step-build.sh" ] || [ ! -s "$TMP/step-release.sh" ]; then
  echo "FAIL extract: could not lift the Build APK / Create release steps out of build.yml"
  FAILED=$((FAILED + 1))
fi

mkdir -p "$TMP/sb/android"
ln -s "$PWD/scripts" "$TMP/sb/scripts"
cat > "$TMP/sb/android/gradlew" <<EOF
#!/usr/bin/env bash
mkdir -p app/build/outputs/apk/release app/build/outputs/apk/debug
cp "$PWD/$FIX/release-shape.apk" app/build/outputs/apk/release/app-release.apk
cp "$PWD/$FIX/debuggable.apk" app/build/outputs/apk/debug/app-debug.apk
EOF
chmod +x "$TMP/sb/android/gradlew"
printf '#!/usr/bin/env bash\necho "0.0.0"\n' > "$TMP/stubs/node"
chmod +x "$TMP/stubs/node"

step_build() { # step_build <id> <want> <extra env args...>
  local id="$1" want="$2"; shift 2
  local got
  ( cd "$TMP/sb" && env "$@" ANDROID_HOME="$SDK" RUNNER_TEMP="$TMP/sb" PATH="$TMP/stubs:$PATH" \
      bash -euo pipefail "$TMP/step-build.sh" ) > "$TMP/$id.out" 2>&1
  got=$?
  if [ "$got" = "$want" ]; then echo "PASS $id (exit $got)"; PASSED=$((PASSED + 1));
  else echo "FAIL $id: exit $got want $want"; sed 's/^/      | /' "$TMP/$id.out"; FAILED=$((FAILED + 1)); fi
}
if [ "$HAVE_AAPT" = "1" ]; then
  step_build step.cert-unset-exits-2 2 -u ANDROID_CERT_SHA256 KEYSTORE_BASE64=ZmFrZQ== APKSIGNER_BIN="$TMP/apksigner-ok"
  expect_true step.cert-unset-has-clear-error "unset digest fails the STEP with the named ::error" grep -qF '::error::ANDROID_CERT_SHA256 is not set' "$TMP/step.cert-unset-exits-2.out"
  step_build step.cert-empty-exits-2 2 ANDROID_CERT_SHA256= KEYSTORE_BASE64=ZmFrZQ== APKSIGNER_BIN="$TMP/apksigner-ok"
  step_build step.cert-match-passes-0 0 ANDROID_CERT_SHA256="$STUB_DIGEST" KEYSTORE_BASE64=ZmFrZQ== APKSIGNER_BIN="$TMP/apksigner-ok"
  step_build step.digest-mismatch-exits-1 1 ANDROID_CERT_SHA256="$STUB_DIGEST" KEYSTORE_BASE64=ZmFrZQ== APKSIGNER_BIN="$TMP/apksigner-wrong"
  step_build step.no-keystore-refused-exits-1 1 ANDROID_CERT_SHA256="$STUB_DIGEST" KEYSTORE_BASE64=
else
  for c in cert-unset-exits-2 cert-unset-has-clear-error cert-empty-exits-2 cert-match-passes-0 digest-mismatch-exits-1 no-keystore-refused-exits-1; do
    echo "SKIP step.$c (needs aapt: no SDK under ANDROID_HOME/ANDROID_SDK_ROOT)"
    SKIPPED=$((SKIPPED + 1))
  done
fi

# Release asset-count guard: the Create release step must refuse fewer than
# six assets (an empty dist-release used to create a zero-asset release).
mkdir -p "$TMP/rel/bin" "$TMP/rel/dist-release" "$TMP/rel/empty/dist-release"
cat > "$TMP/stubs/gh" <<EOF
#!/usr/bin/env bash
echo "gh \$*" >> "$TMP/rel/gh.calls"
[ "\$1" = "release" ] && [ "\$2" = "view" ] && exit 1
exit 0
EOF
chmod +x "$TMP/stubs/gh"
# run the Create release step from a sandbox whose CWD contains the
# dist-release dir under test
guard_case() { # guard_case <id> <want> <sandbox dir>
  local id="$1" want="$2" dir="$3" got
  rm -f "$TMP/rel/gh.calls"
  ( cd "$dir" && env GH_TOKEN=dummy GITHUB_SHA=dummy PATH="$TMP/stubs:$PATH" \
      bash -euo pipefail "$TMP/step-release.sh" ) > "$TMP/$id.out" 2>&1
  got=$?
  if [ "$got" = "$want" ]; then echo "PASS $id (exit $got)"; PASSED=$((PASSED + 1));
  else echo "FAIL $id: exit $got want $want"; sed 's/^/      | /' "$TMP/$id.out"; FAILED=$((FAILED + 1)); fi
}
mkdir -p "$TMP/rel/empty" "$TMP/rel/six/dist-release"
guard_case guard.empty-dist-release-exits-1 1 "$TMP/rel/empty"
expect_true guard.empty-run-names-the-error "empty dist-release reports ::error::expected 6 release assets, found 0" grep -qF '::error::expected 6 release assets, found 0' "$TMP/guard.empty-dist-release-exits-1.out"
expect_false guard.empty-run-created-no-release "empty dist-release never called gh release create" grep -q 'release create' "$TMP/rel/gh.calls"
: > "$TMP/rel/gh.calls"
touch "$TMP/rel/six/dist-release/a.dmg" "$TMP/rel/six/dist-release/b.zip" "$TMP/rel/six/dist-release/c.exe" \
      "$TMP/rel/six/dist-release/d.AppImage" "$TMP/rel/six/dist-release/e.deb" "$TMP/rel/six/dist-release/f.apk"
guard_case guard.six-assets-pass-0 0 "$TMP/rel/six"
expect_true guard.six-run-prints-count "six assets print the count line (count=6)" grep -qF 'count=6' "$TMP/guard.six-assets-pass-0.out"
expect_true guard.six-run-created-draft "release create runs with --draft and all six files" sh -c "grep -q 'release create' '$TMP/rel/gh.calls' && grep -q -- '--draft' '$TMP/rel/gh.calls' && [ \$(grep -c 'dist-release' '$TMP/rel/gh.calls') -eq 1 ] && [ \$(grep -o 'dist-release/[^ ]*' '$TMP/rel/gh.calls' | grep -c .) -eq 6 ]"
rm "$TMP/rel/six/dist-release/e.deb"
guard_case guard.fifth-asset-missing-exits-1 1 "$TMP/rel/six"
expect_true guard.fifth-missing-names-the-error "five of six reports ::error::expected 6 release assets, found 5" grep -qF '::error::expected 6 release assets, found 5' "$TMP/guard.fifth-asset-missing-exits-1.out"
expect_false guard.fifth-missing-created-no-release "a partial asset set never reaches gh release create" grep -q 'release create' "$TMP/rel/gh.calls"

# ---------------------------------------------------------------------------
echo "gates-selftest: $PASSED passed, $SKIPPED skipped, $FAILED failed"
if [ "$SKIPPED" != 0 ] && [ "${SELFTEST_REQUIRE_SDK:-0}" = "1" ]; then
  echo "::error::$SKIPPED cases were skipped but SELFTEST_REQUIRE_SDK=1: no aapt under ANDROID_HOME='$SDK'"
  FAILED=$((FAILED + 1))
fi
[ "$FAILED" = 0 ] || exit 1
