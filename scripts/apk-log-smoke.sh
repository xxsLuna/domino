#!/usr/bin/env bash
# On-device log smoke — the phone half of the log-hygiene check.
#
# CI cannot run a device, so this is a manual/scripted gate for a real phone.
# It installs the built APK, runs one real LLM turn, then dumps logcat and
# fails if anything shaped like a secret reached the device log:
#   sk-… / gho_… ghp_…    provider & GitHub key shapes
#   Bearer … / Basic …    auth schemes with a value
#   x-api-key             the header name itself
#   eyJ…                  a raw JWT (its first segment)
#   Authorization / uthorization   the header name itself
#
# Usage (device connected, provider key in the app's settings):
#   scripts/apk-log-smoke.sh <release-apk> [--control <debug-apk>] [--no-install]
#   env SMOKE_WAIT_SECONDS  seconds to watch logcat per phase (default 300)
# A DEBUG apk is for the positive control (--control) only — a release run
# refuses one up front via assert-apk-not-debuggable.sh.
#
# Positive control: a clean release log only means something if this same
# path can catch a secret at all. --control runs the whole check against a
# debug APK FIRST and requires it to TRIP; if it does not, the run is
# INCONCLUSIVE (non-zero), not a pass. Without --control the run warns that
# its pass is unproven.
#
# The failure report never reprints what it caught: each hit is a line
# number, the shape tag, and [REDACTED] — the old sed only covered sk-/
# Bearer and printed Authorization Basic values and raw JWTs verbatim.
#
# It clears the log first and reads only what THIS run wrote, so a secret
# left by an earlier run cannot fail it and a pass is earned by this build.
#
# Every run records its control state on stdout: control=detected (the
# positive control tripped), control=inconclusive (it did not), or
# control=absent (no --control given, pass unproven) — so a PASS in the log
# always says how much it proved.
#
# Exit codes (masking and the control judgement are pinned by
# scripts/gates-selftest.sh against the reviewer's runner rows, which sources
# this file with APK_LOG_SMOKE_LIB=1 and tests it without a device):
#   0  release run clean: logcat carries no secret shape
#   1  release run caught a secret shape, or the positive control did not
#      trip (INCONCLUSIVE: a pass would prove nothing)
#   2  usage/IO error: no apk argument, no adb, no device, a release apk
#      REFUSED by the assert-apk-not-debuggable.sh precondition (before any
#      install, whatever the gate's reason), a control that is not debuggable
PKG="ui.domino.runtime"
WAIT_SECONDS="${SMOKE_WAIT_SECONDS:-300}"

# Hit-detector shapes. Over-detecting costs one rerun; under-detecting costs
# every user's key, so the header NAME alone is a hit even without a value.
SECRET_RE='sk-[A-Za-z0-9]{16,}|Bearer [A-Za-z0-9]|Basic [A-Za-z0-9+/=]{8,}|x-api-key|eyJ[A-Za-z0-9._-]{20,}|gh[a-z][-_][A-Za-z0-9]{8,}|uthorization'

# scan_log: stdin = log dump, stdout = up to 20 "LINENO:line" hit records.
scan_log() {
  grep -Ein "$SECRET_RE" | head -20 || true
}

# classify_hit <line>: name the secret shape that matched, most specific
# first. Only shape words are ever echoed — never the matched value.
classify_hit() {
  local t
  t="$(printf '%s' "$1" | tr 'A-Z' 'a-z')"
  if [[ "$t" =~ x-api-key ]]; then
    echo "shape:x-api-key"
  elif [[ "$t" =~ (bearer|basic)\ [a-z0-9+/=] ]]; then
    echo "shape:auth-scheme"
  elif [[ "$t" =~ eyj[a-z0-9._=-]{20,} ]]; then
    echo "shape:jwt"
  elif [[ "$t" =~ (sk|pa|pk|gsk|pplx|ghp|gho|ghu|ghs|ghr)[-_][a-z0-9._=-]{8,} ]]; then
    echo "shape:key-prefix"
  else
    echo "shape:header-name"
  fi
}

# redact_report: stdin = "LINENO:line" records from scan_log, stdout = one
# report line per hit: line number + shape tag + [REDACTED], never a value.
redact_report() {
  local hit lineno text
  while IFS= read -r hit; do
    [ -n "$hit" ] || continue
    lineno="${hit%%:*}"
    text="${hit#*:}"
    printf '  line %s: [%s] [REDACTED]\n' "$lineno" "$(classify_hit "$text")"
  done
}

# control_tripped: exit 0 iff the log on stdin carries a secret shape — the
# judgement that decides FAIL / INCONCLUSIVE / PASS.
control_tripped() {
  [ -n "$(scan_log)" ]
}

# SELF_DIR also resolves when sourced (BASH_SOURCE), not just when executed.
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"

# assert_control_apk <apk>: the --control apk must genuinely be a debug
# build — i.e. it must FAIL assert-apk-not-debuggable.sh with exit 1
# (debuggable). Anything else (0 = not debuggable, 2 = not an apk) makes it
# useless as a positive control. No device needed.
assert_control_apk() {
  local code=0
  bash "$SELF_DIR/assert-apk-not-debuggable.sh" "$1" >/dev/null 2>&1 || code=$?
  if [ "$code" != "1" ]; then
    echo "::error::the positive control needs a DEBUG apk: $1 did not fail the debuggable gate (exit $code). Point --control at a debug build; a debug apk is for the control only."
    return 2
  fi
}

# In lib mode (sourced by gates-selftest.sh) only the functions above are
# the interface; skip the strict flags and the device run entirely, so
# sourcing cannot change the caller's shell options.
if [ "${APK_LOG_SMOKE_LIB:-0}" = "1" ]; then
  return 0 2>/dev/null || true
fi
set -euo pipefail

usage() {
  echo "usage: apk-log-smoke.sh <release-apk> [--control <debug-apk>] [--no-install]   (env SMOKE_WAIT_SECONDS, default 300)"
  echo "       a debug apk is for --control (the positive control) only"
  exit 2
}

# watch_logcat <apk> <skip-install 0|1> <phase label>: install+start, wait
# for one human-triggered turn, then dump the log on stdout (prompts go to
# stderr) so the caller judges it.
watch_logcat() {
  local apk="$1" noinst="$2" label="$3"
  if [ "$noinst" != "1" ]; then
    adb install -r -g "$apk" >/dev/null
  fi
  adb logcat -c                     # start from a clean log
  adb shell am force-stop "$PKG"
  adb shell am start -n "$PKG/.MainActivity" >/dev/null
  echo "[$label] Installed and started $PKG. Trigger ONE real LLM turn on the phone now." >&2
  echo "[$label] Watching logcat for ${WAIT_SECONDS}s (kill the app or Ctrl-C to stop)..." >&2
  sleep "$WAIT_SECONDS"
  adb logcat -d
}

main() {
  local apk="" control="" noinst=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --control)
        [ $# -ge 2 ] || usage
        control="$2"; shift 2 ;;
      --no-install) noinst=1; shift ;;
      -*) echo "unknown option: $1"; usage ;;
      *)
        [ -z "$apk" ] || usage
        apk="$1"; shift ;;
    esac
  done
  [ -n "$apk" ] || usage
  case "$WAIT_SECONDS" in ''|*[!0-9]*) echo "SMOKE_WAIT_SECONDS must be a positive integer: '$WAIT_SECONDS'"; exit 2 ;; esac
  command -v adb >/dev/null || { echo "adb not on PATH"; exit 2; }
  adb get-state >/dev/null 2>&1 || { echo "no device connected"; exit 2; }

  # Positive control first: a pass is only earned if this same check can
  # catch a secret, so the debug APK run must TRIP before the release run
  # is allowed to mean anything.
  if [ -n "$control" ]; then
    assert_control_apk "$control" || exit 2
    local control_hits
    control_hits="$(watch_logcat "$control" "$noinst" "control" | scan_log)"
    if [ -z "$control_hits" ]; then
      echo "control=inconclusive — the positive control did not trip; the debug apk's log carried no secret shape, so a clean release run would prove nothing. Did the turn really finish within ${WAIT_SECONDS}s (SMOKE_WAIT_SECONDS)?"
      exit 1
    fi
    echo "control=detected — this path catches secrets (caught, redacted):"
    printf '%s\n' "$control_hits" | redact_report
  else
    echo "::warning::no --control debug apk given: a PASS is unproven unless this same check has tripped on a debug build before."
    echo "control=absent (pass unproven)"
  fi

  # Release run precondition: refuse a non-release apk BEFORE installing,
  # whatever the gate's reason (1 debuggable, 2 not-an-apk) — a refused
  # run is a usage error on the caller's side, so it is always exit 2.
  local gate_code=0
  bash "$SELF_DIR/assert-apk-not-debuggable.sh" "$apk" || gate_code=$?
  if [ "$gate_code" != "0" ]; then
    echo "::error::release run refused: $apk is not a clean release APK (assert-apk-not-debuggable.sh exited $gate_code; see its output above)."
    exit 2
  fi

  local hits
  hits="$(watch_logcat "$apk" "$noinst" "release" | scan_log)"
  if [ -n "$hits" ]; then
    echo "FAIL: logcat carries a secret shape:"
    printf '%s\n' "$hits" | redact_report
    exit 1
  fi
  echo "PASS: logcat carries no secret shape for this turn."
}

main "$@"
