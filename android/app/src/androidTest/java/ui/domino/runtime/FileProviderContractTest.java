package ui.domino.runtime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.After;
import org.junit.Assume;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * The FileProvider contract (design D3/D3-a; negative tests 14, 15, 16, 17)
 * against the REAL provider of this app: updates/ is the only exposed path,
 * the handoff grants exactly one-time READ to exactly one target, write
 * access does not exist, and anything outside the updates directory — or
 * reached through a symlink that leaves it — cannot become a URI at all.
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
        // Negative test 17 (positive half): the one path that works, with
        // the type the installer matches on — served by the standard
        // FileProvider's extension lookup, no custom provider involved.
        File apk = put(APK_NAME, "bytes");
        Uri uri = DominoInstallPlugin.installUriFor(ctx, updates, apk);
        assertEquals("content", uri.getScheme());
        // The UPDATES authority — a distinct provider from the app's share
        // fileprovider, with its own one-entry paths file.
        assertEquals(ctx.getPackageName() + ".updates", uri.getAuthority());
        assertEquals(
            "application/vnd.android.package-archive",
            ctx.getContentResolver().getType(uri)
        );
    }

    @Test
    public void writeModesAreRefusedOnTheExposedUri() throws Exception {
        // Negative test 16: the standard FileProvider only reads; a WRITE
        // grant was never even possible.
        File apk = put(APK_NAME, "bytes");
        Uri uri = DominoInstallPlugin.installUriFor(ctx, updates, apk);
        try {
            ctx.getContentResolver().openFileDescriptor(uri, "w");
            fail("openFile(\"w\") must fail on the install provider");
        } catch (FileNotFoundException expected) {
            /* the design's exact refusal */
        }
        try {
            ctx.getContentResolver().openFileDescriptor(uri, "rw");
            fail("openFile(\"rw\") must fail on the install provider");
        } catch (FileNotFoundException expected) {
            /* ditto */
        }
    }

    @Test
    public void aForeignExtensionInsideUpdatesIsNotTheInstallerType() throws Exception {
        // Negative test 17 (negative half): non-APK MIME is never the
        // package-archive type the install intent carries.
        File other = put("payload.binz", "bytes");
        Uri uri = DominoInstallPlugin.installUriFor(ctx, updates, other);
        String type = ctx.getContentResolver().getType(uri);
        assertNotEquals("application/vnd.android.package-archive", type);
    }

    @Test
    public void filesOutsideUpdatesCannotBecomeUris() throws Exception {
        // Negative test 14: the marker's own location (same filesDir, one
        // level up) and a cache file are both outside the exposure — and
        // the canonical re-check raises before the provider is consulted.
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
        // Negative test 14 (symlink half): the name sits inside updates/,
        // the bytes do not — canonical containment is what decides.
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
    public void theInstallIntentCarriesExactlyAReadOnlyOneTimeGrant() throws Exception {
        // Negative tests 15/16 (intent half): READ granted, WRITE absent,
        // nothing persistent — the grant's whole scope in one assertion.
        File apk = put(APK_NAME, "bytes");
        Uri uri = DominoInstallPlugin.installUriFor(ctx, updates, apk);
        Intent intent = DominoInstallPlugin.installIntentFor(uri);
        assertEquals(Intent.ACTION_VIEW, intent.getAction());
        assertEquals("application/vnd.android.package-archive", intent.getType());
        int flags = intent.getFlags();
        assertTrue("the READ grant must be present", (flags & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0);
        assertEquals("no WRITE grant, ever", 0, flags & Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        assertEquals("no persisted grant", 0, flags & Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
    }

    @Test
    public void theInstallerLosesAccessTheMomentTheGrantIsRevoked() throws Exception {
        // Negative test 15 (grant half), checked as the OTHER app sees it:
        // grant READ → the installer's uid may read; WRITE stays DENIED
        // (negative test 16's grant half); revoke → DENIED again.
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
