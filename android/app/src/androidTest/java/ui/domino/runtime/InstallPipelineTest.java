package ui.domino.runtime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.content.Context;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import com.getcapacitor.JSObject;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * The download pipeline end-to-end on device (negative tests 3, 6, 8, 9, 10
 * and the marker lifecycle of 11, 12, 15): the real ApkDownloader against a
 * loopback release server, the real gates against the real installed package
 * — and the real files, so "deletes the partial" and "cleans on next start"
 * are asserted by listing the directory, not by trusting a log line.
 */
@RunWith(AndroidJUnit4.class)
public class InstallPipelineTest {

    private Context ctx;
    private File updates;
    private ApkDownloader downloader;
    private TestHttpServer server;

    @Before
    public void setUp() {
        ctx = InstrumentationRegistry.getInstrumentation().getTargetContext();
        updates = new File(ctx.getFilesDir(), ApkDownloader.DIR_NAME);
        // The instrumented app is freshly installed per run: start empty.
        DominoInstallPlugin.cleanUpdatesDir(ctx);
        downloader = new ApkDownloader(ctx, new RedirectPolicy(5, true));
    }

    @After
    public void tearDown() throws IOException {
        if (server != null) {
            server.close();
        }
        DominoInstallPlugin.cleanUpdatesDir(ctx);
        new File(ctx.getFilesDir(), UpdateMarker.FILE_NAME).delete();
    }

    /* ------------------------------ download ------------------------------ */

    @Test
    public void aSameVersionApkPassesTheDownloadAndDiesAtTheVersionGate() throws Exception {
        // Negative test 3 against the real package: the installed APK served
        // as its own "update" — the download itself is clean, the gate is
        // what refuses, and a refused file must not survive.
        byte[] apk = ownApkBytes();
        server = new TestHttpServer(TestHttpServer.Response.ok(apk, 0));
        ApkDownloader.Result result = downloader.download(
            "same", server.url("/pkg.apk"), "domino-ui-0.9.9-android.apk", sha256(apk), null, noCancel()
        );
        assertTrue(result.file.isFile());
        assertEquals(apk.length, result.bytes);
        assertEquals("VERSION_NOT_NEWER", DominoInstallPlugin.gateArchiveOn(ctx, result.file));
        assertFalse("a refused archive is deleted", result.file.exists());
        assertUpdatesDirEmpty();
    }

    @Test
    public void aDigestMismatchDeletesThePartialFile() throws Exception {
        // Negative test 6: wrong digest is a lie about the bytes — the
        // download stops at the digest, deletes, and never reaches the gates.
        byte[] apk = ownApkBytes();
        server = new TestHttpServer(TestHttpServer.Response.ok(apk, 0));
        String wrongDigest = zeros(63) + "f"; // ≠ sha256(apk) for any real APK
        assertFalse(wrongDigest.equals(sha256(apk)));
        try {
            downloader.download("digest", server.url("/pkg.apk"), "domino-ui-0.9.9-android.apk", wrongDigest, null, noCancel());
            fail("expected DIGEST_MISMATCH");
        } catch (ApkDownloader.Failure e) {
            assertEquals("DIGEST_MISMATCH", e.code);
        }
        assertUpdatesDirEmpty();
    }

    @Test
    public void aBogusArchiveIsRefusedByTheGateAndDeleted() throws Exception {
        server = new TestHttpServer(TestHttpServer.Response.ok("not an apk".getBytes(StandardCharsets.UTF_8), 0));
        ApkDownloader.Result result = downloader.download(
            "bogus",
            server.url("/pkg.apk"),
            "domino-ui-0.9.9-android.apk",
            sha256("not an apk".getBytes(StandardCharsets.UTF_8)),
            null,
            noCancel()
        );
        assertEquals("PARSE_FAILED", DominoInstallPlugin.gateArchiveOn(ctx, result.file));
        assertUpdatesDirEmpty();
    }

    @Test
    public void aCancelLeavesNoPartialFile() throws Exception {
        // Negative test 8: cancel mid-stream; the directory must be as empty
        // as before, and a retry can never resume from leftovers.
        byte[] body = new byte[400 * 1024];
        server = new TestHttpServer(TestHttpServer.Response.ok(body, 1_500));
        AtomicBoolean cancel = new AtomicBoolean(false);
        Thread worker = new Thread(() -> {
            // The stall window is the test: cancel once bytes have landed.
            waitFor(() -> {
                File[] parts = updates.listFiles();
                return parts != null && parts.length > 0;
            }, 3_000);
            cancel.set(true);
        });
        worker.start();
        try {
            downloader.download("cancel", server.url("/pkg.apk"), "domino-ui-0.9.9-android.apk", sha256(body), null, cancel);
            fail("expected CANCELLED");
        } catch (ApkDownloader.Failure e) {
            assertEquals("CANCELLED", e.code);
        }
        worker.join(5_000);
        assertUpdatesDirEmpty();
    }

    @Test
    public void aRedirectToAForeignHostIsRefusedWithoutContactingIt() throws Exception {
        // Negative test 9: allowed host 302s to evil.example — the policy
        // refuses the LOCATION, so the server must see exactly one request.
        server = new TestHttpServer(TestHttpServer.Response.found("https://evil.example/x.apk"));
        try {
            downloader.download("evil", server.url("/start"), "domino-ui-0.9.9-android.apk", zeros(64), null, noCancel());
            fail("expected REDIRECT_HOST");
        } catch (ApkDownloader.Failure e) {
            assertEquals("REDIRECT_HOST", e.code);
        }
        assertEquals(1, server.requestCount());
        assertUpdatesDirEmpty();
    }

    @Test
    public void aSixHopRedirectChainIsRefused() throws Exception {
        // Negative test 10: every hop is fetched and checked; the chain dies
        // at the hop past the cap, with nothing written.
        server = new TestHttpServer();
        server.setRepeat(TestHttpServer.Response.found(server.url("/h2")));
        try {
            downloader.download("hops", server.url("/h1"), "domino-ui-0.9.9-android.apk", zeros(64), null, noCancel());
            fail("expected REDIRECT_HOPS");
        } catch (ApkDownloader.Failure e) {
            assertEquals("REDIRECT_HOPS", e.code);
        }
        // h1..h6 fetched, the hop past the cap refused before connecting.
        assertEquals(6, server.requestCount());
        assertUpdatesDirEmpty();
    }

    /* ------------------------------- marker -------------------------------- */

    @Test
    public void theNextStartAnswersSuccessAndDeletesTheHandoffLeftovers() throws Exception {
        // Negative tests 11 and 15: right after the handoff the APK is on
        // disk and the marker stands; the NEXT start's consumption decides
        // — success when this IS that version — and the leftover goes then,
        // never earlier.
        File apk = fakeApkInUpdates();
        writeMarker(currentVersionName());
        assertTrue(apk.isFile());
        JSObject answer = DominoInstallPlugin.consumeMarkerNow(ctx);
        assertEquals("success", answer.getString("outcome"));
        assertFalse(apk.exists());
        assertFalse(new File(ctx.getFilesDir(), UpdateMarker.FILE_NAME).exists());
    }

    @Test
    public void aStaleMarkerAnswersOneFailureAndIsStillConsumed() throws Exception {
        // Negative test 12: the version did not move — the attempt failed,
        // said once, with the attempt's own facts attached.
        File apk = fakeApkInUpdates();
        writeMarker("9.9.9");
        JSObject answer = DominoInstallPlugin.consumeMarkerNow(ctx);
        assertEquals("failed", answer.getString("outcome"));
        assertEquals("9.9.9", answer.getString("version"));
        assertEquals("domino-ui-0.9.9-android.apk", answer.getString("asset"));
        assertUpdatesDirEmpty();
    }

    @Test
    public void aBrokenMarkerIsNotNewsButStillCleansUp() throws Exception {
        File apk = fakeApkInUpdates();
        write(new File(ctx.getFilesDir(), UpdateMarker.FILE_NAME), "{ broken".getBytes(StandardCharsets.UTF_8));
        JSObject answer = DominoInstallPlugin.consumeMarkerNow(ctx);
        assertEquals("none", answer.getString("outcome"));
        assertUpdatesDirEmpty();
    }

    @Test
    public void noMarkerIsNoNews() {
        JSObject answer = DominoInstallPlugin.consumeMarkerNow(ctx);
        assertEquals("none", answer.getString("outcome"));
    }

    /* ------------------------------- helpers ------------------------------- */

    private void assertUpdatesDirEmpty() {
        File[] files = updates.listFiles();
        assertNotNull(files);
        assertEquals("updates/ must be left clean", 0, files.length);
    }

    @Test
    public void theUpdatesDirAndTheMarkerArePrivateToTheApp() throws Exception {
        // D5's storage rule, asserted on-device rather than assumed: the
        // prepared dir is 0700 and the marker written through the real
        // writer is 0600 — nothing in this feature lands world-readable.
        downloader.prepareDir();
        writeMarker("9.9.9");
        assertEquals(0700, android.system.Os.stat(updates.getAbsolutePath()).st_mode & 0777);
        assertEquals(0600, android.system.Os.stat(
            new File(ctx.getFilesDir(), UpdateMarker.FILE_NAME).getAbsolutePath()).st_mode & 0777);
    }

    private static AtomicBoolean noCancel() {
        return new AtomicBoolean(false);
    }

    private File fakeApkInUpdates() throws IOException {
        updates.mkdirs();
        File apk = new File(updates, "domino-ui-0.9.9-android.apk");
        write(apk, "pretend-apk".getBytes(StandardCharsets.UTF_8));
        return apk;
    }

    private void writeMarker(String version) throws IOException {
        UpdateMarker.writeAtomically(
            new File(ctx.getFilesDir(), UpdateMarker.FILE_NAME),
            new UpdateMarker(version, "2026-12-07T09:00:00Z", "domino-ui-0.9.9-android.apk")
        );
    }

    private String currentVersionName() throws Exception {
        return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName;
    }

    private byte[] ownApkBytes() throws IOException {
        try (InputStream in = new FileInputStream(ctx.getApplicationInfo().sourceDir)) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[64 * 1024];
            int n;
            while ((n = in.read(chunk)) != -1) {
                buf.write(chunk, 0, n);
            }
            return buf.toByteArray();
        }
    }

    private static void write(File file, byte[] bytes) throws IOException {
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(bytes);
        }
    }

    private static String zeros(int count) {
        StringBuilder sb = new StringBuilder(count);
        for (int i = 0; i < count; i++) {
            sb.append('0');
        }
        return sb.toString();
    }

    private static String sha256(byte[] bytes) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        return ApkDownloader.toHex(digest.digest(bytes));
    }

    private interface Condition {
        boolean met();
    }

    private static void waitFor(Condition condition, long timeoutMillis) {
        long deadline = System.currentTimeMillis() + timeoutMillis;
        while (!condition.met() && System.currentTimeMillis() < deadline) {
            try {
                Thread.sleep(50);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }
}
