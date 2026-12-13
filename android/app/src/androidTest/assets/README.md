# foreign-signed.apk — the mismatch fixture

A minimal APK (≈8.6 KB) used by `SignatureMismatchTest`: it carries the app's
own package id (`ui.domino.runtime`) and a far-future `versionCode` (99999999,
versionName 9.9.9, min/target SDK 24/34) so that the parse, package and
version gates all pass — but it is signed with a throwaway certificate, so
only the signer comparison can refuse it. That makes it the device-side
stand-in for the field case the release feed can never serve: an APK of this
app signed by someone else's key.

## How it is made (and re-made)

    scripts/make-foreign-signed-apk.sh

The script builds a manifest-only APK (one trivial class so the archive looks
like a real APK), zipaligns it, and signs it v1+v2 with a keystore it
generates on the fly (`keytool -genkeypair`, RSA 2048, self-signed
`CN=Domino Foreign Test Key`, store/key password `changeit`) — so it verifies
on the API 24-27 `GET_SIGNATURES` read as well as on the API 28+ signing-block
read. The keystore is **not committed**: every run creates a different key,
and the fixture only has to be *not ours* — which the test proves against the
signer of the build under test, whatever that build is (debug or release).
`apksigner verify --min-sdk-version 21` inside the script asserts both the v1
and the v2 signatures actually verify before the APK is kept.

The committed copy currently carries certificate SHA-256
`a17be719f41b9d4a0a3b37dcffb7fb40d2f082472ba6b2045573bd79924fe139`
(informational — regeneration replaces it).
