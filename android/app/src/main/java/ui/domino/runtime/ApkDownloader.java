package ui.domino.runtime;

import android.content.Context;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.math.BigInteger;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Streams one release APK into {@code filesDir/updates/} (design D2/D3):
 * HttpURLConnection with redirect following switched OFF, so every hop goes
 * through the RedirectPolicy before the next connection opens — the plain
 * "follow redirects" mode would walk onto any host the server names, and
 * DownloadManager would hide the whole exchange behind a notification.
 *
 * The bytes land in a {@code .part-} file (fresh per call: partial files are
 * never resumed or reused), are digested while written, and only the
 * matching file is renamed to its final name. Anything other than a clean,
 * digest-matching finish — cancel, cap, redirect violation, IO error —
 * leaves the updates directory exactly as empty as it found it.
 */
public final class ApkDownloader {

    /** Named failures so the plugin can reject without ever quoting a URL. */
    public static final class Failure extends Exception {
        public final String code;

        Failure(String code) {
            super(code);
            this.code = code;
        }
    }

    public interface Progress {
        void onProgress(long received, long total);
    }

    /** Total bytes; the caller holds the verified, renamed file. */
    public static final class Result {
        public final File file;
        public final long bytes;

        Result(File file, long bytes) {
            this.file = file;
            this.bytes = bytes;
        }
    }

    static final String DIR_NAME = "updates";
    private static final long MAX_TOTAL_BYTES = 400L * 1024 * 1024;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final long PROGRESS_STEP_BYTES = 256 * 1024;

    private final File filesDir;
    private final File updatesDir;
    private final RedirectPolicy policy;

    public ApkDownloader(Context context, RedirectPolicy policy) {
        this.filesDir = context.getFilesDir();
        this.updatesDir = new File(filesDir, DIR_NAME);
        this.policy = policy;
    }

    public File updatesDir() {
        return updatesDir;
    }

    /**
     * Prepares the storage directory: 0700, no symlink substitution (the
     * canonical path must be filesDir/updates itself), and no leftovers —
     * stale {@code .part-} files from a killed run are deleted, never reused.
     */
    public void prepareDir() throws Failure {
        if (updatesDir.exists() && !updatesDir.isDirectory()) {
            throw new Failure("DIR_UNSAFE");
        }
        if (!updatesDir.isDirectory() && !updatesDir.mkdirs()) {
            throw new Failure("DIR_UNSAFE");
        }
        updatesDir.setExecutable(true, true);
        updatesDir.setReadable(true, true);
        updatesDir.setWritable(true, true);
        // Containment, said canonical-to-canonical: an OEM may mount the
        // app's own data root through a symlinked ancestor (Samsung's
        // /data/user does exactly that), and only the updates directory
        // ITSELF being a symlink is the attack. Absolute-vs-canonical
        // would refuse those devices for the wrong reason.
        String expected;
        try {
            expected = new File(filesDir.getCanonicalFile(), DIR_NAME).getAbsolutePath();
        } catch (IOException e) {
            throw new Failure("DIR_UNSAFE");
        }
        if (!canonicalDir().equals(expected)) {
            throw new Failure("DIR_UNSAFE");
        }
        File[] stale = updatesDir.listFiles();
        if (stale != null) {
            for (File file : stale) {
                if (file.isFile() && file.getName().startsWith(".part-")) {
                    file.delete();
                }
            }
        }
    }

    String canonicalDir() throws Failure {
        try {
            return updatesDir.getCanonicalPath();
        } catch (IOException e) {
            throw new Failure("DIR_UNSAFE");
        }
    }

    /**
     * Downloads, digests and renames. Throws a Failure for every refusal —
     * in each case having deleted the partial file — and returns the final
     * file only after the recomputed SHA-256 matched.
     */
    public Result download(
        String partId,
        String url,
        String assetName,
        String sha256Hex,
        Progress progress,
        AtomicBoolean cancel
    ) throws Failure {
        File part = new File(updatesDir, ".part-" + partId);
        File target = new File(updatesDir, assetName);
        boolean completed = false;
        try {
            prepareDir();
            HttpURLConnection conn = openFinalConnection(url);

            long total = conn.getContentLengthLong();
            if (total > MAX_TOTAL_BYTES) {
                throw new Failure("TOO_BIG");
            }
            MessageDigest digest = sha256();
            long received = 0;
            long lastEmit = -PROGRESS_STEP_BYTES;
            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(part)) {
                byte[] buf = new byte[16 * 1024];
                while (true) {
                    if (cancel.get()) {
                        throw new Failure("CANCELLED");
                    }
                    int n = in.read(buf);
                    if (n == -1) {
                        break;
                    }
                    received += n;
                    if (received > MAX_TOTAL_BYTES) {
                        throw new Failure("TOO_BIG");
                    }
                    digest.update(buf, 0, n);
                    out.write(buf, 0, n);
                    if (progress != null && (received - lastEmit >= PROGRESS_STEP_BYTES)) {
                        lastEmit = received;
                        progress.onProgress(received, total);
                    }
                }
            } finally {
                conn.disconnect();
            }
            UpdateMarker.restrictToOwner(part);
            String got = toHex(digest.digest());
            if (!got.equalsIgnoreCase(sha256Hex)) {
                throw new Failure("DIGEST_MISMATCH");
            }
            if (target.exists() && !target.delete()) {
                throw new Failure("IO");
            }
            if (!part.renameTo(target)) {
                throw new Failure("IO");
            }
            UpdateMarker.restrictToOwner(target);
            completed = true;
            if (progress != null) {
                progress.onProgress(received, total > 0 ? total : received);
            }
            return new Result(target, received);
        } catch (IOException e) {
            throw new Failure("NETWORK");
        } finally {
            if (!completed) {
                part.delete();
            }
        }
    }

    /**
     * Walks the redirect chain manually and returns the connection on the
     * first final (non-3xx) response, every hop already through the policy.
     */
    private HttpURLConnection openFinalConnection(String url) throws IOException, Failure {
        URL current = accept(url, null, 0);
        int hops = 0;
        while (true) {
            HttpURLConnection conn = (HttpURLConnection) current.openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Accept", "*/*");
            int status = conn.getResponseCode();
            if (status >= 300 && status < 400) {
                hops++;
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                current = accept(location, current, hops);
                continue;
            }
            if (status != 200) {
                conn.disconnect();
                throw new Failure("HTTP_" + status);
            }
            return conn;
        }
    }

    /** Policy verdicts arrive as the downloader's own named failures. */
    private URL accept(String raw, URL base, int hop) throws Failure {
        try {
            return policy.accept(raw, base, hop);
        } catch (RedirectPolicy.Violation v) {
            throw new Failure(v.code);
        }
    }

    private static MessageDigest sha256() throws Failure {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (Exception e) {
            throw new Failure("IO");
        }
    }

    /** Lowercase hex, leading zeros kept by left-padding to 64 digits. */
    static String toHex(byte[] bytes) {
        String hex = new BigInteger(1, bytes).toString(16);
        if (hex.length() < 64) {
            hex = String.format(Locale.ROOT, "%64s", hex).replace(' ', '0');
        }
        return hex;
    }
}
