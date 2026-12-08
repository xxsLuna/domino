# Gate fixtures

Tiny (sub-kilobyte) fixtures committed so `scripts/gates-selftest.sh` runs
anywhere without a device, a network, or a gradle build. Generated once with
`aapt2 link` (build-tools 35.0.0) from a one-element manifest; regenerate the
same way if a gate ever needs a new one.

| file | what it proves |
| --- | --- |
| `not-an-apk.txt` | a plain text file — `aapt dump badging` fails on it |
| `debuggable.apk` | a real APK, package `ui.domino.runtime`, `android:debuggable="true"` (positive control: the gates must catch it) |
| `release-shape.apk` | a real APK, package `ui.domino.runtime`, NOT debuggable (release-shape pass; unsigned — signing is checked via the `APKSIGNER_BIN` seam — with placeholder `META-INF/` entries so the v1-presence gate sees a v1-shaped archive) |
| `v1-missing.apk` | the same release-shape APK without any `META-INF/` entry (a v2+-only archive: the digest checks pass via the stub, the v1 gate must still fail it) |
| `wrong-package.apk` | a real APK declaring `com.wrong.app` (also debuggable, but the package gate fires first) |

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
# v1 shape: v1-missing.apk is release-shape before the zip step below; the
# placeholder META-INF entries (contents unread — apksigner is stubbed) make
# release-shape.apk pass the v1-presence assertion:
# cp release-shape.apk v1-missing.apk
# mkdir META-INF && printf 'Manifest-Version: 1.0\r\n\r\n' > META-INF/MANIFEST.MF
# printf 'Signature-Version: 1.0\r\n\r\n' > META-INF/CERT.SF && printf 'placeholder' > META-INF/CERT.RSA
# zip -q -X release-shape.apk META-INF/MANIFEST.MF META-INF/CERT.SF META-INF/CERT.RSA
```
