#!/usr/bin/env bash
# Regenerate the foreign-signed fixture APK used by SignatureMismatchTest
# (android/app/src/androidTest/java/ui/domino/runtime/). The fixture is a
# minimal APK under the app's own package with a far-future versionCode, so
# the package/version gate passes and the SIGNER gate is what refuses it:
# it is signed with a throwaway certificate that matches neither the debug
# nor the release signing key.
#
# The keystore is generated fresh on every run and never committed — the
# certificate identity of the fixture is irrelevant, only "not ours" is.
# v1+v2 signing with min-sdk 24 mirrors what the updater's two reader paths
# (GET_SIGNATURES on API 24-27, GET_SIGNING_CERTIFICATES on API 28+) need.
#
# Usage: scripts/make-foreign-signed-apk.sh [output.apk]
#   default output: android/app/src/androidTest/assets/foreign-signed.apk
# Requires: ANDROID_HOME (or ANDROID_SDK_ROOT) with build-tools >= 34.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/android/app/src/androidTest/assets/foreign-signed.apk}"
mkdir -p "$(dirname "$OUT")"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
[ -n "$SDK" ] || { echo "ANDROID_HOME (or ANDROID_SDK_ROOT) is not set" >&2; exit 2; }
BT="$SDK/build-tools/34.0.0"
[ -d "$BT" ] || BT="$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)"
FRAMEWORK="$SDK/platforms/$(ls "$SDK/platforms" | sort -V | tail -1)/android.jar"
[ -f "$FRAMEWORK" ] || { echo "no android.jar under $SDK/platforms" >&2; exit 2; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# The manifest: our package id, a versionCode beyond any real release
# (versionCode = major*10000 + minor*100 + patch), min/target 24 — the
# oldest device the updater supports. One trivial class so the archive
# looks like a real APK to every parser path, nothing more.
cat > "$WORK/AndroidManifest.xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="ui.domino.runtime"
    android:versionCode="99999999"
    android:versionName="9.9.9">
    <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="34" />
    <application android:hasCode="true" />
</manifest>
XML

mkdir -p "$WORK/src" "$WORK/classes"
cat > "$WORK/src/Foreign.java" <<'JAVA'
public final class Foreign { private Foreign() {} }
JAVA
javac -source 8 -target 8 -nowarn -d "$WORK/classes" "$WORK/src/Foreign.java" 2>/dev/null
"$BT/d8" --min-api 24 --output "$WORK" "$WORK/classes/Foreign.class" >/dev/null 2>&1

"$BT/aapt2" link \
    -I "$FRAMEWORK" \
    --manifest "$WORK/AndroidManifest.xml" \
    --min-sdk-version 24 \
    --target-sdk-version 34 \
    --version-code 99999999 \
    --version-name 9.9.9 \
    -o "$WORK/unsigned.apk"
# classes.dex at the archive root, then the alignment the v2 scheme requires.
(cd "$WORK" && zip -q -X unsigned.apk classes.dex)
"$BT/zipalign" -f 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"

# One throwaway key per run: RSA 2048, self-signed, fixed subject so the
# regeneration is reproducible except for the key material itself.
keytool -genkeypair \
    -keystore "$WORK/foreign.keystore" \
    -storepass changeit -keypass changeit \
    -alias foreign -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Domino Foreign Test Key, OU=test, O=domino, L=none, C=KR"
"$BT/apksigner" sign \
    --ks "$WORK/foreign.keystore" --ks-pass pass:changeit --key-pass pass:changeit \
    --ks-key-alias foreign \
    --min-sdk-version 24 \
    --v1-signing-enabled true --v2-signing-enabled true --v4-signing-enabled false \
    --out "$OUT" "$WORK/aligned.apk"

# Verify what a device will verify, both schemes on their own: the min-sdk
# 21 floor forces the v1 (JAR) check that the manifest's own minSdk of 24
# would let apksigner skip, and the two reported lines are what is asserted.
REPORT="$("$BT/apksigner" verify --min-sdk-version 21 --max-sdk-version 36 -v "$OUT")"
echo "$REPORT" | grep -q "Verified using v1 scheme (JAR signing): true" \
    || { echo "fixture carries no verifying v1 signature" >&2; exit 1; }
echo "$REPORT" | grep -q "Verified using v2 scheme (APK Signature Scheme v2): true" \
    || { echo "fixture carries no verifying v2 signature" >&2; exit 1; }
printf 'wrote %s (%s bytes)\n' "$OUT" "$(wc -c < "$OUT" | tr -d ' ')"
