package ui.domino.runtime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.Set;

/**
 * The signer gate against a foreign certificate (field item ④): the release
 * feed only ever serves the release key, so "signed with a DIFFERENT key"
 * cannot be reproduced end-to-end from the web layer — it is reproduced here
 * instead, with a committed fixture APK that carries our package id and a
 * far-future versionCode (so parse, package and version all pass) but is
 * signed with a throwaway certificate (so only the signer comparison can
 * refuse it; see assets/README.md for how it is made).
 *
 * The subject is the exact call the install pipeline makes on a downloaded
 * file — {@code DominoInstallPlugin.gateArchiveOn} — so the verdict asserted
 * here is the exact reason code the web layer maps to user wording. The
 * refusal must name the signer (MISMATCH, not a generic parse/version
 * excuse) and must delete the file.
 *
 * Positive control: the installed build's OWN archive, run through the same
 * paths, never refuses as a signer problem — its archive read compares OK
 * against the installed package (Verdict.OK) and the full pipeline only
 * stops at the version gate. The MISMATCH above is therefore about the
 * certificate, not about this test rejecting everything.
 */
@RunWith(AndroidJUnit4.class)
public class SignatureMismatchTest {

    private static final String FIXTURE_ASSET = "foreign-signed.apk";
    private static final String FIXTURE_NAME = "domino-ui-9.9.9-android.apk";
    private static final String OWN_NAME = "domino-ui-0.9.9-android.apk";

    private Context ctx;
    private File updates;

    @Before
    public void setUp() {
        ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        updates = new File(ctx.getFilesDir(), ApkDownloader.DIR_NAME);
        DominoInstallPlugin.cleanUpdatesDir(ctx);
    }

    @After
    public void tearDown() {
        DominoInstallPlugin.cleanUpdatesDir(ctx);
    }

    @Test
    public void aForeignSignedApkIsRefusedAsMismatchAndDeleted() throws Exception {
        File apk = copyAsset(FIXTURE_ASSET, FIXTURE_NAME);
        String verdict = DominoInstallPlugin.gateArchiveOn(ctx, apk);
        // The wire code the plugin rejects with (SignerCompare.Verdict.name()).
        // The web layer maps its signer codes to the up.failSignature sentence;
        // this pins which code native actually sends for this field case.
        assertEquals(SignerCompare.Verdict.MISMATCH.name(), verdict);
        assertFalse("a foreign-signed archive is deleted", apk.exists());
        assertUpdatesDirEmpty();
    }

    @Test
    public void theInstalledArchivePassesTheSignerGateAndOnlyDiesAtTheVersionGate() throws Exception {
        File apk = copyFile(ctx.getApplicationInfo().sourceDir, OWN_NAME);

        // The signer stage on its own: the installed APK parsed exactly like
        // a downloaded candidate (archive parse + the signer flag this API
        // level uses) must compare OK against the installed package.
        PackageInfo archive = parseWithSigners(apk.getAbsolutePath());
        PackageInfo installed = currentWithSigners();
        assertNotNull("the installed build must parse as a package archive", archive);
        assertFalse("the archive read must find at least one certificate",
            signerHexes(archive).isEmpty());
        assertEquals("the installed archive read must compare OK against the installed package",
            SignerCompare.Verdict.OK, SignerCompare.compare(signerHexes(archive), signerHexes(installed)));

        // And through the full pipeline the same-certificate archive is never
        // refused as a signer problem — it dies only because it IS the
        // installed version, which is a different gate's honest answer.
        assertEquals(InstallGate.Verdict.VERSION_NOT_NEWER.name(),
            DominoInstallPlugin.gateArchiveOn(ctx, apk));
        assertFalse(apk.exists());
        assertUpdatesDirEmpty();
    }

    /* ------------------------------- helpers ------------------------------- */

    private void assertUpdatesDirEmpty() {
        File[] files = updates.listFiles();
        assertNotNull(files);
        assertEquals("updates/ must be left clean", 0, files.length);
    }

    /** Reads one test-APK fixture from the androidTest assets into updates/. */
    private File copyAsset(String assetName, String fileName) throws IOException {
        updates.mkdirs();
        File out = new File(updates, fileName);
        try (InputStream in = InstrumentationRegistry.getInstrumentation()
            .getContext().getAssets().open(assetName)) {
            pump(in, out);
        }
        assertTrue("the fixture must survive the copy", out.isFile() && out.length() > 0);
        return out;
    }

    private File copyFile(String sourcePath, String fileName) throws IOException {
        updates.mkdirs();
        File out = new File(updates, fileName);
        try (InputStream in = new FileInputStream(sourcePath)) {
            pump(in, out);
        }
        return out;
    }

    private static void pump(InputStream in, File out) throws IOException {
        try (OutputStream o = new FileOutputStream(out)) {
            byte[] chunk = new byte[64 * 1024];
            int n;
            while ((n = in.read(chunk)) != -1) {
                o.write(chunk, 0, n);
            }
        }
    }

    /** An archive read the way parseArchive() reads a downloaded candidate. */
    private PackageInfo parseWithSigners(String path) {
        try {
            return ctx.getPackageManager().getPackageArchiveInfo(path, signerFlag());
        } catch (Exception ignored) {
            return null;
        }
    }

    private PackageInfo currentWithSigners() throws PackageManager.NameNotFoundException {
        return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), signerFlag());
    }

    /** The same platform-appropriate signer read DominoInstallPlugin.signerFlag() picks. */
    private static int signerFlag() {
        return Build.VERSION.SDK_INT >= 28
            ? PackageManager.GET_SIGNING_CERTIFICATES
            : PackageManager.GET_SIGNATURES;
    }

    /** SHA-256 hex per signer, identical normalization to the plugin's. */
    private static Set<String> signerHexes(PackageInfo info) throws Exception {
        Signature[] raw;
        if (Build.VERSION.SDK_INT >= 28) {
            raw = info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners();
        } else {
            raw = info.signatures;
        }
        Set<String> out = new HashSet<>();
        if (raw == null) {
            return out;
        }
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        for (Signature signature : raw) {
            if (signature == null) {
                continue;
            }
            digest.reset();
            out.add(ApkDownloader.toHex(digest.digest(signature.toByteArray())));
        }
        return out;
    }
}
