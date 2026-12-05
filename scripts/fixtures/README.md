# Gate fixtures

Tiny (sub-kilobyte) fixtures committed so `scripts/gates-selftest.sh` runs
anywhere without a device, a network, or a gradle build. Generated once with
`aapt2 link` (build-tools 35.0.0) from a one-element manifest; regenerate the
same way if a gate ever needs a new one.

| file | what it proves |
| --- | --- |
| `not-an-apk.txt` | a plain text file — `aapt dump badging` fails on it |
| `debuggable.apk` | a real APK, package `ui.domino.runtime`, `android:debuggable="true"` (positive control: the gates must catch it) |
| `release-shape.apk` | a real APK, package `ui.domino.runtime`, NOT debuggable (release-shape pass; unsigned, so signing is checked via the `APKSIGNER_BIN` seam instead) |
| `wrong-package.apk` | a real APK declaring `com.wrong.app` (also debuggable, but the package gate fires first) |
| `truncated.apk` | the first 100 bytes of `release-shape.apk` — a torn download must fail the gate, not pass it |
| `logcat-secret.log` | the reviewer's five leak lines (Basic, Bearer JWT, x-api-key, `gho_`, `sk-`) for the smoke masking rows |
| `sdk-fail/build-tools/99.0/aapt` | a fake SDK whose aapt writes stderr and exits 1 — the gate must surface the error and exit 2, not swallow it |

Rebuild recipe (from this directory):

```sh
SDK="$ANDROID_HOME"; AJ="$SDK/platforms/android-36/android.jar"; BT="$SDK/build-tools/35.0.0"
mkdir -p /tmp/fx/{dbg,rel,wrg}
# debuggable:   <manifest package="ui.domino.runtime"><application android:debuggable="true" .../></manifest>  -> dbg/AndroidManifest.xml
# release-shape: same manifest without android:debuggable                                                     -> rel/AndroidManifest.xml
# wrong-package: same debuggable manifest with package="com.wrong.app"                                        -> wrg/AndroidManifest.xml
"$BT/aapt2" link --manifest /tmp/fx/dbg/AndroidManifest.xml -I "$AJ" -o debuggable.apk
"$BT/aapt2" link --manifest /tmp/fx/rel/AndroidManifest.xml -I "$AJ" -o release-shape.apk
"$BT/aapt2" link --manifest /tmp/fx/wrg/AndroidManifest.xml -I "$AJ" -o wrong-package.apk
```
