package ui.domino.runtime;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The install-attempt marker (design D8): written just before the installer
 * is handed the APK, read and consumed on the NEXT app start — the callback
 * from an external installer cannot be trusted to arrive, so the version
 * comparison at next launch is what decides success or failure.
 *
 * The file lives directly in filesDir (NOT inside the exposed updates/
 * directory) and is written owner-read/write-only via temp+rename, so a torn
 * write can never leave a half-written marker. Anything unparseable reads
 * back as null: a broken marker is ignored, never argued with.
 *
 * The JSON is hand-rolled on purpose: every field is pattern-checked on the
 * way in and quoted on the way out, so no escaping table is needed.
 */
public final class UpdateMarker {

    static final String FILE_NAME = "update-attempt.json";

    private static final Pattern VERSION = Pattern.compile("[0-9][0-9A-Za-z.\\-]*");
    private static final Pattern ASSET = Pattern.compile("domino-ui-[0-9][0-9A-Za-z.\\-]*-android\\.apk");
    private static final Pattern AT = Pattern.compile("[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z");

    public final String version;
    public final String at;
    public final String asset;

    public UpdateMarker(String version, String at, String asset) {
        this.version = version;
        this.at = at;
        this.asset = asset;
    }

    /** True only when every field fits the shapes write() can produce. */
    public boolean isValid() {
        return VERSION.matcher(version).matches()
            && AT.matcher(at).matches()
            && ASSET.matcher(asset).matches();
    }

    public String toJson() {
        return "{\"version\":\"" + version + "\",\"at\":\"" + at + "\",\"asset\":\"" + asset + "\"}";
    }

    /** Strict parse: any missing or malformed field yields null (broken marker). */
    public static UpdateMarker parse(String text) {
        if (text == null || text.length() > 4096) {
            return null;
        }
        String version = field(text, "version");
        String at = field(text, "at");
        String asset = field(text, "asset");
        if (version == null || at == null || asset == null) {
            return null;
        }
        UpdateMarker marker = new UpdateMarker(version, at, asset);
        return marker.isValid() ? marker : null;
    }

    private static String field(String text, String key) {
        Matcher m = Pattern.compile("\"" + key + "\"[ \\t]*:[ \\t]*\"([^\"\\\\\\x00-\\x1f]*)\"").matcher(text);
        return m.find() ? m.group(1) : null;
    }

    /**
     * Records the attempt atomically (temp file in the same directory, then
     * rename) with 0600 permissions. Throws when the marker cannot be
     * written — a handoff without a marker would silently lose the result.
     */
    public static void writeAtomically(File path, UpdateMarker marker) throws IOException {
        File tmp = new File(path.getParentFile(), path.getName() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(marker.toJson().getBytes(StandardCharsets.UTF_8));
            out.flush();
        }
        restrictToOwner(tmp);
        if (!tmp.renameTo(path)) {
            tmp.delete();
            throw new IOException("marker rename failed");
        }
    }

    /**
     * Reads and consumes the marker: the file is deleted either way, so the
     * answer about the last attempt is given exactly once. Absent or broken →
     * null.
     */
    public static UpdateMarker readAndDelete(File path) {
        if (!path.isFile()) {
            return null;
        }
        String text = readCapped(path, 4096);
        path.delete();
        return parse(text);
    }

    /** 0600 — like every file this feature writes. */
    static void restrictToOwner(File file) {
        file.setReadable(false, false);
        file.setWritable(false, false);
        file.setReadable(true, true);
        file.setWritable(true, true);
    }

    private static String readCapped(File path, int cap) {
        try (InputStream in = new java.io.FileInputStream(path)) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[1024];
            int total = 0;
            int n;
            while (total < cap && (n = in.read(chunk, 0, Math.min(chunk.length, cap - total))) != -1) {
                buf.write(chunk, 0, n);
                total += n;
            }
            return new String(buf.toByteArray(), StandardCharsets.UTF_8);
        } catch (IOException e) {
            return null;
        }
    }
}
