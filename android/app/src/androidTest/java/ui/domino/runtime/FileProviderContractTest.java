package ui.domino.runtime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ProviderInfo;
import android.content.pm.ResolveInfo;
import android.net.Uri;

import androidx.core.content.FileProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.After;
import org.junit.Assume;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * The FileProvider contract (design D3/D3-a; spec negatives 14, 15a, 15b,
 * 15c, 16a, 17a; widened by #112) against the REAL provider of this app. One
 * standard androidx FileProvider, two exposed paths (updates/ for the install
 * handoff, exports/ for the share handoff), one-time READ to one target and
 * nothing else: every refusal here is the standard class behaving exactly
 * as declared — no subclass, no override, no second surface.
 *
 * Per spec: write access is NOT probed through openFile (this test runs as
 * the provider's own uid, which bypasses grant checks — negative 16's note),
 * it is pinned by the intent flags (16a) and the source grep (16b, in
 * SourceContractTest).
 */
@RunWith(AndroidJUnit4.class)
public class FileProviderContractTest {

    private static final String APK_NAME = "domino-ui-0.9.9-android.apk";

    private Context ctx;
    private File updates;

    @Before
    public void setUp() {
        ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        updates = new File(ctx.getFilesDir(), ApkDownloader.DIR_NAME);
        assertTrue(updates.isDirectory() || updates.mkdirs());
    }

    @After
    public void tearDown() {
        DominoInstallPlugin.cleanUpdatesDir(ctx);
        new File(updates, "payload.binz").delete();
    }

    @Test
    public void anApkInsideUpdatesIsExposedWithTheInstallerMimeType() throws Exception {
        File apk = put(APK_NAME, "bytes");
        Uri uri = DominoInstallPlugin.installUriFor(ctx, updates, apk);
        assertEquals("content", uri.getScheme());
        assertEquals(ctx.getPackageName() + ".fileprovider", uri.getAuthority());
        // The registered provider is the STANDARD class — getType is its
        // extension lookup, never overridden (there is no subclass to
        // override it; SourceContractTest pins the absence in source).
        ProviderInfo provider = ctx.getPackageManager()
            .resolveContentProvider(ctx.getPackageName() + ".fileprovider", 0);
        assertEquals("androidx.core.content.FileProvider", provider.name);
        assertEquals(
            "application/vnd.android.package-archive",
            ctx.getContentResolver().getType(uri)
        );
    }

    @Test
    public void aForeignExtensionInsideUpdatesIsNotTheInstallerType() throws Exception {
        // The standard lookup's own verdict on a non-APK name (positive
        // backing for "getType is the standard one's"): an unknown
        // extension is never the package-archive type the install matches.
        File other = put("payload.binz", "bytes");
        Uri uri = DominoInstallPlugin.installUriFor(ctx, updates, other);
        String type = ctx.getContentResolver().getType(uri);
        assertNotEquals("application/vnd.android.package-archive", type);
    }

    @Test
    public void filesOutsideUpdatesCannotBecomeUris() throws Exception {
        // Negative 14: the marker's own location (same filesDir, one level
        // up) and a cache file are both outside the exposure — and the
        // canonical re-check raises before the provider is consulted.
        File marker = new File(ctx.getFilesDir(), UpdateMarker.FILE_NAME);
        putAt(marker, "{}");
        try {
            DominoInstallPlugin.installUriFor(ctx, updates, marker);
            fail("a filesDir-level file must not be exposable");
        } catch (IllegalArgumentException expected) {
            /* the design's exact refusal */
        }
        File cached = new File(ctx.getCacheDir(), APK_NAME);
        putAt(cached, "bytes");
        try {
            DominoInstallPlugin.installUriFor(ctx, updates, cached);
            fail("a cacheDir file must not be exposable");
        } catch (IllegalArgumentException expected) {
            /* ditto */
        }
        cached.delete();
    }

    @Test
    public void aSymlinkLeavingUpdatesIsRefused() throws Exception {
        // Negative 14 (symlink half): the name sits inside updates/, the
        // bytes do not — canonical containment is what decides.
        File outside = new File(ctx.getCacheDir(), "target.apk");
        putAt(outside, "bytes");
        File link = new File(updates, APK_NAME);
        link.delete();
        try {
            android.system.Os.symlink(outside.getAbsolutePath(), link.getAbsolutePath());
            try {
                DominoInstallPlugin.installUriFor(ctx, updates, link);
                fail("a symlink escaping updates/ must not be exposable");
            } catch (IllegalArgumentException expected) {
                /* ditto */
            }
        } finally {
            link.delete();
            outside.delete();
        }
    }

    @Test
    public void theInstallIntentGrantsReadOnceAndNothingElse() throws Exception {
        // Negative 15b (intent-level check): READ present, WRITE absent,
        // nothing persistent — the grant's whole scope in one assertion.
        File apk = put(APK_NAME, "bytes");
        Uri uri = DominoInstallPlugin.installUriFor(ctx, updates, apk);
        int flags = DominoInstallPlugin.installIntentFor(uri).getFlags();
        assertTrue("the READ grant must be present", (flags & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0);
        assertEquals("no WRITE grant, ever", 0, flags & Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        assertEquals("no persisted grant", 0, flags & Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
    }

    @Test
    public void theInstallIntentCarriesNoWriteGrantFlag() throws Exception {
        // Negative 16a (flag-check unit, stated on its own per spec): the
        // one handoff intent nowhere asks to write the shared file back.
        File apk = put(APK_NAME, "bytes");
        Uri uri = DominoInstallPlugin.installUriFor(ctx, updates, apk);
        Intent intent = DominoInstallPlugin.installIntentFor(uri);
        assertEquals(0, intent.getFlags() & Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
    }

    @Test
    public void theInstallIntentTypeIsTheConstantPackageArchive() throws Exception {
        // Negative 17a (intent half): the type is the constant, not a
        // getType() round-trip — SourceContractTest pins the source side.
        File apk = put(APK_NAME, "bytes");
        Uri uri = DominoInstallPlugin.installUriFor(ctx, updates, apk);
        Intent intent = DominoInstallPlugin.installIntentFor(uri);
        assertEquals(Intent.ACTION_VIEW, intent.getAction());
        assertEquals("application/vnd.android.package-archive", intent.getType());
    }

    @Test
    public void theInstallerLosesAccessTheMomentTheGrantIsRevoked() throws Exception {
        // Negative 15a, checked as the GRANTED package sees it: grant READ
        // → the installer's permission reads; WRITE stays DENIED; after
        // revokeUriPermission → checkUriPermission READ == DENIED. (Same-uid
        // probing is meaningless per the spec's note, so the check runs
        // against the real handoff counterpart's uid.)
        File apk = put(APK_NAME, "bytes");
        Uri uri = DominoInstallPlugin.installUriFor(ctx, updates, apk);
        Intent probe = new Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive");
        ResolveInfo installer = ctx.getPackageManager().resolveActivity(probe, 0);
        // A device without any package installer cannot answer handoff at
        // all (that path is DominoInstallPlugin.NO_INSTALLER); nothing to
        // check the grant against here.
        Assume.assumeTrue("no installer app on this device", installer != null);
        String installerPackage = installer.activityInfo.packageName;
        int installerUid = ctx.getPackageManager().getApplicationInfo(installerPackage, 0).uid;

        ctx.grantUriPermission(installerPackage, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        assertEquals(
            PackageManager.PERMISSION_GRANTED,
            ctx.checkUriPermission(uri, -1, installerUid, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        );
        assertEquals(
            PackageManager.PERMISSION_DENIED,
            ctx.checkUriPermission(uri, -1, installerUid, Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        );

        ctx.revokeUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        assertEquals(
            PackageManager.PERMISSION_DENIED,
            ctx.checkUriPermission(uri, -1, installerUid, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        );
    }

    @Test
    public void anExportInsideExportsBecomesAShareableUri() throws Exception {
        // The #112 regression, pinned against the REAL provider: 0.8.1 wrote
        // .domino exports to the EXTERNAL files dir, which no configured root
        // covers, and the share sheet died with "Failed to find configured
        // root". The fix moves the write to filesDir/exports/ — this test is
        // the proof that directory is a provider root: the exact call the
        // Capacitor share plugin makes (FileProvider.getUriForFile against
        // this app's one provider) must SUCCEED, with the 0700/0600 privacy
        // the updates/ handoff already keeps (InstallPipelineTest's pattern).
        File exports = new File(ctx.getFilesDir(), "exports");
        assertTrue(exports.isDirectory() || exports.mkdirs());
        assertEquals("the exports dir stays owner-only",
            0700, android.system.Os.stat(exports.getAbsolutePath()).st_mode & 0777);
        File domino = putAt(new File(exports, "NotesBoard.domino"), "title: x");
        assertEquals("export files stay owner-only",
            0600, android.system.Os.stat(domino.getAbsolutePath()).st_mode & 0777);
        try {
            Uri uri = FileProvider.getUriForFile(
                ctx, ctx.getPackageName() + ".fileprovider", domino);
            assertEquals("content", uri.getScheme());
            assertEquals(ctx.getPackageName() + ".fileprovider", uri.getAuthority());
        } finally {
            domino.delete();
        }
    }

    @Test
    public void theExportChmodIsMeasuredThroughThePluginOnTheDevice() throws Exception {
        // #118-⑤: the 0700/0600 pin is real on hardware, not just mocked in
        // vitest. The file is written, the modes are LOOSENED with a raw
        // chmod (so the ambient umask can no longer be what satisfies the
        // assert), and then the exact call the WebView's secureExport makes
        // — DominoExportPlugin.securePath — has to put the pins back,
        // proven by Os.stat. The guard gets one negative: an escape path is
        // refused outright instead of quietly pinning nothing.
        File exports = new File(ctx.getFilesDir(), "exports");
        assertTrue(exports.isDirectory() || exports.mkdirs());
        File domino = putAt(new File(exports, "ChmodProbe.domino"), "title: chmod");
        File dotted = putAt(new File(exports, "Notes..Board.domino"), "title: dots");
        try {
            android.system.Os.chmod(exports.getAbsolutePath(), 0777);
            android.system.Os.chmod(domino.getAbsolutePath(), 0666);
            assertEquals("the loosened modes are what we start from",
                0666, android.system.Os.stat(domino.getAbsolutePath()).st_mode & 0777);
            DominoExportPlugin.securePath(ctx, "exports", 0700);
            DominoExportPlugin.securePath(ctx, "exports/ChmodProbe.domino", 0600);
            assertEquals("the plugin call pins the dir at 0700",
                0700, android.system.Os.stat(exports.getAbsolutePath()).st_mode & 0777);
            assertEquals("the plugin call pins the export at 0600",
                0600, android.system.Os.stat(domino.getAbsolutePath()).st_mode & 0777);
            // #129: an ordinary name that merely CONTAINS ".." pins like any
            // other — the guard refuses escape segments, not two dots.
            DominoExportPlugin.securePath(ctx, "exports/Notes..Board.domino", 0600);
            assertEquals("a name carrying dots still gets its 0600",
                0600, android.system.Os.stat(dotted.getAbsolutePath()).st_mode & 0777);
            try {
                DominoExportPlugin.securePath(ctx, "../shared", 0600);
                fail("a path leaving exports/ must be refused");
            } catch (IllegalArgumentException expected) {
                /* the guard's exact refusal, on device */
            }
            try {
                DominoExportPlugin.securePath(ctx, "exports/sub/../secret.domino", 0600);
                fail("a segment traversal must be refused too");
            } catch (IllegalArgumentException expected) {
                /* segment ".." escapes whatever the resolved name looks like */
            }
        } finally {
            domino.delete();
            dotted.delete();
        }
    }

    @Test
    public void aFileInTheExternalFilesDirIsNotExposed() throws Exception {
        // The #112 negative half: the fix must NOT answer the regression by
        // widening exposure — the external files dir, where 0.8.1 wrote and
        // the provider cannot see, stays unaddressable. If an
        // external-files-path entry is ever added to file_paths.xml, this
        // fails and the surface widening gets discussed on purpose.
        File external = ctx.getExternalFilesDir(null);
        Assume.assumeTrue("device without external storage", external != null);
        File stray = putAt(new File(external, "domino-112-probe.domino"), "bytes");
        try {
            FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", stray);
            fail("the external files dir must not be a provider root");
        } catch (IllegalArgumentException expected) {
            /* 0.8.1's exact error, kept as a contract */
        } finally {
            stray.delete();
        }
    }

    private File put(String name, String content) throws IOException {
        return putAt(new File(updates, name), content);
    }

    private static File putAt(File file, String content) throws IOException {
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
        }
        return file;
    }
}
