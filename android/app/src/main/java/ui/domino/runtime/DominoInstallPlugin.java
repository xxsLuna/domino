package ui.domino.runtime;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.Uri;
import android.os.Build;
import android.util.Log;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.IOException;
import java.net.URL;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;

/**
 * Self-download and handoff of release APKs (design 0.8.0 D1–D9).
 *
 * The web layer owns the release lookup; this plugin owns everything from
 * "Install now" onward: it refuses to download before the install permission
 * is in place ({@code canInstall}, D4), streams the asset through its own
 * redirect-fenced connection ({@code download}, D2), runs the package,
 * version and signature gates over the downloaded file (D1/D4), records the
 * attempt marker ({@code handoff}, D8) and hands the APK to the system
 * installer as a one-time, READ-only FileProvider URI (D3/D3-a). The result
 * is answered on the NEXT start ({@code consumeMarker}): the version
 * comparison at launch, not the installer's callback, decides success.
 *
 * Rejections are bare reason codes — host names and counts are the only
 * facts that ever reach the log (D9), and only on debuggable builds: no
 * path, no content URI, no digest value, anywhere.
 */
@CapacitorPlugin(name = "DominoInstall")
public class DominoInstallPlugin extends Plugin {

    private static final String TAG = "DominoInstall";
    /** Same shape the release workflow publishes; also the rename target. */
    static final Pattern ASSET = Pattern.compile("domino-ui-[0-9][0-9A-Za-z.\\-]*-android\\.apk");
    private static final Pattern SHA256 = Pattern.compile("[0-9a-fA-F]{64}");
    private static final Pattern PART_ID = Pattern.compile("[0-9A-Za-z][0-9A-Za-z\\-]{0,63}");
    private static final Pattern VERSION = Pattern.compile("[0-9][0-9A-Za-z.\\-]*");
    private static final String MIME_APK = "application/vnd.android.package-archive";

    private final ExecutorService executor = Executors.newSingleThreadExecutor(runnable -> {
        Thread t = new Thread(runnable, "DominoInstall");
        t.setDaemon(true);
        return t;
    });
    private final Map<String, AtomicBoolean> cancels = new ConcurrentHashMap<>();
    private final AtomicBoolean downloadActive = new AtomicBoolean(false);

    /**
     * Whether the system installer may be invoked at all (D4): checked and
     * refused BEFORE any byte is downloaded. Below API 26 there is no
     * per-app install right to ask about — the global unknown-sources setting
     * is enforced by the installer itself — so the gate passes there.
     */
    @PluginMethod
    public void canInstall(PluginCall call) {
        boolean allowed;
        if (Build.VERSION.SDK_INT >= 26) {
            allowed = getContext().getPackageManager().canRequestPackageInstalls();
        } else {
            allowed = true;
        }
        JSObject ret = new JSObject();
        ret.put("allowed", allowed);
        call.resolve(ret);
    }

    /**
     * Downloads, digests and gates one asset. Resolves {@code done} only
     * when the file exists verified and renamed; a {@code cancel} in flight
     * resolves {@code cancelled}; every other outcome rejects with a reason
     * code after deleting the file. Emits {@code progress {id, received,
     * total}} while streaming.
     */
    @PluginMethod
    public void download(PluginCall call) {
        String id = call.getString("id");
        String url = call.getString("url");
        String asset = call.getString("asset");
        String sha256 = call.getString("sha256");
        if (id == null || !PART_ID.matcher(id).matches()) {
            call.reject("BAD_ID");
            return;
        }
        if (asset == null || !ASSET.matcher(asset).matches()) {
            call.reject("BAD_ASSET");
            return;
        }
        if (sha256 == null || !SHA256.matcher(sha256).matches()) {
            call.reject("BAD_SHA");
            return;
        }
        if (url == null || url.isEmpty()) {
            call.reject("BAD_URL");
            return;
        }
        if (!downloadActive.compareAndSet(false, true)) {
            call.reject("BUSY");
            return;
        }
        AtomicBoolean flag = new AtomicBoolean(false);
        cancels.put(id, flag);
        executor.execute(() -> runDownload(call, id, url, asset, sha256.toLowerCase(Locale.ROOT), flag));
    }

    /**
     * Cancels the in-flight download. The partial file goes with it (no
     * resume, no reuse), and the download call resolves {@code cancelled}.
     */
    @PluginMethod
    public void cancel(PluginCall call) {
        String id = call.getString("id");
        AtomicBoolean flag = id == null ? null : cancels.get(id);
        if (flag != null) {
            flag.set(true);
        }
        JSObject ret = new JSObject();
        ret.put("cancelled", flag != null);
        call.resolve(ret);
    }

    /**
     * The handoff (D8/D3): marker first (filesDir, outside the exposed
     * directory, 0600 via temp+rename), then the installer intent — ACTION_
     * VIEW on a content URI from the standard FileProvider with a one-time
     * READ grant and nothing else (no WRITE, no persistence), never a file:
     * URI. The APK deliberately STAYS on disk after the handoff: the
     * installer may open it after this process dies, and the next start's
     * marker consumption is what deletes it.
     */
    @PluginMethod
    public void handoff(PluginCall call) {
        String version = call.getString("version");
        String asset = call.getString("asset");
        if (version == null || !VERSION.matcher(version).matches()
            || asset == null || !ASSET.matcher(asset).matches()) {
            call.reject("BAD_ARGS");
            return;
        }
        File updates = new File(getContext().getFilesDir(), ApkDownloader.DIR_NAME);
        File apk = new File(updates, asset);
        if (!apk.isFile()) {
            call.reject("NO_FILE");
            return;
        }
        Uri uri;
        try {
            uri = installUriFor(getContext(), updates, apk);
        } catch (IllegalArgumentException | IOException escaped) {
            apk.delete();
            call.reject("PATH_ESCAPE");
            return;
        }
        UpdateMarker marker = new UpdateMarker(version, isoNow(), asset);
        if (!marker.isValid()) {
            call.reject("BAD_ARGS");
            return;
        }
        File markerPath = new File(getContext().getFilesDir(), UpdateMarker.FILE_NAME);
        try {
            UpdateMarker.writeAtomically(markerPath, marker);
        } catch (IOException e) {
            call.reject("MARKER_FAIL");
            return;
        }
        Intent intent = installIntentFor(uri);
        getActivity().runOnUiThread(() -> {
            try {
                getContext().startActivity(intent);
            } catch (ActivityNotFoundException | SecurityException e) {
                // D6: no installer answered the intent. This run failed, so
                // the just-written marker and the verified file go together.
                markerPath.delete();
                apk.delete();
                call.reject("NO_INSTALLER");
                return;
            }
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        });
    }

    /**
     * Answers the question the launch always has (D8): did the last attempt
     * land? The marker is consumed (deleted) either way — one answer, given
     * once — and the leftover APK in updates/ is cleaned with it, which is
     * also the "delete on next start" half of D3.
     */
    @PluginMethod
    public void consumeMarker(PluginCall call) {
        call.resolve(consumeMarkerNow(getContext()));
    }

    @Override
    protected void handleOnDestroy() {
        for (AtomicBoolean flag : cancels.values()) {
            flag.set(true);
        }
        executor.shutdownNow();
    }

    /* ------------------------------ internals ------------------------------ */

    private void runDownload(PluginCall call, String id, String url, String asset, String sha256, AtomicBoolean flag) {
        String host = hostOf(url);
        String outcome = "started";
        try {
            ApkDownloader downloader = new ApkDownloader(getContext(), new RedirectPolicy());
            ApkDownloader.Result res = downloader.download(id, url, asset, sha256, (received, total) -> {
                JSObject p = new JSObject();
                p.put("id", id);
                p.put("received", received);
                p.put("total", total);
                notifyListeners("progress", p);
            }, flag);
            String gate = gateArchiveOn(getContext(), res.file);
            if (gate != null) {
                outcome = gate;
                call.reject(gate);
                return;
            }
            outcome = "done";
            JSObject ret = new JSObject();
            ret.put("status", "done");
            ret.put("bytes", res.bytes);
            call.resolve(ret);
        } catch (ApkDownloader.Failure e) {
            outcome = e.code;
            if (e.code.equals("CANCELLED")) {
                JSObject ret = new JSObject();
                ret.put("status", "cancelled");
                call.resolve(ret);
            } else {
                call.reject(e.code);
            }
        } catch (Exception e) {
            outcome = "IO";
            call.reject("IO");
        } finally {
            cancels.remove(id);
            downloadActive.set(false);
            summary(host, outcome);
        }
    }

    /**
     * D1+D4 over the downloaded file: not-an-APK, foreign package, equal-or-
     * older version, unsigned or different signer set each delete the file
     * and answer with their reason code; a passing archive answers null.
     */
    static String gateArchiveOn(Context context, File apk) {
        PackageInfo info = parseArchive(context, apk);
        if (info == null) {
            apk.delete();
            return "PARSE_FAILED";
        }
        InstallGate.Verdict gate = InstallGate.gate(
            info.packageName,
            longVersionCode(info),
            context.getPackageName(),
            longVersionCode(currentPackageInfo(context, 0))
        );
        if (gate != InstallGate.Verdict.OK) {
            apk.delete();
            return gate.name();
        }
        SignerCompare.Verdict signers = SignerCompare.compare(
            signerHexes(info),
            signerHexes(currentPackageInfo(context, signerFlag()))
        );
        if (signers != SignerCompare.Verdict.OK) {
            apk.delete();
            return signers.name();
        }
        return null;
    }

    /** D8 as one callable step: read+consume, clean, compare versions. */
    static JSObject consumeMarkerNow(Context context) {
        UpdateMarker marker = UpdateMarker.readAndDelete(
            new File(context.getFilesDir(), UpdateMarker.FILE_NAME)
        );
        cleanUpdatesDir(context);
        JSObject ret = new JSObject();
        if (marker == null) {
            ret.put("outcome", "none");
        } else if (marker.version.equals(currentVersionName(context))) {
            ret.put("outcome", "success");
        } else {
            ret.put("outcome", "failed");
            ret.put("version", marker.version);
            ret.put("at", marker.at);
            ret.put("asset", marker.asset);
        }
        return ret;
    }

    /** Deletes what this feature may have left in updates/ (files it wrote itself). */
    static void cleanUpdatesDir(Context context) {
        File updates = new File(context.getFilesDir(), ApkDownloader.DIR_NAME);
        File[] files = updates.listFiles();
        if (files == null) {
            return;
        }
        for (File file : files) {
            if (!file.isFile()) {
                continue;
            }
            String name = file.getName();
            if (ASSET.matcher(name).matches() || name.startsWith(".part-")) {
                file.delete();
            }
        }
    }

    private static int signerFlag() {
        // API<28 has only GET_SIGNATURES. Stock AOSP 24/26 read the signer
        // even from a v2-only archive (measured by SignerCompatTest), but
        // some vendor ports consult the JAR manifest only — so the release
        // APK carries v1 alongside v2 (asserted by the signing gate), which
        // keeps this read's outcome independent of the vendor.
        return Build.VERSION.SDK_INT >= 28
            ? PackageManager.GET_SIGNING_CERTIFICATES
            : PackageManager.GET_SIGNATURES;
    }

    /** The downloaded file read as a package: null when it is not an APK at all. */
    private static PackageInfo parseArchive(Context context, File apk) {
        try {
            return context.getPackageManager().getPackageArchiveInfo(apk.getAbsolutePath(), signerFlag());
        } catch (Exception ignored) {
            return null;
        }
    }

    private static PackageInfo currentPackageInfo(Context context, int flags) {
        try {
            return context.getPackageManager().getPackageInfo(context.getPackageName(), flags);
        } catch (PackageManager.NameNotFoundException e) {
            return null;
        }
    }

    private static String currentVersionName(Context context) {
        PackageInfo info = currentPackageInfo(context, 0);
        return info == null ? "" : String.valueOf(info.versionName);
    }

    private static long longVersionCode(PackageInfo info) {
        if (info == null) {
            return Long.MAX_VALUE; // unknown current → refuse rather than assume
        }
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    /** Normalized signer identities of one parsed package: SHA-256 hex per signer. */
    private static List<String> signerHexes(PackageInfo info) {
        Signature[] raw = rawSigners(info);
        List<String> out = new ArrayList<>();
        if (raw == null) {
            return out;
        }
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            for (Signature signature : raw) {
                if (signature == null) {
                    continue;
                }
                digest.reset();
                out.add(ApkDownloader.toHex(digest.digest(signature.toByteArray())));
            }
        } catch (Exception e) {
            return new ArrayList<>();
        }
        return out;
    }

    private static Signature[] rawSigners(PackageInfo info) {
        if (info == null) {
            return null;
        }
        if (Build.VERSION.SDK_INT >= 28) {
            SigningInfo signing = info.signingInfo;
            return signing == null ? null : signing.getApkContentsSigners();
        }
        return info.signatures;
    }

    /** Host for the one summary line; anything unparsable is "?". */
    private static String hostOf(String url) {
        try {
            return new URL(url).getHost();
        } catch (Exception e) {
            return "?";
        }
    }

    private static String isoNow() {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.ROOT);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date());
    }

    /** Debuggable-only, host-only (D9) — mirrors what DominoStream logs. */
    private void summary(String host, String outcome) {
        if ((getContext().getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) == 0) {
            return;
        }
        Log.i(TAG, "download host=" + DominoStreamPlugin.maskHost(host) + " outcome=" + outcome);
    }

    /**
     * The URI the installer receives (D3 path double-check): the file must
     * still live inside updates/ once symlinks are resolved — canonical
     * containment is re-verified BEFORE the standard FileProvider is asked
     * for a URI, and escapes raise IllegalArgumentException. No custom
     * provider exists: the app's one standard androidx FileProvider, whose
     * paths file exposes updates/ and nothing else, answers the URI — and
     * its standard getType decides MIME from the extension (never
     * overridden, never consulted here: the install intent's type is a
     * constant).
     */
    static Uri installUriFor(Context context, File updatesDir, File apk) throws IOException {
        String dir = updatesDir.getCanonicalPath();
        String canonical = apk.getCanonicalPath();
        if (!canonical.startsWith(dir + File.separator) || !apk.isFile()) {
            throw new IllegalArgumentException("handoff file escapes the updates directory");
        }
        return FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", apk);
    }

    /** The one install intent (D3-a): one-time READ grant, no WRITE, no filters. */
    static Intent installIntentFor(Uri uri) {
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, MIME_APK);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return intent;
    }
}
