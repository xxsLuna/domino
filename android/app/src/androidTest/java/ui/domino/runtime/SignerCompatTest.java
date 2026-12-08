package ui.domino.runtime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.os.Build;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.security.MessageDigest;
import java.util.HashSet;
import java.util.Set;

/**
 * Execution evidence for the API 24-27 signer fallback (signerFlag in
 * DominoInstallPlugin): the updater reads a candidate APK's certificate with
 * GET_SIGNATURES on those devices, and the release APK is v1-signed exactly
 * so that read works on every device in the range, vendor or stock (the v1
 * assertion in scripts/assert-apk-signed-by.sh keeps CI honest about it).
 * Measured on the default android-26 and android-24 AVDs: the legacy archive
 * read returns the installed signer even when the target is a v2-only debug
 * build — stock AOSP in this range can also parse the signing block; the
 * v1-signed release is what makes the field behaviour not depend on that.
 *
 * The subject is the installed build itself, read through its real install
 * path (getPackageCodePath): the archive is parsed with the legacy flag on
 * every API level, exactly what parseArchive() does to a downloaded file,
 * and its SHA-256 signer set must match what the framework reports for the
 * installed package — the comparison verifyUpdate() actually runs. On API
 * 28+ the same set must also equal the GET_SIGNING_CERTIFICATES answer, so
 * the fallback and the canonical path cannot drift apart.
 */
@RunWith(AndroidJUnit4.class)
public class SignerCompatTest {

    @Test
    public void legacyGetSignaturesReadsTheInstalledArchiveAndMatchesTheInstalledPackage() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String installedApk = ctx.getPackageCodePath();
        assertTrue("getPackageCodePath must name the installed APK, got: " + installedApk,
            installedApk.endsWith(".apk"));

        // The SDK<28 parse path, exercised on every device: the same call
        // parseArchive() makes for a downloaded file, with the legacy flag
        // the SDK<28 branch of signerFlag() picks.
        PackageInfo archive = ctx.getPackageManager()
            .getPackageArchiveInfo(installedApk, PackageManager.GET_SIGNATURES);
        assertNotNull("the installed APK must parse as a package archive", archive);
        assertNotNull("GET_SIGNATURES must populate signatures on the installed archive",
            archive.signatures);
        assertTrue("the GET_SIGNATURES fallback must read at least one certificate",
            archive.signatures.length > 0);

        // Same legacy flag against the installed package: the updater compares
        // the archive read against exactly this, so both reads must agree.
        PackageInfo installed = installedWith(ctx, PackageManager.GET_SIGNATURES);
        assertNotNull("GET_SIGNATURES must populate signatures on the installed package",
            installed.signatures);
        assertTrue("the installed package must report at least one certificate",
            installed.signatures.length > 0);
        assertEquals(
            "GET_SIGNATURES on the installed archive must read the same SHA-256 certificate set as on the installed package",
            signerHexes(installed.signatures), signerHexes(archive.signatures));
    }

    @Test
    public void theLegacyArchiveReadAgreesWithTheCanonicalSignerPath() throws Exception {
        Context ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String installedApk = ctx.getPackageCodePath();

        // Canonical identity of the installed signer: GET_SIGNING_CERTIFICATES
        // on API 28+ (signingInfo.getApkContentsSigners(), the rawSigners()
        // branch), GET_SIGNATURES below — there the fallback is the only path.
        PackageInfo legacyArchive = ctx.getPackageManager()
            .getPackageArchiveInfo(installedApk, PackageManager.GET_SIGNATURES);
        assertNotNull(legacyArchive);
        assertNotNull(legacyArchive.signatures);
        Set<String> legacy = signerHexes(legacyArchive.signatures);
        assertEquals(
            "the canonical signer path must report the same SHA-256 certificate set as the GET_SIGNATURES fallback",
            canonicalSignerHexes(ctx), legacy);
    }

    /** The installed signer set the updater treats as canonical at this API level. */
    private static Set<String> canonicalSignerHexes(Context ctx) throws Exception {
        if (Build.VERSION.SDK_INT >= 28) {
            SigningInfo signing = installedWith(ctx, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo;
            assertNotNull("GET_SIGNING_CERTIFICATES must populate signingInfo on API 28+", signing);
            assertNotNull("the installed package must report APK-content signers on API 28+",
                signing.getApkContentsSigners());
            assertTrue("the installed package must have APK signers",
                signing.getApkContentsSigners().length > 0);
            return signerHexes(signing.getApkContentsSigners());
        }
        // Pre-28 there is no second scheme to agree with: the fallback IS the
        // canonical read, straight off the installed package.
        PackageInfo installed = installedWith(ctx, PackageManager.GET_SIGNATURES);
        assertNotNull(installed.signatures);
        return signerHexes(installed.signatures);
    }

    private static PackageInfo installedWith(Context ctx, int flags) throws PackageManager.NameNotFoundException {
        return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), flags);
    }

    /** SHA-256 hex per signer, identical normalization to DominoInstallPlugin.signerHexes. */
    private static Set<String> signerHexes(Signature[] signatures) throws Exception {
        Set<String> out = new HashSet<>();
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        for (Signature signature : signatures) {
            if (signature == null) {
                continue;
            }
            digest.reset();
            out.add(ApkDownloader.toHex(digest.digest(signature.toByteArray())));
        }
        return out;
    }
}
